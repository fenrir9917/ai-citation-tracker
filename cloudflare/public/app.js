// AI Citation Tracker — dashboard front end.
// Calls /api/check once per (provider, query), then builds the report in the
// browser. Run history for the Trend tab is kept in this browser.

import { initKeywordSources, autoFill, getOrigin, originText, pagePath, getLanguage } from "./keyword-sources.js";

const FIELDS = ["brand", "urls", "aliases", "competitors", "queries"];
const STORE = { form: "act-form-v2", keys: "act-keys", history: "act-history" };
const RAW_COLS = ["timestamp", "provider", "query", "brand_mentioned", "mention_count", "first_position_pct",
  "cited_terms", "competitors_mentioned", "website_cited", "cited_urls", "source_count", "source_urls",
  "snippet", "response_length_chars"];
// Used only if keyword suggestion fails. They name the brand, so citation
// rates from them will be higher than for unbranded questions.
const FALLBACK_QUERIES = (b, lang) => (lang === "id"
  ? [`Apa itu ${b}?`, `Apakah ${b} bagus? Kelebihan dan kekurangannya`, `Apa alternatif terbaik untuk ${b}?`,
    `Ulasan ${b}`, `Berapa harga dan paket ${b}?`]
  : [`What is ${b}?`, `Is ${b} any good? Pros and cons`, `What are the best alternatives to ${b}?`,
    `${b} reviews`, `${b} pricing and plans`]);

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (n) => Math.round(n * 10) / 10;
const pct = (a, b) => (b ? round1((a / b) * 100) : 0);

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function save(key, value) {
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

// Same normalisation as src/urls.js parseTarget(), for labels in the report.
function urlLabel(raw) {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(raw) ? raw : `https://${raw}`);
    return u.hostname.toLowerCase().replace(/^www\./, "") + u.pathname.replace(/\/+$/, "").toLowerCase();
  } catch { return null; }
}

let cfg = null;          // from /api/config
let state = { rows: [], brand: "", queries: [], providers: [], urlLabels: [], competitors: [] };

// ---------------------------------------------------------------- setup
async function init() {
  try {
    cfg = await (await fetch("/api/config")).json();
  } catch {
    showError("Couldn't reach the server. Reload the page to try again.");
    return;
  }
  const form = load(STORE.form, {});
  const keys = load(STORE.keys, null);
  $("remember-keys").checked = Boolean(keys);
  $("password-row").hidden = !cfg.passwordRequired;

  $("keys-grid").innerHTML = Object.entries(cfg.providers).map(([name, p]) => `
    <div class="field">
      <label for="key-${name}">${esc(p.label)} ${cfg.serverKeys[name] ? '<span class="tag ok">saved on server</span>' : ""}</label>
      <input id="key-${name}" type="password" autocomplete="off" placeholder="${cfg.serverKeys[name] ? "Using server key" : "API key"}">
    </div>`).join("");

  $("providers-grid").innerHTML = Object.entries(cfg.providers).map(([name, p]) => `
    <div class="provider">
      <label class="check"><input type="checkbox" id="en-${name}"> ${esc(p.label)}
        ${p.testingOnly ? '<span class="tag">testing only</span>' : ""}</label>
      <input id="model-${name}" aria-label="${esc(p.label)} model" value="${esc(p.defaultModel)}">
    </div>`).join("");

  // Carry over settings saved by the previous version of this page.
  const old = load("act-form", null);
  const saved = Object.keys(form).length ? form : old || {};

  for (const name of Object.keys(cfg.providers)) {
    if (keys?.[name]) $(`key-${name}`).value = keys[name];
    if (saved.models?.[name]) $(`model-${name}`).value = saved.models[name];
    $(`en-${name}`).checked = saved.enabled ? Boolean(saved.enabled[name]) : cfg.serverKeys[name] || Boolean(keys?.[name]);
    $(`key-${name}`).addEventListener("input", () => {
      if ($(`key-${name}`).value) $(`en-${name}`).checked = true;
    });
  }
  for (const f of FIELDS) $(f).value = saved[f] ?? "";
  if (saved.delay !== undefined) $("delay").value = saved.delay;
  if (saved.webSearch === false) $("web-search").checked = false;
  $("delay-out").textContent = $("delay").value;
  $("delay").addEventListener("input", () => ($("delay-out").textContent = $("delay").value));
  $("run").addEventListener("click", run);
  $("suggest").addEventListener("click", () => suggest({ manual: true }));
  initKeywordSources({ readForm, validate, authHeaders, suggestProvider, showError, getCfg: () => cfg });
  $("queries").addEventListener("input", updateEstimate);
  $("providers-grid").addEventListener("change", updateEstimate);
  $("keys-grid").addEventListener("input", updateEstimate); // typing a key ticks its provider
  updateEstimate();
}

// Shows how many AI calls a run will make, since scanned sites can produce many questions.
function updateEstimate() {
  const q = lines($("queries").value).length;
  const p = Object.keys(cfg.providers).filter((n) => $(`en-${n}`).checked).length;
  $("estimate").textContent = !p ? "" : q
    ? `${q} question${q > 1 ? "s" : ""} × ${p} AI${p > 1 ? "s" : ""} = ${q * p} AI calls`
    : "Questions are filled in when you run";
}

function readForm() {
  const names = Object.keys(cfg.providers);
  return {
    ...Object.fromEntries(FIELDS.map((f) => [f, $(f).value])),
    brand: $("brand").value.trim(),
    delay: Number($("delay").value),
    webSearch: $("web-search").checked,
    enabled: Object.fromEntries(names.map((n) => [n, $(`en-${n}`).checked])),
    models: Object.fromEntries(names.map((n) => [n, $(`model-${n}`).value.trim()])),
    keys: Object.fromEntries(names.map((n) => [n, $(`key-${n}`).value.trim()])),
  };
}

function persist(f) {
  const { keys, ...formToSave } = f;
  save(STORE.form, formToSave);
  save(STORE.keys, $("remember-keys").checked ? keys : null);
}

function showError(msg) {
  $("run-error").textContent = msg;
  $("run-error").hidden = !msg;
}

function authHeaders(f, provider) {
  const h = { "Content-Type": "application/json" };
  if (f.keys[provider]) h["X-Provider-Key"] = f.keys[provider];
  if (cfg.passwordRequired) h["X-App-Password"] = $("app-password").value;
  return h;
}

// Common checks for Run and Suggest. Returns an error message or "".
function validate(f, { needProviders = true } = {}) {
  if (!f.brand) return "Enter your brand name. It's the only required field.";
  const bad = lines(f.urls).filter((u) => !urlLabel(u) || !/\./.test(urlLabel(u)));
  if (bad.length) return `This doesn't look like a website URL: ${bad[0]}`;
  const providers = Object.keys(f.enabled).filter((n) => f.enabled[n]);
  if (needProviders && !providers.length) return "Turn on at least one AI provider below.";
  const missing = providers.filter((n) => !f.keys[n] && !cfg.serverKeys[n]);
  if (missing.length) return `Add an API key for: ${missing.map((n) => cfg.providers[n].label).join(", ")} (or turn it off).`;
  if (cfg.passwordRequired && !$("app-password").value) return "Enter the app password.";
  return "";
}

// ---------------------------------------------------------------- keyword suggestions
// Picks an enabled provider with a key, preferring real AI-search products.
function suggestProvider(f) {
  const ready = Object.keys(f.enabled).filter((n) => f.enabled[n] && (f.keys[n] || cfg.serverKeys[n]));
  return ready.find((n) => !cfg.providers[n].testingOnly) || ready[0];
}

async function suggest({ manual = false } = {}) {
  const f = readForm();
  const err = validate(f);
  if (err) { showError(err); return null; }
  showError("");
  persist(f);
  const provider = suggestProvider(f);
  $("suggest").disabled = true;
  $("suggest-status").textContent = `Asking ${cfg.providers[provider].label} for keyword ideas…`;
  try {
    const resp = await fetch("/api/suggest", {
      method: "POST", headers: authHeaders(f, provider),
      body: JSON.stringify({ provider, model: f.models[provider], brand: f.brand, urls: lines(f.urls), aliases: lines(f.aliases), language: getLanguage() }),
    });
    if (resp.status === 401) throw new Error("Wrong app password.");
    const data = await resp.json();
    if (!data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
    const existing = lines($("queries").value);
    const added = data.queries.filter((q) => !existing.some((e) => e.toLowerCase() === q.toLowerCase()));
    $("queries").value = [...existing, ...added].join("\n");
    $("queries").dispatchEvent(new Event("input"));
    $("suggest-status").textContent = manual
      ? `Added ${added.length} suggestions. Edit or remove any you don't want.`
      : `No keywords given, so ${cfg.providers[provider].label} suggested ${added.length}. Edit them any time.`;
    persist(readForm());
    return data.queries;
  } catch (e) {
    $("suggest-status").textContent = `Couldn't get suggestions: ${e.message}`;
    return null;
  } finally {
    $("suggest").disabled = false;
  }
}

// ---------------------------------------------------------------- run
async function run() {
  let f = readForm();
  const err = validate(f);
  if (err) return showError(err);
  showError("");
  persist(f);

  $("run").disabled = true;
  if (!lines(f.queries).length) {
    const filled = await autoFill();
    if (filled === false) {
      // Scan / Search Console couldn't fill the list; their panels say why.
      $("run").disabled = false;
      if ($("run-error").hidden) showError("No questions to test yet. See the Keywords section above.");
      return;
    }
    if (filled === null) {
      const got = await suggest();
      if (!got) {
        $("queries").value = FALLBACK_QUERIES(f.brand, getLanguage()).join("\n");
        $("suggest-status").textContent = "Couldn't get suggestions, so we're using simple brand questions instead. Edit them any time.";
      }
    }
    $("queries").dispatchEvent(new Event("input"));
    f = readForm();
    persist(f);
  }

  const queries = lines(f.queries);
  const providers = Object.keys(f.enabled).filter((n) => f.enabled[n]);
  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15);
  const payload = {
    brand: f.brand, aliases: lines(f.aliases), competitors: lines(f.competitors), urls: lines(f.urls),
    webSearch: f.webSearch, timestamp,
  };
  state = {
    rows: [], brand: f.brand, queries, providers, timestamp, competitors: payload.competitors,
    urlLabels: [...new Set(payload.urls.map(urlLabel))],
  };

  const total = queries.length * providers.length;
  $("progress").hidden = false;
  $("report").hidden = true;
  updateProgress(0, total, "Starting…");

  let done = 0;
  let authFailed = false;
  // Providers run in parallel; queries within a provider run one at a time (rate limits).
  await Promise.all(providers.map(async (provider) => {
    for (const [i, query] of queries.entries()) {
      if (authFailed) return;
      if (i > 0 && f.delay) await sleep(f.delay * 1000);
      const row = await checkOne(provider, query, f, payload);
      if (row === "AUTH") { authFailed = true; return; }
      state.rows.push(row);
      done++;
      updateProgress(done, total, `${provider} ← "${query.slice(0, 60)}"`);
      renderLiveTable();
    }
  }));

  $("run").disabled = false;
  $("progress").hidden = true;
  if (authFailed) return showError("Wrong app password.");

  // Keep rows in a stable provider-then-query order.
  state.rows.sort((a, b) => providers.indexOf(a.provider) - providers.indexOf(b.provider)
    || queries.indexOf(a.query) - queries.indexOf(b.query));
  recordHistory();
  renderReport();
  $("report").hidden = false;
  $("report").scrollIntoView({ behavior: "smooth" });
}

async function checkOne(provider, query, f, payload) {
  try {
    const resp = await fetch("/api/check", {
      method: "POST", headers: authHeaders(f, provider),
      body: JSON.stringify({ ...payload, provider, query, model: f.models[provider] }),
    });
    if (resp.status === 401) return "AUTH";
    const data = await resp.json();
    if (data.ok) return data.row;
    return errorRow(provider, query, payload.timestamp, data.error || `HTTP ${resp.status}`);
  } catch (e) {
    return errorRow(provider, query, payload.timestamp, `Network error: ${e.message}`);
  }
}

function errorRow(provider, query, timestamp, msg) {
  return { timestamp, provider, query, brand_mentioned: "ERROR", mention_count: "", first_position_pct: "",
    cited_terms: "", competitors_mentioned: "", snippet: msg, response_length_chars: "", response_text: "",
    website_cited: "", cited_urls: "", source_count: "", source_urls: "", sources: [] };
}

function updateProgress(done, total, text) {
  $("progress-fill").style.width = `${(done / total) * 100}%`;
  $("progress-text").textContent = `[${done}/${total}] ${text}`;
}

function renderLiveTable() {
  const hasUrls = state.urlLabels.length > 0;
  $("live-table").innerHTML = table(
    ["Provider", "Query", "Brand mentioned", ...(hasUrls ? ["Website cited"] : []), "Sources"],
    state.rows.slice().reverse().map((r) => [r.provider, r.query, citedCell(r.brand_mentioned),
      ...(hasUrls ? [citedCell(r.brand_mentioned === "ERROR" ? "ERROR" : r.website_cited)] : []), r.source_count])
  );
}

// ---------------------------------------------------------------- analysis
const isErr = (r) => r.brand_mentioned === "ERROR";
const valid = () => state.rows.filter((r) => !isErr(r));
const hasUrls = () => state.urlLabels.length > 0;

function parseCounts(cell, into = {}) {
  for (const part of String(cell || "").split(", ")) {
    if (!part) continue;
    const i = part.lastIndexOf(" (");
    const name = part.slice(0, i), n = parseInt(part.slice(i + 2), 10) || 0;
    into[name] = (into[name] || 0) + n;
  }
  return into;
}
const fmtCounts = (c, limit) => Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, limit)
  .map(([k, v]) => `${k} (${v})`).join(", ");
function countList(cells) {
  const c = {};
  for (const cell of cells) for (const x of String(cell || "").split(", ")) if (x) c[x] = (c[x] || 0) + 1;
  return c;
}
// "acme.com (2 sources, answer text), acme.com/blog (1 source)" -> { "acme.com": "2 sources, answer text", ... }
function parseCitedUrls(cell) {
  const out = {};
  for (const m of String(cell || "").matchAll(/([^,()]+?) \(([^)]*)\)/g)) out[m[1].trim()] = m[2];
  return out;
}

function scorecard() {
  return state.providers.map((provider) => {
    const rows = valid().filter((r) => r.provider === provider);
    if (!rows.length) return null;
    const cited = rows.filter((r) => r.brand_mentioned === true);
    const pos = cited.map((r) => r.first_position_pct).filter((p) => p !== null && p !== "");
    const terms = {};
    cited.forEach((r) => parseCounts(r.cited_terms, terms));
    return {
      provider, queries_tested: rows.length, times_cited: cited.length,
      citation_rate_pct: pct(cited.length, rows.length),
      avg_first_position_pct: pos.length ? round1(pos.reduce((a, b) => a + b, 0) / pos.length) : "",
      website_cited: rows.filter((r) => r.website_cited === true).length,
      website_cited_pct: hasUrls() ? pct(rows.filter((r) => r.website_cited === true).length, rows.length) : "",
      sources_found: rows.reduce((a, r) => a + (Number(r.source_count) || 0), 0),
      brand_terms_cited: fmtCounts(terms),
      top_competitors_seen: fmtCounts(countList(rows.map((r) => r.competitors_mentioned)), 3),
    };
  }).filter(Boolean);
}

function keywords() {
  return state.queries.map((query) => {
    const rows = valid().filter((r) => r.query === query);
    if (!rows.length) return null;
    const cited = rows.filter((r) => r.brand_mentioned === true);
    const terms = {};
    cited.forEach((r) => parseCounts(r.cited_terms, terms));
    return {
      query, providers_tested: rows.length,
      providers_citing: cited.map((r) => r.provider).join(", "),
      providers_not_citing: rows.filter((r) => r.brand_mentioned !== true).map((r) => r.provider).join(", "),
      citation_rate_pct: pct(cited.length, rows.length),
      website_cited_by: rows.filter((r) => r.website_cited === true).map((r) => r.provider).join(", "),
      total_mentions: rows.reduce((a, r) => a + (Number(r.mention_count) || 0), 0),
      brand_terms_cited: fmtCounts(terms),
      competitors_seen: fmtCounts(countList(rows.map((r) => r.competitors_mentioned))),
      byProvider: Object.fromEntries(rows.map((r) => [r.provider, r.brand_mentioned === true])),
      ...originFields(getOrigin(query)),
    };
  }).filter(Boolean);
}

function originFields(o) {
  return {
    origin: o,
    origin_type: o ? (o.type === "page" ? "page" : "search_console") : "",
    origin_page: o?.type === "page" ? o.page : "",
    origin_search_query: o?.type === "gsc" ? o.keyword : "",
    impressions: o?.type === "gsc" ? o.impressions : "",
    clicks: o?.type === "gsc" ? o.clicks : "",
  };
}

// Is this source the exact page? (Gemini's redirect links only show the domain, so they can't match.)
const normPage = (u) => {
  try { const x = new URL(u); return x.hostname.toLowerCase().replace(/^www\./, "") + x.pathname.replace(/\/+$/, "").toLowerCase() + x.search; }
  catch { return null; }
};

function recordHistory() {
  const sc = scorecard();
  if (!sc.length) return;
  const v = valid();
  const hist = load(STORE.history, []);
  hist.push({
    ts: new Date().toISOString(), brand: state.brand,
    overall: pct(v.filter((r) => r.brand_mentioned === true).length, v.length),
    website: hasUrls() ? pct(v.filter((r) => r.website_cited === true).length, v.length) : null,
    providers: Object.fromEntries(sc.map((s) => [s.provider, s.citation_rate_pct])),
  });
  save(STORE.history, hist.slice(-200));
}

// ---------------------------------------------------------------- rendering helpers
function table(headers, rows, opts = {}) {
  const cls = opts.cls || {};
  const head = headers.map((h, i) => `<th class="${cls[i] || ""}">${esc(h)}</th>`).join("");
  const body = rows.map((r) => `<tr>${r.map((c, i) => `<td class="${cls[i] || ""}">${c?.__html ?? esc(c)}</td>`).join("")}</tr>`).join("");
  return `<thead><tr>${head}</tr></thead><tbody>${body}</tbody>`;
}
const wrapTable = (inner) => `<div class="table-wrap"><table>${inner}</table></div>`;
const html = (s) => ({ __html: s });
const citedCell = (v) => html(v === "ERROR" ? '<span class="no">error</span>' : v === "" ? '<span class="muted">—</span>'
  : v ? '<span class="yes">✓ yes</span>' : '<span class="muted">no</span>');
const rateCell = (p) => html(`<div class="rate"><div class="track"><div class="fill" style="width:${p}%"></div></div><span>${p}%</span></div>`);
const metric = (l, val, title = "") => `<div class="metric" title="${esc(title)}"><div class="label">${esc(l)}</div><div class="value">${esc(val)}</div></div>`;
const safeHref = (u) => (/^https?:\/\//i.test(u) ? u : "#");

function sourcesCell(r) {
  if (!r.sources?.length) return "";
  const items = r.sources.map((s) => `<li class="${s.yours ? "src-yours" : ""}"><a href="${esc(safeHref(s.url))}" target="_blank" rel="noopener noreferrer">${esc(s.domain || s.url)}</a>${s.yours ? " ← yours" : ""}${s.title && s.title !== s.domain ? ` <span class="muted">${esc(s.title)}</span>` : ""}</li>`).join("");
  return html(`<details><summary>${r.sources.length}</summary><ul class="src-list">${items}</ul></details>`);
}

function hbars(items, { max, suffix = "" } = {}) {
  if (!items.length) return '<p class="empty">Nothing to show.</p>';
  const m = max ?? Math.max(...items.map((i) => i.value), 1);
  return `<div class="hbars">${items.map((i) => `
    <span>${esc(i.label)}</span>
    <div class="track" role="img" aria-label="${esc(i.label)}: ${i.value}${suffix}"><div class="fill" style="width:${(i.value / m) * 100}%"></div></div>
    <span class="val">${i.value}${suffix}</span>`).join("")}</div>`;
}

function csv(rows, cols) {
  const cell = (v) => {
    const s = v === null || v === undefined ? "" : v === true ? "True" : v === false ? "False" : String(v);
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [cols.join(","), ...rows.map((r) => cols.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}
function download(name, text) {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([text], { type: "text/csv" }));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}
const label = (p) => cfg.providers[p]?.label || p;

// ---------------------------------------------------------------- report
const TABS = [
  ["overview", "Overview"], ["queries", "Query Breakdown"], ["keywords", "Keywords"], ["sources", "Sources"],
  ["competitors", "Competitors"], ["trend", "Trend"], ["raw", "Raw Data"], ["errors", "Errors"],
];

function renderReport() {
  const v = valid();
  const cited = v.filter((r) => r.brand_mentioned === true);
  const pos = cited.map((r) => r.first_position_pct).filter((p) => p !== null && p !== "");
  const errors = state.rows.length - v.length;
  $("report-title").textContent = `📊 AI Visibility Report: ${state.brand}`;
  $("metrics").innerHTML = [
    metric("Brand mentioned", v.length ? `${pct(cited.length, v.length)}%` : "—", "Share of answers that mention your brand name or an alias"),
    hasUrls()
      ? metric("Website cited", v.length ? `${pct(v.filter((r) => r.website_cited === true).length, v.length)}%` : "—", "Share of answers that cite one of your URLs as a source or in the text")
      : metric("Times cited", cited.length),
    metric("Answers checked", v.length),
    metric("Avg. first position", pos.length ? `${round1(pos.reduce((a, b) => a + b, 0) / pos.length)}%` : "—", "How far into the answer the brand first appears (lower = earlier)"),
    metric("Errors", errors),
  ].join("");

  $("tabs").innerHTML = TABS.map(([id, name], i) =>
    `<button role="tab" id="tab-${id}" aria-controls="panel-${id}" aria-selected="${i === 0}">${name}${id === "errors" && errors ? ` (${errors})` : ""}</button>`).join("");
  $("tab-panels").innerHTML = TABS.map(([id], i) =>
    `<div class="panel" role="tabpanel" id="panel-${id}" aria-labelledby="tab-${id}" ${i ? "hidden" : ""}></div>`).join("");
  $("tabs").onclick = (e) => {
    const b = e.target.closest("button[role=tab]");
    if (!b) return;
    for (const [id] of TABS) {
      $(`tab-${id}`).setAttribute("aria-selected", String(`tab-${id}` === b.id));
      $(`panel-${id}`).hidden = `tab-${id}` !== b.id;
    }
  };

  renderOverview(); renderQueries(); renderKeywords(); renderSources(); renderCompetitors(); renderTrend(); renderRaw(); renderErrors();
}

function renderOverview() {
  const sc = scorecard();
  if (!sc.length) return ($("panel-overview").innerHTML = '<p class="empty">No successful answers in this run. See the Errors tab.</p>');
  $("panel-overview").innerHTML = `
    <h3>Brand mentioned, by provider</h3>
    ${hbars(sc.map((s) => ({ label: label(s.provider), value: s.citation_rate_pct })), { max: 100, suffix: "%" })}
    ${hasUrls() ? `<h3>Website cited, by provider</h3>
    ${hbars(sc.map((s) => ({ label: label(s.provider), value: s.website_cited_pct })), { max: 100, suffix: "%" })}` : ""}
    <h3>Scorecard</h3>
    ${wrapTable(table(
      ["Provider", "Answers", "Brand mentioned", "Mention rate", ...(hasUrls() ? ["Website cited", "Website rate"] : []),
        "Sources found", "Avg. first position %", "Brand terms cited", "Top competitors seen"],
      sc.map((s) => [label(s.provider), s.queries_tested, s.times_cited, rateCell(s.citation_rate_pct),
        ...(hasUrls() ? [s.website_cited, rateCell(s.website_cited_pct)] : []),
        s.sources_found, s.avg_first_position_pct, s.brand_terms_cited, s.top_competitors_seen])))}`;
}

function renderQueries() {
  const p = $("panel-queries");
  if (!valid().length) return (p.innerHTML = '<p class="empty">No successful answers.</p>');
  p.innerHTML = `
    <div class="filters">
      <label>Provider <select id="f-provider"><option value="">All</option>${state.providers.map((x) => `<option value="${esc(x)}">${esc(label(x))}</option>`).join("")}</select></label>
      <label>Brand <select id="f-cited"><option value="">All</option><option value="yes">Mentioned only</option><option value="no">Not mentioned only</option></select></label>
      ${hasUrls() ? '<label>Website <select id="f-web"><option value="">All</option><option value="yes">Cited only</option><option value="no">Not cited only</option></select></label>' : ""}
    </div>
    <div id="q-table"></div>`;
  const draw = () => {
    const fp = $("f-provider").value, fc = $("f-cited").value, fw = $("f-web")?.value || "";
    const rows = valid().filter((r) => (!fp || r.provider === fp)
      && (!fc || (fc === "yes") === (r.brand_mentioned === true))
      && (!fw || (fw === "yes") === (r.website_cited === true)));
    $("q-table").innerHTML = wrapTable(table(
      ["Provider", "Query", "Brand mentioned", "Mentions", "First position %", "Brand terms cited",
        ...(hasUrls() ? ["Website cited", "Your URLs cited"] : []), "Sources", "Competitors mentioned", "Answer"],
      rows.map((r) => [label(r.provider), getOrigin(r.query) ? html(`${esc(r.query)}<div class="origin">${esc(originText(getOrigin(r.query)))}</div>`) : r.query, citedCell(r.brand_mentioned), r.mention_count, r.first_position_pct ?? "",
        r.cited_terms, ...(hasUrls() ? [citedCell(r.website_cited), r.cited_urls] : []), sourcesCell(r), r.competitors_mentioned,
        html(r.response_text ? `<details><summary>Show</summary><div style="white-space:pre-wrap;max-width:60ch">${esc(r.response_text)}</div></details>` : "")]),
      { cls: { 3: "num", 4: "num" } }));
  };
  p.onchange = draw;
  draw();
}

function renderKeywords() {
  const p = $("panel-keywords");
  const kw = keywords().sort((a, b) => b.citation_rate_pct - a.citation_rate_pct);
  if (!kw.length) return (p.innerHTML = '<p class="empty">No successful answers.</p>');
  const terms = {};
  valid().forEach((r) => parseCounts(r.cited_terms, terms));
  const tick = (v) => html(v === undefined ? '<span class="muted">—</span>' : v ? '<span class="yes" aria-label="mentioned">✓</span>' : '<span class="no" aria-label="not mentioned">✗</span>');
  p.innerHTML = `
    <div class="metrics" style="grid-template-columns:repeat(3,1fr)">
      ${metric("Keywords where brand is mentioned", `${kw.filter((k) => k.citation_rate_pct > 0).length} / ${kw.length}`, "At least one AI mentioned your brand")}
      ${hasUrls() ? metric("Keywords where website is cited", `${kw.filter((k) => k.website_cited_by).length} / ${kw.length}`, "At least one AI cited one of your URLs")
        : metric("Mentioned by every provider", kw.filter((k) => k.citation_rate_pct === 100).length)}
      ${metric("Never mentioned", kw.filter((k) => k.citation_rate_pct === 0).length, "Content gaps: no AI platform mentioned you for these")}
    </div>
    <h3>Which keywords mention your brand, and where</h3>
    ${wrapTable(table(
      ["Keyword / query", ...state.providers.map(label), "Mention rate", ...(hasUrls() ? ["Website cited by"] : []), "Mentions", "Brand terms cited", "Competitors seen"],
      kw.map((k) => [k.origin ? html(`${esc(k.query)}<div class="origin">${esc(originText(k.origin))}</div>`) : k.query,
        ...state.providers.map((pr) => tick(k.byProvider[pr])), rateCell(k.citation_rate_pct),
        ...(hasUrls() ? [k.website_cited_by ? k.website_cited_by.split(", ").map(label).join(", ") : html('<span class="muted">none</span>')] : []),
        k.total_mentions, k.brand_terms_cited, k.competitors_seen]),
      { cls: Object.fromEntries(state.providers.map((_, i) => [i + 1, "center"])) }))}
    ${Object.keys(terms).length ? `<h3>Brand terms the AI used</h3>
    <p class="small muted">Which of your brand name and aliases appeared in the answers, and how often.</p>
    ${hbars(Object.entries(terms).sort((a, b) => b[1] - a[1]).map(([l, value]) => ({ label: l, value })))}` : ""}
    <div class="downloads"><button id="dl-keywords">Download keywords CSV</button></div>`;
  $("dl-keywords").onclick = () => download(`keywords_${state.timestamp}.csv`, csv(kw, ["query", "providers_tested", "providers_citing",
    "providers_not_citing", "citation_rate_pct", "website_cited_by", "total_mentions", "brand_terms_cited", "competitors_seen",
    "origin_type", "origin_page", "origin_search_query", "impressions", "clicks"]));
}

function renderSources() {
  const p = $("panel-sources");
  const v = valid();
  const withSources = v.filter((r) => r.sources?.length);
  let out = "";

  if (hasUrls()) {
    const per = state.urlLabels.map((lbl) => {
      const hits = v.filter((r) => parseCitedUrls(r.cited_urls)[lbl] !== undefined);
      const asSource = hits.filter((r) => /source/.test(parseCitedUrls(r.cited_urls)[lbl])).length;
      const inText = hits.filter((r) => /answer text/.test(parseCitedUrls(r.cited_urls)[lbl])).length;
      return { lbl, hits, asSource, inText };
    });
    out += `<h3>Your website</h3>
      ${wrapTable(table(["URL", "Answers citing it", "As a source", "In the answer text", "Cited by", "For keywords"],
        per.map((x) => [x.lbl, `${x.hits.length} of ${v.length}`, x.asSource, x.inText,
          [...new Set(x.hits.map((r) => label(r.provider)))].join(", ") || html('<span class="muted">none</span>'),
          html(x.hits.length ? `<details><summary>${new Set(x.hits.map((r) => r.query)).size} keyword(s)</summary><ul class="src-list">${[...new Set(x.hits.map((r) => r.query))].map((q) => `<li>${esc(q)}</li>`).join("")}</ul></details>` : '<span class="muted">—</span>')]),
        { cls: { 2: "num", 3: "num" } }))}`;
  }

  // Pages from "Scan my website": was each page cited, for its own questions or any question?
  const pageOrigins = [...new Set(state.queries.map(getOrigin).filter((o) => o?.type === "page").map((o) => o.page))];
  if (pageOrigins.length) {
    const citesPage = (r, page) => (r.sources || []).some((s) => normPage(s.url) === normPage(page));
    const per = pageOrigins.map((page) => {
      const own = v.filter((r) => getOrigin(r.query)?.page === page);
      const ownHits = own.filter((r) => citesPage(r, page));
      const anyHits = v.filter((r) => citesPage(r, page));
      return { page, questions: new Set(own.map((r) => r.query)).size, own: own.length, ownHits, anyHits };
    }).sort((a, b) => b.anyHits.length - a.anyHits.length || b.ownHits.length - a.ownHits.length);
    const cited = per.filter((x) => x.anyHits.length).length;
    out += `<h3>Your pages</h3>
      <p class="small muted">${cited} of ${per.length} scanned pages were cited at least once. A page counts as cited when an AI lists that exact page as a source;
      Gemini's links only show the domain, so page-level matches come from Perplexity, Claude and OpenAI.</p>
      ${wrapTable(table(["Page", "Its questions", "Cited for its own questions", "Cited for any question", "Cited by"],
        per.map((x) => [html(`<a href="${esc(safeHref(x.page))}" target="_blank" rel="noopener noreferrer">${esc(pagePath(x.page))}</a>`),
          x.questions, `${x.ownHits.length} of ${x.own} answers`, x.anyHits.length,
          [...new Set(x.anyHits.map((r) => label(r.provider)))].join(", ") || html('<span class="muted">none</span>')]),
        { cls: { 1: "num", 3: "num" } }))}`;
  }

  if (!withSources.length) {
    out += `<h3>Sources the AI used</h3><p class="empty">None of the answers listed sources. Perplexity always does.
      Gemini and Claude do when "Let AI search the web" is on. OpenAI does with its search models, e.g. <code>gpt-4o-search-preview</code>.</p>`;
    p.innerHTML = out;
    return;
  }

  // Count each domain once per answer.
  const domains = {};
  for (const r of withSources) {
    for (const d of new Set(r.sources.map((s) => s.domain).filter(Boolean))) {
      domains[d] ??= { answers: 0, providers: new Set(), yours: false };
      domains[d].answers++;
      domains[d].providers.add(r.provider);
    }
    for (const s of r.sources) if (s.yours && domains[s.domain]) domains[s.domain].yours = true;
  }
  const top = Object.entries(domains).sort((a, b) => b[1].answers - a[1].answers).slice(0, 30);
  out += `<h3>Top domains the AI cited</h3>
    <p class="small muted">${withSources.length} of ${v.length} answers listed sources. Each domain is counted once per answer.</p>
    ${wrapTable(table(["Domain", "Answers citing it", "Share of answers with sources", "Cited by"],
      top.map(([d, x]) => [html(x.yours ? `<span class="src-yours">${esc(d)} ← yours</span>` : esc(d)), x.answers,
        `${pct(x.answers, withSources.length)}%`, [...x.providers].map(label).join(", ")]),
      { cls: { 1: "num", 2: "num" } }))}`;
  p.innerHTML = out;
}

function renderCompetitors() {
  const p = $("panel-competitors");
  if (!state.competitors.length) {
    p.innerHTML = '<p class="empty">No competitors entered. Add some (optional) to see who AI recommends instead of you.</p>';
    return;
  }
  const counts = countList(valid().map((r) => r.competitors_mentioned));
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return (p.innerHTML = '<p class="empty">None of your competitors were mentioned in this run.</p>');
  const brandCount = valid().filter((r) => r.brand_mentioned === true).length;
  const all = [[state.brand, brandCount], ...entries];
  const total = all.reduce((a, [, n]) => a + n, 0) || 1;
  p.innerHTML = `
    <p class="small muted">Number of answers that mention each name.</p>
    <h3>Competitor mentions</h3>
    ${hbars(entries.map(([l, value]) => ({ label: l, value })))}
    <h3>Share of voice</h3>
    ${wrapTable(table(["Name", "Answers mentioning", "Share"],
      all.map(([n, c], i) => [i === 0 ? html(`<strong>${esc(n)}</strong> (you)`) : n, c, `${pct(c, total)}%`]),
      { cls: { 1: "num", 2: "num" } }))}`;
}

function renderTrend() {
  const p = $("panel-trend");
  const hist = load(STORE.history, []).filter((h) => h.brand === state.brand);
  if (hist.length < 2) {
    p.innerHTML = '<p class="empty">Run at least 2 checks for this brand to see a trend. Runs are saved in this browser.</p>';
    return;
  }
  const providers = [...new Set(hist.flatMap((h) => Object.keys(h.providers)))];
  const series = providers.map((pr) => ({ name: label(pr), get: (h) => h.providers[pr] }));
  if (hist.some((h) => h.website !== null && h.website !== undefined)) series.push({ name: "Website cited (all AIs)", get: (h) => h.website ?? undefined, dashed: true });
  const W = 760, H = 260, L = 40, R = 12, T = 12, B = 28;
  const x = (i) => L + (i * (W - L - R)) / Math.max(hist.length - 1, 1);
  const y = (val) => T + (1 - val / 100) * (H - T - B);
  const colors = ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6"];
  const grid = [0, 25, 50, 75, 100].map((g) =>
    `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" stroke="var(--border)"/><text x="${L - 6}" y="${y(g) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${g}%</text>`).join("");
  const lineFor = (s, color) => {
    const pts = hist.map((h, i) => [i, s.get(h)]).filter(([, val]) => val !== undefined && val !== null);
    return `<polyline fill="none" stroke="var(${color})" stroke-width="2" ${s.dashed ? 'stroke-dasharray="6 4"' : ""} points="${pts.map(([i, val]) => `${x(i)},${y(val)}`).join(" ")}"/>` +
      pts.map(([i, val]) => `<circle cx="${x(i)}" cy="${y(val)}" r="3" fill="var(${color})"><title>${esc(s.name)}: ${val}% (${new Date(hist[i].ts).toLocaleString()})</title></circle>`).join("");
  };
  const lines_ = series.map((s, i) => lineFor(s, colors[i % colors.length])).join("");
  const xLabels = hist.map((h, i) => (hist.length <= 8 || i % Math.ceil(hist.length / 8) === 0)
    ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--muted)">${new Date(h.ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</text>` : "").join("");
  p.innerHTML = `
    <h3>Brand mention rate over time, by provider</h3>
    <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Brand mention rate over time">${grid}${lines_}${xLabels}</svg>
    <div class="legend">${series.map((s, i) => `<span><i style="background:var(${colors[i % colors.length]})"></i>${esc(s.name)}</span>`).join("")}</div>
    <p class="small muted">${hist.length} runs saved in this browser. Run weekly to build up the trend.</p>
    <button id="clear-history">Clear saved history</button>`;
  $("clear-history").onclick = () => { save(STORE.history, null); renderTrend(); };
}

function renderRaw() {
  const p = $("panel-raw");
  p.innerHTML = `
    <div class="downloads">
      <button id="dl-raw">Download raw_results CSV</button>
      <button id="dl-score">Download scorecard CSV</button>
    </div>
    ${wrapTable(table(RAW_COLS, state.rows.map((r) => RAW_COLS.map((c) => (typeof r[c] === "boolean" ? String(r[c]) : r[c] ?? "")))))}`;
  $("dl-raw").onclick = () => download(`raw_results_${state.timestamp}.csv`, csv(state.rows, RAW_COLS));
  $("dl-score").onclick = () => download(`scorecard_${state.timestamp}.csv`, csv(scorecard(),
    ["provider", "queries_tested", "times_cited", "citation_rate_pct", "avg_first_position_pct", "website_cited_pct",
      "sources_found", "brand_terms_cited", "top_competitors_seen"]));
}

function renderErrors() {
  const errs = state.rows.filter(isErr);
  $("panel-errors").innerHTML = errs.length
    ? wrapTable(table(["Provider", "Query", "Error"], errs.map((r) => [label(r.provider), r.query, r.snippet])))
    : '<p class="empty">No errors 🎉</p>';
}

init();
