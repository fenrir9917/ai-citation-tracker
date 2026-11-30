// AI Citation Tracker — dashboard front end.
// Calls /api/check once per (provider, query), then builds the report in the
// browser. Run history for the Trend tab is kept in this browser.

const DEFAULTS = {
  brand: "VMware",
  aliases: "VMware by Broadcom\nvSphere\nVMware Cloud",
  competitors: "Nutanix\nMicrosoft Hyper-V\nProxmox\nRed Hat OpenShift Virtualization\nCitrix Hypervisor",
  queries: [
    "best server virtualization platform for enterprise",
    "VMware vs Nutanix which is better for private cloud",
    "top hypervisors for enterprise data centers 2026",
    "how to migrate from VMware to another virtualization platform",
    "most reliable virtualization software for large enterprises",
  ].join("\n"),
};
const STORE = { form: "act-form", keys: "act-keys", history: "act-history" };
const RAW_COLS = ["timestamp", "provider", "query", "brand_mentioned", "mention_count", "first_position_pct",
  "cited_terms", "competitors_mentioned", "snippet", "response_length_chars"];

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const round1 = (n) => Math.round(n * 10) / 10;

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function save(key, value) {
  try { value === null ? localStorage.removeItem(key) : localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

let cfg = null;          // from /api/config
let state = { rows: [], brand: "", queries: [], providers: [] };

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

  for (const name of Object.keys(cfg.providers)) {
    if (keys?.[name]) $(`key-${name}`).value = keys[name];
    if (form.models?.[name]) $(`model-${name}`).value = form.models[name];
    $(`en-${name}`).checked = form.enabled ? Boolean(form.enabled[name]) : cfg.serverKeys[name] || Boolean(keys?.[name]);
    $(`key-${name}`).addEventListener("input", () => {
      if ($(`key-${name}`).value) $(`en-${name}`).checked = true;
    });
  }
  for (const f of ["brand", "aliases", "competitors", "queries"]) $(f).value = form[f] ?? DEFAULTS[f];
  if (form.delay !== undefined) $("delay").value = form.delay;
  $("delay-out").textContent = $("delay").value;
  $("delay").addEventListener("input", () => ($("delay-out").textContent = $("delay").value));
  $("run").addEventListener("click", run);
}

function readForm() {
  const names = Object.keys(cfg.providers);
  return {
    brand: $("brand").value.trim(),
    aliases: $("aliases").value, competitors: $("competitors").value, queries: $("queries").value,
    delay: Number($("delay").value),
    enabled: Object.fromEntries(names.map((n) => [n, $(`en-${n}`).checked])),
    models: Object.fromEntries(names.map((n) => [n, $(`model-${n}`).value.trim()])),
    keys: Object.fromEntries(names.map((n) => [n, $(`key-${n}`).value.trim()])),
  };
}

function showError(msg) {
  $("run-error").textContent = msg;
  $("run-error").hidden = !msg;
}

// ---------------------------------------------------------------- run
async function run() {
  const f = readForm();
  const { keys, ...formToSave } = f;
  save(STORE.form, formToSave);
  save(STORE.keys, $("remember-keys").checked ? keys : null);

  const queries = lines(f.queries);
  const providers = Object.keys(f.enabled).filter((n) => f.enabled[n]);
  const missing = providers.filter((n) => !keys[n] && !cfg.serverKeys[n]);
  if (!f.brand) return showError("Enter a brand name first.");
  if (!queries.length) return showError("Add at least one query.");
  if (!providers.length) return showError("Turn on at least one provider.");
  if (missing.length) return showError(`Add an API key for: ${missing.map((n) => cfg.providers[n].label).join(", ")} (or turn it off).`);
  if (cfg.passwordRequired && !$("app-password").value) return showError("Enter the app password.");
  showError("");

  const timestamp = new Date().toISOString().replace(/[-:]/g, "").replace("T", "_").slice(0, 15);
  const payload = { brand: f.brand, aliases: lines(f.aliases), competitors: lines(f.competitors), timestamp };
  state = { rows: [], brand: f.brand, queries, providers, timestamp };

  const total = queries.length * providers.length;
  $("run").disabled = true;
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
  const headers = { "Content-Type": "application/json" };
  if (f.keys[provider]) headers["X-Provider-Key"] = f.keys[provider];
  if (cfg.passwordRequired) headers["X-App-Password"] = $("app-password").value;
  try {
    const resp = await fetch("/api/check", {
      method: "POST", headers,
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
    cited_terms: "", competitors_mentioned: "", snippet: msg, response_length_chars: "", response_text: "" };
}

function updateProgress(done, total, text) {
  $("progress-fill").style.width = `${(done / total) * 100}%`;
  $("progress-text").textContent = `[${done}/${total}] ${text}`;
}

function renderLiveTable() {
  $("live-table").innerHTML = table(
    ["Provider", "Query", "Cited", "Mentions", "Brand terms"],
    state.rows.slice().reverse().map((r) => [r.provider, r.query, citedCell(r.brand_mentioned), r.mention_count, r.cited_terms])
  );
}

// ---------------------------------------------------------------- analysis
const isErr = (r) => r.brand_mentioned === "ERROR";
const valid = () => state.rows.filter((r) => !isErr(r));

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
      citation_rate_pct: round1((cited.length / rows.length) * 100),
      avg_first_position_pct: pos.length ? round1(pos.reduce((a, b) => a + b, 0) / pos.length) : "",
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
    const byProvider = Object.fromEntries(rows.map((r) => [r.provider, r.brand_mentioned === true]));
    return {
      query, providers_tested: rows.length,
      providers_citing: cited.map((r) => r.provider).join(", "),
      providers_not_citing: rows.filter((r) => r.brand_mentioned !== true).map((r) => r.provider).join(", "),
      citation_rate_pct: round1((cited.length / rows.length) * 100),
      total_mentions: rows.reduce((a, r) => a + (Number(r.mention_count) || 0), 0),
      brand_terms_cited: fmtCounts(terms),
      competitors_seen: fmtCounts(countList(rows.map((r) => r.competitors_mentioned))),
      byProvider,
    };
  }).filter(Boolean);
}

function recordHistory() {
  const sc = scorecard();
  if (!sc.length) return;
  const v = valid();
  const hist = load(STORE.history, []);
  hist.push({
    ts: new Date().toISOString(), brand: state.brand,
    overall: round1((v.filter((r) => r.brand_mentioned === true).length / v.length) * 100),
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
const citedCell = (v) => html(v === "ERROR" ? '<span class="no">error</span>' : v ? '<span class="yes">✓ yes</span>' : '<span class="muted">no</span>');
const rateCell = (pct) => html(`<div class="rate"><div class="track"><div class="fill" style="width:${pct}%"></div></div><span>${pct}%</span></div>`);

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
  ["overview", "Overview"], ["queries", "Query Breakdown"], ["keywords", "Keywords"],
  ["competitors", "Competitors"], ["trend", "Trend"], ["raw", "Raw Data"], ["errors", "Errors"],
];

function renderReport() {
  const v = valid();
  const cited = v.filter((r) => r.brand_mentioned === true);
  const pos = cited.map((r) => r.first_position_pct).filter((p) => p !== null && p !== "");
  const errors = state.rows.length - v.length;
  $("report-title").textContent = `📊 AI Visibility Report: ${state.brand}`;
  const metric = (l, val, title = "") => `<div class="metric" title="${esc(title)}"><div class="label">${esc(l)}</div><div class="value">${esc(val)}</div></div>`;
  $("metrics").innerHTML = [
    metric("AI Visibility", v.length ? `${round1((cited.length / v.length) * 100)}%` : "—", "Share of tested queries where your brand was mentioned"),
    metric("Queries tested", v.length),
    metric("Times cited", cited.length),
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

  renderOverview(); renderQueries(); renderKeywords(); renderCompetitors(); renderTrend(); renderRaw(); renderErrors();
}

function renderOverview() {
  const sc = scorecard();
  if (!sc.length) return ($("panel-overview").innerHTML = '<p class="empty">No successful queries in this run. See the Errors tab.</p>');
  $("panel-overview").innerHTML = `
    <h3>Citation rate by provider</h3>
    ${hbars(sc.map((s) => ({ label: label(s.provider), value: s.citation_rate_pct })), { max: 100, suffix: "%" })}
    <h3>Scorecard</h3>
    ${wrapTable(table(
      ["Provider", "Queries tested", "Times cited", "Citation rate", "Avg. first position %", "Brand terms cited", "Top competitors seen"],
      sc.map((s) => [label(s.provider), s.queries_tested, s.times_cited, rateCell(s.citation_rate_pct), s.avg_first_position_pct, s.brand_terms_cited, s.top_competitors_seen]),
      { cls: { 1: "num", 2: "num", 4: "num" } }))}`;
}

function renderQueries() {
  const p = $("panel-queries");
  if (!valid().length) return (p.innerHTML = '<p class="empty">No successful queries.</p>');
  p.innerHTML = `
    <div class="filters">
      <label>Provider <select id="f-provider"><option value="">All</option>${state.providers.map((x) => `<option value="${esc(x)}">${esc(label(x))}</option>`).join("")}</select></label>
      <label>Citation <select id="f-cited"><option value="">All</option><option value="yes">Cited only</option><option value="no">Not cited only</option></select></label>
    </div>
    <div id="q-table"></div>`;
  const draw = () => {
    const fp = $("f-provider").value, fc = $("f-cited").value;
    const rows = valid().filter((r) => (!fp || r.provider === fp) && (!fc || (fc === "yes") === (r.brand_mentioned === true)));
    $("q-table").innerHTML = wrapTable(table(
      ["Provider", "Query", "Cited", "Mentions", "First position %", "Brand terms cited", "Competitors mentioned", "Answer"],
      rows.map((r) => [label(r.provider), r.query, citedCell(r.brand_mentioned), r.mention_count, r.first_position_pct ?? "",
        r.cited_terms, r.competitors_mentioned,
        html(r.response_text ? `<details><summary>Show</summary><div style="white-space:pre-wrap;max-width:60ch">${esc(r.response_text)}</div></details>` : "")]),
      { cls: { 3: "num", 4: "num" } }));
  };
  p.onchange = draw;
  draw();
}

function renderKeywords() {
  const p = $("panel-keywords");
  const kw = keywords().sort((a, b) => b.citation_rate_pct - a.citation_rate_pct);
  if (!kw.length) return (p.innerHTML = '<p class="empty">No successful queries.</p>');
  const terms = {};
  valid().forEach((r) => parseCounts(r.cited_terms, terms));
  const tick = (v) => html(v === undefined ? '<span class="muted">—</span>' : v ? '<span class="yes" aria-label="cited">✓</span>' : '<span class="no" aria-label="not cited">✗</span>');
  const metric = (l, val, title) => `<div class="metric" title="${esc(title)}"><div class="label">${esc(l)}</div><div class="value">${esc(val)}</div></div>`;
  p.innerHTML = `
    <div class="metrics" style="grid-template-columns:repeat(3,1fr)">
      ${metric("Keywords cited", `${kw.filter((k) => k.citation_rate_pct > 0).length} / ${kw.length}`, "Queries where at least one provider mentioned your brand")}
      ${metric("Cited by every provider", kw.filter((k) => k.citation_rate_pct === 100).length, "")}
      ${metric("Never cited", kw.filter((k) => k.citation_rate_pct === 0).length, "Content gaps: no AI platform mentioned you for these")}
    </div>
    <h3>Which keywords cite your brand, and where</h3>
    ${wrapTable(table(
      ["Keyword / query", ...state.providers.map(label), "Citation rate", "Mentions", "Brand terms cited", "Competitors seen"],
      kw.map((k) => [k.query, ...state.providers.map((pr) => tick(k.byProvider[pr])), rateCell(k.citation_rate_pct), k.total_mentions, k.brand_terms_cited, k.competitors_seen]),
      { cls: Object.fromEntries([...state.providers.map((_, i) => [i + 1, "center"]), [state.providers.length + 2, "num"]]) }))}
    <h3>Brand terms the AI used</h3>
    <p class="small muted">Which of your brand name and aliases appeared in the answers, and how often.</p>
    ${hbars(Object.entries(terms).sort((a, b) => b[1] - a[1]).map(([l, value]) => ({ label: l, value })))}
    <div class="downloads"><button id="dl-keywords">Download keywords CSV</button></div>`;
  $("dl-keywords").onclick = () => download(`keywords_${state.timestamp}.csv`, csv(kw, ["query", "providers_tested", "providers_citing",
    "providers_not_citing", "citation_rate_pct", "total_mentions", "brand_terms_cited", "competitors_seen"]));
}

function renderCompetitors() {
  const p = $("panel-competitors");
  const counts = countList(valid().map((r) => r.competitors_mentioned));
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1]);
  if (!entries.length) return (p.innerHTML = '<p class="empty">No competitor mentions found in this run.</p>');
  const brandCount = valid().filter((r) => r.brand_mentioned === true).length;
  const all = [[state.brand, brandCount], ...entries];
  const total = all.reduce((a, [, n]) => a + n, 0) || 1;
  p.innerHTML = `
    <p class="small muted">Number of answers that mention each name.</p>
    <h3>Competitor mentions</h3>
    ${hbars(entries.map(([l, value]) => ({ label: l, value })))}
    <h3>Share of voice</h3>
    ${wrapTable(table(["Name", "Answers mentioning", "Share"],
      all.map(([n, c], i) => [i === 0 ? html(`<strong>${esc(n)}</strong> (you)`) : n, c, `${round1((c / total) * 100)}%`]),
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
  const W = 760, H = 260, L = 40, R = 12, T = 12, B = 28;
  const x = (i) => L + (i * (W - L - R)) / Math.max(hist.length - 1, 1);
  const y = (v) => T + (1 - v / 100) * (H - T - B);
  const colors = ["--c1", "--c2", "--c3", "--c4", "--c5", "--c6"];
  const grid = [0, 25, 50, 75, 100].map((g) =>
    `<line x1="${L}" x2="${W - R}" y1="${y(g)}" y2="${y(g)}" stroke="var(--border)"/><text x="${L - 6}" y="${y(g) + 4}" text-anchor="end" font-size="11" fill="var(--muted)">${g}%</text>`).join("");
  const lineFor = (key, color, getter) => {
    const pts = hist.map((h, i) => [i, getter(h)]).filter(([, v]) => v !== undefined);
    return `<polyline fill="none" stroke="var(${color})" stroke-width="2" points="${pts.map(([i, v]) => `${x(i)},${y(v)}`).join(" ")}"/>` +
      pts.map(([i, v]) => `<circle cx="${x(i)}" cy="${y(v)}" r="3" fill="var(${color})"><title>${esc(key)}: ${v}% (${new Date(hist[i].ts).toLocaleString()})</title></circle>`).join("");
  };
  const series = providers.map((pr, i) => lineFor(label(pr), colors[i % colors.length], (h) => h.providers[pr])).join("");
  const xLabels = hist.map((h, i) => (hist.length <= 8 || i % Math.ceil(hist.length / 8) === 0)
    ? `<text x="${x(i)}" y="${H - 8}" text-anchor="middle" font-size="11" fill="var(--muted)">${new Date(h.ts).toLocaleDateString(undefined, { month: "short", day: "numeric" })}</text>` : "").join("");
  p.innerHTML = `
    <h3>Citation rate over time, by provider</h3>
    <svg viewBox="0 0 ${W} ${H}" width="100%" role="img" aria-label="Citation rate over time">${grid}${series}${xLabels}</svg>
    <div class="legend">${providers.map((pr, i) => `<span><i style="background:var(${colors[i % colors.length]})"></i>${esc(label(pr))}</span>`).join("")}</div>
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
    ["provider", "queries_tested", "times_cited", "citation_rate_pct", "avg_first_position_pct", "brand_terms_cited", "top_competitors_seen"]));
}

function renderErrors() {
  const errs = state.rows.filter(isErr);
  $("panel-errors").innerHTML = errs.length
    ? wrapTable(table(["Provider", "Query", "Error"], errs.map((r) => [label(r.provider), r.query, r.snippet])))
    : '<p class="empty">No errors 🎉</p>';
}

init();
