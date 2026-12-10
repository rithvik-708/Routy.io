# Using Routy with OpenCode

OpenCode talks to Routy as a custom OpenAI-compatible provider. Two config shapes exist:

| OpenCode | Config keys | Session id header Routy uses | Section |
|---|---|---|---|
| **2.x** (checked with 2.2.6 and 2.4.5) | `providers`, `package`, `settings.baseURL` | `x-opencode-session-id` | [2a](#2a-opencode-2x) |
| **1.x** (checked with 1.18.18) | `provider`, `npm`, `options.baseURL` | `x-session-affinity` / `X-Session-Id` | [2b](#2b-opencode-1x) |

The 2.x configuration was checked against the 2.x config schema (`https://opencode.ai/config.json`,
referenced by the installed binary) and a real end-to-end run (see *Verification*). 2.x still
accepts the 1.x keys but marks them deprecated. OpenCode 1.x accepts only the 1.x keys: a 2.x
file doesn't configure the provider there.

## 1. Start Routy

```bash
pnpm dev                       # http://127.0.0.1:4000
```

## 2. Configure OpenCode

### 2a. OpenCode 2.x

Put this in `opencode.json` in your project (or in `~/.config/opencode/opencode.json`
for all projects). The same file is in the repo as
[`opencode.example.json`](../opencode.example.json).

```json
{
  "$schema": "https://opencode.ai/config.json",
  "providers": {
    "routy": {
      "name": "Routy",
      "package": "@ai-sdk/openai-compatible",
      "env": ["ROUTY_API_KEY"],
      "settings": {
        "baseURL": "http://127.0.0.1:4000/v1",
        "apiKey": "{env:ROUTY_API_KEY}"
      },
      "compatibility": {
        "reasoningField": "reasoning_content",
        "maxTokensField": "max_tokens",
        "streamUsage": true
      },
      "models": {
        "auto": { "name": "Routy automatic routing", "capabilities": { "tools": true, "temperature": true } },
        "nim-laguna-xs": { "name": "Laguna XS 2.1 via Routy", "capabilities": { "tools": true, "temperature": true } },
        "nim-minimax-m3.1-flash": { "name": "MiniMax M3.1 Flash via Routy", "capabilities": { "tools": true, "temperature": true } },
        "nim-nemotron-lightning": { "name": "Nemotron 3.5 Lightning via Routy", "capabilities": { "tools": true, "temperature": true } },
        "nim-nemotron-ultra": { "name": "Nemotron 3 Ultra via Routy", "capabilities": { "tools": true, "temperature": true } }
      }
    }
  },
  "model": "routy/nim-laguna-xs"
}
```

Notes:

- The model keys under `models` must be Routy public model ids (`GET /v1/models`).
- `{env:ROUTY_API_KEY}` is resolved by OpenCode from the environment, so the key never
  sits in the file. Set it before starting OpenCode:
  - bash: `export ROUTY_API_KEY=...`
  - PowerShell: `$env:ROUTY_API_KEY = "..."`
- `reasoningField: "reasoning_content"` makes OpenCode display reasoning from models that
  return it. Routy forwards the provider's `reasoning_content` unchanged.
- `streamUsage: true` makes OpenCode request `stream_options.include_usage`, so token
  usage appears in OpenCode and in Routy's telemetry.
- If OpenCode runs as a background service (`opencode service`), restart it after
  editing the config, or use `--standalone`.

### 2b. OpenCode 1.x

OpenCode 1.x uses the older keys: `provider` (singular), the AI SDK package as `npm`, and
connection settings under `options`. The same file is in the repo as
[`opencode.1x.example.json`](../opencode.1x.example.json). These are the keys the 2026-12-10 field test used with
OpenCode 1.18.18; the model fields (`name`, `tool_call`, `reasoning`, `limit`) are from the
same schema, which 2.x still ships for these deprecated keys.

```json
{
  "$schema": "https://opencode.ai/config.json",
  "provider": {
    "routy": {
      "name": "Routy",
      "npm": "@ai-sdk/openai-compatible",
      "env": ["ROUTY_API_KEY"],
      "options": {
        "baseURL": "http://127.0.0.1:4000/v1",
        "apiKey": "{env:ROUTY_API_KEY}"
      },
      "models": {
        "auto": { "name": "Routy automatic routing", "tool_call": true, "reasoning": true, "limit": { "context": 128000, "output": 16384 } },
        "nim-laguna-xs": { "name": "Laguna XS 2.1 via Routy", "tool_call": true },
        "nim-minimax-m3.1-flash": { "name": "MiniMax M3.1 Flash via Routy", "tool_call": true, "reasoning": true },
        "nim-nemotron-lightning": { "name": "Nemotron 3.5 Lightning via Routy", "tool_call": true },
        "nim-nemotron-ultra": { "name": "Nemotron 3 Ultra via Routy", "tool_call": true, "reasoning": true }
      }
    }
  },
  "model": "routy/auto"
}
```

Notes:

- `limit.output` becomes the request's `max_tokens`. Reasoning models count their reasoning
  against it: in the field test, a MiniMax turn spent 16,383 of 16,384 output tokens on
  reasoning and returned no text or tool call. A much smaller limit makes that more likely.
- No session header is needed: OpenCode 1.x's `x-session-affinity` / `X-Session-Id` are
  recognised by default. Before Routy accepted them, a static
  `X-Routy-Session-ID` header was the workaround. Don't use that now: it would put every
  conversation in one session.

## 3. Check and use

```bash
opencode models | grep routy        # routy/nim-laguna-xs, ...
opencode run -m routy/nim-laguna-xs "Say hi"
opencode                            # interactive; pick a routy/* model with /models
```

### Automatic routing: `routy/auto`

The `auto` entry above lets Routy choose the model for each request:

```bash
opencode run -m routy/auto "Write a function that reverses a linked list"
```

- **Routing is per request.** In an agent session every turn, including the turns that only send tool results back, is routed on its own, so consecutive turns can use different models. Session stickiness isn't implemented yet (a Phase 3 candidate).
- **Model name in OpenCode:** OpenCode shows `auto` as the model. The model that actually served each turn is in the `x-routy-model` response header, in `inference_requests.resolved_model`, and in `routing_decisions.executed_model`:

  ```sql
  select created_at, selected_model, executed_model, task_category, complexity,
         fallback_occurred, decision_latency_ms
  from routing_decisions order by id desc limit 20;
  ```
- **Tool use:** agent turns carry tool definitions, so only tool-calling models are eligible.

In Routy's logs every OpenCode turn appears as an `inference completed` entry. It also
appears as a row in `inference_requests`:

```sql
select created_at, resolved_model, streaming, status, input_tokens, output_tokens,
       tool_call_count, finish_reason, latency_ms, ttft_ms
from inference_requests order by id desc limit 20;
```

## Verification

Verified on 2026-12-06 with OpenCode v2.2.6 on Windows 11, Routy on `127.0.0.1:4000`, and
NVIDIA NIM as the upstream (`routy/nim-laguna-xs` → `poolside/laguna-xs-2.1`).

1. `opencode models` listed all four `routy/*` models from the config above.
2. `opencode run -m routy/nim-laguna-xs "Say hi"` produced a streamed reply.
3. Real coding task, run headless in an empty project:

   ```
   opencode run --standalone -m routy/nim-laguna-xs \
     "Create a small TypeScript utility library with three functions, add unit tests,
      and ensure all tests pass. Use npm and vitest. Run the tests at the end and report the result."
   ```

   The agent ran `npm init`, installed `typescript vitest @types/node tsx`, wrote
   `tsconfig.json`, `src/utils.ts` (`factorial`, `isValidEmail`, `average`) and
   `src/utils.test.ts`, then ran `npm test` and `npm run build`. Re-running the tests
   independently afterwards gave **10/10 passing**.

Routy telemetry for steps 2–3 (`inference_requests`):

| Metric | Value |
|---|---|
| Requests | 13, all `success`, all streamed |
| Tool-call turns | 10 (`finish_reason = tool_calls`), 10 tool calls passed through |
| Provider-reported usage | 13/13 requests; 228,796 input / 2,525 output tokens |
| Avg time to first token / latency | 2.2 s / 4.4 s |
| Errors | 0. No `unsupported_parameter` rejections across the runs on all four models (step 4), so OpenCode v2.2.6's request shape passes Routy's strict validation |

4. The other three configured models each ran a short tool-using task in the same project:
   `opencode run -m routy/<model> "Read src/utils.ts and tell me ... the exported functions"`.
   All three called OpenCode's file tools (`read`, plus `glob` for Ultra) through Routy and
   answered correctly:

   | Model | Requests | Success | Tool calls | Reasoning tokens reported |
   |---|---|---|---|---|
   | `nim-minimax-m3.1-flash` | 3 | 3 | 1 | 33 |
   | `nim-nemotron-lightning` | 3 | 2 + 1 `client_disconnected` | 1 | 71 |
   | `nim-nemotron-ultra` | 4 | 4 | 2 | 139 |

   The one `client_disconnected` row is OpenCode's background session-title request. It
   was still streaming when the run finished and OpenCode exited. Routy cancelled the
   upstream call and recorded the disconnect, which is the intended behaviour.

What this shows: requests reach Routy, model resolution works (OpenCode only knows
`nim-laguna-xs`), streaming works, tool calls and tool results survive the round trip in
both directions, and the agent completes a real task.

Known caveat: the first headless run hung for about 10 minutes without sending a single
request to Routy, and was killed by a timeout. The cause is **unexplained**. Every later
run (6 of them) worked on the first try. If `opencode run` hangs, check Routy's log: if no
`/v1/chat/completions` request arrived, the problem is on the OpenCode side.

### Phase 2: `routy/auto` verification (2026-12-06)

The same setup, with `auto` added to the config and quality scores from the benchmark
dev split loaded:

```
opencode run --standalone -m routy/auto "Create src/math.mjs exporting gcd(a, b) and lcm(a, b) ...
  and test/math.test.mjs with node:test ... Then run 'npm test' and report whether all tests pass."
```

- The agent wrote both files and ran `npm test`. Re-running the tests independently gave **4/4 passing**.
- `routing_decisions` recorded 6 intelligent decisions:
  - Five agent turns were classified `code_generation`, complexity `very_high`, and all were routed to `nim-minimax-m3.1-flash`.
  - The sixth was OpenCode's background title request (`code_generation` / `high`, same model). It was cancelled when OpenCode exited (`client_disconnected`).
  - There were no fallbacks. Routing decision latency was 0.5–1.4 ms per turn.
- Every turn landed on the same model here, because the long agent context (about 18K input tokens with tool schemas) looks like hard code generation on each turn. In the benchmark's agent tasks, consecutive turns did switch models (`nim-nemotron-lightning` → `nim-minimax-m3.1-flash` on h10). Per-turn switching is expected behaviour: routing has no session stickiness yet.
