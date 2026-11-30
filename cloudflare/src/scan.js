// scan.js — finds the pages of a website, so questions can be generated
// from them ("Scan my website"). Looks for sitemaps (robots.txt, then the
// usual locations), follows sitemap indexes one level, and falls back to the
// links on the homepage when there's no sitemap.

const UA = "Mozilla/5.0 (compatible; AI-Citation-Tracker/1.0)";
const MAX_FILE_BYTES = 2_000_000;   // per sitemap / page read
const MAX_CHILD_SITEMAPS = 6;
const MAX_URLS = 5000;
export const MAX_CANDIDATES = 100;

const NON_HTML = /\.(?:jpe?g|png|gif|webp|svg|ico|pdf|zip|gz|mp4|mp3|webm|css|js|json|xml|txt|csv|docx?|xlsx?|pptx?)$/i;
// Listing / archive pages: kept, but ranked after real content pages.
const LOW_VALUE = /\/(?:tag|tags|category|categories|author|authors|page|feed|search|wp-json|cart|checkout|account|login|signin|signup|register)(?:\/|$)|[?#]/i;

const stripWww = (h) => h.toLowerCase().replace(/^www\./, "");

export function normalizeSiteUrl(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!["http:", "https:"].includes(u.protocol) || !/\./.test(u.hostname)) return null;
    return u;
  } catch {
    return null;
  }
}

// Reads up to maxBytes of a response body as text (handles .gz sitemaps).
async function readText(resp, { gzip = false, maxBytes = MAX_FILE_BYTES } = {}) {
  let stream = resp.body;
  if (!stream) return "";
  if (gzip) stream = stream.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const dec = new TextDecoder();
  let text = "";
  while (text.length < maxBytes) {
    const { done, value } = await reader.read();
    if (done) break;
    text += dec.decode(value, { stream: true });
  }
  reader.cancel().catch(() => {});
  return text;
}

export async function fetchText(url, { accept = "*/*", timeoutMs = 10000, maxBytes } = {}) {
  try {
    const resp = await fetch(url, {
      headers: { "User-Agent": UA, Accept: accept },
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!resp.ok) return null;
    const type = resp.headers.get("content-type") || "";
    const gzip = /\.gz$/i.test(new URL(url).pathname) && !/xml|text/.test(type);
    return { text: await readText(resp, { gzip, maxBytes }), type, finalUrl: resp.url || String(url) };
  } catch {
    return null;
  }
}

const decodeXml = (s) => s.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&amp;/g, "&").trim();

export function parseSitemap(xml) {
  const locs = (tag) => [...xml.matchAll(new RegExp(`<${tag}[^>]*>[\\s\\S]*?<loc>([\\s\\S]*?)<\\/loc>`, "gi"))].map((m) => decodeXml(m[1]));
  if (/<sitemapindex[\s>]/i.test(xml)) return { index: true, urls: locs("sitemap") };
  return { index: false, urls: locs("url") };
}

export function rankPages(urls, siteHost) {
  const seen = new Set();
  const pages = [];
  for (const raw of urls) {
    let u;
    try { u = new URL(raw); } catch { continue; }
    if (!["http:", "https:"].includes(u.protocol)) continue;
    if (stripWww(u.hostname) !== siteHost) continue;
    if (NON_HTML.test(u.pathname)) continue;
    u.hash = "";
    const key = stripWww(u.hostname) + u.pathname.replace(/\/+$/, "") + u.search;
    if (seen.has(key)) continue;
    seen.add(key);
    pages.push({ url: u.toString(), path: (u.pathname + u.search) || "/" });
  }
  const depth = (p) => p.path.split("/").filter(Boolean).length;
  return pages.sort((a, b) =>
    (a.path === "/" ? -1 : 0) - (b.path === "/" ? -1 : 0)
    || Number(LOW_VALUE.test(a.path)) - Number(LOW_VALUE.test(b.path))
    || depth(a) - depth(b)
    || a.path.length - b.path.length);
}

export function extractLinks(html, baseUrl) {
  const out = [];
  for (const m of html.matchAll(/<a\s[^>]*href=["']([^"']+)["']/gi)) {
    try { out.push(new URL(m[1], baseUrl).toString()); } catch { /* skip */ }
  }
  return out;
}

// Returns { pages: [{url, path}], found: "sitemap" | "links", sitemaps: [...], total }.
export async function scanSite(input) {
  const site = normalizeSiteUrl(input);
  if (!site) throw new Error("Enter a valid website URL to scan.");
  const origin = site.origin;
  const siteHost = stripWww(site.hostname);

  // 1. Sitemaps listed in robots.txt, then the usual locations.
  const robots = await fetchText(`${origin}/robots.txt`, { accept: "text/plain", maxBytes: 200_000 });
  let candidates = robots ? [...robots.text.matchAll(/^\s*sitemap:\s*(\S+)/gim)].map((m) => m[1]) : [];
  if (!candidates.length) candidates = [`${origin}/sitemap.xml`, `${origin}/sitemap_index.xml`, `${origin}/wp-sitemap.xml`];

  const urls = [];
  const used = [];
  for (const sm of candidates.slice(0, 4)) {
    const res = await fetchText(sm, { accept: "application/xml,text/xml" });
    if (!res || !/<(?:urlset|sitemapindex)[\s>]/i.test(res.text)) continue;
    used.push(sm);
    const parsed = parseSitemap(res.text);
    if (parsed.index) {
      // Prefer child sitemaps that look like pages or posts over images, tags, etc.
      const children = parsed.urls
        .sort((a, b) => Number(/image|video|tag|categor|author/i.test(a)) - Number(/image|video|tag|categor|author/i.test(b)))
        .slice(0, MAX_CHILD_SITEMAPS);
      for (const child of children) {
        const c = await fetchText(child, { accept: "application/xml,text/xml" });
        if (c) { urls.push(...parseSitemap(c.text).urls); used.push(child); }
        if (urls.length >= MAX_URLS) break;
      }
    } else {
      urls.push(...parsed.urls);
    }
    if (urls.length) break;
  }

  let found = "sitemap";
  let ranked = rankPages(urls.slice(0, MAX_URLS), siteHost);
  if (!ranked.length) {
    // 2. No usable sitemap: use the links on the page that was entered.
    found = "links";
    const home = await fetchText(site.toString(), { accept: "text/html", maxBytes: 1_000_000 });
    if (!home) throw new Error(`Couldn't open ${site.toString()}. Check the URL, or that the site allows visitors.`);
    ranked = rankPages([site.toString(), home.finalUrl, ...extractLinks(home.text, home.finalUrl)], siteHost);
  }
  if (!ranked.length) throw new Error("No pages found on this site.");
  return { pages: ranked.slice(0, MAX_CANDIDATES), found, sitemaps: used, total: ranked.length };
}
