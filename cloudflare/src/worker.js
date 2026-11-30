// AI Citation Tracker — Cloudflare Worker.
//
// Serves the dashboard (public/) and two API routes:
//   GET  /api/config  -> which providers have server-side keys, whether a password is needed
//   POST /api/check   -> run ONE (provider, query) pair and return the citation analysis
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
import { PROVIDERS } from "./providers.js";
import { callProvider, proxyLocation, whereAmI } from "./proxy.js";

export { ProviderProxy } from "./proxy.js";

const LIMITS = { query: 1000, term: 200, list: 50, model: 200 };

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

async function handleCheck(request, env) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ ok: false, error: "Request body must be JSON." }, 400);
  }

  const provider = body.provider;
  if (!Object.hasOwn(PROVIDERS, provider)) return json({ ok: false, error: "Unknown provider." }, 400);
  const query = typeof body.query === "string" ? body.query.trim() : "";
  const brand = typeof body.brand === "string" ? body.brand.trim().slice(0, LIMITS.term) : "";
  if (!query || query.length > LIMITS.query) return json({ ok: false, error: `Query must be 1-${LIMITS.query} characters.` }, 400);
  if (!brand) return json({ ok: false, error: "Brand name is required." }, 400);
  const model = (typeof body.model === "string" && body.model.trim()) || PROVIDERS[provider].defaultModel;
  if (model.length > LIMITS.model) return json({ ok: false, error: "Model name too long." }, 400);
  const aliases = cleanList(body.aliases);
  const competitors = cleanList(body.competitors);

  // If APP_PASSWORD is set, every check needs it (so the URL can't be used
  // as an open relay, or spend your server-side keys).
  if (!(await passwordOk(request, env))) return json({ ok: false, error: "Wrong or missing app password." }, 401);

  // Key from the browser wins; otherwise fall back to the Worker secret.
  let apiKey = request.headers.get("X-Provider-Key") || "";
  if (!apiKey) {
    apiKey = serverKeysEnabled(env) ? env[PROVIDERS[provider].secret] || "" : "";
    if (!apiKey) return json({ ok: false, error: `No API key for ${provider}. Enter one in the dashboard.` }, 400);
  }

  const base = { timestamp: body.timestamp || "", provider, query, model };
  try {
    const text = await callProvider(env, provider, query, model, apiKey);
    return json({ ok: true, row: { ...base, ...analyzeResponse(text, brand, aliases, competitors), response_text: text } });
  } catch (e) {
    return json({
      ok: true,
      row: {
        ...base, brand_mentioned: "ERROR", mention_count: "", first_position_pct: "",
        cited_terms: "", competitors_mentioned: "", snippet: String(e.message || e).slice(0, 300),
        response_length_chars: "", response_text: "",
      },
    });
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
    if (url.pathname === "/api/where" && request.method === "GET") return handleWhere(request, env);
    if (url.pathname.startsWith("/api/")) return json({ ok: false, error: "Not found." }, 404);
    return env.ASSETS.fetch(request);
  },
};
