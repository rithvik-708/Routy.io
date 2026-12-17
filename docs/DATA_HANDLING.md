# Data handling

What Routy stores, for how long, what it logs, and where your data goes. Each claim cites the code that makes it true. If you find a claim the code does not back, it is a bug: please open an issue.

There are two ways to use Routy, and they handle data differently:

- **Self-hosted**: Routy runs in your environment. That is what this page describes, up to the last section.
- **[Routy Cloud](#routy-cloud-hosted)**: we run the gateway for you, so your requests pass through our servers. The last section covers it.

## In short (self-hosted)

- Routy runs **in your environment** (your machine, VPC or container host) and writes to **your** Postgres. Nothing is sent to Routy or its authors.
- **No prompt or completion text is stored** in the database. Only metadata (model, token counts, latency, cost estimate, status) and derived counts and flags are stored.
- Request content is **not logged** unless you turn on two settings yourself.
- Your provider API keys stay in your environment variables. They are sent only to the provider they belong to, and they are redacted from logs.
- Telemetry rows are deleted after **30 days** by default.

## Where request data goes

| Destination | What is sent | When |
|---|---|---|
| The upstream provider you configured (OpenAI-compatible URL, NVIDIA NIM, Anthropic) | The full request, as any LLM client sends it | Every request |
| Your Postgres (`DATABASE_URL`) | Metadata only (see below) | Every request, unless `TELEMETRY_SINK=log` |
| Your stdout logs | Request lines and a telemetry summary. No content unless you opt in (see Logs) | Every request |
| Your baseline and judge models (live quality checks) | A sampled request (`routing.quality.live.sampleRate`, default 2%) and the answer it got, sent to `baselineModel` and `judgeModel` on your own configured providers, after the client has its answer | Only if you set `routing.quality.live.enabled` (off by default) |
| A research predictor service | Counts, flags, the task category and the candidate models. The latest user message (≤ 8,000 chars) is sent **only** if `RESEARCH_PREDICTOR_SEND_TEXT=true` | Only if you set `RESEARCH_PREDICTOR_URL` (unset by default) |

Sources: provider calls in `src/core/providers/openai-compatible.provider.ts`; predictor body and the text opt-in in `src/core/routing/prediction/research-model.adapter.ts:70-86`; defaults in `src/config/env.ts:69-71` (URL unset, `RESEARCH_PREDICTOR_SEND_TEXT` false).

## What is stored

Four tables, all in `src/database/schema.ts`. None has a column for prompt, message, completion or tool-output text.

| Table | One row per | Holds | Source |
|---|---|---|---|
| `inference_requests` | request | request id; requested, resolved and provider model; status, HTTP and error codes; finish reason; tool-call count; token counts (input, output, reasoning, cached); latency and time to first token; estimated cost and the price used; API format; session id; timestamps | `schema.ts:17-88` |
| `routing_decisions` | routing decision | mode and strategy; selected and executed model; task category and complexity; estimated tokens, cost and latency; per-candidate scores and rejection reasons; fallback chain; shadow deltas; session action and task phase | `schema.ts:93-188` |
| `quality_checks` | live quality check (only with `routing.quality.live`) | request and decision id; served, baseline and judge model ids; task category; judge score 1-5 and pass/fail; rubric version | `src/database/schema.ts` (`qualityChecks`), written by `src/observability/quality-check.sink.ts` |
| `routing_sessions` | agent session | session id and its source; current model and phase; counters (requests, switches, errors, tokens, latency); recent turns (model, ok, error code, latency, token and tool-call counts); up to 8 labels you send yourself | `schema.ts:192-251` |

Details worth knowing:

- **Features are numbers and flags, not text.** The `features` column holds message counts, character counts, token estimates and booleans such as `containsCode` or `extractionIntent`. The type has no free-text fields: `src/core/routing/features/feature.types.ts:6-98`.
- **`metadata`** holds the routing decision id, mode and strategy, fallback model ids, the session id and its source, and whether a stream started: `src/api/routes/inference-route.ts:246-288, :477`, `src/core/routing/routing.service.ts:168`.
- **Values you send in requests.** The session id (1-128 chars of `A-Z a-z 0-9 . _ : -`: `src/core/sessions/session-id.ts:31`) and `routing.session_metadata` labels (≤ 8 keys, values ≤ 64 chars: `src/api/schemas/chat-completion.schema.ts:100-106`; stored as `task_metadata`: `src/core/sessions/session-manager.ts:325-326`) are stored as given. Don't put personal data in them.
- **Costs are estimates** from configured list prices. They are not your provider's billed amount: `schema.ts:66-67`.

## How long it is kept

- `inference_requests`, `routing_decisions` and `quality_checks` rows older than `TELEMETRY_RETENTION_DAYS` (default **30**; `0` = keep forever) are deleted hourly, in batches, off the request path: `src/config/env.ts:49-50`, `src/observability/telemetry-retention.ts:15-92`, started in `src/server.ts:83`.
- Ended sessions are deleted after `session.retentionDays` (default **30**) in the routing config: `src/core/routing/routing.config.ts:132`, `src/core/sessions/session-manager.ts:541-542`.
- With `TELEMETRY_SINK=log`, no database is used and telemetry goes to stdout only: `src/config/env.ts:38`, `:105-111`.

To delete everything at once, drop the Postgres database (or its volume) that `DATABASE_URL` points to.

## Logs

- Request and response **content is never logged by default**. It is logged only when `LOG_REQUEST_CONTENT=true` **and** `LOG_LEVEL=debug`, because it is written at debug level: `src/config/env.ts:99`, `src/api/routes/inference-route.ts:218-221`. Use this for local debugging only.
- `Authorization` and `x-api-key` headers and any `apiKey`/`api_key` field are replaced with `[REDACTED]` in every log line: `src/observability/logger.ts:9-28`.
- Error text that comes back from a provider has key-like strings (`sk-…`, `nvapi-…`, `Bearer …`, `api_key=…`) redacted and is cut to 300 chars before Routy returns or logs it: `src/utils/errors.ts:275-292`, used in `src/core/providers/openai-compatible.provider.ts:544, :672`.

## Keys

- Provider keys (`OPENAI_API_KEY`, `NVIDIA_NIM_API_KEY`) and Routy's own `ROUTY_API_KEY` / `ROUTY_ADMIN_API_KEY` are read from environment variables only and are never stored in the database: `src/config/env.ts:31-36, :52-56, :67`, and no key column in `schema.ts`.
- Configuration errors are reported without secret values: `src/config/env.ts:123-130`.

## Network exposure (Docker Compose)

- Routy is published on `127.0.0.1` only, not on your network: `docker-compose.yml:45-46`. The server's own default host is `127.0.0.1` as well: `src/config/env.ts:28`.
- The container runs as the non-root `node` user: `Dockerfile:31`.
- The compose file uses a default Postgres password for local use (`docker-compose.yml:14-15`). Change it before any shared or production deployment.

## The LLM spend audit

The audit runs without putting Routy in your request path. The steps are in [AUDIT.md](AUDIT.md).

- **Usage exports** (`pnpm audit:import`, `src/audit/import/`): you save your provider's usage report and, optionally, its cost report. They hold per-day, per-model token counts and costs, with no prompt text. Output goes only to the folder you name (`src/audit/import/cli.ts`).
- **A sample you approve** (`pnpm audit:replay`, `src/audit/replay/`): your requests are replayed on the candidate models you choose, **on your machine, with your keys** (`src/audit/replay/cli.ts` uses the gateway's own provider settings). The judge model you choose sees each request, your current answer and the candidate's answer. Answers and scores are written only to the output folder. The console prints counts, never sample text (`src/audit/replay/replay.ts`).
- **The report** (`pnpm audit:report`, `src/audit/report/report.ts`) reads model names and numbers only. It contains no prompt or answer text.
- `audit-data/` and `audit-out/` are in `.gitignore`. [AUDIT.md](AUDIT.md) ends with the commands that delete everything.

## Routy Cloud (hosted)

Here your requests go through **our** servers, with the provider keys you save in the dashboard.

### In short

- Prompts, completions and tool outputs pass through Routy's servers in **Mumbai, India** (Google Cloud `asia-south1`), **in memory only**. They are never written to a database or a log.
- We store the same metadata as a self-hosted gateway, plus which project, environment and Routy key a request belongs to, and the tag you send.
- It is deleted after **7 days** (Free), **90 days** (Pro) or **365 days** (Enterprise).
- Your provider keys are stored **encrypted** and sent only to the provider they belong to.

### Where your data goes

| Destination | What | When |
|---|---|---|
| The provider whose key you saved | The full request, with your key | Every request. Routing only ever chooses among providers whose key you saved |
| Routy's database (Supabase Postgres, Mumbai) | Metadata only (below) | Every analysed request |
| Routy's logs (Google Cloud Logging) | Request lines: ids, model, status, tokens, latency, cost. No content, no keys | Every request |

- Content can't be logged: the hosted gateway refuses to start with `LOG_REQUEST_CONTENT=true` or `RESEARCH_PREDICTOR_SEND_TEXT=true` (`cloudChecks` in `src/config/env.ts`).
- A test sends requests with marked prompts, tool outputs, answers and keys, then searches every log line and every table for them: `tests/integration/cloud-usage.pg.test.ts` ("privacy").
- Live quality checks, which would send samples to a judge model, are off: `config/routing.cloud.json` doesn't enable them, and the gateway reports `quality_checks: false` (`src/cloud/capabilities.ts`).
- Other `/v1/*` calls (embeddings, files, audio, batches) are streamed to your provider and back. Nothing about them is stored except a daily count: `src/api/routes/cloud.ts` (`registerCloudProxyRoute`).

### What is stored

The tables [above](#what-is-stored), with these additions (`src/database/schema.ts`):

| What | Where |
|---|---|
| Project, environment and Routy key id; your `x-routy-tag` | `tenantColumns` on every per-request table, `inference_requests.tag` |
| Per project, environment and day: request counts, tokens, estimated cost | `project_usage_daily` |
| Per Routy key and day: request count, last use | `api_key_usage_daily` |
| When a project first reached 80%, 100% and ten times its daily limit | `project_limit_events` |

- **Values you send are stored as given**: model names, the tag (1–64 characters, `src/cloud/tags.ts`), session ids and session labels. Don't put personal data in them.
- **Over your daily limit** no per-request row is written at all, only the daily counts: `TelemetryService.record` in `src/observability/telemetry.service.ts`.
- **Your data is separate from other customers'**: every dashboard query filters by project (`src/analytics/cloud-analytics.service.ts`), and sessions, statistics, rate limits and provider health are kept per customer (`tests/integration/cloud-isolation.test.ts`).
- The dashboard stores your account, projects and billing state. Its own privacy page covers that.

### How long it is kept

Deleted every 30 minutes by `src/cloud/cloud-retention.ts`:

| What | Kept |
|---|---|
| Requests, routing decisions, ended sessions | Free 7 days, Pro 90, Enterprise 365 (`RETENTION_DAYS` in `src/cloud/plans.ts`) |
| Daily counts, key usage, limit events | 400 days |
| Everything of a project you delete | Removed within 1 hour |

The current plan decides: when an organisation moves to a plan with a shorter history, older rows go within the hour.

### Keys

- **Provider keys** are encrypted with AES-256-GCM before they are stored. Each ciphertext is bound to its own project, so it can't be decrypted as another's: `src/cloud/credential-crypto.ts`.
- **The master key** is in Google Secret Manager, not in the database, and access is granted only to the service accounts of the gateway and the dashboard: `scripts/deploy-cloudrun.sh`, [CLOUD.md](CLOUD.md#3-store-the-secrets-once).
- A provider key is decrypted only in the gateway's memory, to call that provider. It is removed from any error before it is returned or logged: `TenantProvider` in `src/cloud/tenant-runtime.ts`.
- **Routy keys** (`rty_…`) are stored only as a SHA-256 hash. Nobody can show you one again: `src/cloud/keys.ts`.
- A key you revoke stops working within about a second, and within 60 seconds at worst: `src/cloud/control-notifications.ts`.

### Who can access it

These are commitments of the people who run Routy Cloud, not something code can prove:

- Only Routy's two founders can access production.
- Sub-processors: **Google Cloud** (runs the gateway, its secrets and logs) and **Supabase** (the database). The providers you connect process your requests under your own agreements with them.
