# Free LLM Router

[![npm version](https://img.shields.io/npm/v/free-llm-router.svg)](https://www.npmjs.com/package/free-llm-router)
[![GitHub](https://img.shields.io/badge/GitHub-YeomanYe%2Ffree--llm--router-blue?logo=github)](https://github.com/YeomanYe/free-llm-router)

Config-driven Node.js router for free and low-cost LLM providers. Can be imported as a library or invoked as a CLI (`flr`).

> **Source & issues:** <https://github.com/YeomanYe/free-llm-router>

The project intentionally does not try to scrape or bypass provider policies. Provider APIs often do not expose whether a model is free, so free eligibility is a mix of discovery plus your maintained static policy metadata.

## Features

- OpenAI-compatible free-quota providers: OpenRouter, Groq, Google (Gemini OpenAI endpoint), Mistral, Hugging Face Router, GitHub Models, Cerebras, Z.AI (智谱 GLM), and similar providers.
- Cloudflare Workers AI support through the Cloudflare chat completions endpoint.
- Model discovery through `/models` where providers support it.
- Static free-model metadata for providers that do not expose reliable free flags.
- Nine-tier classification (`high-1` … `low-3`, three sub-tiers per band).
- Retry and fallback across providers.

## Install

Install the package in your application:

```bash
npm install free-llm-router
```

For local development in this repository:

```bash
npm install
cp router.config.example.json router.config.json
```

Fill in the keys you actually want to use. Delete providers you do not use from `router.config.json`.

Configuration values such as `"env/OPEN_ROUTER_API_KEY"` are resolved from `process.env`. Load environment variables in the consuming application if you keep keys in a `.env` file.

Numeric-suffixed variables are picked up as fallback keys automatically. If both `OPEN_ROUTER_API_KEY` and `OPEN_ROUTER_API_KEY2` are set, the router creates two provider instances (`openrouter` and `openrouter#2`) and falls back to the next one when the previous fails. The walk stops at the first gap (`KEY`, `KEY2`, `KEY3`, ...).

## Use In A Node Project

```ts
import { createRouterFromFile } from "free-llm-router";

const router = await createRouterFromFile("router.config.json");

const response = await router.chat({
  tier: "high-1",
  messages: [{ role: "user", content: "Summarize free model routing in one sentence" }]
});

console.log(response.content);
```

Alongside `chat` (sequential fallback) the router also exposes two parallel primitives:

```ts
// Fire every matching candidate in parallel, resolve with the first success.
const fastest = await router.chatRace({ tier: "medium-1", messages });

// Fire every matching candidate in parallel, return per-candidate {response, error}.
const compared = await router.chatAll({ tier: "medium-1", messages });
```

Every call is tallied into an in-memory usage counter:

```ts
router.getUsage();                    // { [providerName]: UsageStats }
router.getUsage({ by: "model" });     // { [`${provider}/${modelId}`]: UsageStats }
router.resetUsage();                  // clear the counters
```

`UsageStats` tracks `requests`, `successes`, `errors`, `promptTokens`, `completionTokens`, `totalTokens`. Every provider HTTP attempt (including retries) increments `requests`, so the number aligns with what the provider bills.

Those counters live in memory and reset when the process exits (they also drive routing — cooldown, latency-aware sorting). To keep usage **across runs**, pass a `UsageStore`: the router then appends one entry per call to it in addition to the in-memory tally. A file-backed store ships in the box, and the pure `aggregate()` function turns raw entries into a report — the same shape the CLI renders and a future dashboard could serve:

```ts
import { createRouterFromConfig, FileUsageStore } from "free-llm-router";

const usageStore = new FileUsageStore();                 // ~/.flr/usage.jsonl by default
const router = createRouterFromConfig(config, { usageStore });

// later, anywhere (even another process reading the same file):
const report = await usageStore.query({ by: "model", since: Date.now() - 7 * 864e5 });
report.rows;   // per-model totals, sorted by tokens
report.daily;  // per-day time-series (requests / successes / errors / tokens)
```

`UsageStore` is an interface (`record` / `query` / `reset`), so you can back it with a database instead. The default `FileUsageStore` is append-only JSONL — safe for concurrent `race`/`broadcast` fan-out and multiple `flr` processes writing the same file. The library core never touches the filesystem unless you opt in, so pure/Workers use is unchanged.

## CLI

The package installs a `flr` binary. Point it at a config and (optionally) an env file:

```bash
# One-shot chat, tier fallback picks the best available model
flr chat --config router.config.example.json --env-file ~/.env "Explain routers in one sentence"

# Force a specific tier or model
flr chat --tier medium-1 "..."
flr chat --model bigmodel/glm-4.5-flash "..."

# Ordered sequences: walk the list, first success wins
flr chat --models "bigmodel/glm-4-flash,cloudflare/@cf/openai/gpt-oss-20b" "..."
flr chat --providers "bigmodel,cloudflare,openrouter" --tier medium-1 "..."

# Preferred prefix + fall through to the rest of the tier pool if all preferred fail
flr chat --providers "bigmodel" --fallback-to-rest --tier medium-1 "..."

# Fire every candidate in parallel and return whoever answers first
flr race --tier medium-1 "..."
flr race --providers "bigmodel,cloudflare" "..."

# Fan-out to one model per provider (top qualityScore) instead of every model
flr broadcast --per-provider --tier medium-1 "..."
flr race --per-provider "..."

# In-run usage report (broadcast always prints, chat/race opt-in via --stats)
flr chat --stats --model bigmodel/glm-4-flash "..."
flr broadcast --stats-by model "..."     # switch aggregation to per-model

# Multi-dimensional model selection
flr chat --min-quality 0.7 --min-ctx 128000 "..."
flr chat --sort-by quality --fallback-to-rest "..."
flr chat --max-latency 2000 "..."                  # uses observed avg from usage
flr chat --max-input-cost 0.3 --sort-by cost "..." # $/million input tokens
flr chat --include-cooling "..."                   # opt back in to models under 60s cooldown

# Enumerate every callable model, grouped by provider
flr models
flr models --json

# Send one prompt to every free model and print each response
flr broadcast "用一句话中文自我介绍并说出你是什么模型"
flr broadcast --tier medium-1 --timeout 30000 "hi"
```

During local development the same commands are available via `npm run cli -- <args>`, which shells to `tsx src/cli.ts` and skips the build step.

### Env file resolution

Set once, use everywhere. The CLI walks these sources top-down and keeps the first value for each key; anything already exported in `process.env` beats every file:

1. `--env-file <path>` — explicit CLI args (repeatable)
2. `./.env` — project-local
3. `$FLR_ENV_FILE` — path from the shell env var; put this in your rc file to point at a shared secrets file, e.g. `export FLR_ENV_FILE=$HOME/Documents/knowledge/local/.env`
4. `~/.flr/env` — conventional user default; create the file or symlink to your secrets file (`ln -s ~/Documents/knowledge/local/.env ~/.flr/env`)

Once either 3 or 4 is set up, `flr chat "..."` works without any extra flags.

### Usage stats (persisted across runs)

`chat` / `stream` / `race` / `broadcast` append every call to `~/.flr/usage.jsonl` (override with `--usage-file` or `$FLR_USAGE_FILE`; disable per run with `--no-usage`). `flr stats` reads that log back — so you get a cross-run view of which models you actually use and how many tokens they burn, even for calls that failed.

```bash
flr stats                      # totals by provider, most tokens first
flr stats --by model           # break down per provider/model
flr stats --since 7d           # only the last 7d (also 24h, 30m)
flr stats --daily              # add the per-day time-series
flr stats --json               # machine-readable aggregate (rows + daily + totals)
flr stats --reset              # clear the log
```

This differs from `--stats`, which prints only the *current* run's in-memory tally. `flr stats` is the historical view.

### Quota / free-tier availability

```bash
flr quota                # per-provider balance + free-tier policy
flr quota --probe        # + send a 1-token chat to detect ok / 429 / 403 right now
flr quota --json         # machine-readable output
```

The command probes two provider APIs directly (OpenRouter `/auth/key`, Vercel AI Gateway `/credits`) and reports every other provider from a hard-coded free-tier policy table (Groq, Gemini, Cerebras, BigModel, NVIDIA, Cloudflare, etc). With `--probe` it also sends one `max_tokens: 1` call to each provider's first `free: true` static model to distinguish "policy says it's free" from "actually callable right now".

## Provider Notes

OpenAI-compatible providers use:

```json
{
  "type": "openai-compatible",
  "name": "openrouter",
  "baseUrl": "https://openrouter.ai/api/v1",
  "apiKey": "env/OPEN_ROUTER_API_KEY",
  "freeModelPatterns": [":free"],
  "staticModels": [
    {
      "id": "meta-llama/llama-3.3-70b-instruct:free",
      "free": true,
      "contextWindow": 131072,
      "qualityScore": 0.82
    }
  ]
}
```

Cloudflare Workers AI uses account credentials instead of per-model keys. `accountId` is optional — if omitted, the router calls `GET /accounts` with the token and uses the first account it returns:

```json
{
  "type": "cloudflare-workers-ai",
  "apiToken": "env/CLOUDFLARE_API_TOKEN",
  "staticModels": [
    {
      "id": "@cf/meta/llama-3.1-8b-instruct",
      "free": true,
      "contextWindow": 8192,
      "qualityScore": 0.55
    }
  ]
}
```

## Tiering

Models are scored from:

- `qualityScore`
- `contextWindow`
- chat/tool/vision capabilities
- rough rate-limit metadata

The score maps into nine tiers arranged best-to-worst, three sub-tiers per band:

- `high-1` `high-2` `high-3` (score ≥ 10 / 8 / 7)
- `medium-1` `medium-2` `medium-3` (score = 6 / 5 / 4)
- `low-1` `low-2` `low-3` (score = 3 / 2 / ≤ 1)

Within a band the lower suffix is the stronger model. `fallback.tiers` defaults to all nine in order, so the router walks from `high-1` down to `low-3`.

You should tune `qualityScore` and `staticModels` for your own model list. Provider APIs do not consistently expose benchmark quality or free quota status.

## Limitations

- Streaming is not implemented in this MVP.
- Tool calling is not normalized yet.
- Cloudflare model discovery is static by default; keep the model catalog in config.
- Free quota and availability are policy facts, not protocol facts. Keep your policy metadata up to date.
