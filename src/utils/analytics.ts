// Client-side analytics. Two event streams, both anonymous:
//   page_views   — one row per route render, including ClientRouter swaps
//   chart_events — one row per chart view/download
//
// Identity is a pair of random ids minted in the browser: visitor_id persists in
// localStorage, session_id lives in sessionStorage (so a new tab is a new
// session). Neither is derived from anything personal — they exist so the
// dashboard can count people rather than events.
//
// Internal traffic is recorded and FLAGGED rather than dropped. The old
// behaviour silently discarded it, which made "is tracking broken or was nobody
// here?" unanswerable, and left no way to see your own usage separately.

const VISITOR_KEY = "visitor_id";
const SESSION_KEY = "session_id";

const uuid = () =>
  crypto?.randomUUID?.() ??
  // Older Safari: good enough for an anonymous bucket id.
  "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });

const stored = (store: Storage, key: string) => {
  try {
    const existing = store.getItem(key);
    if (existing) return existing;
    const fresh = uuid();
    store.setItem(key, fresh);
    return fresh;
  } catch {
    return uuid(); // private mode — the event still lands, just unlinked
  }
};

const visitorId = () => stored(localStorage, VISITOR_KEY);
const sessionId = () => stored(sessionStorage, SESSION_KEY);

/** Your own traffic: the exclusion switch, or anything served from localhost. */
export const isInternal = () => {
  try {
    if (localStorage.getItem("exclude_analytics") === "true") return true;
  } catch { /* storage blocked — fall through to the host check */ }
  const h = location.hostname;
  return h === "localhost" || h === "127.0.0.1" || h.endsWith(".local");
};

const getDeviceInfo = () => {
  const ua = navigator.userAgent;
  let device = "Desktop";
  let os = "Unknown";
  let browser = "Unknown";

  if (/tablet|ipad|playbook|silk/i.test(ua)) {
    device = "Tablet";
  } else if (/mobile|iphone|ipod|android|blackberry|iemobile/i.test(ua)) {
    device = "Mobile";
  }

  if (/mac/i.test(ua) && !/iphone|ipad|ipod/i.test(ua)) os = "macOS";
  else if (/win/i.test(ua)) os = "Windows";
  else if (/android/i.test(ua)) os = "Android";
  else if (/iphone|ipad|ipod/i.test(ua)) os = "iOS";
  else if (/linux/i.test(ua)) os = "Linux";

  if (/chrome|crios/i.test(ua) && !/edge|edg/i.test(ua) && !/opr/i.test(ua)) browser = "Chrome";
  else if (/safari/i.test(ua) && !/chrome|crios/i.test(ua)) browser = "Safari";
  else if (/firefox|fxios/i.test(ua)) browser = "Firefox";
  else if (/edge|edg/i.test(ua)) browser = "Edge";
  else if (/opr/i.test(ua)) browser = "Opera";

  return { device, os, browser };
};

// One lookup per session, cached. Never blocks a page render.
const getGeoLocation = async () => {
  try {
    const cached = sessionStorage.getItem("visitor_geo");
    if (cached) return JSON.parse(cached);

    const res = await fetch("https://ipapi.co/json/");
    if (!res.ok) throw new Error("Geo fetch failed");
    const data = await res.json();
    const geo = {
      country: data.country_name || "Unknown",
      city: data.city || "Unknown",
    };
    sessionStorage.setItem("visitor_geo", JSON.stringify(geo));
    return geo;
  } catch (err) {
    return { country: "Unknown", city: "Unknown" };
  }
};

/** Referring hostname, or "Direct". Self-referrals are not acquisition. */
const referrerHost = () => {
  if (!document.referrer) return "Direct";
  try {
    const h = new URL(document.referrer).hostname;
    if (!h || h === location.hostname) return "Direct";
    return h;
  } catch {
    return "Direct";
  }
};

const post = async (url: string, key: string, table: string, row: unknown) => {
  try {
    const res = await fetch(`${url}/rest/v1/${table}`, {
      method: "POST",
      headers: {
        apikey: key,
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        Prefer: "return=minimal",
      },
      body: JSON.stringify(row),
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
  } catch (err) {
    console.warn(`analytics: ${table} write failed`, err);
  }
};

// A ClientRouter swap re-fires page-load for the same URL in some flows; without
// this, a single visit could log twice.
let lastPath = "";

export const logPageView = async (supabaseUrl: string, supabaseKey: string) => {
  if (!supabaseUrl || !supabaseKey) return;
  const path = location.pathname;
  if (path === lastPath) return;
  lastPath = path;

  const { device, os, browser } = getDeviceInfo();
  const { country, city } = await getGeoLocation();

  await post(supabaseUrl, supabaseKey, "page_views", {
    visitor_id: visitorId(),
    session_id: sessionId(),
    path,
    referrer: referrerHost(),
    country,
    city,
    device,
    os,
    browser,
    screen: `${window.screen?.width ?? 0}x${window.screen?.height ?? 0}`,
    language: (navigator.language || "").slice(0, 20),
    is_internal: isInternal(),
  });
};

export const logChartEvent = async (
  supabaseUrl: string,
  supabaseKey: string,
  slug: string,
  metricType: "views" | "downloads"
) => {
  if (!supabaseUrl || !supabaseKey) return;

  const { device, os, browser } = getDeviceInfo();
  const { country, city } = await getGeoLocation();

  await post(supabaseUrl, supabaseKey, "chart_events", {
    chart_slug: slug,
    metric_type: metricType,
    visitor_id: visitorId(),
    session_id: sessionId(),
    country,
    city,
    device,
    os,
    browser,
    referrer: referrerHost(),
    is_internal: isInternal(),
  });
};
