import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

// Load environment variables from .env file if it exists (for local development)
try {
  const envPath = path.join(rootDir, '.env');
  if (fs.existsSync(envPath)) {
    const envContent = fs.readFileSync(envPath, 'utf8');
    envContent.split('\n').forEach(line => {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      const index = trimmed.indexOf('=');
      if (index > 0) {
        const key = trimmed.substring(0, index).trim();
        let val = trimmed.substring(index + 1).trim();
        if (val.startsWith('"') && val.endsWith('"')) val = val.slice(1, -1);
        else if (val.startsWith("'") && val.endsWith("'")) val = val.slice(1, -1);
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    });
  }
} catch (err) {
  console.warn(`[fetch-data] Could not read .env: ${err.message}`);
}

const token = process.env.GH_PAT || process.env.WEBSITE_DISPATCH_TOKEN;

const repos = {
  inflation: 'mokhtartabari/inflation-data-viz',
  gdp: 'mokhtartabari/gdp-data-viz',
  trade: 'mokhtartabari/trade-data-viz',
  employment: 'mokhtartabari/employment-data-viz',
  productivity: 'mokhtartabari/productivity-data-viz',
  rates: 'mokhtartabari/rates-data-viz',
  housing: 'mokhtartabari/housing-data-viz',
  energy: 'mokhtartabari/energy-data-viz'
};

// The data-viz repos are private. raw.githubusercontent.com does NOT accept
// fine-grained PATs for private content, so we use the GitHub contents API
// (api.github.com/.../contents/<path>) with Accept: application/vnd.github.raw,
// which returns the raw bytes and works with fine-grained PATs.
const apiUrl = (repo, filePath) =>
  `https://api.github.com/repos/${repo}/contents/${filePath}`;

// The dashboard's pipeline feed is a record of DEPLOYS, not of every local
// build. This script reads its Supabase creds from .env, so without this guard
// each `npm run dev`/`npm run build` posted 8 rows to the production table —
// and because a local machine has no GH_PAT, every one of them said "failure".
// 411 of the table's rows arrived that way. Set PIPELINE_LOG=1 to override.
const IS_CI = process.env.CI === 'true' || !!process.env.GITHUB_ACTIONS;
const SHOULD_LOG = IS_CI || process.env.PIPELINE_LOG === '1';

console.log(`[fetch-data] auth token present: ${!!token}; dashboard logging: ${SHOULD_LOG ? 'on' : 'off (not CI)'}`);


async function logPipeline(pipelineName, status, message, durationSeconds) {
  if (!SHOULD_LOG) return;

  const supabaseUrl = process.env.PUBLIC_SUPABASE_URL;
  const supabaseKey = process.env.PUBLIC_SUPABASE_ANON_KEY;

  if (!supabaseUrl || !supabaseKey) {
    console.warn(`[fetch-data] Supabase URL or Anon Key is missing. Skipping pipeline log for ${pipelineName}.`);
    return;
  }

  try {
    const url = `${supabaseUrl.replace(/\/$/, '')}/rest/v1/pipeline_logs`;
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'apikey': supabaseKey,
        'Authorization': `Bearer ${supabaseKey}`,
        'Content-Type': 'application/json',
        'Prefer': 'return=minimal'
      },
      body: JSON.stringify({
        pipeline_name: pipelineName,
        status: status,
        message: message,
        duration_seconds: Math.round(durationSeconds)
      })
    });

    if (!res.ok) {
      const errText = await res.text();
      console.error(`[fetch-data] Failed to write pipeline log to Supabase: ${res.status} ${errText}`);
    } else {
      console.log(`[fetch-data] Logged ${pipelineName} status (${status}) to Supabase.`);
    }
  } catch (err) {
    console.error(`[fetch-data] Error sending pipeline log: ${err.message}`);
  }
}

async function syncTopic(topic, repo) {
  const startTime = performance.now();
  const manifestPath = path.join(rootDir, 'src', 'data', `charts-manifest-${topic}.json`);
  const chartsDir = path.join(rootDir, 'public', 'charts', topic);

  if (!fs.existsSync(chartsDir)) fs.mkdirSync(chartsDir, { recursive: true });

  const headers = { Accept: 'application/vnd.github.raw' };
  if (token) headers['Authorization'] = `Bearer ${token}`;

  let manifestData;
  try {
    console.log(`Fetching manifest for ${topic}...`);
    const res = await fetch(apiUrl(repo, 'charts-manifest.json'), { headers });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    manifestData = await res.json();
    fs.writeFileSync(manifestPath, JSON.stringify(manifestData, null, 2));
    console.log(`✅ ${topic} manifest saved (${manifestData.charts?.length || 0} charts).`);
  } catch (err) {
    console.warn(`⚠️  Failed to fetch ${topic} manifest: ${err.message}`);
    // CI gitignores both the manifests and public/charts, so a fresh checkout has
    // no last-good copy and this stub silently deletes the topic from the build.
    let stubbed = false;
    if (!fs.existsSync(manifestPath)) {
      console.log(`Writing empty stub for ${topic} manifest...`);
      fs.writeFileSync(manifestPath, JSON.stringify({ topic, updated: null, charts: [] }, null, 2));
      stubbed = true;
    }
    const duration = (performance.now() - startTime) / 1000;
    await logPipeline(topic, 'failure', `Failed to fetch manifest: ${err.message}`, duration);
    return stubbed
      ? {
          topic,
          severity: 'fatal',
          reason: `manifest fetch failed (${err.message}); wrote an EMPTY stub — this topic is gone from the build`,
        }
      : {
          // Only reachable locally: CI gitignores the manifests, so there is
          // never an existing one to fall back on. Warn, don't block.
          topic,
          severity: 'stale',
          reason: `manifest fetch failed (${err.message}); reusing the manifest already on disk`,
        };
  }

  let downloadedCount = 0;
  let failedCount = 0;

  // Download every available format for each chart (PNG always; SVG/PDF when
  // present). All formats live at the data-viz repo root sharing the same base
  // name, so path = `<base>.<ext>`.
  for (const chart of manifestData.charts || []) {
    if (!chart.filename) continue;
    const base = chart.filename.replace(/\.png$/i, '');
    const formats = chart.formats?.length ? chart.formats : ['png'];
    for (const ext of formats) {
      const fname = `${base}.${ext}`;
      const dest = path.join(chartsDir, fname);
      try {
        const res = await fetch(apiUrl(repo, fname), { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const arrayBuffer = await res.arrayBuffer();
        fs.writeFileSync(dest, Buffer.from(arrayBuffer));
        console.log(`  ✓ ${fname}`);
        downloadedCount++;
      } catch (err) {
        console.error(`  ✗ Failed to download ${fname}: ${err.message}`);
        failedCount++;
      }
    }
    // Underlying data (CSV) download, when the chart has one.
    if (chart.csv) {
      const fname = `${base}.csv`;
      try {
        const res = await fetch(apiUrl(repo, fname), { headers });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        fs.writeFileSync(path.join(chartsDir, fname), Buffer.from(await res.arrayBuffer()));
        console.log(`  ✓ ${fname}`);
        downloadedCount++;
      } catch (err) {
        console.error(`  ✗ Failed to download ${fname}: ${err.message}`);
        failedCount++;
      }
    }
  }

  const duration = (performance.now() - startTime) / 1000;
  const status = failedCount === 0 ? 'success' : 'failure';
  const message = `Synced ${manifestData.charts?.length || 0} charts. Downloaded ${downloadedCount} assets${failedCount > 0 ? `, ${failedCount} failed` : ''}.`;
  await logPipeline(topic, status, message, duration);

  // A saved manifest plus missing files is the nastiest case: the page still
  // renders the chart card, pointing at an asset that 404s.
  return failedCount > 0
    ? { topic, severity: 'fatal', reason: `${failedCount} asset(s) failed to download` }
    : { topic, severity: 'ok', reason: null };
}

// `prebuild` passes --strict so a degraded sync fails the build instead of
// quietly publishing a site with charts missing. `predev` leaves it off, so
// local development still works without a GH_PAT. ALLOW_STALE_CHARTS=1 is the
// escape hatch for deliberately building against whatever is on disk.
const strict = process.argv.includes('--strict') && process.env.ALLOW_STALE_CHARTS !== '1';

async function main() {
  const startTime = performance.now();
  const results = [];

  for (const [topic, repo] of Object.entries(repos)) {
    try {
      results.push((await syncTopic(topic, repo)) ?? { topic, severity: 'ok', reason: null });
    } catch (err) {
      results.push({ topic, severity: 'fatal', reason: `unexpected error: ${err.message}` });
    }
  }

  const fatal = results.filter((r) => r.severity === 'fatal');
  const stale = results.filter((r) => r.severity === 'stale');
  const duration = (performance.now() - startTime) / 1000;

  if (!fatal.length && !stale.length) {
    await logPipeline('all', 'success', 'All pipelines completed successfully.', duration);
    return;
  }

  // Previously this branch was unreachable — syncTopic swallowed every error, so
  // the summary row read "success" during a total outage.
  const degraded = [...fatal, ...stale];
  const summary = degraded.map((f) => `${f.topic}: ${f.reason}`).join('; ');
  await logPipeline('all', 'failure', `Pipeline run degraded — ${summary}`, duration);

  console.error(`\n[fetch-data] ${degraded.length}/${results.length} topic(s) degraded:`);
  for (const f of fatal) console.error(`  ✗ ${f.topic} — ${f.reason}`);
  for (const f of stale) console.warn(`  ⚠ ${f.topic} — ${f.reason}`);

  if (fatal.length && strict) {
    console.error(
      '\n[fetch-data] Refusing to build: the chart sync lost data that is not on disk.\n' +
      '             Set ALLOW_STALE_CHARTS=1 to build anyway.\n'
    );
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('[fetch-data] Fatal:', err);
  process.exitCode = 1;
});
