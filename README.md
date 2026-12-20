# Routy

**Routy shows where your LLM spend goes and which requests a cheaper model can handle at the
same quality, measured on your own traffic. It then routes those requests for you.**
Use it hosted (Routy Cloud) or run it in your own environment. Either way it calls providers with
your own keys and stores no prompt or completion text ([what Routy stores](docs/DATA_HANDLING.md)).

## Routy Cloud

The hosted gateway. Sign up on the Routy dashboard, save your provider keys there, create a Routy key,
and change two environment variables. No code change, no SDK to install:

```bash
# OpenAI SDKs
OPENAI_BASE_URL=https://<Routy API origin>/v1
OPENAI_API_KEY=rty_prod_…

# Anthropic SDKs (no /v1: the SDK adds it)
ANTHROPIC_BASE_URL=https://<Routy API origin>
ANTHROPIC_API_KEY=rty_prod_…
```

The dashboard shows both values for your project.

- **Nothing changes at first.** A new environment runs in shadow mode: every request is served by the
  model it names, and Routy records which cheaper model it would have picked and what that would save.
- **Routing mode (Pro, Enterprise):** switch an environment to Routing in the dashboard and a request
  that names a model may be served by a cheaper model of yours instead, but only if that model runs on
  one of your saved keys, supports everything the request uses, has measured quality at least as high
  as the named model's, and costs less. Otherwise, or if it fails before its answer starts, the model
  you named answers. `x-routy-model` says which one did; send `"routing": {"mode": "fixed"}` to keep a
  request on its model ([details](docs/API.md#routy-cloud)).
- **Any model your provider serves works**, listed by Routy or not. Embeddings, files, audio and every
  other `/v1/*` call are passed through.
- **Over your daily limit requests keep working**; they just aren't analysed. Only at ten times the
  limit are they refused.
- **Spend by feature:** send `x-routy-tag: <feature>` with a request.

How it differs from the self-hosted API (base URLs, headers, errors, model names):
[docs/API.md](docs/API.md#routy-cloud). What is stored, where and for how long:
[docs/DATA_HANDLING.md](docs/DATA_HANDLING.md#routy-cloud-hosted).

Everything below is about running Routy yourself, which stays fully supported: the hosted gateway is
this same code in another mode, and self-hosting is the default.

## Routy LLM Spend Audit: how it works (Measure → Route)

1. **Measure: no install in your request path.**
   - You download your provider's usage export. Routy breaks your spend down by model, with
     prompt-cache reads and writes priced separately.
   - You approve about 200 sample requests. Routy replays them on 2–3
     cheaper models **on your machine, with your keys**, and scores the answers against your
     current model.
   - You get a report. Every number is labelled **measured** (from your export) or
     **projected** (what a model move would cost). Nothing is uploaded.
2. **Route: only where the audit showed it holds up.** Point your base URL at Routy. It sends each
   request to the cheapest model that held up for that kind of request. It starts in shadow
   mode, which records its choices without changing any request.

**What it asks of your team:** one usage export, an approved sample, and about 30 minutes of an
engineer's time to run the replay. Afterwards, one step deletes all audit data.

Status: the gateway, the router and the audit tools (`pnpm audit:import`, `audit:replay`,
`audit:report`; see [docs/AUDIT.md](docs/AUDIT.md)) work today. The per-customer quality checks
that Route relies on (`routing.quality.live`: sampled answers judged against a baseline model)
are built and off by default; to install on a server, see [docs/INSTALL.md](docs/INSTALL.md).

## The gateway

Routy is an LLM inference gateway. Applications talk to it in the API they already speak
(OpenAI Chat Completions `POST /v1/chat/completions`, OpenAI Responses `POST /v1/responses`, or
Anthropic Messages `POST /v1/messages`), and Routy resolves the model, calls the configured
upstream provider, streams the result back and records telemetry (latency, tokens, estimated
cost) for every request. It ships:

- OpenAI-compatible Chat Completions API, streaming (SSE) and non-streaming
- OpenAI Responses and Anthropic Messages APIs on the same pipeline (Codex CLI, Claude Code and the
  official SDKs work with only the base URL and key changed; see [docs/API.md](docs/API.md))
- upstreams: any OpenAI-compatible API, plus the native Anthropic Messages API (`"kind": "anthropic"`
  in the providers file; cache reads and writes are recorded with Anthropic's own token counts)
- tool / function calling passthrough (Routy never executes tools)
- provider abstraction with three adapters: generic **OpenAI-compatible**, **NVIDIA NIM** and native **Anthropic**
- model registry with public ids, aliases, capabilities, enable/disable, pricing metadata
- API-key authentication, strict request validation, normalized errors with request ids
- request telemetry persisted to PostgreSQL, cost estimation, passive provider health
- timeouts, client-disconnect cancellation, conservative retries (non-streaming only)

### Routing

A **routing engine** sits on top of the gateway. It does not change explicit-model behaviour:

- `model: "auto"` (or `routy/auto`): Routy picks the model per request. The pipeline is
  deterministic feature extraction, then task classification and complexity estimation,
  then candidate filtering with explicit rejection reasons, then cost, latency and
  quality estimates, then a strategy (`balanced`, `cheapest` or `quality_first`). `cheapest`
  needs verified prices or operator-declared relative costs, and is refused without them.
- shadow mode: compute what routing *would* choose for explicit-model traffic,
  without changing execution
- pre-response fallback to the next-ranked model, and per-model health with a cooldown.
  An explicit model is never replaced unless the client opts in with `routing.fallback_models`
- a `routing_decisions` table, admin analytics endpoints, and a dry-run `POST /v1/routing/explain`
- a reproducible benchmark (24 tasks, dev/holdout split, sandboxed code evaluation)
- an interface for a learned predictor. It is not deployed; see the research doc.

### Session-aware routing for coding agents


- **Sessions.** A session is identified by `routing.session_id`, the `X-Routy-Session-ID` header, or an allowlisted client header (OpenCode 2.x's `x-opencode-session-id`; OpenCode 1.x's `x-session-affinity` / `X-Session-Id`). Sessions are persisted in PostgreSQL.
- **Affinity.** `strict`, `adaptive` (the default) or `disabled`. Switching uses margins, a minimum dwell and a cooldown, and every decision has a recorded explanation. Hard constraints always win.
- **Stalled streams.** A stream commits to the client only at the upstream's first data event (on agent turns: its first content or tool call; reasoning is held until then), so a stall or a reasoning-only cut-off before that falls back to another model. A stall after output started is ended by the idle timeout, and the session's next turn is forced onto another model. See [docs/SESSION_ROUTING.md](docs/SESSION_ROUTING.md).
- **Task phase.** A deterministic task-phase classifier (planning, exploration, implementation, debugging, testing, …) is used as one routing signal.
- **Analytics.** Session analytics, a session explain endpoint, session termination, a sweeper and `pnpm sessions:cleanup`.
- **Cut-off replies.** Agent turns cut off at `max_tokens` (`finish_reason: "length"`, no tool calls) lower a model's routing quality by its recent cut-off rate, and a non-streaming cut-off reply is replaced by the next-ranked model before responding. `max_tokens` is never changed. See [docs/ROUTING_ARCHITECTURE.md](docs/ROUTING_ARCHITECTURE.md).
- **Benchmark v2.** 20 multi-turn agent tasks on repository fixtures (8 dev, 12 holdout) with hidden tests, mutant-based test-generation scoring and session-level metrics. `pnpm bench:session-overhead` measures the in-process cost.

## Docs

- [docs/DATA_HANDLING.md](docs/DATA_HANDLING.md): what Routy stores, for how long, and where your data goes
- [docs/AUDIT.md](docs/AUDIT.md): running the LLM spend audit, step by step
- [docs/INSTALL.md](docs/INSTALL.md): installing Routy on a server (secrets, providers, TLS, spend cap, rollback, upgrades, rotating passwords)
- [docs/API.md](docs/API.md): the HTTP API, self-hosted and Routy Cloud
- [docs/CLOUD.md](docs/CLOUD.md): for Routy's operators: setting up, deploying and operating the hosted gateway
- [docs/CLOUD_CONTRACT.md](docs/CLOUD_CONTRACT.md): the contract between the hosted gateway and its dashboard
- [docs/OPENCODE.md](docs/OPENCODE.md): OpenCode integration
- [docs/BETA_TESTING.md](docs/BETA_TESTING.md): quick-start and feedback template for beta testers
- [docs/ROUTING_ARCHITECTURE.md](docs/ROUTING_ARCHITECTURE.md): how routing works
- [docs/ROUTING_POLICIES.md](docs/ROUTING_POLICIES.md): strategies, constraints and config
- [docs/SESSION_ROUTING.md](docs/SESSION_ROUTING.md): sessions, affinity, task phases, session analytics
- [docs/BENCHMARKING.md](docs/BENCHMARKING.md): the benchmark and its results
- [docs/SPLIT_HYGIENE.md](docs/SPLIT_HYGIENE.md): burned and sealed holdouts, dev validation of fixes, the fresh v4 holdout
- [docs/EXPERIMENT_V3.md](docs/EXPERIMENT_V3.md): the pre-registered session-affinity experiment (dataset v3)
- [docs/RESEARCH_MODEL_INTEGRATION.md](docs/RESEARCH_MODEL_INTEGRATION.md): the research model's status
- [docs/history/](docs/history/): the original phase 1 and phase 2 build specs

## Requirements

- Node.js 22+ (developed on 24) and pnpm
- PostgreSQL 14+ (or run with `TELEMETRY_SINK=log` and no database)
- Credentials for at least one provider (e.g. an NVIDIA NIM API key from build.nvidia.com)

## Quick start

With Docker (Routy and PostgreSQL, nothing else to install):

```bash
cp .env.example .env          # set ROUTY_API_KEY and NVIDIA_NIM_API_KEY
docker compose up -d          # http://127.0.0.1:4000, migrations run on start
```

From source:

```bash
pnpm install
cp .env.example .env          # then edit .env (see below)
pnpm db:setup-test            # creates the databases in DATABASE_URL / TEST_DATABASE_URL and migrates them
pnpm dev                      # http://127.0.0.1:4000 (tsx, reloads on change)
pnpm start                    # production: builds dist/ and runs it with node
```

Minimum `.env`:

```env
ROUTY_API_KEY=<at least 16 chars; clients send this as a Bearer token>
DATABASE_URL=postgresql://postgres:<password>@localhost:5432/routy
NVIDIA_NIM_API_KEY=nvapi-...
```

Generate a gateway key with
`node -e "console.log('routy-' + require('crypto').randomBytes(24).toString('hex'))"`.

Startup fails with a readable message if required configuration is missing. Provider
credentials are optional individually: models of unconfigured providers are hidden from
`/v1/models` and return `503 model_unavailable`.

## Try it

```bash
export ROUTY_API_KEY=...   # PowerShell: $env:ROUTY_API_KEY = "..."

curl http://127.0.0.1:4000/health

curl http://127.0.0.1:4000/v1/models -H "Authorization: Bearer $ROUTY_API_KEY"

curl http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $ROUTY_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"nim-laguna-xs","messages":[{"role":"user","content":"Say hello"}]}'

# Streaming (-N disables curl buffering)
curl -N http://127.0.0.1:4000/v1/chat/completions \
  -H "Authorization: Bearer $ROUTY_API_KEY" -H "Content-Type: application/json" \
  -d '{"model":"nim-laguna-xs","stream":true,"stream_options":{"include_usage":true},
       "messages":[{"role":"user","content":"Count to 5"}]}'
```

Any OpenAI SDK works by pointing `baseURL` at `http://127.0.0.1:4000/v1` and using
`ROUTY_API_KEY` as the API key.

## Configuration

All options are documented in [.env.example](.env.example). The important ones:

| Variable | Default | Purpose |
|---|---|---|
| `ROUTY_API_KEY` | required | Client credential (Bearer token). Separate from provider keys. |
| `TELEMETRY_SINK` | `postgres` | `postgres` persists telemetry; `log` writes it to logs only |
| `DATABASE_URL` | required for postgres sink | Telemetry database |
| `DATABASE_POOL_MAX` | `10` | Connections for the request path (session lookups and saves, telemetry writes) |
| `DATABASE_STATEMENT_TIMEOUT_MS` | `15000` | Server-side `statement_timeout` on that pool (`0` = none) |
| `DATABASE_ANALYTICS_POOL_MAX` | `2` | Separate pool for the routing stats refresh and `/v1/analytics/*`, so heavy reads can't starve the request path |
| `DATABASE_ANALYTICS_STATEMENT_TIMEOUT_MS` | `30000` | `statement_timeout` on the analytics pool |
| `TELEMETRY_MAX_PENDING` | `5000` | Telemetry rows held in memory while the database is slow, per table (`inference_requests` and `routing_decisions` each); beyond it rows are dropped and counted (logged at most every 10 s) |
| `TELEMETRY_RETENTION_DAYS` | `30` | `inference_requests` and `routing_decisions` rows older than this are deleted hourly, in small batches. `0` keeps everything |
| `NVIDIA_NIM_API_KEY` / `NVIDIA_NIM_BASE_URL` | – / hosted NIM | NVIDIA NIM provider (hosted or self-hosted) |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | – / api.openai.com | Generic OpenAI-compatible provider (OpenAI, OpenRouter, vLLM, …) |
| `PROVIDERS_CONFIG_PATH` | – | JSON list of several upstreams, each with `apiKeyEnv` (the name of its key variable). `kind` is `openai-compatible` (default) or `anthropic` for the native Messages API; see `config/providers.example.json` |
| `OPENAI_MAX_TOKENS_FIELD` | `max_completion_tokens` | Use `max_tokens` for servers that do not know the newer field |
| `MODELS_CONFIG_PATH` | `config/models.json` | Model registry file |
| `REQUEST_TIMEOUT_MS` | `60000` | Default upstream timeout. Non-streaming: total time. Streaming: time to the first body byte (headers included), then the max gap between chunks. Models can override it (see Models) |
| `MAX_RETRIES` | `0` | Retries (0–3) for non-streaming requests on 429/5xx/network errors |
| `NVIDIA_NIM_MAX_RPM` | `40` | Requests per minute Routy starts toward NIM (one API key carries every NIM model). `0` = unlimited |
| `NVIDIA_NIM_MAX_CONCURRENT` | `8` | NIM calls in flight at once (a stream counts until it ends). `0` = unlimited |
| `OPENAI_MAX_RPM`, `OPENAI_MAX_CONCURRENT` | `0` | The same limits for the OpenAI-compatible provider. `0` = unlimited |
| `NVIDIA_NIM_RATE_LIMIT_SCOPE`, `OPENAI_RATE_LIMIT_SCOPE` | `model`, `key` | What an upstream 429 limits. `model`: only that model, so automatic routing may fall back to another model of the same provider, and only that model is held for the `Retry-After` (the provider isn't paused). `key`: every model of the provider. See ROUTING_ARCHITECTURE, *Rate limits* |
| `PROVIDER_QUEUE_TIMEOUT_MS` | `20000` | A request over a provider's limits waits this long in Routy's queue, then gets `429 provider_rate_limited` with `Retry-After` |
| `SHUTDOWN_DRAIN_MS` | `15000` | On SIGTERM/SIGINT, how long in-flight requests may finish before they are ended (streams with an in-band `server_shutting_down` error) |
| `SHUTDOWN_TIMEOUT_MS` | `25000` | The process exits by then whatever happens (must be at least the drain + 3 s, for the telemetry flush). Keep it below Docker's `stop_grace_period` (30 s in docker-compose.yml) |
| `LOG_LEVEL`, `LOG_PRETTY` | `info`, `false` | Structured logging (pino). JSON logs are written to stdout asynchronously, each line as soon as the previous write is done (flushed on shutdown and exit), so logging never blocks token streaming |
| `LOG_REQUEST_CONTENT` | `false` | Debug only: log prompts at debug level. Never stored in the database |
| `ROUTING_CONFIG_PATH` | `config/routing.json`; `config/routing.production.json` when `NODE_ENV=production` | Routing engine config (strategies, policy, weights, tiers). For production use `config/routing.production.json`: clients cannot override strategy, constraints, shadow, affinity or fallback |
| `QUALITY_SCORES_PATH` | `config/quality-scores.json` | Benchmark dev-split quality scores (optional) |
| `QUALITY_SEED_REPLAY_PATH` | – | An audit `replay.json` (`pnpm audit:replay`) whose judged rows seed live quality checks at startup (needs `routing.quality.live`) |
| `ROUTY_ADMIN_API_KEY` | falls back to `ROUTY_API_KEY`; **required and must differ** when `NODE_ENV=production` | Bearer key for `/v1/routing/explain` and `/v1/analytics/*` |
| `ROUTY_DAILY_SPEND_CAP_USD` | – (no cap) | Daily ceiling on estimated spend (list prices, UTC day). Over it requests get `429 daily_spend_cap_reached` until midnight UTC. Counts discarded retry attempts; per process, seeded from today's telemetry at startup. Requests in flight when the cap is hit still finish, and a stream cut off before usage is reported is not counted |
| `ROUTY_PASSTHROUGH` | `false` | Kill switch: every request uses the model it names (no routing, shadow, fallback or sessions; routing controls are ignored); `auto` goes to `routing.safeDefaultModel`. Restart to apply |
| `RESEARCH_PREDICTOR_URL` | – | Optional learned predictor (`routy.predictor.v1`); unset = disabled |
| `RESEARCH_PREDICTOR_TIMEOUT_MS` / `RESEARCH_PREDICTOR_SEND_TEXT` | `200` / `false` | Predictor timeout; whether to send prompt text to it |

### Models

`config/models.json` maps public Routy model ids to provider models:

```json
{
  "id": "nim-laguna-xs",
  "aliases": ["laguna-xs"],
  "providerId": "nvidia-nim",
  "providerModelId": "poolside/laguna-xs-2.1",
  "capabilities": { "streaming": true, "toolCalling": true, "jsonMode": false },
  "pricing": null,
  "enabled": true
}
```

- `providerId` is `nvidia-nim`, `openai` (the generic OpenAI-compatible adapter), or the `id` of an
  upstream in `PROVIDERS_CONFIG_PATH`.
- Clients only ever see the public `id` / aliases; upstream ids are never required.
- `pricing` is `null` when the price is unknown, and then no cost is estimated. To
  enable cost estimates add
  `{"inputPerMillionTokens": n, "outputPerMillionTokens": n, "currency": "USD", "version": "...", "source": "<url>"}`
  using a price sheet you have verified. Routy never invents prices. Add
  `cacheReadPerMillionTokens` / `cacheWritePerMillionTokens` for models with prompt caching:
  without them, cached input is priced at the full input price and `cost_status` is
  `estimated_without_cache_prices`.
- Or reference the shipped price sheet instead: `"priceRef": "provider:model"` (e.g.
  `"deepinfra:meta-llama/Llama-3.3-70B-Instruct-Turbo"`) with `pricing` left `null`.
  `config/price-sheet.json` (`PRICE_SHEET_PATH`) holds list prices for models applications
  commonly pay for (OpenAI, Anthropic, Google, DeepInfra), each with `sourceUrl` and
  `verifiedAt`. Check a price against its source before you rely on it: providers change them.
- Capabilities are enforced: e.g. sending `tools` to a model with `toolCalling: false`
  returns `400 capability_not_supported`.
- `timeouts` (optional) overrides `REQUEST_TIMEOUT_MS` for one model, in milliseconds
  (1,000–900,000): `firstByteMs` (streaming: request sent to first body byte),
  `idleMs` (streaming: longest gap between chunks after that, counted only while Routy
  waits on the provider, never while it waits for a slow client to read) and `totalMs`
  (non-streaming: whole response; defaults to the larger of `REQUEST_TIMEOUT_MS` and
  `firstByteMs`). Omitted fields use `REQUEST_TIMEOUT_MS`; without `firstByteMs`, the
  response headers and the first body chunk each get `REQUEST_TIMEOUT_MS`. A timeout returns
  `504 provider_timeout` with a message naming the limit, and automatic routing falls
  back to the next model if nothing was sent yet. The shipped config gives
  `nim-nemotron-ultra` and `nim-minimax-m3.1-flash` `firstByteMs: 120000`,
  `nim-laguna-xs` `firstByteMs` and `idleMs: 120000`, and `nim-nemotron-lightning`
  `firstByteMs: 150000` and `idleMs: 145000`, each more than 10% above that model's p99
  slowest turn in the v2 holdout; the rest use the default. A streaming response is held back for its first data event for twice
  `REQUEST_TIMEOUT_MS`, or 10 s longer than the largest `firstByteMs` if that is more, so a
  slow first byte still times out and falls back before anything is sent.
  A 504 whose message is the generic "did not respond in time" came from the provider's
  own gateway, not from these limits: raising them does not prevent it.

The shipped NIM models were checked against the live NIM catalogue for tool calling.
Two models that were overloaded or timed out are registered with `enabled: false`.

### Adding a provider

1. Implement `LLMProvider` (`src/core/providers/provider.interface.ts`). For
   OpenAI-compatible APIs, extend or configure `OpenAICompatibleProvider` (see
   `nvidia-nim.provider.ts`, which is ~20 lines).
2. Register it in `createProviderRegistryFromEnv` (`src/core/providers/provider-registry.ts`)
   when its credentials are present, and add its env vars to `src/config/env.ts`.
3. Add models with the new `providerId` to `config/models.json`.

## Telemetry

Every authenticated inference request (`/v1/chat/completions`, `/v1/responses`, `/v1/messages`) produces one row in
`inference_requests`. Each row holds: requested and resolved model, provider, streaming
flag, status, HTTP and upstream status, error code, finish reason, tool-call count,
retries, client disconnects, whether the request carried tools, input/output/total/reasoning/cached tokens, usage source,
latency, time to first token, generation time, estimated cost, pricing version and
snapshot, and a `metadata` jsonb column for future routing experiments.

Rows are written off the response path in micro-batches (one multi-row `INSERT` per 100
rows or 200 ms), for `inference_requests` and `routing_decisions` alike. If the database
cannot keep up, at most 5000 rows wait in memory; beyond that, rows are dropped and the
drop is logged. Graceful shutdown flushes what is buffered.

- Token counts are only ever provider-reported (`usage_source = 'provider'`). If the
  provider reports nothing they are `NULL` (`usage_source = 'unavailable'`). Counts are
  never estimated from characters.
- `estimated_cost_usd` is computed from configured list prices. It is **not** the
  provider's billed amount. `cost_status` explains a `NULL` cost (`pricing_unknown` or
  `usage_unavailable`). Cost = uncached input × input price + cache reads × cache-read price
  + cache writes × cache-write price + output × output price.
- `input_tokens` counts every prompt token, cache reads (`cached_input_tokens`) and cache
  writes (`cache_write_input_tokens`) included, as OpenAI reports it. Anthropic reports
  `input_tokens` without them; Routy adds them on the way in and subtracts them again in
  Anthropic-format responses.
- Prompts and completions are never stored.
- Time to first token is measured to the first output delta, including reasoning deltas.

```sql
select resolved_model, count(*), avg(latency_ms), avg(ttft_ms), sum(output_tokens)
from inference_requests where status = 'success' group by 1;
```

Routed and shadow requests also get one `routing_decisions` row each. It holds the
decision, the estimates, the candidate evaluations, the fallback chain and the actual
outcome, but no prompt text. It joins to `inference_requests` on `request_id`. See
[docs/ROUTING_ARCHITECTURE.md](docs/ROUTING_ARCHITECTURE.md).

## Development

```bash
pnpm typecheck
pnpm test            # unit + provider contract + integration; no external API calls
pnpm smoke           # REAL provider calls through a running gateway (pnpm dev first)
pnpm smoke -- --model auto           # automatic routing smoke test
pnpm bench ...       # REAL benchmark through a running gateway (docs/BENCHMARKING.md)
pnpm bench:routing-overhead          # in-process routing decision latency
pnpm bench:streaming                 # in-process per-token streaming cost (CPU per token, socket writes)
pnpm db:generate     # after editing src/database/schema.ts
pnpm db:migrate
```

The automated suite uses a mock upstream HTTP server and never calls paid APIs. The
Postgres persistence tests run when `TEST_DATABASE_URL` is set (they truncate that
database) and are skipped otherwise.

Test files run in parallel, except those on the shared test database: name such a file
`*.pg.test.ts` (or `*persistence*.test.ts`) and it runs in the serial `postgres` project
(`vitest.config.ts`); `tests/unit/test-layout.test.ts` fails otherwise. To simulate a stalled
provider, hold the mock upstream's response with `holdUntilClosed(res)` and use short limits
instead of sleeping: no test sleeps longer than 200 ms. The full suite takes about 10 s.

**Git hooks** (husky, installed by `pnpm install`):

- **pre-commit:** runs `pnpm typecheck` and the tests related to the staged files.
- **pre-push:** runs `pnpm verify`, which is exactly what CI runs: typecheck, the full test
  suite and the build. It includes the Postgres tests: if `TEST_DATABASE_URL` is unset, it starts
  a throwaway `postgres:16-alpine` container, so Docker must be running.
  - Set `ROUTY_VERIFY_SKIP_PG=1` to run without the Postgres tests.
  - Use `--no-verify` to skip a hook once.

**CI** (`.github/workflows/ci.yml`) runs on pull requests to `dev` and `main` and on pushes to
those two branches, once per push: a feature branch is checked through its pull request, and a
newer push cancels the older run.

### Layout

```
src/
  api/            HTTP layer: routes, auth, request-id, error handler, Zod schemas, OpenAI serializers
  core/inference/ orchestration (InferenceService), normalized types, per-request tracker
  core/models/    model registry
  core/providers/ provider interface, OpenAI-compatible + NIM adapters, registry, health tracker
  core/routing/   routing engine: features, classifier, complexity, candidates, estimators,
                  strategies, decision builder, predictor interface, fallback, RoutingService
  analytics/      routing analytics queries
  cloud/          Routy Cloud (ROUTY_MODE=cloud): tenants, their keys and credentials, limits, retention
  core/streaming/ upstream SSE parser, downstream SSE writer
  observability/  logger, telemetry sinks
  pricing/        cost estimator
  database/       Drizzle schema, client, migrations runner
config/ (models.json, routing.json, quality-scores.json), drizzle/ (SQL migrations),
scripts/ (migrate, db setup, smoke test), benchmarks/ (dataset, runner, results), tests/
```

The normalized types in `core/inference/inference.types.ts` are independent of any
provider SDK and of the OpenAI wire format. The Chat Completions, Responses and Anthropic Messages
endpoints are API adapters over the same `InferenceService`.
