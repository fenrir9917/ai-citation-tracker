// providers.js — one call per AI platform (port of citation_tracker/providers.py).

const chatCompletions = (url) => ({
  url: () => url,
  headers: (key) => ({ Authorization: `Bearer ${key}` }),
  body: (prompt, model) => ({
    model,
    messages: [{ role: "user", content: prompt }],
    temperature: 0.7,
    max_tokens: 800,
  }),
  parse: (d) => d.choices[0].message.content,
});

export const PROVIDERS = {
  openai: { label: "ChatGPT (OpenAI)", secret: "OPENAI_API_KEY", defaultModel: "gpt-4o-mini",
    ...chatCompletions("https://api.openai.com/v1/chat/completions") },
  anthropic: {
    label: "Claude (Anthropic)", secret: "ANTHROPIC_API_KEY", defaultModel: "claude-haiku-5-5",
    url: () => "https://api.anthropic.com/v1/messages",
    headers: (key) => ({ "x-api-key": key, "anthropic-version": "2023-06-01" }),
    body: (prompt, model) => ({ model, max_tokens: 800, messages: [{ role: "user", content: prompt }] }),
    parse: (d) => (d.content || []).filter((b) => b.type === "text").map((b) => b.text).join("\n"),
  },
  perplexity: {
    label: "Perplexity", secret: "PERPLEXITY_API_KEY", defaultModel: "sonar",
    url: () => "https://api.perplexity.ai/chat/completions",
    headers: (key) => ({ Authorization: `Bearer ${key}` }),
    body: (prompt, model) => ({ model, messages: [{ role: "user", content: prompt }] }),
    parse: (d) => d.choices[0].message.content,
  },
  gemini: {
    label: "Gemini (Google)", secret: "GEMINI_API_KEY", defaultModel: "gemini-3.8-flash",
    url: (model) => `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
    headers: (key) => ({ "x-goog-api-key": key }),
    body: (prompt) => ({ contents: [{ parts: [{ text: prompt }] }] }),
    parse: (d) => d.candidates[0].content.parts.map((p) => p.text || "").join("\n"),
  },
  groq: { label: "Groq", secret: "GROQ_API_KEY", defaultModel: "llama-3.3-70b-versatile", testingOnly: true,
    ...chatCompletions("https://api.groq.com/openai/v1/chat/completions") },
  openrouter: { label: "OpenRouter", secret: "OPENROUTER_API_KEY",
    defaultModel: "meta-llama/llama-3.1-8b-instruct:free", testingOnly: true,
    ...chatCompletions("https://openrouter.ai/api/v1/chat/completions") },
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Calls the provider, retrying on 429 with backoff (4s, 8s, 16s).
export async function queryProvider(name, prompt, model, apiKey, { retries = 3, baseDelayMs = 4000 } = {}) {
  const p = PROVIDERS[name];
  for (let attempt = 0; ; attempt++) {
    const resp = await fetch(p.url(model), {
      method: "POST",
      headers: { "Content-Type": "application/json", ...p.headers(apiKey) },
      body: JSON.stringify(p.body(prompt, model)),
      signal: AbortSignal.timeout(60000),
    });
    if (resp.status === 429 && attempt < retries) {
      await sleep(baseDelayMs * 2 ** attempt);
      continue;
    }
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 300);
      throw new Error(`${resp.status} ${resp.statusText} from ${name}: ${detail}`);
    }
    const data = await resp.json();
    try {
      return p.parse(data) || "";
    } catch {
      throw new Error(`Unexpected response shape from ${name}: ${JSON.stringify(data).slice(0, 300)}`);
    }
  }
}
