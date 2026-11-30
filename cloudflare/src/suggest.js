// suggest.js — suggests keywords (buyer questions) to test when you don't
// have your own. Reads your website's title and description for context, then
// asks one of your AI providers for questions that do NOT name your brand, so
// the test shows whether AI recommends you unprompted.

import { callProvider } from "./proxy.js";
import { parseTarget } from "./urls.js";

const MAX_PAGE_BYTES = 300_000;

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
    return title || description ? { title: title.slice(0, 200), description: description.slice(0, 400) } : null;
  } catch {
    return null;
  }
}

export function buildPrompt(brand, urls, summary) {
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

export async function suggestQueries(env, { provider, brand, model, urls, apiKey, aliases = [] }) {
  const summary = urls.length ? await siteSummary(urls[0]) : null;
  const { text } = await callProvider(env, provider, buildPrompt(brand, urls, summary), model, apiKey, { webSearch: false });
  const questions = parseQuestions(text, brand, { aliases, urls });
  if (questions.length < 2) throw new Error(`${provider} didn't return usable questions. Try again or type your own.`);
  return questions;
}
