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
  const { text } = await queryProvider("gemini", "q", "gemini-x", "k");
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


// ---- sources, website citations, web search, keyword suggestions ----
import { parseQuestions, buildPrompt } from "../src/suggest.js";

test("sources: each provider's citation format is parsed", async () => {
  stubProviders((url) => {
    if (url.includes("perplexity")) return Response.json({ choices: [{ message: { content: "Try VMware." } }],
      search_results: [{ url: "https://www.vmware.com/products", title: "VMware" }], citations: ["https://nutanix.com/a", "https://www.vmware.com/products"] });
    if (url.includes("anthropic")) return Response.json({ content: [
      { type: "web_search_tool_result", content: [{ type: "web_search_result", url: "https://proxmox.com", title: "Proxmox" }] },
      { type: "text", text: "VMware leads", citations: [{ type: "web_search_result_location", url: "https://vmware.com/x", title: "VM" }] },
      { type: "text", text: " the market." }] });
    if (url.includes("googleapis")) return Response.json({ candidates: [{ content: { parts: [{ text: "Use vSphere." }] },
      groundingMetadata: { groundingChunks: [{ web: { uri: "https://vertexaisearch.cloud.google.com/grounding-api-redirect/z", title: "vmware.com" } }] } }] });
    return Response.json({ choices: [{ message: { content: "VMware", annotations: [{ type: "url_citation", url_citation: { url: "https://blog.vmware.com/p", title: "Blog" } }] } }] });
  });
  const run = (provider) => check({ provider, query: "q", urls: ["vmware.com"] }, { "X-Provider-Key": "k" }).then((r) => r.data.row);
  const px = await run("perplexity");
  assert.equal(px.source_count, 2);
  assert.equal(px.website_cited, true);
  assert.equal(px.cited_urls, "vmware.com (1 source)");
  const cl = await run("anthropic");
  assert.equal(cl.response_text, "VMware leads the market.");
  assert.deepEqual(cl.sources.map((x) => [x.domain, x.yours]), [["proxmox.com", false], ["vmware.com", true]]);
  const ge = await run("gemini");
  assert.equal(ge.sources[0].domain, "vmware.com");
  assert.equal(ge.website_cited, true);
  const oa = await run("openai");
  assert.equal(oa.cited_urls, "vmware.com (1 source)");
});

test("website: cited in the answer text only, and blank when no URLs were given", async () => {
  stubProviders(() => chat("Docs live at vmware.com/docs."));
  const withUrl = await check({ provider: "openai", query: "q", urls: ["https://www.vmware.com/"] }, { "X-Provider-Key": "k" });
  assert.equal(withUrl.data.row.cited_urls, "vmware.com (answer text)");
  const noUrl = await check({ provider: "openai", query: "q" }, { "X-Provider-Key": "k" });
  assert.equal(noUrl.data.row.website_cited, "");
  const bad = await check({ provider: "openai", query: "q", urls: ["not a url"] }, { "X-Provider-Key": "k" });
  assert.equal(bad.status, 400);
});

test("web search: on by default for Gemini and Claude, off when asked, dropped if the account can't use it", async () => {
  stubProviders((url) => url.includes("anthropic")
    ? Response.json({ content: [{ type: "text", text: "ok" }] })
    : Response.json({ candidates: [{ content: { parts: [{ text: "ok" }] } }] }));
  await check({ provider: "gemini", query: "q" }, { "X-Provider-Key": "k" });
  assert.deepEqual(JSON.parse(calls[0].init.body).tools, [{ google_search: {} }]);
  await check({ provider: "anthropic", query: "q" }, { "X-Provider-Key": "k" });
  assert.equal(JSON.parse(calls[1].init.body).tools[0].name, "web_search");
  await check({ provider: "gemini", query: "q", webSearch: false }, { "X-Provider-Key": "k" });
  assert.equal(JSON.parse(calls[2].init.body).tools, undefined);

  let n = 0;
  stubProviders(() => (n++ === 0
    ? new Response('{"error":{"message":"web search is not enabled for this organization"}}', { status: 400, statusText: "Bad Request" })
    : Response.json({ content: [{ type: "text", text: "VMware" }] })));
  const { data } = await check({ provider: "anthropic", query: "q" }, { "X-Provider-Key": "k" });
  assert.equal(data.row.brand_mentioned, true);
  assert.equal(JSON.parse(calls[1].init.body).tools, undefined);
});

test("search models: OpenAI search models get no temperature", async () => {
  stubProviders(() => chat("ok"));
  await check({ provider: "openai", query: "q", model: "gpt-4o-search-preview" }, { "X-Provider-Key": "k" });
  assert.equal(JSON.parse(calls[0].init.body).temperature, undefined);
  await check({ provider: "openai", query: "q", model: "gpt-4o-mini" }, { "X-Provider-Key": "k" });
  assert.equal(JSON.parse(calls[1].init.body).temperature, 0.7);
});

test("check: only the brand name is required", async () => {
  stubProviders(() => chat("Acme is great."));
  const r = await worker.fetch(new Request("https://x/api/check", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Provider-Key": "k" },
    body: JSON.stringify({ provider: "openai", query: "q", brand: "Acme" }) }), { ASSETS });
  const d = await r.json();
  assert.equal(d.row.brand_mentioned, true);
  assert.equal(d.row.competitors_mentioned, "");
});

test("suggest: reads the website, asks the AI, returns clean brand-free questions", async () => {
  stubProviders((url) => url.startsWith("https://acme.test")
    ? new Response('<html><head><title>Acme &amp; Co | Project tools</title><meta name="description" content="Kanban boards for small teams"></head></html>',
        { headers: { "content-type": "text/html; charset=utf-8" } })
    : chat("Here are some questions:\n1. What is the best kanban tool for small teams?\n2. **Trello alternatives for startups?**\n- How do I run sprints in a 5-person team?\n3. Is Acme good?\n4. What is the best kanban tool for small teams?"));
  const r = await worker.fetch(new Request("https://x/api/suggest", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Provider-Key": "k" },
    body: JSON.stringify({ provider: "openai", brand: "Acme", urls: ["https://acme.test"] }) }), { ASSETS });
  const d = await r.json();
  assert.deepEqual(d.queries, ["What is the best kanban tool for small teams?", "Trello alternatives for startups?", "How do I run sprints in a 5-person team?"]);
  const prompt = JSON.parse(calls[1].init.body).messages[0].content;
  assert.match(prompt, /Website title: Acme & Co \| Project tools/);
  assert.match(prompt, /Kanban boards for small teams/);
  assert.equal(JSON.parse(calls[1].init.body).tools, undefined);
});

test("suggest: works without a website, and fails cleanly on unusable output", async () => {
  assert.doesNotMatch(buildPrompt("Acme", [], null), /Website/);
  assert.deepEqual(parseQuestions("Sure!\nQuestions:", "Acme"), []);
  stubProviders(() => chat("I can't help with that."));
  const r = await worker.fetch(new Request("https://x/api/suggest", { method: "POST",
    headers: { "Content-Type": "application/json", "X-Provider-Key": "k" },
    body: JSON.stringify({ provider: "openai", brand: "Acme" }) }), { ASSETS });
  assert.equal(r.status, 502);
});

test("suggest: drops questions naming the brand, an alias or the website's name", async () => {
  const { siteName } = await import("../src/suggest.js");
  assert.equal(siteName("https://shop.acme.com/x"), "acme");
  assert.equal(siteName("acme.co.uk"), "acme");
  const qs = parseQuestions("Is Acme good?\nAcmeHQ vs others?\nBest tool like AA Pro?\nWhat do acme.com users say?\nBest analytics for stores?\nWhich platform beats Acmecorp?",
    "Acme Analytics", { aliases: ["AA Pro"], urls: ["https://www.acme.com"] });
  assert.deepEqual(qs, ["AcmeHQ vs others?", "Best analytics for stores?", "Which platform beats Acmecorp?"]);
});
