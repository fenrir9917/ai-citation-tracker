// AI Citation Tracker — Cloudflare Worker.
//
// Serves the dashboard (public/) and two API routes:
//   GET  /api/config  -> which providers have server-side keys, whether a password is needed
//   POST /api/check   -> run ONE (provider, query) pair and return the citation analysis
//   POST /api/suggest -> suggest keywords/queries: for a brand, per page of a site, or rephrased search queries
//   POST /api/scan    -> list the pages of a website (from its sitemap or homepage links)
//   GET  /api/where   -> which Cloudflare data centers handle the page and the AI calls
//
// AI provider calls go through a Durable Object pinned to PROVIDER_REGION
// (default: western North America), because some providers reject requests
// from some regions. See proxy.js.
//
// The browser loops over providers x queries and calls /api/check for each,
// so progress streams in live and no single request runs long.
//
// API keys: either typed into the dashboard (sent per request in the
// X-Provider-Key header, never stored on the server), or saved as Worker
// secrets (OPENAI_API_KEY, ...). Server-side secrets are only used when
// APP_PASSWORD is also set, and then every check needs that password, so a
// public URL can't spend your credits.

import { analyzeResponse } from "./detector.js";
import { analyzeUrls, parseTarget } from "./urls.js";
import { suggestQueries, suggestForPages, rephraseKeywords, MAX_PAGES_PER_CALL, MAX_KEYWORDS_PER_CALL, LANGUAGES, DEFAULT_LANGUAGE } from "./suggest.js";
import { scanSite } from "./scan.js";
import { PROVIDERS } from "./providers.js";
import { callProvider, proxyLocation, whereAmI } from "./proxy.js";

export { ProviderProxy } from "./proxy.js";

const LIMITS = { query: 1000, term: 200, list: 50, model: 200, urls: 20 };

const json = (data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  });

async function sameSecret(a, b) {
  const enc = new TextEncoder();
  const [ha, hb] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(a)),
    crypto.subtle.digest("SHA-256", enc.encode(b)),
  ]);
  const x = new Uint8Array(ha), y = new Uint8Array(hb);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

function serverKeysEnabled(env) {
  return Boolean(env.APP_PASSWORD);
}

function cleanList(v) {
  if (!Array.isArray(v)) return [];
  return v
    .filter((s) => typeof s === "string")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, LIMITS.list)
    .map((s) => s.slice(0, LIMITS.term));
}

async function passwordOk(request, env, { allowQueryParam = false } = {}) {
  if (!serverKeysEnabled(env)) return true;
  let pw = request.headers.get("X-App-Password") || "";
  if (!pw && allowQueryParam) pw = new URL(request.url).searchParams.get("password") || "";
  return sameSecret(pw, env.APP_PASSWORD);
}

async function handleWhere(request, env) {
  if (!(await passwordOk(request, env, { allowQueryParam: true }))) return json({ ok: false, error: "Wrong or missing app password." }, 401);
  const [worker, aiCalls] = await Promise.all([whereAmI(), proxyLocation(env)]);
  return json({
    ok: true,
    page: { colo: request.cf?.colo || worker.colo, country: worker.country },
    ai_calls: aiCalls || { region: "off (direct from the page's data center)", ...worker },
  });
}

async function handleConfig(env) {
  const enabled = serverKeysEnabled(env);
  const serverKeys = {};
  for (const [name, p] of Object.entries(PROVIDERS)) serverKeys[name] = enabled && Boolean(env[p.secret]);
  const providers = Object.fromEntries(
    Object.entries(PROVIDERS).map(([n, p]) => [n, { label: p.label, defaultModel: p.defaultModel, testingOnly: !!p.testingOnly }])
  );
  return json({ providers, serverKeys, passwordRequired: enabled });
}

async function readJson(request) {
  try {
    return await request.json();
  } catch {
    return null;
  }
}

// Validates the fields shared by /api/check and /api/suggest and works out
// which API key to use. Returns { error: Response } or the parsed values.
async function commonInputs(request, env, body) {
  if (!body) return { error: json({ ok: false, error: "Request body must be JSON." }, 400) };
  const provider = body.provider;
  if (!Object.hasOwn(PROVIDERS, provider)) return { error: json({ ok: false, error: "Unknown provider." }, 400) };
  const brand = typeof body.brand === "string" ? body.brand.trim().slice(0, LIMITS.term) : "";
  if (!brand) return { error: json({ ok: false, error: "Brand name is required." }, 400) };
  const model = (typeof body.model === "string" && body.model.trim()) || PROVIDERS[provider].defaultModel;
  if (model.length > LIMITS.model) return { error: json({ ok: false, error: "Model name too long." }, 400) };
  const urls = cleanList(body.urls).slice(0, LIMITS.urls);
  const badUrl = urls.find((u) => !parseTarget(u));
  if (badUrl) return { error: json({ ok: false, error: `Not a valid website URL: ${badUrl}` }, 400) };

  // If APP_PASSWORD is set, every call needs it (so the URL can't be used
  // as an open relay, or spend your server-side keys).
  if (!(await passwordOk(request, env))) return { error: json({ ok: false, error: "Wrong or missing app password." }, 401) };

  // Key from the browser wins; otherwise fall back to the Worker secret.
  let apiKey = request.headers.get("X-Provider-Key") || "";
  if (!apiKey) {
    apiKey = serverKeysEnabled(env) ? env[PROVIDERS[provider].secret] || "" : "";
    if (!apiKey) return { error: json({ ok: false, error: `No API key for ${provider}. Enter one in the dashboard.` }, 400) };
  }
  return { provider, brand, model, urls, apiKey };
}

async function handleCheck(request, env) {
  const body = await readJson(request);
  const query = typeof body?.query === "string" ? body.query.trim() : "";
  if (body && (!query || query.length > LIMITS.query)) {
    return json({ ok: false, error: `Query must be 1-${LIMITS.query} characters.` }, 400);
  }
  const c = await commonInputs(request, env, body);
  if (c.error) return c.error;
  const { provider, brand, model, urls, apiKey } = c;
  const aliases = cleanList(body.aliases);
  const competitors = cleanList(body.competitors);
  const webSearch = body.webSearch !== false;

  const base = { timestamp: body.timestamp || "", provider, query, model };
  try {
    const { text, sources } = await callProvider(env, provider, query, model, apiKey, { webSearch });
    return json({
      ok: true,
      row: { ...base, ...analyzeResponse(text, brand, aliases, competitors), ...analyzeUrls(text, sources, urls), response_text: text },
    });
  } catch (e) {
    return json({
      ok: true,
      row: {
        ...base, brand_mentioned: "ERROR", mention_count: "", first_position_pct: "",
        cited_terms: "", competitors_mentioned: "", snippet: String(e.message || e).slice(0, 300),
        response_length_chars: "", response_text: "",
        website_cited: "", cited_urls: "", source_count: "", source_urls: "", sources: [],
      },
    });
  }
}

async function handleSuggest(request, env) {
  const body = await readJson(request);
  const c = await commonInputs(request, env, body);
  if (c.error) return c.error;
  const lang = body.language ?? DEFAULT_LANGUAGE;
  if (!Object.hasOwn(LANGUAGES, lang)) {
    return json({ ok: false, error: `Language must be one of: ${Object.keys(LANGUAGES).join(", ")}.` }, 400);
  }
  const ctx = { ...c, aliases: cleanList(body.aliases), lang };
  try {
    if (body.mode === "pages") {
      const pages = cleanList(body.pages).slice(0, MAX_PAGES_PER_CALL);
      if (!pages.length || pages.some((u) => !parseTarget(u))) return json({ ok: false, error: "Send 1-4 valid page URLs." }, 400);
      const perPage = Math.min(Math.max(parseInt(body.perPage, 10) || 2, 1), 3);
      return json({ ok: true, ...(await suggestForPages(env, ctx, pages, perPage)) });
    }
    if (body.mode === "rephrase") {
      const keywords = cleanList(body.keywords).slice(0, MAX_KEYWORDS_PER_CALL);
      if (!keywords.length) return json({ ok: false, error: "No keywords to rephrase." }, 400);
      return json({ ok: true, items: await rephraseKeywords(env, ctx, keywords) });
    }
    return json({ ok: true, queries: await suggestQueries(env, ctx) });
  } catch (e) {
    return json({ ok: false, error: String(e.message || e).slice(0, 300) }, 502);
  }
}

async function handleScan(request, env) {
  if (!(await passwordOk(request, env))) return json({ ok: false, error: "Wrong or missing app password." }, 401);
  const body = await readJson(request);
  if (!body || typeof body.url !== "string") return json({ ok: false, error: "Send the website URL to scan." }, 400);
  try {
    return json({ ok: true, ...(await scanSite(body.url)) });
  } catch (e) {
    return json({ ok: false, error: String(e.message || e).slice(0, 300) }, 422);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/api/config" && request.method === "GET") return handleConfig(env);
    if (url.pathname === "/api/check") {
      if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
      return handleCheck(request, env);
    }
    if (url.pathname === "/api/suggest") {
      if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
      return handleSuggest(request, env);
    }
    if (url.pathname === "/api/scan") {
      if (request.method !== "POST") return json({ ok: false, error: "Use POST." }, 405);
      return handleScan(request, env);
    }
    if (url.pathname === "/api/where" && request.method === "GET") return handleWhere(request, env);
    if (url.pathname.startsWith("/api/")) return json({ ok: false, error: "Not found." }, 404);
    return env.ASSETS.fetch(request);
  },
};
