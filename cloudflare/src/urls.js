// urls.js — did the AI cite your website?
//
// Your URLs are compared with (a) the sources the AI says it used and
// (b) the answer text. "example.com" matches any page on example.com or its
// subdomains; "example.com/blog" matches only pages under /blog.

const DOMAIN_RE = /^(?:[a-z0-9-]+\.)+[a-z]{2,}$/i;
// Hosts whose links are redirects; their title holds the real site's domain.
const REDIRECT_HOSTS = ["vertexaisearch.cloud.google.com"];

const stripWww = (h) => h.toLowerCase().replace(/^www\./, "");

export function parseTarget(input) {
  const raw = String(input || "").trim();
  if (!raw) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    if (!DOMAIN_RE.test(u.hostname)) return null;
    const path = u.pathname.replace(/\/+$/, "").toLowerCase();
    return { input: raw, host: stripWww(u.hostname), path, label: stripWww(u.hostname) + path };
  } catch {
    return null;
  }
}

export function sourceDomain(source) {
  let host = "";
  let path = "";
  try {
    const u = new URL(source.url);
    host = stripWww(u.hostname);
    path = u.pathname.toLowerCase();
  } catch { /* not a URL */ }
  if ((!host || REDIRECT_HOSTS.includes(host)) && DOMAIN_RE.test((source.title || "").trim())) {
    return { domain: stripWww(source.title.trim()), path: "", redirect: true };
  }
  return { domain: host, path, redirect: false };
}

function matches(target, domain, path, isRedirect) {
  if (!domain || !(domain === target.host || domain.endsWith(`.${target.host}`))) return false;
  // Redirect links only tell us the domain, so a path-specific target can't be confirmed.
  if (target.path) return !isRedirect && (path === target.path || path.startsWith(`${target.path}/`));
  return true;
}

// Returns the per-answer website fields used by the report and CSVs.
export function analyzeUrls(text, sources, urlInputs) {
  const targets = (urlInputs || []).map(parseTarget).filter(Boolean);
  const enriched = (sources || []).map((s) => {
    const d = sourceDomain(s);
    return { url: s.url, title: s.title || "", domain: d.domain, _path: d.path, _redirect: d.redirect };
  });

  const lower = (text || "").toLowerCase();
  const hits = [];
  for (const t of targets) {
    const inSources = enriched.filter((s) => matches(t, s.domain, s._path, s._redirect));
    const inText = lower.includes(t.label);
    if (inSources.length || inText) {
      const where = [];
      if (inSources.length) where.push(`${inSources.length} source${inSources.length > 1 ? "s" : ""}`);
      if (inText) where.push("answer text");
      hits.push(`${t.label} (${where.join(", ")})`);
      for (const s of inSources) s.yours = true;
    }
  }

  return {
    website_cited: targets.length ? hits.length > 0 : "",
    cited_urls: hits.join(", "),
    source_count: enriched.length,
    source_urls: enriched.map((s) => s.url).join(" | "),
    sources: enriched.map(({ url, title, domain, yours }) => ({ url, title, domain, yours: Boolean(yours) })),
  };
}
