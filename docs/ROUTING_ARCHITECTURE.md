# Routing architecture (Phases 2–3)

Routy Phase 2 adds an **Intelligent Inference Routing Engine** in front of the Phase 1
gateway. The engine decides *which* model should serve a request, then hands
execution back to the unchanged Phase 1 `InferenceService`. The engine itself never
calls a provider.

```
client ──► POST /v1/chat/completions
             │  parse + validate (Phase 1 schema + optional `routing` block)
             ▼
        RoutingService.resolve()  ── mode: fixed | intelligent | shadow
             │
   ┌─────────┼──────────────────────────────┐
 fixed     intelligent                    shadow
   │         │ RoutingEngine.decide()       │ execute requested model (Phase 1 path)
   │         │   → ranked plan              │ setImmediate → decide() (no 2nd call)
   │         ▼                              │ record "what routing would have done"
   │   executeWithFallback(plan)            │
   ▼         ▼                              ▼
 InferenceService.prepareForModel → provider adapter → SSE / JSON response
             │
             └─ tracker.onFinish → routing_decisions row (+ inference_requests row)
```

## Modes

| Mode | Triggered by | Behaviour |
|---|---|---|
| **fixed** | any explicit model id or alias (default) | The Phase 1 path. No routing work runs. |
| **intelligent** | `model: "auto"` or `"routy/auto"` (`autoModelIds`) | The engine picks a model. The response's `model` field and the `x-routy-model` header name the model that actually served it. |
| **shadow** | `routing.mode: "shadow"` on an explicit model (if policy allows), or `explicitModelMode: "shadow"` in config with deterministic sampling (`shadowSampleRate`) | The requested model serves the request unchanged. A decision is computed after dispatch and stored with the deltas (selected minus executed) from pre-inference estimates. A shadow failure never affects the response. |

An explicit model is **never rerouted**. Sending `routing.mode: "intelligent"` with
an explicit model is a 400 error.

## Pipeline (`src/core/routing/`)

All of the steps below are deterministic, in memory, and have no network calls.
The optional research predictor is the only async step.

1. **Feature extraction** (`features/`) produces counts and booleans only:
   - characters per role
   - heuristic token estimate (`method: heuristic_chars_per_token`; Routy's models don't share a tokenizer)
   - turns, history, tool outputs, prior tool calls, tool count and schema size, images
   - code, math, structured data, structured output requested, reasoning instructions
   - subtasks, file references, debugging, fix requested, generation, review, exploration,
     "do not modify the code", strict output format, long context

   Scans are capped per message (head and tail, 8,000 chars) and in total (64,000 chars).
   Character totals still count everything. All regexes are linear-time. Raw text
   never leaves the extractor.

   Intent signals are read from the **instruction**, not from data pasted with it: fenced or
   tag-wrapped blocks of 1,000+ characters (a pasted log, a document) are skipped for intent,
   but still count for code detection and size. Detectors require evidence of what they name
   (issue #7):
   - debugging needs a problem report (bug, broken, fix, failing tests, "I get an error"); spec
     wording such as "must throw an Error" or "would fail if" is not debugging
   - code generation needs a code object within a few words of the verb ("implement the
     unfinished functions", "create src/validate.mjs", "add a `--json` option to the CLI"), or
     any form of "refactor"; writing `answers.json` is not code
   - counting phrases ("how many", "average of") are maths only with at least two numbers
     outside code blocks
   - a connector that only introduces the answer format ("then end your reply with …") is not
     another subtask, and neither is a follow-up step that checks or reports on the work ("then
     run the tests", "verify", "make sure they pass", "report the result", or a list item that
     is one). Agents are always told to do these, so they say nothing about the amount of work
     (R-41)
   - a list item is a subtask only when it starts with a verb that adds work ("Add tests",
     "2. implement the parser", "reproduce the race"). Requirement bullets ("point is [x, y]",
     "Don't mutate the inputs", "Must be O(1)") describe the same work (R-50: five of them made
     a medium prompt very_high)
   - `TypeError` / `ReferenceError` / `SyntaxError` signal a bug report only when they are not
     what the code is to throw, raise or reject with: "throws a TypeError when text is not a
     string" is a requirement, "crashes with TypeError" a symptom (R-50)
   - a bare continuation from the user ("continue", "go on", "ok") has no task of its own: the
     task signals are read from the first user message (`taskFromFirstUserMessage`)

   **An agent's harness is not the task (R-42).** A coding agent adds its own system prompt
   and tool schemas to every request: about 17K tokens for OpenCode, the same whatever the
   task. Counted as input, they made a one-word question `long_context / medium` inside
   OpenCode. Size signals therefore use `conversationTokens`: user, assistant and tool messages.
   Tool schemas never count, and the system prompt doesn't count when the request carries
   tools. Without tools, a system message may hold the document to work on, so it counts.
   `long_context` and the complexity input-size terms use it, so long user content and long
   tool output still count. `estimatedInputTokens` (cost, latency, context window) still
   counts everything.
2. **Task classification** (`classification/task-classifier.ts`): weighted rules per
   category. It reports the primary and secondary categories, the fired signals,
   and a confidence that is the margin between the top two scores. That confidence
   is labelled `confidenceKind: "heuristic"` because it is **not calibrated**.
   - There is no generic `coding` category any more: code without a stated intent counts
     towards `code_generation`, below any explicit intent. `coding` stays in the type list only
     so stored decisions and existing configs still parse.
   - A review request is `code_review` even when it mentions a bug, unless it asks for a fix.
   - A strict output contract ("only a JSON object with exactly these keys") makes extraction
     `structured_output`.
   - Agent work that explores or analyses a codebase and reports (with tools; "explore this
     repository", "analyse the import graph", "do not modify the source files") is
     `tool_orchestration`. Agent work that changes code is classified by that work
     (`code_generation`, `code_debugging`).
   - A short plain question asked inside an agent, before any tool was used, is `simple_qa`
     (`short_question_in_agent`): no code, maths, file reference, or code-generation, debugging
     or exploration intent. The tools say where it was asked, not what it needs (R-42).
3. **Complexity** (`complexity/complexity-estimator.ts`): a transparent score giving
   `low | medium | high | very_high`. Every contribution is a reason. Weights and thresholds
   live in `config/routing.json`. Signals that describe the same thing are not added up:
   - **task kind** (generation, debugging, review, explanation, reasoning instructions,
     maths): only the strongest counts
   - **working context** (code in the request, file references, tools offered): only the
     strongest counts, because an agent in a repository always has all three
   - everything else (advanced topic, subtasks, structured output, conversation size:
     `conversationTokens` over 2k / 8k / 32k) adds up. Prior tool calls weigh 0 by default
     (`complexity.weights.priorToolCalls`): every agent turn after the first has them, and at
     0.5 they took the field-test prompts (3.0) to exactly the high threshold on turn 2 (R-50)
   - **what the agent reads** (R-41): a spec or long file the agent reads counts through the
     conversation size, and failing tests in the latest tool results (node:test/TAP, jest,
     vitest, mocha, spec reporters, assertion errors) add `toolOutputFailingTests` (0.75).
     A task whose difficulty is in a README is otherwise indistinguishable from an easy one on
     its first turn. In the 2026-12-10 field test the easy task scored highest because its
     prompt listed "add…, add tests…, then run".
   - **the spec the prompt points at** (R-50): when the instruction names a document
     (`README.md`, `SPEC.md`, `docs/x.rst`, …) and the conversation holds the result of a tool
     call whose arguments name it, that text counts for the advanced-topic signal as if it had
     been pasted into the prompt. On the field-test fixtures, once the agent has read its spec,
     the hard task (concurrency, retries, backoff) goes from medium 3.0 to high 4.5, and the
     easy and medium tasks stay at 3.0. Other tool output never counts this way.

   `pnpm bench:classifier` compares the classifier with the benchmark authors' labels offline
   (see [BENCHMARKING.md](BENCHMARKING.md#classifier-evaluation)).
4. **Candidates** (`candidates/`): every configured model is evaluated and **rejections
   are explicit**. The possible reasons are:
   - `model_disabled`, `provider_not_configured`, `model_down`
   - `missing_capability:<streaming|tool_calling|json_mode|vision>`, using the same capability rules as the gateway
   - `context_window_exceeded`, `provider_excluded`, `model_excluded`
   - `cost_unknown_under_cost_constraint`, `cost_exceeds_limit`, `latency_exceeds_limit`, `quality_below_minimum`
5. **Estimates** for each eligible candidate:
   - **Latency:** time to first token plus expected output tokens ÷ the model's median decode rate, from precomputed history; else the model's historical p50 latency; else the configured fallback. The source is recorded, and degraded or down health multiplies the estimate. Time to first token comes from a per-model fit `intercept + perInputToken × input tokens`, made over successful streamed calls with provider-reported input tokens in the recent stats window (`stats.recentWindowHours`). Prefill grows with the prompt, so a 100k-token agent turn and a short title request get different estimates. The fit is used when it has `stats.minSamples` points, a positive slope, and prompt sizes spread over at least 1,000 tokens with the largest at least twice the smallest; a negative intercept is refitted through the origin, and the request's size is clamped to the sizes the fit was made on. It is used only when every candidate with history has one, so candidates are compared on the same formula; otherwise every candidate uses its median time to first token. Each candidate reports the prompt-size part (after the health penalty) as `latencyInputTermMs` (visible in `/v1/routing/explain`), and `/v1/routing/models` shows the fit as `latency.ttft_by_input`.
   - **Models without history (R-39).** Two rules keep an unobserved model from winning on an optimistic guess. Before them, in the 2026-12-10 field test the hard task anchored on `nim-laguna-xs` (no history, flat 5,000 ms × 1.25 = 6,250 ms, latency penalty 0) over MiniMax (16,442 ms measured on real 17K-token turns, penalty 0.20). The most-used model collects realistic latencies and gets penalised, so routing drifted to the least-observed model.
     - *Prompt-size term:* the configured fallback is the latency of a small prompt, and the estimate adds `perInputTokenMs × input tokens` (reported as `latencyInputTermMs`). The per-token time is the model's `fallbackPerInputTokenMs`, else the median slope of the measured models' prompt-size fits, else `defaultFallbackPerInputTokenMs` (0.1 ms/token: the 2026-12-06 OpenCode validation on NIM averaged 2.2 s to first token at about 17.6K input tokens).
     - *Never faster than the measured median:* among the eligible candidates, a `config_fallback` estimate below the median of the measured candidates' estimates is raised to that median **for ranking**. The median is taken before health penalties, and the raised model's own degraded/down factor is applied to it, so a degraded unobserved model still ranks slower than a healthy one. Unknown latency is treated like unknown quality (the minimum is imputed) and unknown cost (never cheap): it isn't assumed to be good. The candidate keeps `latencySource: config_fallback` and records its own estimate as `latencyConfiguredMs`, and the decision's reasons list the raised models. Max-latency constraints still use the model's own estimate, so a limit can't exclude a model only because the others are slow.
   - **Success rate without history (R-49).** A candidate with fewer than `stats.minSamples` recent calls used to have no success rate, and every strategy read that as 100% (`balanced` scaled quality by 1 and skipped the reliability penalty; `quality_first` scaled by 1; `cheapest` priced a success at 100%). So the least-observed model won near-ties: in the 2026-12-11 field test (report A) `nemotron-lightning`, which no request had used, anchored over `laguna` (same quality 0.638 and latency estimate 18,457 ms) because laguna's measured 91% counted against it, and the same prompts anchored on different models 30 minutes apart. Among the eligible candidates, the reference rate is now the **lowest** observed rate of the candidates with at least `stats.minSamples` calls (a pooled mean would still let the unobserved model beat a measured one that is below the mean, which is the reported case). A model with no calls gets the reference (`successRateSource: imputed`); one with `n` calls at rate `r` gets `(r·n + reference·(minSamples − n)) / minSamples` (`shrunk`), which is its own rate at `minSamples`. On an exact tie, a measured model ranks before an imputed one (tie-break: cost, latency, evidence, id). The rate and its source are on each candidate (`/v1/routing/explain`), and the reasons list what was imputed. With no measured candidate, nothing is imputed. The `health.minSuccessRate` floor uses observed rates only.
   - **Output length:** in a session with `session.outputPriorMinTurns` (3) or more recent turns that reported output tokens, their average (`session`); otherwise the per-model × category history once there are enough samples (`historical`), else a category × complexity table (`heuristic`). It is capped by `max_tokens` and carries lower and upper bounds.
   - **Cost:** `input/1e6 × price_in + output/1e6 × price_out`, with a range. If a model has no pricing, its cost is **unknown**. It is never 0.
   - **Quality:** the benchmark **dev-split** pass rate for the (model, category) pair, then the model's overall dev pass rate, then the configured tier prior, then unknown. Measured rates are smoothed toward the tier prior. Unknown quality is never given a maximum.
     - **Cut-off adjustment** (`quality/truncation-adjustment.ts`): the estimate is then multiplied by `1 − cut-off rate`, where the cut-off rate is the share of the model's recent agent turns that stopped at the token limit (`finish_reason: "length"`, no tool calls). The rate for the request's task category is used when it has `stats.minSamples` samples, otherwise the model's overall rate; without enough samples nothing changes. The candidate evaluation records `qualityRawScore`, `truncationRate`, `truncationSampleCount` and `truncationScope`, and a reason line names every model whose score dropped. The adjusted score is the one hard constraints (`min_quality_score`) and strategies see. Toggle: `quality.truncationAdjustment.enabled` (default `true`).
   Phase 3 adds **task phase** (`lifecycle/task-phase-classifier.ts`) to analysis. It is deterministic and uses tool names, the role of the last message and test-output patterns. Its confidence is heuristic.
6. **Strategy** (`strategies/`) ranks the eligible candidates. See [ROUTING_POLICIES.md](ROUTING_POLICIES.md).
6b. **Session affinity** (Phase 3, `session/session-affinity.ts`, only when the request has a session) re-orders the eligible ranking: strict, adaptive with hysteresis, or disabled. Because it only re-orders models that are already eligible, it can never override a hard constraint. See [SESSION_ROUTING.md](SESSION_ROUTING.md).
7. **Decision** (`decision/decision-builder.ts`) builds a `RoutingDecision` with:
   - the selected model and provider, task category and complexity
   - the estimates, confidence, ranking and every candidate's evaluation (capped at 64)
   - reasons (clipped), features, and `decisionLatencyMs`

## Live quality checks (#139)

Off by default. With `routing.quality.live` enabled (`baselineModel` and `judgeModel` required):

- **Sampling.** `sampleRate` (default 0.02) of `auto` requests without tools, chosen
  deterministically from the request id. Answers from the baseline model itself are not checked.
- **Off the request path.** After the client has the whole answer (streamed or not), the request
  is replayed on the baseline at temperature 0. The judge scores the served answer against the
  baseline's with the audit rubric (`routy-judge-v1`, `src/audit/replay/scoring.ts`), and a score
  of `passScore` (default 4) or more passes. Checks run one at a time from a queue of at most
  `maxQueue`; when it is full, checks are dropped (`dropped_checks`). Their cost counts toward
  the daily spend cap.
- **Into routing.** Once a model has `minSamples` (default 5) checks for a task category, its
  smoothed live pass rate for that category replaces the benchmark score (`quality_source:
  live_category`). Other categories keep their own evidence. Rows seeded from an audit replay
  (`QUALITY_SEED_REPLAY_PATH`) have no category and are used as `live_overall` when a category has
  too few checks.
- **Storage and alerts.** Scores and ids go to `quality_checks` (never content). The last 30
  days are reloaded at startup. A warning is logged once when a model's rate for a category
  falls below `alertBelow` (default 0.6).
- **Inspect.** `GET /v1/routing/quality` (admin key) lists pass rate, checks and
  `used_by_routing` per model and category.

## Execution and reliability

- **Pre-response fallback** (`reliability/routing-fallback.ts`): if the selected model
  fails **before any response bytes** are sent, the next-ranked eligible candidate is
  tried, up to `fallback.maxAttempts`.
  - Retried error kinds: unavailable, timeout, network, model_not_found, bad_response; auth when the next model is on another provider (credentials are per API key); and rate_limit when the next model is on another provider **or** the 429 is per model (see *Rate limits* below).
  - A 429 is backpressure, not a model failure: it changes neither model nor provider health, and it is not counted against a model's success rate in routing stats.
  - Fallback never happens after the first SSE byte, and never for invalid requests or cancellations.
  - **Each attempt is timed on its own (R-47).** A failed attempt's wait belongs to the model that failed. Each fallback step records `latencyMs`, the time the failed (or discarded) attempt took, in `routing_decisions.fallback_chain`. The served attempt's generation time (`generation_ms`) and time to first token (`attempt_ttft_ms`) start at its own upstream call. `latency_ms` and `ttft_ms` stay what the client waited, failed attempts included. Session turns and routing stats use the served attempt's own time. Before this, a 120 s first-byte timeout followed by a 2 s fallback reply was recorded as a 122 s turn of the fallback model, and `latency_exceeded` then switched straight back to the model that had timed out.
  - Streams commit at the upstream's **first data event**, not at its response headers: the attempt reads past the upstream's `start` until content, reasoning, a tool call or a finish arrives (a usage report alone does not commit: some upstreams report usage on every chunk), and only then are headers and the buffered events sent to the client. A stall or failure before that is a pre-response failure and is fallback-eligible. Keep-alives (SSE comments, role-only or empty chunks) reset the idle timeout but are not data, so the wait is capped at twice `REQUEST_TIMEOUT_MS`: past it, the headers are sent and the stream goes on without fallback, so a client is never left without headers indefinitely.
  - **Held reasoning (R-40).** On a streaming request that carries tools, an attempt that still has a next model to fall back to does **not** commit at a reasoning delta: reasoning is buffered until the first content or tool-call delta, then replayed in order. Until then nothing has reached the client, so:
    - a stall or upstream error during the reasoning phase falls back;
    - a reply that ends with reasoning only and `finish_reason: length` is a cut-off, discarded before responding (below);
    - reasoning without output for `fallback.reasoningHoldMs` (default 120 s; `0` turns holding off) abandons the attempt as `provider_timeout` and tries the next model. This is a per-turn cap on reasoning time.

    The last model in the chain, and requests without tools, commit at their first event as before: holding them could not lead to a fallback. Why: coding agents such as OpenCode don't retry a stream that fails after it started, so the session's forced switch on the *next* turn (below) only helps if the client sends one. In the 2026-12-10 field test, two of three runs ended on a mid-stream stall after the first reasoning token, and on a 596 s reply of 16,383 reasoning tokens cut off with no text or tool call.
  - **Upstream gaps.** `inference_requests.metadata.stream.maxUpstreamGapMs` records each stream's longest wait for an upstream event after its first data event, excluding time spent waiting on a slow client. That's what a per-model `idleMs` limits, so its tail per model can be read from telemetry. `nim-minimax-m3.1-flash` and `nim-nemotron-ultra` set `idleMs` to 60 s, the value they used to get from `REQUEST_TIMEOUT_MS`; tighten it once the gap tail is known.
  - After output has started, a stall is ended by the idle timeout and reported in-band. Recovery is on the next request: the stall counts against the model's health, and a session forces its next turn onto another model ([SESSION_ROUTING.md](SESSION_ROUTING.md)). The inference row's `metadata.stream.outputStarted` marks requests whose output had started.
  - **Cut-off replies** (non-streaming, and streaming replies that ended while reasoning was held; `fallback.onTruncation`, default `true`): an agent turn whose reply stopped at the token limit with no tool calls has not reached the client yet, so it is discarded and the next-ranked model is tried, within the same `maxAttempts`. The step is recorded with `errorCode: "length_truncation"`, `errorKind: "length"` and the discarded reply's provider-reported tokens (`discardedInputTokens`, `discardedOutputTokens`): they were spent but are not in the served request's usage or cost. If the last model is also cut off, its reply is served as is. A streaming reply whose text or tool call already reached the client is never replaced. The client's `max_tokens` is never changed: raising it turned cut-offs into timeouts in the h04 probe (commit `112f4dc`).
  - **Tool calls written as text (R-54)** (`fallback.onTextToolCall`, default `true`): some models emit their native tool-call markup in the reply's text when the provider does not parse it (`<tool_call>edit<arg_key>path</arg_key>…`, `<|tool_call…|>`, `[TOOL_CALLS]`, `<function=name>`, `<invoke name=`), with `finish_reason: stop` and no structured tool call. A coding agent takes that text as the final answer and ends the task with nothing done: in the 2026-12-11 field test a medium-task run ended 0/11 that way while Routy recorded a successful turn. An agent turn with such markup outside code (fenced blocks and inline code) and no structured tool call is discarded and the next-ranked model tried, within `maxAttempts` (step `errorCode`/`errorKind` `tool_call_as_text`): a non-streaming reply, or a streamed reply while its start is still held (an attempt with a next model, `reasoningHoldMs` > 0). Streamed content that starts with tool-call markup, or may still become it, is held like reasoning and read to its end; content that can't be markup is sent at once, as before. A reply that is served anyway (no model left, or the markup came after text that was already sent) is recorded with `inference_requests.tool_call_as_text` (migration `0010`) and as a failed session turn with error code `tool_call_as_text`.
  - The chain is recorded, and the request id stays the same.
- **Per-model timeouts** (`timeouts` in `config/models.json`): a model can override `REQUEST_TIMEOUT_MS` with its own first-byte, idle-gap and non-streaming total limits. A first-byte timeout happens before any response bytes, so it is fallback-eligible like any `provider_timeout`: a shorter limit fails over sooner, a longer one waits longer before failing over. The first-byte and idle timers run only while Routy waits on the upstream: time spent waiting for a slow client to read (socket backpressure) never counts as an upstream stall.
- **Per-model health**: a second health tracker keyed by model id.
  - A model is `down` after 3 consecutive failures, or when at least half of its last 10 calls failed (so a model failing every other request is caught too). It is excluded while `down` and inside its cooldown, then becomes half-open: **one** executing request at a time may probe it, and every other request keeps excluding it (`model_down`) until the probe's outcome is recorded. The claim is taken while candidates are generated, recorded on the decision as `probeClaims`, and given back if the model is not among the models the request will try. A claim with no outcome lapses after `health.probeTimeoutMs`. Explain and shadow evaluations never claim it.
  - The cooldown starts at `health.cooldownMs` and doubles with each failed probe, up to `health.maxCooldownMs`; a success resets it.
  - Separately, a model whose success rate in the routing stats is below `health.minSuccessRate` is rejected as `low_success_rate` (all strategies) while a more reliable model is eligible.
  - Latency stats count successful calls and provider timeouts: a model that times out looks slow, not only unreliable.
  - Provider-level health is only a penalty, so one slow model can't take every NIM model out of `auto`.
  - If excluding would leave nothing, the down models stay in with a penalty.
- **Routing failure vs inference failure**:
  - If the engine throws or times out (`routingTimeoutMs`), the request goes to `safeDefaultModel` and `routing_error` is recorded.
  - If no model satisfies a hard requirement, the response is `400 no_eligible_model`. When only health or availability excluded models, it is `503 no_available_model`. Both use type `routing_error` and summarise the rejection reasons.

### Rate limits (R-43)

Each provider declares what an upstream 429 limits, its `rateLimitScope` (`NVIDIA_NIM_RATE_LIMIT_SCOPE`, `OPENAI_RATE_LIMIT_SCOPE`):

| | `key` (OpenAI-compatible default) | `model` (NIM default) |
|---|---|---|
| Fallback before responding | only to another provider | also to another model of the same provider |
| Upstream `Retry-After` (needs the provider's limits on) | pauses every call to the provider | holds only that model, at most 60 s: a call to it is refused at once with a 429 (no upstream round trip), so the request falls back to a sibling; the other models aren't paused |
| Session consecutive-failure count | not counted (like a disconnect: says nothing about the model) | counted as a failure of that model |
| Model stats and health | not counted | not counted |

Why NIM is per model: in the 2026-12-10 OpenCode field test, a session moved off a NIM model that kept answering 429 to Nemotron Ultra on the same key, and Ultra then succeeded. That can't happen under a key-wide limit. A 429 from Routy's own provider queue (`PROVIDER_QUEUE_TIMEOUT_MS`) is always `key`: the queue holds every model of the provider.

Stats and health leave out 429s of both scopes on purpose. They measure whether an admitted call returns a reply. A per-model 429 is capacity, and it's acted on where that helps: the request falls back to a sibling model, and the session counts it toward a switch.

Not done: a per-model request-rate limit in Routy's own limiter. `NVIDIA_NIM_MAX_RPM` still paces the whole provider, which is conservative when the upstream limits each model separately.

## Telemetry and analytics

- `routing_decisions` (migration `0002`) holds one row per routed or shadow decision:
  - identity: decision id and request id (joins to `inference_requests`)
  - the decision: mode, strategy, requested, selected and executed model, category, complexity
  - estimates (tokens, cost, latency, quality and its source), predictor fields, features (jsonb), candidates (jsonb), reasons
  - routing outcome: decision latency, fallback chain, routing error, shadow deltas
  - actual outcome: tokens, cost, inference status
- **No prompt or response text is stored.**
- Rows are written asynchronously when the request finishes. Telemetry failures are logged and never fail a request.
- `PostgresRoutingStats` refreshes per-model aggregates on a timer (one SQL pass every `stats.refreshMs`), so routing never queries the database per request.
  - Latency, TTFT, throughput and the prompt-size TTFT fit use the served attempt's own timing: `generation_ms` and `attempt_ttft_ms` (migration `0009`), or `latency_ms` / `ttft_ms` on rows written before (R-47). A fallback step that timed out is a latency sample of the model that timed out, with its `latencyMs`.
  - Throughput is decode throughput: `output_tokens / (latency − TTFT)`.
  - Failures recovered by fallback still count against the model that failed. Replies discarded because they were cut off do not: they count only towards that model's cut-off rate.
  - **Cut-off rate** per model and per (model, task category): cut-off agent turns over successful agent turns, plus discarded cut-off replies from `fallback_chain`. Tool calls written as text, served or discarded, are counted alongside (`textToolCallCount`; R-54), and the quality adjustment scales quality by (1 − the share of agent turns that were either). Neither is a provider failure: the success rate is unchanged. It needs `inference_requests.request_had_tools` (migration `0004`); rows written before it are `NULL` and are not counted. The in-memory source (no database) computes the same rates.
- Analytics (`GET /v1/analytics/routing/{summary,models,decisions}`) need the admin key. They report:
  - mode, model, category and complexity distributions
  - fallback rate, unknown-pricing rate, decision-latency percentiles
  - shadow agreement and deltas
  - paginated decision history

## Performance

`pnpm bench:routing-overhead` measures `decide()` in process with the shipped
config. The inputs are the benchmark tasks plus synthetic agent-sized requests: up to
40 tool turns, about 150K characters and 30 tool schemas. See
`benchmarks/results/*-overhead/report.md` for the measured p50/p95. The target is a
p95 under 50 ms; it is a measurement, not a guarantee.

## Extension points

- **New strategy:** implement `RoutingStrategy` and register it in `RoutingEngine`.
- **Learned predictor:** implement `RoutingPredictor`, or serve the `routy.predictor.v1` HTTP contract. See [RESEARCH_MODEL_INTEGRATION.md](RESEARCH_MODEL_INTEGRATION.md).
- **Quality data:** regenerate `config/quality-scores.json` from the benchmark dev split. See [BENCHMARKING.md](BENCHMARKING.md).

## Known limitations

- Every NVIDIA NIM model has `pricing: null` (free tier), so cost-based routing
  can't actually rank by money in this deployment. `cheapest` uses its documented
  fallback order, and the balanced cost term is dropped.
- The classifier and complexity estimator are heuristics. Their confidence is not calibrated.
- Decisions depend on historical statistics that refresh every `stats.refreshMs`, so the
  same request can be routed differently over time. The benchmark observed this between runs.
- Pre-response fallback, `no_eligible_model` / `no_available_model`, cost-constrained
  filtering and cost-based ranking are covered by mock-provider tests. None of them has fired
  in live traffic yet. Live fallback rate so far: 0.
- Phase 3 added sessions. Requests without a session id are still routed per request.
  The session cache is in-process, so a multi-replica deployment needs sticky routing by session id.
- Only one live provider (NIM) has been validated. The second-provider paths
  (cross-provider fallback, mixed pricing) are tested with mocks only.
