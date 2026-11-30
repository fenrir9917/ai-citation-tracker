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
    // Ask thinking models to keep reasoning short, so answers come back in
    // seconds rather than minutes. Dropped automatically if a model rejects it.
    body: (prompt, model, { lowThinking = true } = {}) => ({
      contents: [{ parts: [{ text: prompt }] }],
      ...(lowThinking ? { generationConfig: { thinkingConfig: { thinkingLevel: "low" } } } : {}),
    }),
    parse: (d) => d.candidates[0].content.parts.map((p) => p.text || "").join("\n"),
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
export async function queryProvider(name, prompt, model, apiKey,
    { retries = 3, baseDelayMs = 4000, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const p = PROVIDERS[name];
  let lowThinking = true;
  for (let attempt = 0; ; attempt++) {
    const started = Date.now();
    let resp;
    try {
      resp = await fetch(p.url(model), {
        method: "POST",
        headers: { "Content-Type": "application/json", ...p.headers(apiKey) },
        body: JSON.stringify(p.body(prompt, model, { lowThinking })),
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
    console.log(JSON.stringify({ provider: name, model, status: resp.status, ms: Date.now() - started }));

    if (resp.status === 429 && attempt < retries) {
      await sleep(baseDelayMs * 2 ** attempt);
      continue;
    }
    if (!resp.ok) {
      const detail = (await resp.text()).slice(0, 300);
      if (resp.status === 400 && lowThinking && /thinking/i.test(detail)) {
        lowThinking = false; // this model doesn't take the thinking setting; retry without it
        continue;
      }
      throw new Error(`${resp.status} ${resp.statusText} from ${name}: ${detail}`);
    }
    const data = await resp.json();
    let text;
    try {
      text = p.parse(data) || "";
    } catch {
      throw new Error(`Unexpected response shape from ${name}: ${JSON.stringify(data).slice(0, 300)}`);
    }
    return text;
  }
}
