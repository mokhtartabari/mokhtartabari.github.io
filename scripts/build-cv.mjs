#!/usr/bin/env node
/**
 * build-cv.mjs — render the built /cv page to public + dist /files/cv.pdf.
 *
 * Runs AFTER `astro build`. Serves ./dist over http (so absolute asset paths and
 * the self-hosted-via-CDN fonts resolve), loads /cv in headless Chromium, and
 * prints a Letter-size PDF. Because /cv is generated from the site's own data,
 * the PDF regenerates on every build → the CV auto-updates with the website.
 *
 * Chromium resolution is left to Playwright, which already honours
 * PLAYWRIGHT_BROWSERS_PATH. CI runs `npx playwright install chromium` first.
 *
 * Private copy (includes the phone number):
 *   CV_INCLUDE_PHONE=1 CV_OUT=~/cv-private.pdf npm run build && npm run build:cv
 * In that mode this script writes ONLY to CV_OUT and refuses to touch the
 * published PDFs, so a private render can never be deployed or committed.
 */
import http from "node:http";
import { readFile, mkdir, copyFile } from "node:fs/promises";
import { existsSync, statSync } from "node:fs";
import { join, extname, resolve, dirname } from "node:path";

const DIST = resolve("dist");
const OUT_DIST = join(DIST, "files", "cv.pdf");
const OUT_PUBLIC = resolve("public", "files", "cv.pdf");

const MIME = {
  ".html": "text/html", ".css": "text/css", ".js": "text/javascript",
  ".woff2": "font/woff2", ".woff": "font/woff", ".png": "image/png",
  ".jpg": "image/jpeg", ".svg": "image/svg+xml", ".json": "application/json",
  ".ico": "image/x-icon", ".webp": "image/webp",
};

function serve(rootDir) {
  return new Promise((res) => {
    const server = http.createServer(async (req, resp) => {
      try {
        let p = decodeURIComponent(new URL(req.url, "http://x").pathname);
        if (p.endsWith("/")) p += "index.html";
        let file = join(rootDir, p);
        // directory (e.g. /cv → dist/cv/) → serve its index.html
        if (existsSync(file) && statSync(file).isDirectory())
          file = join(file, "index.html");
        else if (!existsSync(file) && existsSync(file + ".html")) file += ".html";
        else if (!existsSync(file) && existsSync(join(rootDir, p, "index.html")))
          file = join(rootDir, p, "index.html");
        const body = await readFile(file);
        resp.writeHead(200, { "Content-Type": MIME[extname(file)] || "application/octet-stream" });
        resp.end(body);
      } catch {
        resp.writeHead(404); resp.end("not found");
      }
    });
    server.listen(0, "127.0.0.1", () => res(server));
  });
}

const { chromium } = await import("playwright");

// The private build must never land on a path that gets published.
const includePhone = process.env.CV_INCLUDE_PHONE === "1";
const privateOut = process.env.CV_OUT ? resolve(process.env.CV_OUT) : null;
if (includePhone) {
  if (!privateOut) {
    console.error("build-cv: CV_INCLUDE_PHONE=1 requires CV_OUT=<path outside dist/ and public/>.");
    process.exit(1);
  }
  if (privateOut.startsWith(DIST) || privateOut.startsWith(resolve("public"))) {
    console.error(`build-cv: refusing to write a phone-bearing CV to a published path (${privateOut}).`);
    process.exit(1);
  }
}

// Fail loudly instead of printing a 404 page to PDF — page.goto() does not throw
// on a 404, so a stale or missing build would silently overwrite the real CV.
if (!existsSync(join(DIST, "cv", "index.html"))) {
  console.error("build-cv: dist/cv/index.html is missing — run `npm run build` first.");
  process.exit(1);
}

const server = await serve(DIST);
const port = server.address().port;
const url = `http://127.0.0.1:${port}/cv`;
console.log(`build-cv: serving dist on ${port}, rendering ${url}`);

const browser = await chromium.launch();
try {
  const page = await browser.newPage();
  const response = await page.goto(url, { waitUntil: "networkidle", timeout: 60000 });
  if (!response || !response.ok()) {
    throw new Error(`/cv returned HTTP ${response ? response.status() : "no response"} — refusing to PDF an error page.`);
  }
  // Ensure web fonts are fully applied before printing.
  try { await page.evaluate(() => document.fonts && document.fonts.ready); } catch {}
  const target = includePhone ? privateOut : OUT_DIST;
  await mkdir(dirname(target), { recursive: true });
  await page.pdf({
    path: target,
    format: "Letter",
    printBackground: true,
    preferCSSPageSize: true,
    margin: { top: 0, right: 0, bottom: 0, left: 0 },
  });
  // Optional full-page PNG preview (for visual review; not part of the deploy).
  if (process.env.CV_PREVIEW) {
    await page.screenshot({ path: process.env.CV_PREVIEW, fullPage: true });
    console.log(`build-cv: preview → ${process.env.CV_PREVIEW}`);
  }
  if (includePhone) {
    console.log(`build-cv: PRIVATE copy (includes phone) → ${privateOut}`);
    console.log("build-cv: published PDFs deliberately left untouched.");
  } else {
    // The tracked public/ copy is the fallback that keeps /files/cv.pdf alive if
    // this step fails in CI (deploy.yml marks it continue-on-error).
    await mkdir(resolve("public", "files"), { recursive: true });
    await copyFile(OUT_DIST, OUT_PUBLIC);
    console.log(`build-cv: wrote ${OUT_DIST} and ${OUT_PUBLIC}`);
  }
} finally {
  await browser.close();
  server.close();
}
