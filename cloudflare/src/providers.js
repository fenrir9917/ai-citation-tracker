// providers.js — one call per AI platform (port of citation_tracker/providers.py).
//
// Every provider returns { text, sources }, where sources is the list of web
// pages the AI said it used: [{ url, title }]. Perplexity always searches the
// web; Gemini and Claude do when webSearch is on; OpenAI returns sources with
// its search models (e.g. gpt-4o-search-preview).

const dedupe = (sources) => {
  const seen = new Set();
  return sources.filter((s) => s && s.url && !seen.has(s.url) && seen.add(s.url));
};

const chatCompletions = (url) => ({
  url: () => url,
  headers: (key) => ({ Authorization: `Bearer ${key}` }),
  body: (prompt, model) => ({
    model,
    messages: [{ role: "user", content: prompt }],
    // Search models (e.g. gpt-4o-search-preview) reject sampling settings.
    ...(/search/i.test(model) ? {} : { temperature: 0.7 }),
    max_tokens: 800,
  }),
  parse: (d) => {
    const msg = d.choices[0].message;
    const sources = (msg.annotations || [])
      .filter((a) => a.type === "url_citation" && a.url_citation)
      .map((a) => ({ url: a.url_citation.url, title: a.url_citation.title || "" }));
    return { text: msg.content || "", sources: dedupe(sources) };
  },
});

export const PROVIDERS = {
  openai: { label: "ChatGPT (OpenAI)", secret: "OPENAI_API_KEY", defaultModel: "gpt-4o-mini",
    ...chatCompletions("https://api.openai.com/v1/chat/completions") },

  anthropic: {
    label: "Claude (Anthropic)", secret: "ANTHROPIC_API_KEY", defaultModel: "claude-haiku-5-5",
    url: () => "https://api.anthropic.com/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: (prompt, model, { webSearch = false } = {}) => ({
      model,
      max_tokens: webSearch ? 1500 : 800,
      messages: [{ role: "user", content: prompt }],
      ...(webSearch ? { tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 3 }] } : {}),
    }),
    parse: (d) => {
      const blocks = d.content || [];
      const text = blocks.filter((b) => b.type === "text").map((b) => b.text).join("");
      const sources = [];
      for (const b of blocks) {
        for (const c of b.citations || []) if (c.url) sources.push({ url: c.url, title: c.title || "" });
        if (b.type === "web_search_tool_result" && Array.isArray(b.content)) {
          for (const r of b.content) if (r.url) sources.push({ url: r.url, title: r.title || "" });
        }
      }
      return { text, sources: dedupe(sources) };
    },
  },

  perplexity: {
    label: "Perplexity", secret: "PERPLEXITY_API_KEY", defaultModel: "sonar",
    url: () => "https://api.perplexity.ai/chat/completions",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    body: (prompt, model) => ({ model, messages: [{ role: "user", content: prompt }] }),
    parse: (d) => {
      const sources = (d.search_results || []).map((r) => ({ url: r.url, title: r.title || "" }));
      for (const u of d.citations || []) if (typeof u === "string") sources.push({ url: u, title: "" });
      return { text: d.choices[0].message.content || "", sources: dedupe(sources) };
    },
  },

  gemini: {
    label: "Gemini (Google)", secret: "GEMINI_API_KEY", defaultModel: "gemini-3.8-flash",
    url: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: (key) => ({ "x-goog-api-key": key }),
    // lowThinking keeps thinking models fast; webSearch turns on Google Search
    // grounding (like AI Overviews). Both are dropped automatically if a model
    // rejects them.
    body: (prompt, model, { lowThinking = true, webSearch = false } = {}) => ({
      contents: [{ parts: [{ text: prompt }] }],
      ...(webSearch ? { tools: [{ google_search: {} }] } : {}),
      ...(lowThinking ? { generationConfig: { thinkingConfig: { thinkingLevel: "low" } } } : {}),
    }),
    parse: (d) => {
      const cand = d.candidates[0];
      const text = (cand.content?.parts || []).map((p) => p.text || "").join("");
      // Grounding links are Google redirect URLs; the title holds the site's domain.
      const sources = (cand.groundingMetadata?.groundingChunks || [])
        .filter((c) => c.web?.uri)
        .map((c) => ({ url: c.web.uri, title: c.web.title || "" }));
      return { text, sources: dedupe(sources) };
    },
  },

  groq: { label: "Groq", secret: "GROQ_API_KEY", defaultModel: "llama-3.3-70b-versatile", testingOnly: true,
    ...chatCompletions("https://api.groq.com/openai/v1/chat/completions") },
  openrouter: { label: "OpenRouter", secret: "OPENROUTER_API_KEY",
    defaultModel: "meta-llama/llama-3.1-8b-instruct:free", testingOnly: true,
    ...chatCompletions("https://openrouter.ai/api/v1/chat/completions") },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export const DEFAULT_TIMEOUT_MS = 150000;

// Calls the provider, retrying on 429 with backoff (4s, 8s, 16s).
// Returns { text, sources }.
export async function queryProvider(name, prompt, model, apiKey,
    { retries = 3, baseDelayMs = 4000, timeoutMs = DEFAULT_TIMEOUT_MS, webSearch = false } = {}) {
  const p = PROVIDERS[name];
  const opts = { lowThinking: true, webSearch };
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    let resp;
    try {
      resp = await fetch(p.url(model), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...p.headers(apiKey) },
        body: JSON.stringify(p.body(prompt, model, opts)),
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      console.log(JSON.stringify({ provider: name, model, outcome: "network-error", error: String(e), ms: Date.now() - started }));
      if (e?.name === "TimeoutError" || e?.name === "AbortError") {
        throw new Error(`No answer from ${name} (${model}) within ${Math.round(timeoutMs / 1000)}s. ` +
          "The model may be slow or overloaded. Try again, or try a faster model.");
      }
      throw e;
    }
    console.log(JSON.stringify({ provider: name, model, webSearch: opts.webSearch, status: resp.status, ms: Date.now() - started }));

    if (resp.status === 429 && attempt < retries) {
      await sleep(baseDelayMs * 2 ** attempt);
      continue;
    }
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 300);
      // Optional features a model or account may not support: drop them and retry.
      if (resp.status === 400 && opts.lowThinking && name === "gemini" && /thinking/i.test(detail)) {
        opts.lowThinking = false;
        continue;
      }
      if ([400, 403].includes(resp.status) && opts.webSearch && /search|tool|grounding/i.test(detail)) {
        opts.webSearch = false;
        continue;
      }
      throw new Error(`${resp.status} ${resp.statusText} from ${name}: ${detail}`);
    }
    const data = await resp.json();
    try {
      const out = p.parse(data);
      return { text: out.text || "", sources: out.sources || [] };
    } catch {
      throw new Error(`Unexpected response shape from ${name}: ${JSON.stringify(data).slice(0, 300)}`);
    }
  }
}
