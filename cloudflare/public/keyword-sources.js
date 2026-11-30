// keyword-sources.js — the three ways to fill the keyword list:
//   write : type your own, or let AI suggest some (handled in app.js)
//   scan  : find the site's pages and have AI write questions per page
//   gsc   : import queries from a Google Search Console CSV export
// Each generated question remembers where it came from ("origin"), so the
// report can show, for example, whether a page was cited for its own questions.

const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const lines = (s) => s.split("\n").map((x) => x.trim()).filter(Boolean);
const ORIGINS_KEY = "act-origins";
const SOURCE_KEY = "act-ksrc";
const LANG_KEY = "act-qlang";
const PAGES_PER_CALL = 4;
const KEYWORDS_PER_CALL = 25;

function load(key, fallback) {
  try { const v = localStorage.getItem(key); return v ? JSON.parse(v) : fallback; } catch { return fallback; }
}
function save(key, value) {
  try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* storage unavailable */ }
}

let api = null;           // helpers from app.js
let origins = load(ORIGINS_KEY, {});
let scanned = null;       // { pages, found, total, url }
let gscRows = null;       // [{ keyword, clicks, impressions }]

// ---------------------------------------------------------------- origins
const okey = (q) => q.trim().toLowerCase();
export const getOrigin = (q) => origins[okey(q)] || null;
function setOrigin(q, o) { origins[okey(q)] = o; }
function saveOrigins() {
  // Forget origins of questions no longer in the list.
  const keep = new Set(lines($("queries").value).map(okey));
  origins = Object.fromEntries(Object.entries(origins).filter(([k]) => keep.has(k)));
  save(ORIGINS_KEY, origins);
}

export function originText(o) {
  if (!o) return "";
  if (o.type === "page") return `Page: ${pagePath(o.page)}`;
  if (o.type === "gsc") {
    const stats = [o.impressions ? `${o.impressions.toLocaleString()} impr.` : "", o.clicks ? `${o.clicks.toLocaleString()} clicks` : ""].filter(Boolean).join(", ");
    return `Search: “${o.keyword}”${stats ? ` (${stats})` : ""}`;
  }
  return "";
}

export function pagePath(url) {
  try { const u = new URL(url); return (u.pathname + u.search) || "/"; } catch { return url; }
}

// Adds questions to the list (skipping duplicates) and records their origins.
function addQuestions(items) {
  const existing = lines($("queries").value);
  const have = new Set(existing.map(okey));
  const added = [];
  for (const it of items) {
    if (!it.query || have.has(okey(it.query))) continue;
    have.add(okey(it.query));
    added.push(it.query);
    if (it.origin) setOrigin(it.query, it.origin);
  }
  $("queries").value = [...existing, ...added].join("\n");
  saveOrigins();
  $("queries").dispatchEvent(new Event("input"));
  return added.length;
}

export function updateQueriesInfo() {
  const qs = lines($("queries").value);
  const kinds = { page: 0, gsc: 0 };
  for (const q of qs) { const o = getOrigin(q); if (o) kinds[o.type]++; }
  const parts = [kinds.page && `${kinds.page} from your pages`, kinds.gsc && `${kinds.gsc} from Search Console`,
    qs.length - kinds.page - kinds.gsc > 0 && `${qs.length - kinds.page - kinds.gsc} written or suggested`].filter(Boolean);
  $("queries-info").textContent = qs.length ? `${qs.length} question${qs.length > 1 ? "s" : ""}${parts.length ? `: ${parts.join(", ")}` : ""}.` : "";
}

// ---------------------------------------------------------------- question language
// "en" or "id". Defaults to Indonesian when the browser is set to Indonesian.
export const getLanguage = () => document.querySelector('input[name="qlang"]:checked')?.value || "en";
function initLanguage() {
  const browser = (navigator.language || "").toLowerCase().startsWith("id") ? "id" : "en";
  const saved = load(LANG_KEY, browser);
  const radio = document.querySelector(`input[name="qlang"][value="${saved}"]`) || document.querySelector('input[name="qlang"][value="en"]');
  radio.checked = true;
  for (const r of document.querySelectorAll('input[name="qlang"]')) r.addEventListener("change", () => save(LANG_KEY, r.value));
}

// ---------------------------------------------------------------- source picker
export const currentSource = () => document.querySelector('input[name="ksrc"]:checked')?.value || "write";
function showSource(v) {
  for (const p of document.querySelectorAll(".ksrc-panel")) p.hidden = p.dataset.ksrc !== v;
  save(SOURCE_KEY, v);
  if (v === "scan" && !$("scan-url").value) $("scan-url").value = lines($("urls").value)[0] || "";
}

// ---------------------------------------------------------------- scan my website
async function postJson(path, body, provider) {
  const f = api.readForm();
  const resp = await fetch(path, { method: "POST", headers: api.authHeaders(f, provider), body: JSON.stringify(body) });
  if (resp.status === 401) throw new Error("Wrong or missing app password.");
  const data = await resp.json().catch(() => ({}));
  if (!data.ok) throw new Error(data.error || `HTTP ${resp.status}`);
  return data;
}

async function scanSite() {
  const url = $("scan-url").value.trim() || lines($("urls").value)[0] || "";
  if (!url) { $("scan-status").textContent = "Enter your website to scan."; return false; }
  if (api.getCfg().passwordRequired && !$("app-password").value) { api.showError("Enter the app password."); return false; }
  $("scan").disabled = true;
  $("scan-status").textContent = "Looking for your pages…";
  try {
    const data = await postJson("/api/scan", { url });
    scanned = { ...data, url };
    const how = data.found === "sitemap" ? "in your sitemap" : "linked from your homepage (no sitemap found)";
    $("scan-status").textContent = `Found ${data.total.toLocaleString()} page${data.total > 1 ? "s" : ""} ${how}${data.total > data.pages.length ? `. Showing the top ${data.pages.length}` : ""}.`;
    renderPageList();
    $("scan-results").hidden = false;
    return true;
  } catch (e) {
    $("scan-status").textContent = `Couldn't scan: ${e.message}`;
    return false;
  } finally {
    $("scan").disabled = false;
  }
}

function renderPageList() {
  const top = Math.max(1, Math.min(100, parseInt($("scan-top").value, 10) || 10));
  $("scan-pages").innerHTML = scanned.pages.map((p, i) =>
    `<label><input type="checkbox" value="${esc(p.url)}" ${i < top ? "checked" : ""}> ${esc(p.path)}</label>`).join("");
  updateScanCount();
}

const selectedPages = () => [...$("scan-pages").querySelectorAll("input:checked")].map((i) => i.value);
function updateScanCount() {
  const per = parseInt($("scan-per").value, 10);
  if (!scanned) {
    const top = parseInt($("scan-top").value, 10) || 10;
    $("scan-count").textContent = `→ up to ${top * per} questions`;
    return;
  }
  const n = selectedPages().length;
  $("scan-count").textContent = `${n} selected → up to ${n * per} questions`;
}

async function generateForPages() {
  const f = api.readForm();
  const err = api.validate(f);
  if (err) { api.showError(err); return false; }
  api.showError("");
  const pages = selectedPages();
  if (!pages.length) { $("gen-status").textContent = "Select at least one page."; return false; }
  const provider = api.suggestProvider(f);
  const perPage = parseInt($("scan-per").value, 10);
  $("scan-generate").disabled = true;
  let added = 0;
  const failed = [];
  try {
    for (let i = 0; i < pages.length; i += PAGES_PER_CALL) {
      const batch = pages.slice(i, i + PAGES_PER_CALL);
      $("gen-status").textContent = `Writing questions for pages ${i + 1}–${i + batch.length} of ${pages.length} with ${api.getCfg().providers[provider].label}…`;
      try {
        const data = await postJson("/api/suggest", { mode: "pages", language: getLanguage(), provider, model: f.models[provider], brand: f.brand,
          aliases: lines(f.aliases), urls: lines(f.urls), pages: batch, perPage }, provider);
        added += addQuestions(data.items.map((it) => ({ query: it.query, origin: { type: "page", page: it.page, title: it.title } })));
        failed.push(...(data.unreadable || []));
      } catch (e) {
        if (/password/i.test(e.message)) throw e;
        failed.push(...batch);
      }
    }
    $("gen-status").textContent = `Added ${added} question${added === 1 ? "" : "s"}.` +
      (failed.length ? ` Couldn't read ${failed.length} page${failed.length > 1 ? "s" : ""}: ${failed.map(pagePath).join(", ")}.` : "");
    return added > 0;
  } catch (e) {
    $("gen-status").textContent = `Couldn't write questions: ${e.message}`;
    return false;
  } finally {
    $("scan-generate").disabled = false;
  }
}

// ---------------------------------------------------------------- Search Console import
export function parseCsv(text) {
  text = text.replace(/^﻿/, "");
  const first = text.split(/\r?\n/, 1)[0] || "";
  const delim = [",", ";", "\t"].sort((a, b) => first.split(b).length - first.split(a).length)[0];
  const rows = [];
  let row = [], cell = "", quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; }
      else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"') quoted = true;
    else if (c === delim) { row.push(cell); cell = ""; }
    else if (c === "\n" || c === "\r") {
      if (c === "\r" && text[i + 1] === "\n") i++;
      row.push(cell); rows.push(row); row = []; cell = "";
    } else cell += c;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((x) => x.trim()));
}

const toInt = (s) => parseInt(String(s || "").replace(/[^\d]/g, ""), 10) || 0;

// Search Console's Queries.csv: "Top queries, Clicks, Impressions, CTR, Position"
// (headers are translated in other languages, so columns fall back to that order).
export function parseSearchConsole(text) {
  const rows = parseCsv(text);
  if (!rows.length) throw new Error("The file is empty.");
  const head = rows[0].map((h) => h.trim().toLowerCase());
  const find = (re, fallback) => { const i = head.findIndex((h) => re.test(h)); return i >= 0 ? i : fallback; };
  const looksLikeHeader = head.some((h) => /quer|keyword|search|impression|click|consulta|requête|anfrage|kueri|kata kunci/.test(h));
  const qi = find(/quer|keyword|search term|consulta|requête|anfrage|kueri|kata kunci/, 0);
  const ci = find(/click|klik|clic/, head.length > 1 ? 1 : -1);
  const ii = find(/impression|impresi|tayangan|impresion/, head.length > 2 ? 2 : -1);
  const data = (looksLikeHeader ? rows.slice(1) : rows)
    .map((r) => ({ keyword: (r[qi] || "").trim(), clicks: ci >= 0 ? toInt(r[ci]) : 0, impressions: ii >= 0 ? toInt(r[ii]) : 0 }))
    .filter((r) => r.keyword);
  if (!data.length) throw new Error("No queries found in this file.");
  if (data.filter((r) => /^https?:\/\//i.test(r.keyword)).length > data.length / 2) {
    throw new Error("This looks like the Pages file. Choose Queries.csv from the same export.");
  }
  return data;
}

// The site's name from its domain: "acme" from shop.acme.com or acme.co.uk (same rule as the server).
function siteName(url) {
  try {
    const parts = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`).hostname.toLowerCase().replace(/^www\./, "").split(".");
    const n = parts.length;
    const name = n >= 3 && parts[n - 2].length <= 3 && parts[n - 1].length === 2 ? parts[n - 3] : parts[n - 2];
    return name && name.length >= 3 ? name : "";
  } catch { return ""; }
}

export function isBranded(keyword, f) {
  const terms = [f.brand, ...lines(f.aliases), ...lines(f.urls).map(siteName)].map((t) => t.trim().toLowerCase()).filter((t) => t.length >= 3);
  const k = keyword.toLowerCase();
  return terms.some((t) => new RegExp(`(^|[^a-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(k));
}

function gscSelection() {
  const f = api.readForm();
  const top = Math.max(1, Math.min(200, parseInt($("gsc-top").value, 10) || 20));
  const sort = $("gsc-sort").value;
  let rows = gscRows.slice();
  const branded = $("gsc-unbranded").checked ? rows.filter((r) => isBranded(r.keyword, f)).length : 0;
  if ($("gsc-unbranded").checked) rows = rows.filter((r) => !isBranded(r.keyword, f));
  rows.sort((a, b) => b[sort] - a[sort] || b.impressions - a.impressions);
  return { rows: rows.slice(0, top), branded };
}

function updateGscPreview() {
  if (!gscRows) return;
  const { rows, branded } = gscSelection();
  $("gsc-preview").textContent = `${rows.length} selected${branded ? `, ${branded} branded skipped` : ""}` +
    (rows.length ? `. Top: “${rows[0].keyword}”` : "");
}

async function readGscFile() {
  const file = $("gsc-file").files[0];
  if (!file) return;
  try {
    gscRows = parseSearchConsole(await file.text());
    $("gsc-status").textContent = `Read ${gscRows.length.toLocaleString()} queries from ${file.name}.`;
    $("gsc-options").hidden = false;
    updateGscPreview();
  } catch (e) {
    gscRows = null;
    $("gsc-options").hidden = true;
    $("gsc-status").textContent = `Couldn't read this file: ${e.message}`;
  }
}

async function addGscQueries() {
  if (!gscRows) { $("gsc-add-status").textContent = "Choose your Queries.csv file first."; return false; }
  const f = api.readForm();
  const { rows } = gscSelection();
  if (!rows.length) { $("gsc-add-status").textContent = "No queries left to add. Try unticking the brand filter."; return false; }
  const origin = (r) => ({ type: "gsc", keyword: r.keyword, clicks: r.clicks, impressions: r.impressions });
  if (!$("gsc-rephrase").checked) {
    const n = addQuestions(rows.map((r) => ({ query: r.keyword, origin: origin(r) })));
    $("gsc-add-status").textContent = `Added ${n} quer${n === 1 ? "y" : "ies"}.`;
    return n > 0;
  }
  const err = api.validate(f);
  if (err) { api.showError(err); return false; }
  api.showError("");
  const provider = api.suggestProvider(f);
  $("gsc-add").disabled = true;
  let added = 0, kept = 0;
  try {
    for (let i = 0; i < rows.length; i += KEYWORDS_PER_CALL) {
      const batch = rows.slice(i, i + KEYWORDS_PER_CALL);
      $("gsc-add-status").textContent = `Rephrasing ${i + 1}–${i + batch.length} of ${rows.length}…`;
      let items;
      try {
        const data = await postJson("/api/suggest", { mode: "rephrase", language: getLanguage(), provider, model: f.models[provider], brand: f.brand,
          keywords: batch.map((r) => r.keyword) }, provider);
        items = data.items.map((it, j) => ({ query: it.query, origin: origin(batch[j]) }));
        kept += data.items.filter((it) => !it.rephrased).length;
      } catch (e) {
        if (/password/i.test(e.message)) throw e;
        items = batch.map((r) => ({ query: r.keyword, origin: origin(r) }));
        kept += batch.length;
      }
      added += addQuestions(items);
    }
    $("gsc-add-status").textContent = `Added ${added} question${added === 1 ? "" : "s"}${kept ? ` (${kept} kept as written)` : ""}.`;
    return added > 0;
  } catch (e) {
    $("gsc-add-status").textContent = `Couldn't add queries: ${e.message}`;
    return false;
  } finally {
    $("gsc-add").disabled = false;
  }
}

// ---------------------------------------------------------------- run with an empty list
// Fills the list from the chosen source. Returns true if questions were added,
// false if it couldn't, or null for "write" (app.js handles suggestions).
export async function autoFill() {
  const src = currentSource();
  if (src === "scan") {
    if (!scanned && !(await scanSite())) return false;
    return generateForPages();
  }
  if (src === "gsc") {
    if (!gscRows) { api.showError("Choose your Search Console Queries.csv file, or pick another keyword option."); return false; }
    return addGscQueries();
  }
  return null;
}

export function initKeywordSources(helpers) {
  api = helpers;
  initLanguage();
  const saved = load(SOURCE_KEY, "write");
  const radio = document.querySelector(`input[name="ksrc"][value="${saved}"]`);
  if (radio) radio.checked = true;
  showSource(currentSource());
  for (const r of document.querySelectorAll('input[name="ksrc"]')) r.addEventListener("change", () => showSource(r.value));
  $("scan").addEventListener("click", scanSite);
  $("scan-url").addEventListener("keydown", (e) => { if (e.key === "Enter") scanSite(); });
  $("scan-top").addEventListener("change", () => (scanned ? renderPageList() : updateScanCount()));
  $("scan-per").addEventListener("change", updateScanCount);
  $("scan-pages").addEventListener("change", updateScanCount);
  $("scan-generate").addEventListener("click", generateForPages);
  $("gsc-file").addEventListener("change", readGscFile);
  for (const id of ["gsc-top", "gsc-sort", "gsc-unbranded"]) $(id).addEventListener("change", updateGscPreview);
  $("gsc-add").addEventListener("click", addGscQueries);
  $("queries").addEventListener("input", updateQueriesInfo);
  $("queries").addEventListener("change", saveOrigins);
  $("queries-clear").addEventListener("click", () => {
    $("queries").value = "";
    saveOrigins();
    $("queries").dispatchEvent(new Event("input"));
  });
  updateQueriesInfo();
  updateScanCount();
}
