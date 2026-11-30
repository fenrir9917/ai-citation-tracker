// proxy.js — makes the AI provider calls from a fixed region.
//
// Workers run in the Cloudflare data center nearest the visitor. Some AI
// APIs refuse requests from certain regions (Gemini answers "User location
// is not supported"). A Durable Object created with a location hint lives
// in that region, so provider calls made from it come from there instead.

import { queryProvider } from "./providers.js";

// Durable Object location hints: https://developers.cloudflare.com/durable-objects/reference/data-location/
export const REGIONS = ["wnam", "enam", "sam", "weur", "eeur", "apac", "oc", "afr", "me"];
export const DEFAULT_REGION = "wnam";

export class ProviderProxy {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname === "/where") return Response.json(await whereAmI());
    const { provider, prompt, model, apiKey, webSearch } = await request.json();
    try {
      const { text, sources } = await queryProvider(provider, prompt, model, apiKey, { webSearch });
      return Response.json({ ok: true, text, sources });
    } catch (e) {
      return Response.json({ ok: false, error: String(e.message || e) });
    }
  }
}

// Which Cloudflare data center (and country) this code is running in.
export async function whereAmI() {
  try {
    const text = await (await fetch("https://www.cloudflare.com/cdn-cgi/trace")).text();
    const get = (k) => (text.match(new RegExp(`^${k}=(.*)$`, "m")) || [])[1] || "unknown";
    return { colo: get("colo"), country: get("loc") };
  } catch {
    return { colo: "unknown", country: "unknown" };
  }
}

export function regionFor(env) {
  return REGIONS.includes(env.PROVIDER_REGION) ? env.PROVIDER_REGION : DEFAULT_REGION;
}

function stubFor(env, key) {
  const region = regionFor(env);
  // The name includes the region so changing PROVIDER_REGION creates new objects there.
  return env.PROVIDER_PROXY.get(env.PROVIDER_PROXY.idFromName(`${region}:${key}`), { locationHint: region });
}

// Calls a provider through the pinned-region proxy when it's configured,
// otherwise directly from this Worker. Returns { text, sources }.
export async function callProvider(env, provider, prompt, model, apiKey, { webSearch = false } = {}) {
  if (!env.PROVIDER_PROXY || env.PROVIDER_REGION === "off") {
    return queryProvider(provider, prompt, model, apiKey, { webSearch });
  }
  const resp = await stubFor(env, provider).fetch("https://proxy/call", {
    method: "POST",
    body: JSON.stringify({ provider, prompt, model, apiKey, webSearch }),
  });
  const data = await resp.json();
  if (!data.ok) throw new Error(data.error);
  return { text: data.text, sources: data.sources || [] };
}

export async function proxyLocation(env) {
  if (!env.PROVIDER_PROXY || env.PROVIDER_REGION === "off") return null;
  const resp = await stubFor(env, "diagnostics").fetch("https://proxy/where");
  return { region: regionFor(env), ...(await resp.json()) };
}
