// suggest.js — suggests keywords (buyer questions) to test when you don't
// have your own. Reads your website's title and description for context, then
// asks one of your AI providers for questions that do NOT name your brand, so
// the test shows whether AI recommends you unprompted.

import { callProvider } from "./proxy.js";
import { parseTarget } from "./urls.js";

const MAX_PAGE_BYTES = 300_000;

// Languages generated questions can be written in.
export const LANGUAGES = { en: "English", id: "Indonesian (Bahasa Indonesia)" };
export const DEFAULT_LANGUAGE = "en";
const languageName = (lang) => LANGUAGES[lang] || LANGUAGES[DEFAULT_LANGUAGE];
const languageRule = (lang) =>
  `Write every question in ${languageName(lang)} only, even if the website or the queries are in another language.`;

function decodeEntities(s) {
  return s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/\s+/g, " ").trim();
}

// Title and meta description of a public web page, or null.
export async function siteSummary(url) {
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`);
    if (!["http:", "https:"].includes(u.protocol)) return null;
    const resp = await fetch(u, {
      headers: { "User-Agent": "Mozilla/5.0 (compatible; AI-Citation-Tracker/1.0)", Accept: "text/html" },
      redirect: "follow",
      signal: AbortSignal.timeout(8000),
    });
    if (!resp.ok || !(resp.headers.get("content-type") || "").includes("html")) return null;
    const reader = resp.body.getReader();
    let html = "";
    const dec = new TextDecoder();
    while (html.length < MAX_PAGE_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      html += dec.decode(value, { stream: true });
    }
    reader.cancel().catch(() => {});
    const meta = (name) => {
      const m = html.match(new RegExp(`<meta[^>]+(?:name|property)=["']${name}["'][^>]*content=["']([^"']*)["']`, "i"))
        || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:name|property)=["']${name}["']`, "i"));
      return m ? decodeEntities(m[1]) : "";
    };
    const title = decodeEntities((html.match(/<title[^>]*>([^<]*)<\/title>/i) || [])[1] || "");
    const description = meta("description") || meta("og:description");
    const heading = (tag) => [...html.matchAll(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "gi"))]
      .map((m) => decodeEntities(m[1].replace(/<[^>]+>/g, " "))).filter((t) => t && t.length < 150);
    const headings = [...heading("h1").slice(0, 2), ...heading("h2").slice(0, 6)];
    return title || description || headings.length
      ? { title: title.slice(0, 200), description: description.slice(0, 400), headings }
      : null;
  } catch {
    return null;
  }
}

export function buildPrompt(brand, urls, summary, lang = DEFAULT_LANGUAGE) {
  return [
    "You help with Generative Engine Optimization (how brands show up in AI answers).",
    `Brand: ${brand}`,
    urls.length ? `Website: ${urls.join(", ")}` : "",
    summary?.title ? `Website title: ${summary.title}` : "",
    summary?.description ? `Website description: ${summary.description}` : "",
    "",
    "Write 6 questions a potential customer might type into an AI assistant (like ChatGPT or Perplexity)",
    "when looking for the kind of product or service this brand offers. Mix 'best X for Y', comparison,",
    "and how-to / problem questions. Do NOT mention the brand name or its website in any question.",
    languageRule(lang),
    "Reply with only the questions, one per line, with no numbering or extra text.",
  ].filter((l) => l !== "").join("\n");
}

// The site's name from its domain: "acme" from shop.acme.com or acme.co.uk.
export function siteName(url) {
  const t = parseTarget(url);
  if (!t) return "";
  const parts = t.host.split(".");
  const n = parts.length;
  const name = n >= 3 && parts[n - 2].length <= 3 && parts[n - 1].length === 2 ? parts[n - 3] : parts[n - 2];
  return name && name.length >= 3 ? name : "";
}

// Cleans the AI's reply into a list of questions, dropping any that name the
// brand (by its name, an alias, or its website's name).
export function parseQuestions(text, brand, { aliases = [], urls = [] } = {}) {
  const banned = [brand, ...aliases, ...urls.map(siteName)].map((x) => x.trim().toLowerCase()).filter((x) => x.length >= 3);
  const named = (l) => banned.some((b) => new RegExp(`(^|[^a-z0-9])${b.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`, "i").test(l));
  const seen = new Set();
  return text.split("\n")
    .map((l) => l.replace(/^\s*(?:[-*•]|\d+[.)])\s*/, "").replace(/^["']|["']$/g, "").replace(/\*\*/g, "").trim())
    .filter((l) => l.length >= 8 && l.length <= 200 && !l.endsWith(":") && !named(l))
    .filter((l) => !seen.has(l.toLowerCase()) && seen.add(l.toLowerCase()))
    .slice(0, 8);
}

export async function suggestQueries(env, { provider, brand, model, urls, apiKey, aliases = [], lang = DEFAULT_LANGUAGE }) {
  const summary = urls.length ? await siteSummary(urls[0]) : null;
  const { text } = await callProvider(env, provider, buildPrompt(brand, urls, summary, lang), model, apiKey, { webSearch: false });
  const questions = parseQuestions(text, brand, { aliases, urls });
  if (questions.length < 2) throw new Error(`${provider} didn't return usable questions. Try again or type your own.`);
  return questions;
}


// ---- questions per page ("Scan my website") ----

export const MAX_PAGES_PER_CALL = 4;

export function buildPagesPrompt(brand, pages, perPage, lang = DEFAULT_LANGUAGE) {
  const blocks = pages.map((p, i) => [
    `Page ${i + 1}: ${p.url}`,
    p.summary?.title ? `  Title: ${p.summary.title}` : "",
    p.summary?.description ? `  Description: ${p.summary.description}` : "",
    p.summary?.headings?.length ? `  Headings: ${p.summary.headings.join(" / ")}` : "",
  ].filter(Boolean).join("\n"));
  return [
    "You help with Generative Engine Optimization (how websites get cited in AI answers).",
    `Brand: ${brand}`,
    "",
    ...blocks,
    "",
    `For each page, write ${perPage} question(s) a real person might ask an AI assistant (like ChatGPT or Perplexity)`,
    "that this page would be a great source for. Write them the way people ask, not as search keywords.",
    "Do NOT mention the brand name or website in any question.",
    languageRule(lang),
    "Reply with one question per line, starting with the page number and a | character, e.g.",
    "1|What is the best way to ...?",
    "No other text.",
  ].join("\n");
}

// "2|How do I ...?" lines -> [{ index, query }]. Drops lines naming the brand.
export function parseNumbered(text, count, brand, opts) {
  const out = [];
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*\**\s*(?:page\s*)?(\d+)\s*\**\s*[|:.)\]-]\s*(.+)$/i);
    if (!m) continue;
    const index = parseInt(m[1], 10) - 1;
    if (index < 0 || index >= count) continue;
    const [query] = parseQuestions(m[2], brand, opts);
    if (query) out.push({ index, query });
  }
  return out;
}

export async function suggestForPages(env, { provider, brand, model, apiKey, aliases = [], urls = [], lang = DEFAULT_LANGUAGE }, pageUrls, perPage) {
  const pages = await Promise.all(pageUrls.map(async (url) => ({ url, summary: await siteSummary(url) })));
  const readable = pages.filter((p) => p.summary);
  if (!readable.length) throw new Error("Couldn't read any of these pages.");
  const { text } = await callProvider(env, provider, buildPagesPrompt(brand, readable, perPage, lang), model, apiKey, { webSearch: false });
  const items = parseNumbered(text, readable.length, brand, { aliases, urls: [...urls, ...pageUrls] })
    .map(({ index, query }) => ({ query, page: readable[index].url, title: readable[index].summary.title || "" }));
  const unreadable = pages.filter((p) => !p.summary).map((p) => p.url);
  if (!items.length) throw new Error(`${provider} didn't return usable questions for these pages.`);
  return { items, unreadable };
}

// ---- rephrase search queries as questions ("Import from Search Console") ----

export const MAX_KEYWORDS_PER_CALL = 25;

export function buildRephrasePrompt(keywords, lang = DEFAULT_LANGUAGE) {
  return [
    "Rewrite each search query below as the natural question a person would type into an AI assistant",
    "(like ChatGPT or Perplexity). Keep the meaning and any specifics (product types, places, years).",
    `${languageRule(lang)} Translate queries written in another language.`,
    "Keep brand names exactly as written. Reply with one line per query, starting with its number and |, e.g.",
    "1|What is the best ...?",
    "No other text.",
    "",
    ...keywords.map((k, i) => `${i + 1}|${k}`),
  ].join("\n");
}

export async function rephraseKeywords(env, { provider, model, apiKey, lang = DEFAULT_LANGUAGE }, keywords) {
  const { text } = await callProvider(env, provider, buildRephrasePrompt(keywords, lang), model, apiKey, { webSearch: false });
  const byIndex = new Map();
  for (const line of text.split("\n")) {
    const m = line.match(/^\s*(\d+)\s*[|:.)]\s*(.+)$/);
    if (!m) continue;
    const i = parseInt(m[1], 10) - 1;
    const q = m[2].replace(/\*\*/g, "").replace(/^["']|["']$/g, "").trim();
    if (i >= 0 && i < keywords.length && q.length >= 5 && q.length <= 250 && !byIndex.has(i)) byIndex.set(i, q);
  }
  // Any query the AI skipped is kept as written.
  return keywords.map((k, i) => ({ keyword: k, query: byIndex.get(i) || k, rephrased: byIndex.has(i) }));
}
