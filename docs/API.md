# Routy HTTP API (Phases 1–3)

This page describes a self-hosted gateway. [Routy Cloud](#routy-cloud) uses the same three inference
APIs; its section at the end lists what differs.

Base URL: `http://<host>:<port>` (default `http://127.0.0.1:4000`).

Authentication: every `/v1/*` route requires `Authorization: Bearer <ROUTY_API_KEY>` or
`x-api-key: <ROUTY_API_KEY>` (what Anthropic clients send; `anthropic-version` and
`anthropic-beta` are accepted and ignored). `GET /health` is public.

Three inference APIs share one pipeline: the request is mapped onto Routy's normalized form,
so model resolution, `model: "auto"`, sessions, fallback, cut-off handling and telemetry
behave the same whichever API a client uses. Upstream providers are always called with Chat
Completions.

| Endpoint | API | Typical clients |
|---|---|---|
| `POST /v1/chat/completions` | OpenAI Chat Completions | OpenCode, most OpenAI-compatible tools |
| `POST /v1/responses` | OpenAI Responses | newer OpenAI SDKs, Codex CLI |
| `POST /v1/messages` | Anthropic Messages | Claude Code, Anthropic SDKs |

Telemetry records which one a request used (`api_format` in `inference_requests` and
`routing_decisions`).

Every response carries an `x-request-id` header. Send a well-formed `x-request-id`
(8–128 chars of `[A-Za-z0-9._-]`) to propagate your own trace id. Chat responses also
include `x-routy-model` (the public id of the model that served the request) and
`x-routy-provider`. Routed and shadow requests also carry `x-routy-routing-mode`
(`intelligent` or `shadow`) and `x-routy-decision-id`.

## POST /v1/chat/completions

OpenAI Chat Completions compatible.

### Request parameters

| Parameter | Support |
|---|---|
| `model` | required; a public Routy model id or alias (`GET /v1/models`), or `auto` / `routy/auto` for automatic routing |
| `routing` | optional Routy extension (never forwarded): `mode`, `strategy`, `max_cost_usd`, `max_latency_ms`, `min_quality_score`, `preferred_providers`, `excluded_providers`, `excluded_models`, `fallback_models` (explicit models only: opt-in pre-response fallback), and (Phase 3) `session_id`, `session_affinity` (`strict`/`adaptive`/`disabled`), `session_metadata`. See [ROUTING_POLICIES.md](ROUTING_POLICIES.md) and [SESSION_ROUTING.md](SESSION_ROUTING.md) |
| `messages` | required; roles `system`, `developer` (treated as system), `user`, `assistant`, `tool`. Content may be a string or parts (`text`, `image_url` for vision models) |
| `temperature`, `top_p` | forwarded |
| `max_tokens` / `max_completion_tokens` | either one (same value if both); mapped to the provider's field |
| `stop` | string or up to 4 strings |
| `stream`, `stream_options.include_usage` | SSE streaming; usage chunk when requested and reported by the provider |
| `tools`, `tool_choice`, `parallel_tool_calls` | function tools; model must have `toolCalling` |
| `response_format` | `text`, `json_object`, `json_schema`; JSON formats need a model with `jsonMode` |
| `frequency_penalty`, `presence_penalty`, `seed` | forwarded |
| `user` | forwarded to the provider, never logged |
| `n` | only `1` |
| `reasoning_effort` | `none`, `minimal`, `low`, `medium`, `high` or `xhigh`; accepted, **not forwarded**. Routy can't set a reasoning budget upstream, so the routed model's own reasoning settings apply (as for `reasoning` on `/v1/responses`). OpenCode sends it on its title request |

Explicitly **rejected** with `400 unsupported_parameter`: `logprobs`, `top_logprobs`,
`logit_bias`, `audio`, `modalities` (other than `["text"]`), `prediction`, `functions`,
`function_call`, `web_search_options`, `service_tier`, `store`,
`metadata`, `n > 1`, and any unknown parameter. Neutral values (`logprobs: false`,
`store: false`, empty `logit_bias`/`metadata`) are accepted.

Validation also checks that every `tool` message answers a `tool_call_id` from an earlier
assistant message and that `tool_choice` names a declared tool.

### Non-streaming response

```json
{
  "id": "chatcmpl-…",
  "object": "chat.completion",
  "created": 1796556678,
  "model": "nim-laguna-xs",
  "choices": [{
    "index": 0,
    "message": { "role": "assistant", "content": null,
      "tool_calls": [{ "id": "call_1", "type": "function",
        "function": { "name": "get_weather", "arguments": "{\"city\":\"Paris\"}" } }] },
    "logprobs": null,
    "finish_reason": "tool_calls"
  }],
  "usage": { "prompt_tokens": 141, "completion_tokens": 36, "total_tokens": 177 }
}
```

- `model` is the public Routy id, never the upstream id.
- `usage` is `null` if the provider did not report usage (counts are never invented).
  `prompt_tokens_details.cached_tokens` and `completion_tokens_details.reasoning_tokens`
  are included when reported.
- `reasoning_content` is included on the message for models that return reasoning.

### Streaming response

`Content-Type: text/event-stream`, `Cache-Control: no-cache`. Chunks are sent as they
arrive from the provider, with no buffering:

```
data: {"id":"chatcmpl-…","object":"chat.completion.chunk","created":…,"model":"nim-laguna-xs","choices":[{"index":0,"delta":{"role":"assistant","content":""},"logprobs":null,"finish_reason":null}]}

data: {…"choices":[{"index":0,"delta":{"content":"Hel"},…}]}

data: {…"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_file","arguments":""}}]},…}]}

data: {…"choices":[{"index":0,"delta":{},"logprobs":null,"finish_reason":"stop"}]}

data: {…"choices":[],"usage":{"prompt_tokens":10,"completion_tokens":2,"total_tokens":12}}

data: [DONE]
```

- Routy sends the `200` response headers only once the upstream has produced its first
  data event (content, reasoning, tool call or finish; a usage report alone is not one). An upstream that sends its
  own headers and then stalls has not started the stream yet. If an upstream only sends
  keep-alives, the headers are held back for at most twice `REQUEST_TIMEOUT_MS`; after
  that the stream opens anyway and can no longer fall back.
- Errors **before** the stream starts (validation, unknown model, upstream 4xx/5xx, or a
  timeout or stall before the first data event) are returned as normal HTTP errors with a
  JSON body.
- Errors **after** the stream started are sent in-band as
  `data: {"error": {...}}` and the stream closes without `[DONE]`. A stream whose
  upstream goes silent for longer than the idle limit (`REQUEST_TIMEOUT_MS`) ends this
  way with `provider_timeout`, and the upstream request is aborted.
- If the client disconnects, Routy aborts the upstream request.
- Streaming requests are never retried.

### Automatic routing (`model: "auto"`)

Routy chooses a model per request (see [ROUTING_ARCHITECTURE.md](ROUTING_ARCHITECTURE.md)).

- The response `model` field and `x-routy-model` name the model that actually served the request.
- A model that fails **before** any response bytes are sent is replaced by the next-ranked candidate. For streams this includes a model that stalls before its first data event. On a streaming request with `tools`, while another model can still be tried, reasoning deltas (`reasoning_content`) are held back until the first content or tool-call delta and then sent in order. So a model that stalls or is cut off while still reasoning is also replaced, and reasoning arrives in one burst just before the answer (`routing.json` → `fallback.reasoningHoldMs`). Fallback never happens mid-stream: once output has reached the client, switching models would duplicate or corrupt it.
- Non-streaming agent turns (the request carries `tools`): a reply cut off at the token limit (`finish_reason: "length"`, no tool calls) is discarded and the next-ranked candidate answers instead, within the same fallback budget. If every attempt is cut off, the last reply is returned unchanged. Your `max_tokens` is always sent as is. Streaming replies are never replaced.
- Models whose agent turns are often cut off rank lower over time: routing quality is scaled by each model's recent cut-off rate.
- In a session, a turn that fails after output started (for example a stalled stream) makes the **next** turn a `forced_switch` to another model, so a client retry does not hit the same model again. See [SESSION_ROUTING.md](SESSION_ROUTING.md).
- If no model satisfies the request's hard requirements (capabilities, context window, constraints), the response is `400 no_eligible_model`. It is `503 no_available_model` when only health or configuration excluded models. Both have type `routing_error`, and the message summarises the rejection reasons.
- Telemetry keeps `requested_model = "auto"`.

### Sessions (Phase 3)

The same session rules apply on `/v1/responses` and `/v1/messages`: the `X-Routy-Session-ID`
header, `routing.session_id` in the body, or an allowlisted client header.


Send a session id to make consecutive agent turns one routing session. Routy looks for it in this order:
1. `routing.session_id`
2. the `X-Routy-Session-ID` header
3. an allowlisted client header (default `x-opencode-session-id`, `x-session-affinity`, `x-session-id`, in that order)

Responses then carry `x-routy-session-id` and `x-routy-session-action`, which is one of `initial`, `retain`, `switch`, `forced_switch`, `no_affinity`, `no_anchor` or `unavailable`. An invalid explicit session id returns `400 invalid_session`. See [SESSION_ROUTING.md](SESSION_ROUTING.md).

## POST /v1/responses

OpenAI Responses API compatible (R-37). Routy keeps **no** conversation state: send the whole
conversation in `input` on every request.

| Parameter | Support |
|---|---|
| `model` | as for Chat Completions (`auto` for automatic routing) |
| `input` | a string, or items: messages (`role` `user` / `assistant` / `system` / `developer`; content a string or `input_text`, `input_image` with `image_url`, `output_text`, `refusal` parts), `function_call` and `function_call_output`. An assistant message and the function calls after it form one assistant turn. `reasoning` items are dropped (reasoning is never forwarded upstream) |
| `instructions` | the system message |
| `tools`, `tool_choice`, `parallel_tool_calls` | function tools only |
| `max_output_tokens`, `temperature`, `top_p` | forwarded |
| `text.format` | `text`, `json_object`, `json_schema` |
| `stream` | typed SSE events (below) |
| `user`, `safety_identifier` | forwarded as the end-user id |
| `metadata` | echoed in the response |
| `routing` | Routy's routing controls, as for Chat Completions (with the SDKs: `extra_body`) |
| `store` | `false` or absent. Responses are never stored, and the response says `store: false` |
| `reasoning`, `include` (`reasoning.*`), `prompt_cache_key`, `stream_options`, `service_tier` (`auto`/`default`), `truncation: "disabled"` | accepted, **not forwarded**. The upstream model's own reasoning settings apply, and no reasoning items are returned |

**Rejected** (`400 unsupported_parameter`, never silently ignored): `previous_response_id`,
`conversation`, `store: true`, `item_reference` inputs (all need stored responses); built-in
tools (`web_search`, `file_search`, `computer_use_preview`, `code_interpreter`,
`image_generation`, `mcp`, …); `input_file` and images by `file_id`; `background`, `prompt`,
`max_tool_calls`, `top_logprobs`, `truncation: "auto"`; any unknown field.
`GET` and `DELETE /v1/responses/{id}` answer `404 response_not_found`.

**Response:** `object: "response"`:
- `output`: `message` items (`output_text`) and `function_call` items (`call_id`, `name`,
  `arguments`);
- `status`: `completed`, or `incomplete` with `incomplete_details.reason` `max_output_tokens`
  or `content_filter`;
- `usage`: `input_tokens`, `output_tokens` and their details.

**Streaming** (each event has `type` and `sequence_number`, sent as `event:` + `data:`):
1. `response.created`, `response.in_progress`;
2. for each output item:
   - `response.output_item.added`;
   - for a message: `response.content_part.added`, `response.output_text.delta`…,
     `response.output_text.done`, `response.content_part.done`;
   - for a function call: `response.function_call_arguments.delta`…,
     `response.function_call_arguments.done`;
   - `response.output_item.done`;
3. finally `response.completed` or `response.incomplete`.

A failure after the stream started is an `error` event and `response.failed`. Errors use the
same envelope as Chat Completions.

## POST /v1/messages

Anthropic Messages API compatible (R-37).

| Parameter | Support |
|---|---|
| `model` | as for Chat Completions (`auto` for automatic routing) |
| `max_tokens` | required |
| `system` | a string or `text` blocks |
| `messages` | `user` / `assistant`. Content is a string or blocks: `text`, `image` (`base64` or `url`), `tool_use` (assistant), `tool_result` (user; `is_error` is passed on as an `Error:` prefix). Tool results become tool messages in order, other blocks of that user turn one user message after them. `thinking` / `redacted_thinking` blocks sent back are dropped |
| `tools`, `tool_choice` | client tools (`input_schema`); `auto`, `any`, `tool`, `none`; `disable_parallel_tool_use` |
| `stop_sequences`, `temperature`, `top_p` | forwarded |
| `stream` | Anthropic SSE events (below) |
| `metadata.user_id` | forwarded as the end-user id |
| `thinking` | accepted. When enabled, the model's own reasoning (if it returns any) comes back as `thinking` blocks with an empty `signature`. Routy can't set a thinking budget upstream |
| `cache_control` (any block) | **kept** when the model's provider is `"kind": "anthropic"`: the request's blocks go upstream unchanged, so prompt caching works and cache reads/writes are billed and recorded as Anthropic reports them. Dropped for any other upstream |
| `document` blocks (PDF, text) | user turns only. Served only by a model with `"documents": true` in its capabilities on an Anthropic provider: `auto` routing picks only such models; any other explicit model is a `400`. `citations` must be absent or disabled (citation blocks are not returned yet). Routing sizes a text document by its text; a PDF's pages are not in the token estimate, so the upstream enforces its context window |
| `service_tier` | accepted and **ignored** |
| `routing` | Routy's routing controls (with the SDKs: `extra_body`) |

**Rejected** (`400`): `top_k` (Chat Completions upstreams have none); server tools
(`web_search`, `web_fetch`, `code_execution`, `computer`, `bash`, `text_editor`, `memory`, …);
other block types (`search_result`, …); `container`, `mcp_servers`,
`context_management`; any unknown field.

**Response:** `type: "message"`:
- `content`: `thinking`, `text` and `tool_use` blocks (`input` is the parsed arguments);
- `stop_reason`: `end_turn`, `max_tokens`, `tool_use` or `refusal`. A stop at a stop sequence is
  reported as `end_turn`, and `stop_sequence` is always `null`, because the upstream doesn't
  say which one matched;
- `usage`: `input_tokens`, `output_tokens`, `cache_read_input_tokens` when reported.

**Streaming:**
1. `message_start`, `ping`;
2. per content block: `content_block_start`, `content_block_delta`… (`text_delta`,
   `thinking_delta`, `input_json_delta`), `content_block_stop`;
3. `message_delta` (`stop_reason`, `usage`), `message_stop`.

`message_start` reports zero usage, because Routy only learns the counts at the end;
`message_delta` carries them. A failure after the stream started is an `error` event.

**Errors** on `/v1/messages*`, authentication and 404s included, use the Anthropic envelope.
The type follows the HTTP status (`invalid_request_error`, `authentication_error`,
`not_found_error`, `rate_limit_error`, `overloaded_error`, `api_error`, …), and Routy's own
code is kept as `error.routy_code`:

```json
{ "type": "error", "error": { "type": "invalid_request_error", "message": "...", "routy_code": "unsupported_parameter", "param": "top_k" }, "request_id": "req_..." }
```

### POST /v1/messages/count_tokens

Takes the same body without `max_tokens` and returns `{ "input_tokens": n }`. It's an
**estimate**: Routy's models use different tokenizers, so it's the characters-per-token
heuristic routing uses (system, messages and tool schemas). No upstream call is made.

## GET /v1/models

Enabled models whose provider is configured, in OpenAI list format. Routy-specific
metadata is under `routy`:

```json
{ "object": "list", "data": [{
  "id": "nim-laguna-xs", "object": "model", "created": 1796556678, "owned_by": "nvidia-nim",
  "routy": { "aliases": ["laguna-xs"], "provider_id": "nvidia-nim", "display_name": "…",
             "context_window": null,
             "capabilities": { "streaming": true, "toolCalling": true, "jsonMode": false, "vision": false },
             "pricing": null } }] }
```

`GET /v1/models/{id}` returns one model (ids may contain `/`), or 404.

The list also contains the routing pseudo-model `auto` with `routy.routing: true`,
its aliases (`routy/auto`), the union of servable capabilities, and `candidates`.

## Routing endpoints

| Route | Auth | Purpose |
|---|---|---|
| `GET /v1/routing/strategies` | client key | Strategies, the default, and the client-selectable list. The research predictor's status shows here. |
| `GET /v1/routing/models` | client key | The routing view of each model: servable, capabilities, tier, quality estimate and its source, pricing status, latency estimate and its source, historical p50/p95, cut-off rate of agent turns (`truncation`), health. It includes the provider id but no provider model ids or secrets. |
| `POST /v1/routing/explain` | admin key | Dry run: the same body as chat completions. Returns the full `RoutingDecision` (classification, complexity, every candidate with rejection reasons and score components) **without** calling a provider. |
| `GET /v1/analytics/routing/summary` | admin key | Totals, mode, model, category and complexity distributions, fallback rate, unknown-pricing rate, decision-latency percentiles, shadow agreement and deltas |
| `GET /v1/analytics/routing/models` | admin key | Per-model selection and outcome statistics |
| `GET /v1/analytics/routing/decisions` | admin key | Decision history, newest first; `limit` 1–100 (default 20) and `cursor` (from `next_cursor`) |
| `DELETE /v1/routing/sessions/:sessionId` | client key | Terminate a session. Returns 404 `session_not_found` if it does not exist. |
| `POST /v1/routing/session/explain` | admin key | Dry run with session context. Returns the affinity outcome, the phase and the request-level pick. Changes nothing. |
| `GET /v1/analytics/sessions/summary` | admin key | Session totals and distributions |
| `GET /v1/analytics/sessions` | admin key | Sessions, newest first. Filters: `status`, `model`, `affinity`, `since`, `until`. Paging: `limit` 1–100, `cursor`. |
| `GET /v1/analytics/sessions/:sessionId` | admin key | One session: state, model and provider history, recent requests |
| `GET /v1/analytics/sessions/:sessionId/decisions` | admin key | The session's routing decisions in request order: by session incarnation (`session_started_at`, since a reused id numbers from 1 again), then `session_request_number` (rows without one last), with `limit` and `cursor` (opaque; it carries the last row's sort key, so paging survives that row being deleted) |

Analytics accept `since` and `until` (ISO 8601 with offset) and `mode` (`intelligent` or `shadow`).
The window defaults to the last 30 days and may span at most 90 days. A longer window, or
`since` not before `until`, is `400 invalid_request` (param `since`). The routing summary,
routing models and session summary responses are cached for 30 s per filter, so a repeat
call within that time can lag the newest requests.
The admin key is `ROUTY_ADMIN_API_KEY`, or `ROUTY_API_KEY` when that is unset.
Analytics return `503 analytics_unavailable` when telemetry is not in PostgreSQL.

## GET /health

Public, cheap, never calls providers and never returns credentials.

```json
{ "status": "ok", "version": "0.1.0", "uptime_s": 42,
  "telemetry": { "sink": "postgres", "healthy": true },
  "providers": [{ "id": "nvidia-nim", "status": "healthy", "consecutive_failures": 0,
                  "last_success_at": "…", "last_failure_at": null, "last_error": null }],
  "models": { "servable": 4 } }
```

Provider status is passive, based on live traffic: `unknown` before any call,
`healthy` after a success, `degraded` after 1–2 consecutive provider failures, `down`
after 3. `status` becomes `degraded` if the database is unreachable, no model is
servable, or a provider is degraded or down. The database check is bounded at about
1 s: a stuck database reports `telemetry.healthy: false` instead of hanging the probe.

`GET /health/providers` (authenticated) actively probes each provider's `/models`
endpoint.

## Errors

All errors use one envelope:

```json
{ "error": { "message": "…", "type": "invalid_request_error", "code": "model_not_found",
             "param": "model", "request_id": "req_…" } }
```

| HTTP | code | Meaning |
|---|---|---|
| 400 | `invalid_request`, `invalid_json` | Malformed request |
| 400 | `unsupported_parameter` | Parameter Routy does not support (see above) |
| 400 | `capability_not_supported` | e.g. tools sent to a model without tool calling |
| 400 | `model_disabled` | Model exists but is disabled |
| 400 | `invalid_routing_control` | `routing` block not allowed by policy, or invalid for this model (e.g. a strategy with an explicit model) |
| 400 | `no_eligible_model` | Automatic routing: no model satisfies the hard requirements (type `routing_error`) |
| 400 | `strategy_unavailable` | The requested routing strategy has nothing to rank by, e.g. `cheapest` when no eligible model has a verified price or a declared `relativeCost` (the shipped config declares tier placeholders, so it does not happen there) (type `routing_error`, param `routing.strategy`). Nothing is executed |
| 503 | `no_available_model` | Automatic routing: every candidate was excluded by health or configuration (type `routing_error`) |
| 503 | `analytics_unavailable` | Analytics need the PostgreSQL telemetry sink |
| 503 | `server_shutting_down` | Routy is shutting down and ended the request after its drain period. In a stream this arrives as the final in-band error event. Retry it |
| 400 | `provider_rejected_request` | Provider rejected the request (sanitized reason, e.g. context length) |
| 401 | `invalid_api_key` | Missing or invalid Routy key |
| 404 | `model_not_found`, `not_found` | Unknown model or route |
| 413 | `request_too_large` | Body over 20 MB |
| 429 | `provider_rate_limited` | Provider is rate limiting. Carries `Retry-After` (seconds) when the provider sent one |
| 502 | `provider_authentication_failed` | Routy's provider credentials were rejected (operator problem) |
| 502 | `provider_model_not_found` | Provider does not know the configured `providerModelId` |
| 502 | `provider_bad_response`, `provider_network_error` | Malformed upstream response, connection failure, stream ended early |
| 503 | `provider_unavailable`, `model_unavailable` | Provider 5xx; or model's provider not configured |
| 504 | `provider_timeout` | Provider exceeded its timeout: the model's `timeouts` (first byte, idle gap or total), else `REQUEST_TIMEOUT_MS`. The message names the limit that fired |
| 500 | `internal_error` | Unexpected error (details only in server logs) |

Upstream response bodies, stack traces and credentials are never returned to clients.
Provider validation messages are passed through only for `provider_rejected_request`,
after credential-like strings are redacted and the text is truncated.

## Routy Cloud

The hosted gateway serves the same `/v1/chat/completions`, `/v1/responses`, `/v1/messages` and
`/v1/messages/count_tokens`. What differs:

### Base URL and key

| SDK | Base URL | Key |
|---|---|---|
| OpenAI | `OPENAI_BASE_URL=https://<API origin>/v1` | `OPENAI_API_KEY=rty_…` |
| Anthropic | `ANTHROPIC_BASE_URL=https://<API origin>` (**no `/v1`**: the SDK adds it) | `ANTHROPIC_API_KEY=rty_…` |

The key is read from `Authorization: Bearer …`, else from `x-api-key`. Each key belongs to one
environment of one project: `rty_prod_…`, `rty_stg_…` or `rty_dev_…`.

### Which model runs, and on which of your providers

The first rule that matches decides:

1. `auto` or `routy/auto`: Routy chooses among your providers' models (Pro and Enterprise).
2. `<provider>/<model>`, where you have saved a key for that provider: that provider, with the rest as the
   model name. For example `deepinfra/meta-llama/Llama-3.3-70B-Instruct-Turbo`, or `<slug>/<model>` for a
   custom provider.
3. A model Routy lists, by id or alias: its provider.
4. A well-known prefix: `gpt-`, `o1`…`o9`, `chatgpt-`, `text-embedding-`, `omni-` go to OpenAI, `claude-` to
   Anthropic, `gemini-` and `gemma-` to Google.
5. You have exactly one provider key: that provider.
6. Otherwise `400 model_not_found`.

A model is never refused because Routy doesn't list it. If Routy has no price for it, its cost is shown as
unknown. A provider key saved for one environment is used there instead of the project's.

`GET /v1/models` lists the models Routy knows that your saved keys can serve, and `auto` on Pro and Enterprise.

### Modes

Each environment has a mode, set in the dashboard:

| Mode | A model you name | `auto` |
|---|---|---|
| Shadow (default) | Served as named. Routy also records what it would have picked | Routed (Pro, Enterprise) |
| Routing (Pro, Enterprise) | May be served by a cheaper model of yours (below) | Routed |
| Passthrough | Served as named, with no routing, shadow or sessions | `400 routing_disabled` |

In **Routing** mode, another model replaces the one you named only if all of this holds:

- it is served by one of your own saved keys and supports what the request uses (tools, streaming, JSON, images,
  documents, and Anthropic's prompt caching when the request marks it);
- its quality is measured, and at least as high as the named model's;
- it costs less for this request.

Otherwise the model you named is served. If the other model fails before its answer starts, the one you named
answers instead. `x-routy-model` and the response's `model` say which one answered, and `x-routy-routing-mode` is
`routed`. To keep one request on its model, send `"routing": {"mode": "fixed"}`. On the Free plan this mode behaves
as Shadow.

The environment also sets the routing strategy, so `routing.strategy`, constraints, `session_affinity` and
`fallback_models` in the request are refused with `400 invalid_routing_control`. In passthrough the `routing`
block is ignored.

### Other endpoints

Any other `/v1/*` path (embeddings, moderations, audio, images, files, batches, fine-tuning, …) goes to your
OpenAI key unchanged, or to your Anthropic key when the request has an `anthropic-version` header. These calls
don't count toward the daily limit and aren't analysed.

`GET /health` needs no key and answers only `{"status":"ok"}`, or 503 when the database can't be reached.
`/health/providers`, `/v1/analytics/*` and `/v1/routing/*` don't exist (404); the dashboard shows those numbers.

### Headers

| Request header | |
|---|---|
| `x-routy-tag` | Optional. 1–64 characters of `A-Z a-z 0-9 . _ : -`, for spend by feature. An invalid tag is ignored, not an error |
| `x-routy-session-id` and the client session headers | As self-hosted, and separate for each environment |
| `x-request-id` | Ignored: Routy always creates the id, and returns it |

| Response header, in addition to the self-hosted ones | |
|---|---|
| `x-routy-environment` | `production`, `staging` or `development` |
| `x-routy-limit` | `ok`, `warning`, `exceeded` or `blocked` (below) |
| `x-routy-analysed` | `false` when the request was served but not analysed |

They are on every inference response, errors included, once the key is accepted.

### Daily limit

Every request to the three inference APIs counts, whatever its outcome, per project and UTC day. On Free the
limit is 5,000 a day. Pro and Enterprise have none unless one was set for the project.

| `x-routy-limit` | When | What happens |
|---|---|---|
| `ok` | Up to 80% of the limit | |
| `warning` | Above 80%, up to the limit | Nothing changes |
| `exceeded` | Above the limit, up to ten times it | The request is **still served**, as named, but not analysed |
| `blocked` | Above ten times the limit | `429 plan_limit_exceeded` until 00:00 UTC |

The count is shared between servers every few seconds, so a threshold can be passed by a few seconds of traffic.

### Errors

In the same envelope as above (Anthropic's on `/v1/messages`). Messages say what to do, with a link to the right
dashboard page.

| HTTP | code | type | Meaning |
|---|---|---|---|
| 401 | `invalid_api_key` | `authentication_error` | Missing, malformed, unknown or revoked key, or a deleted project |
| 403 | `plan_feature_unavailable` | `permission_error` | `auto` on the Free plan |
| 400 | `routing_disabled` | `invalid_request_error` | `auto` in a passthrough environment |
| 400 | `provider_not_configured` | `invalid_request_error` | The model's provider has no saved key |
| 400 | `model_not_found` | `invalid_request_error` | Routy can't tell which provider serves the model. Use `<provider>/<model>` |
| 429 | `plan_limit_exceeded` | `rate_limit_error` | Over ten times the daily limit. `Retry-After` counts to 00:00 UTC |
| 429 | `daily_spend_cap_reached` | `rate_limit_error` | The environment's daily spend cap is reached. `Retry-After` as above |
| 502 | `provider_authentication_failed` | `upstream_error` | The provider rejected your saved key. Update it in the dashboard |
| 502 | `provider_credential_unreadable` | `upstream_error` | Routy couldn't read your saved key. Enter it again |
| 503 | `service_unavailable` | `service_unavailable_error` | Routy can't verify keys right now. `Retry-After: 5` |

Checks run in this order: key, daily limit, model and plan, spend cap, provider.
