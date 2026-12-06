# Routy

Routy is an OpenAI-compatible LLM inference gateway. Applications talk to one endpoint
(`POST /v1/chat/completions`) and Routy resolves the model, calls the configured upstream
provider, streams the result back and records telemetry (latency, tokens, estimated cost)
for every request.

Phase 1 is the gateway foundation for Routy's later intelligent routing. It ships:

- OpenAI-compatible Chat Completions API, streaming (SSE) and non-streaming
- tool / function calling passthrough (Routy never executes tools)
- provider abstraction with two adapters: generic **OpenAI-compatible** and **NVIDIA NIM**
- model registry with public ids, aliases, capabilities, enable/disable, pricing metadata
- API-key authentication, strict request validation, normalized errors with request ids
- request telemetry persisted to PostgreSQL, cost estimation, passive provider health
- timeouts, client-disconnect cancellation, conservative retries (non-streaming only)

See [docs/API.md](docs/API.md) for the HTTP API and [docs/OPENCODE.md](docs/OPENCODE.md)
for the OpenCode integration.

## Requirements

- Node.js 22+ (developed on 24) and pnpm
- PostgreSQL 14+ (or run with `TELEMETRY_SINK=log` and no database)
- Credentials for at least one provider (e.g. an NVIDIA NIM API key from build.nvidia.com)

## Quick start

```bash
pnpm install
cp .env.example .env          # then edit .env (see below)
pnpm db:setup-test            # creates the databases in DATABASE_URL / TEST_DATABASE_URL and migrates them
pnpm dev                      # http://127.0.0.1:4000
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
| `NVIDIA_NIM_API_KEY` / `NVIDIA_NIM_BASE_URL` | – / hosted NIM | NVIDIA NIM provider (hosted or self-hosted) |
| `OPENAI_API_KEY` / `OPENAI_BASE_URL` | – / api.openai.com | Generic OpenAI-compatible provider (OpenAI, OpenRouter, vLLM, …) |
| `OPENAI_MAX_TOKENS_FIELD` | `max_completion_tokens` | Use `max_tokens` for servers that do not know the newer field |
| `MODELS_CONFIG_PATH` | `config/models.json` | Model registry file |
| `REQUEST_TIMEOUT_MS` | `60000` | Non-streaming: total time. Streaming: time to first byte and max gap between chunks |
| `MAX_RETRIES` | `0` | Retries (0–3) for non-streaming requests on 429/5xx/network errors |
| `LOG_LEVEL`, `LOG_PRETTY` | `info`, `false` | Structured logging (pino) |
| `LOG_REQUEST_CONTENT` | `false` | Debug only: log prompts at debug level. Never stored in the database |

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

- `providerId` is `nvidia-nim` or `openai` (the generic OpenAI-compatible adapter).
- Clients only ever see the public `id` / aliases; upstream ids are never required.
- `pricing` is `null` when the price is unknown, and then no cost is estimated. To
  enable cost estimates add
  `{"inputPerMillionTokens": n, "outputPerMillionTokens": n, "currency": "USD", "version": "...", "source": "<url>"}`
  using a price sheet you have verified. Routy never invents prices.
- Capabilities are enforced: e.g. sending `tools` to a model with `toolCalling: false`
  returns `400 capability_not_supported`.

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

Every authenticated request to `/v1/chat/completions` produces one row in
`inference_requests`. Each row holds: requested and resolved model, provider, streaming
flag, status, HTTP and upstream status, error code, finish reason, tool-call count,
retries, client disconnects, input/output/total/reasoning/cached tokens, usage source,
latency, time to first token, generation time, estimated cost, pricing version and
snapshot, and a `metadata` jsonb column for future routing experiments.

- Token counts are only ever provider-reported (`usage_source = 'provider'`). If the
  provider reports nothing they are `NULL` (`usage_source = 'unavailable'`). Counts are
  never estimated from characters.
- `estimated_cost_usd` is computed from configured list prices. It is **not** the
  provider's billed amount. `cost_status` explains a `NULL` cost (`pricing_unknown` or
  `usage_unavailable`).
- Prompts and completions are never stored.
- Time to first token is measured to the first output delta, including reasoning deltas.

```sql
select resolved_model, count(*), avg(latency_ms), avg(ttft_ms), sum(output_tokens)
from inference_requests where status = 'success' group by 1;
```

## Development

```bash
pnpm typecheck
pnpm test            # unit + provider contract + integration; no external API calls
pnpm smoke           # REAL provider calls through a running gateway (pnpm dev first)
pnpm db:generate     # after editing src/database/schema.ts
pnpm db:migrate
```

The automated suite uses a mock upstream HTTP server and never calls paid APIs. The
Postgres persistence tests run when `TEST_DATABASE_URL` is set (they truncate that
database) and are skipped otherwise.

### Layout

```
src/
  api/            HTTP layer: routes, auth, request-id, error handler, Zod schemas, OpenAI serializers
  core/inference/ orchestration (InferenceService), normalized types, per-request tracker
  core/models/    model registry
  core/providers/ provider interface, OpenAI-compatible + NIM adapters, registry, health tracker
  core/streaming/ upstream SSE parser, downstream SSE writer
  observability/  logger, telemetry sinks
  pricing/        cost estimator
  database/       Drizzle schema, client, migrations runner
config/models.json, drizzle/ (SQL migrations), scripts/ (migrate, db setup, smoke test), tests/
```

The normalized types in `core/inference/inference.types.ts` are independent of any
provider SDK and of the OpenAI wire format. That leaves room to add Anthropic Messages or
OpenAI Responses endpoints later as further API adapters over the same `InferenceService`.
