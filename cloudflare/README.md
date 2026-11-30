# AI Citation Tracker on Cloudflare Workers

A cloud version of the dashboard that runs on Cloudflare Workers: no Python,
no server to keep running, and a public URL you can open from anywhere.
The free Workers plan is enough.

It does the same checks as the Streamlit dashboard (`../dashboard.py`) and
has the same report tabs, including **Keywords** (which keywords got your
brand cited, by which AI, using which brand terms). Detection logic is a
line-for-line port of `citation_tracker/detector.py`, and gives identical
results on the smoke-test data.

## How it works

- `public/` is the dashboard (plain HTML/CSS/JS, no build step).
- `src/worker.js` serves it and exposes:
  - `GET /api/config`: which providers have server-side keys
  - `POST /api/check`: asks **one** provider **one** query and returns the citation analysis
- The browser loops over providers × queries, so results stream in live.
  Providers run in parallel; queries for one provider run one after another
  (with the delay you choose) to stay under rate limits.
- Run history for the **Trend** tab is saved in your browser. Use the CSV
  downloads in the **Raw Data** and **Keywords** tabs to keep reports.

## Deploy

You need a free Cloudflare account and Node.js 18+.

```bash
cd cloudflare
npm install
npx wrangler login      # opens a browser to sign in to Cloudflare
npx wrangler deploy
```

Wrangler prints your URL, e.g. `https://ai-citation-tracker.<your-subdomain>.workers.dev`.

(For CI or a headless machine, create an API token with the
"Edit Cloudflare Workers" template at
https://dash.cloudflare.com/profile/api-tokens and set `CLOUDFLARE_API_TOKEN`
instead of running `wrangler login`.)

## API keys: two options

**1. Type them into the dashboard (simplest).** Each key is sent with each
check to your Worker, which passes it straight to the provider. Nothing is
stored on the server. Tick "Remember keys in this browser" to keep them in
your browser's local storage.

**2. Store them on Cloudflare as secrets**, so you don't need to type them:

```bash
npx wrangler secret put APP_PASSWORD        # required for server-side keys
npx wrangler secret put GEMINI_API_KEY      # add any of the ones you have:
npx wrangler secret put OPENAI_API_KEY
npx wrangler secret put ANTHROPIC_API_KEY
npx wrangler secret put PERPLEXITY_API_KEY
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
```

Server-side keys are **only used when `APP_PASSWORD` is set**, and then
every check needs that password. Without it, anyone who found your URL could
spend your API credits.

## "User location is not supported" errors

Workers run in the Cloudflare data center nearest the visitor, and some AI
APIs refuse requests from some regions (Gemini replies `User location is not
supported for the API use`). To avoid that, the Worker makes every AI call
from a small Durable Object pinned to one region, set by `PROVIDER_REGION`
in `wrangler.jsonc` (default `wnam`, western North America). Other options:
`enam`, `sam`, `weur`, `eeur`, `apac`, `oc`, `afr`, `me`, or `off` to call
providers directly from the nearest data center.

To see where your page and AI calls actually run, open
`/api/where?password=<APP_PASSWORD>` (or `/api/where` if no password is set).

## Develop and test locally

```bash
npm install
npm test          # API + detection tests, provider calls are stubbed (free)
npm run dev       # http://localhost:8787
```

For local server-side keys, put them in `cloudflare/.dev.vars`
(git-ignored), e.g. `APP_PASSWORD=dev` and `GEMINI_API_KEY=...`.
