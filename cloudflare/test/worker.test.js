// Run with: npm test   (no real API calls; provider responses are stubbed)
import { test, beforeEach } from "node:test";
import assert from "node:assert/strict";
import worker from "../src/worker.js";
import { analyzeResponse } from "../src/detector.js";

const BRAND = { brand: "VMware", aliases: ["VMware by Broadcom", "vSphere"], competitors: ["Nutanix", "Proxmox"] };
const ASSETS = { fetch: () => new Response("asset") };
const realFetch = globalThis.fetch;
let calls;

function stubProviders(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), init });
    return handler(String(url), init);
  };
}
beforeEach(() => { globalThis.fetch = realFetch; });

const chat = (text) => Response.json({ choices: [{ message: { content: text } }] });
const check = (body, headers = {}, env = {}) =>
  worker.fetch(new Request("https://x/api/check", {
    method: "POST", headers: { "Content-Type": "application/json", ...headers },
    body: JSON.stringify({ ...BRAND, ...body }),
  }), { ASSETS, ...env }).then(async (r) => ({ status: r.status, data: await r.json() }));

test("detector: counts mentions, credits longest overlapping term, finds competitors", () => {
  const r = analyzeResponse("VMware by Broadcom and vSphere beat Nutanix. VMware wins. vsphere!", "VMware", ["VMware by Broadcom", "vSphere"], ["Nutanix", "Proxmox"]);
  assert.equal(r.brand_mentioned, true);
  assert.equal(r.mention_count, 4);
  assert.equal(r.first_position_pct, 0);
  assert.equal(r.cited_terms, "vSphere (2), VMware by Broadcom (1), VMware (1)");
  assert.equal(r.competitors_mentioned, "Nutanix");
});

test("detector: brand absent", () => {
  const r = analyzeResponse("No brand names here.", "VMware", ["vSphere"], []);
  assert.deepEqual([r.brand_mentioned, r.mention_count, r.first_position_pct, r.cited_terms], [false, 0, null, ""]);
});

test("check: calls OpenAI with the browser key and returns the analysis", async () => {
  stubProviders(() => chat("Large enterprises standardize on VMware's vSphere; Nutanix is gaining."));
  const { status, data } = await check({ provider: "openai", query: "best hypervisor", model: "gpt-x" }, { "X-Provider-Key": "sk-test" });
  assert.equal(status, 200);
  assert.equal(calls[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(calls[0].init.headers.Authorization, "Bearer sk-test");
  assert.equal(JSON.parse(calls[0].init.body).model, "gpt-x");
  assert.equal(data.row.brand_mentioned, true);
  assert.equal(data.row.cited_terms, "VMware (1), vSphere (1)");
  assert.equal(data.row.competitors_mentioned, "Nutanix");
});

test("check: Anthropic and Gemini request/response shapes", async () => {
  stubProviders((url) => url.includes("anthropic")
    ? Response.json({ content: [{ type: "text", text: "VMware is common." }] })
    : Response.json({ candidates: [{ content: { parts: [{ text: "Try Proxmox." }] } }] }));
  const a = await check({ provider: "anthropic", query: "q" }, { "X-Provider-Key": "k" });
  assert.equal(calls[0].init.headers["x-api-key"], "k");
  assert.equal(a.data.row.brand_mentioned, true);
  const g = await check({ provider: "gemini", query: "q", model: "gemini-x" }, { "X-Provider-Key": "gk" });
  assert.match(calls[1].url, /models\/gemini-x:generateContent$/);
  assert.equal(calls[1].init.headers["x-goog-api-key"], "gk");
  assert.equal(g.data.row.brand_mentioned, false);
  assert.equal(g.data.row.competitors_mentioned, "Proxmox");
});

test("check: provider failure becomes an ERROR row, not a crash", async () => {
  stubProviders(() => new Response("bad key", { status: 401, statusText: "Unauthorized" }));
  const { status, data } = await check({ provider: "groq", query: "q" }, { "X-Provider-Key": "k" });
  assert.equal(status, 200);
  assert.equal(data.row.brand_mentioned, "ERROR");
  assert.match(data.row.snippet, /401/);
});

test("check: retries on 429 then succeeds", async () => {
  let n = 0;
  stubProviders(() => (n++ === 0 ? new Response("slow down", { status: 429 }) : chat("VMware")));
  const { data } = await check({ provider: "openai", query: "q" }, { "X-Provider-Key": "k" });
  assert.equal(calls.length, 2);
  assert.equal(data.row.brand_mentioned, true);
});

test("check: no key and no server secrets -> 400", async () => {
  const { status, data } = await check({ provider: "openai", query: "q" });
  assert.equal(status, 400);
  assert.match(data.error, /No API key/);
});

test("check: server secrets are ignored unless APP_PASSWORD is set", async () => {
  const { status } = await check({ provider: "openai", query: "q" }, {}, { OPENAI_API_KEY: "server" });
  assert.equal(status, 400);
});

test("check: with APP_PASSWORD, password is required and server key is used", async () => {
  const env = { APP_PASSWORD: "hunter2", OPENAI_API_KEY: "server-key" };
  assert.equal((await check({ provider: "openai", query: "q" }, {}, env)).status, 401);
  assert.equal((await check({ provider: "openai", query: "q" }, { "X-App-Password": "nope", "X-Provider-Key": "k" }, env)).status, 401);
  stubProviders(() => chat("VMware"));
  const ok = await check({ provider: "openai", query: "q" }, { "X-App-Password": "hunter2" }, env);
  assert.equal(ok.status, 200);
  assert.equal(calls[0].init.headers.Authorization, "Bearer server-key");
});

test("check: input validation", async () => {
  assert.equal((await check({ provider: "nope", query: "q" }, { "X-Provider-Key": "k" })).status, 400);
  assert.equal((await check({ provider: "openai", query: "" }, { "X-Provider-Key": "k" })).status, 400);
  assert.equal((await check({ provider: "openai", query: "x".repeat(1001) }, { "X-Provider-Key": "k" })).status, 400);
  assert.equal((await check({ provider: "openai", query: "q", brand: "" }, { "X-Provider-Key": "k" })).status, 400);
});

test("config: reports server keys only when password-protected", async () => {
  const get = (env) => worker.fetch(new Request("https://x/api/config"), { ASSETS, ...env }).then((r) => r.json());
  assert.equal((await get({ GEMINI_API_KEY: "g" })).serverKeys.gemini, false);
  const c = await get({ GEMINI_API_KEY: "g", APP_PASSWORD: "p" });
  assert.equal(c.serverKeys.gemini, true);
  assert.equal(c.serverKeys.openai, false);
  assert.equal(c.passwordRequired, true);
  assert.ok(!JSON.stringify(c).includes('"g"'), "secrets must never be returned");
});

// ---- region-pinned provider proxy (Durable Object) ----
import { ProviderProxy } from "../src/worker.js";

function fakeProxyNamespace() {
  const ns = { gets: [] };
  ns.idFromName = (name) => ({ name });
  ns.get = (id, opts) => {
    ns.gets.push({ name: id.name, opts });
    const obj = new ProviderProxy({}, {});
    return { fetch: (url, init) => obj.fetch(new Request(url, init)) };
  };
  return ns;
}

test("proxy: provider calls go through the Durable Object with the region hint", async () => {
  stubProviders(() => chat("VMware leads."));
  const ns = fakeProxyNamespace();
  const { data } = await check({ provider: "openai", query: "q" }, { "X-Provider-Key": "k" },
    { PROVIDER_PROXY: ns, PROVIDER_REGION: "enam" });
  assert.equal(data.row.brand_mentioned, true);
  assert.deepEqual(ns.gets, [{ name: "enam:openai", opts: { locationHint: "enam" } }]);
  assert.equal(calls[0].init.headers.Authorization, "Bearer k");
});

test("proxy: defaults to wnam, ignores bad regions, and 'off' calls directly", async () => {
  stubProviders(() => chat("VMware"));
  const ns = fakeProxyNamespace();
  await check({ provider: "gemini", query: "q" }, { "X-Provider-Key": "k" }, { PROVIDER_PROXY: ns, PROVIDER_REGION: "mars" });
  assert.deepEqual(ns.gets[0].opts, { locationHint: "wnam" });
  const ns2 = fakeProxyNamespace();
  await check({ provider: "gemini", query: "q" }, { "X-Provider-Key": "k" }, { PROVIDER_PROXY: ns2, PROVIDER_REGION: "off" });
  assert.equal(ns2.gets.length, 0);
});

test("proxy: provider errors inside the Durable Object still become ERROR rows", async () => {
  stubProviders(() => new Response('{"error":{"message":"User location is not supported for the API use."}}', { status: 400, statusText: "Bad Request" }));
  const { data } = await check({ provider: "gemini", query: "q" }, { "X-Provider-Key": "k" }, { PROVIDER_PROXY: fakeProxyNamespace() });
  assert.equal(data.row.brand_mentioned, "ERROR");
  assert.match(data.row.snippet, /User location is not supported/);
});

test("where: reports locations and respects the password", async () => {
  stubProviders(() => new Response("fl=1\ncolo=SJC\nloc=US\n"));
  const env = { ASSETS, PROVIDER_PROXY: fakeProxyNamespace(), APP_PASSWORD: "pw" };
  const get = (q = "", h = {}) => worker.fetch(new Request("https://x/api/where" + q, { headers: h }), env);
  assert.equal((await get()).status, 401);
  const d = await (await get("?password=pw")).json();
  assert.equal(d.ai_calls.region, "wnam");
  assert.equal(d.ai_calls.colo, "SJC");
  assert.equal(d.ai_calls.country, "US");
  // the URL password is only accepted on /api/where, not on checks
  const r = await worker.fetch(new Request("https://x/api/check?password=pw", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Provider-Key": "k" }, body: JSON.stringify({ ...BRAND, provider: "openai", query: "q" }) }), env);
  assert.equal(r.status, 401);
});

// ---- slow-model handling ----
import { queryProvider } from "../src/providers.js";

test("gemini: asks for low thinking, and retries without it if the model rejects the setting", async () => {
  let n = 0;
  stubProviders(() => (n++ === 0
    ? new Response('{"error":{"message":"Unknown field thinking_level"}}', { status: 400, statusText: "Bad Request" })
    : Response.json({ candidates: [{ content: { parts: [{ text: "VMware" }] } }] })));
  const text = await queryProvider("gemini", "q", "gemini-x", "k");
  assert.equal(text, "VMware");
  assert.deepEqual(JSON.parse(calls[0].init.body).generationConfig, { thinkingConfig: { thinkingLevel: "low" } });
  assert.equal(JSON.parse(calls[1].init.body).generationConfig, undefined);
});

test("gemini: other 400s are not retried", async () => {
  stubProviders(() => new Response('{"error":{"message":"API key not valid"}}', { status: 400, statusText: "Bad Request" }));
  await assert.rejects(queryProvider("gemini", "q", "m", "k"), /API key not valid/);
  assert.equal(calls.length, 1);
});

test("timeout: a provider that never answers gives a clear message", async () => {
  stubProviders((url, init) => new Promise((_, reject) =>
    init.signal.addEventListener("abort", () => reject(init.signal.reason))));
  const keepAlive = setTimeout(() => {}, 5000); // Node's AbortSignal.timeout timer doesn't hold the process open
  try {
    await assert.rejects(queryProvider("gemini", "q", "gemini-x", "k", { timeoutMs: 50 }),
      /No answer from gemini \(gemini-x\) within 0s/);
  } finally {
    clearTimeout(keepAlive);
  }
});
