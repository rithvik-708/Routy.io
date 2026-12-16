# Session-aware routing (Phase 3)

Without sessions, Routy routes every request on its own. A coding agent sends many requests for one task: explore, read, edit, run tests, fix, verify. Routing each one separately can switch models between turns because rolling statistics or the shape of the request changed, even though the task did not. Session-aware routing keeps one task on one model unless there is a stated reason to switch, and records that reason.

## Identifying a session

The first source that is present wins:

| # | Source | Recorded as |
|---|---|---|
| 1 | `routing.session_id` in the request body | `routy_body` |
| 2 | `X-Routy-Session-ID` header | `routy_header` |
| 3 | An allowlisted client header (`routing.json` → `session.clientHeaders`, default `["x-opencode-session-id", "x-session-affinity", "x-session-id"]`) | `client_header:<name>` |
| 4 | None of the above | no session: request-level routing, unchanged from Phase 2 |

- Ids must match `^[A-Za-z0-9._:-]{1,128}$`.
- An invalid **explicit** id (sources 1 and 2) returns `400 invalid_session` with the matching `param`.
- An invalid **client header** is ignored, so a client quirk never fails inference.
- Routy never builds a session id from prompt content.

**OpenCode.** OpenCode 2.x (2.2.6, 2.4.5) and 1.19.x (1.19.6) send `x-opencode-session-id`, which stays the same across a conversation's agent turns (verified live: `routing_sessions.source` is `client_header:x-opencode-session-id`). OpenCode 1.18.x (checked with 1.18.18) sends no `x-opencode-session-id` to a provider that is not its own: it sends the session id as `x-session-affinity` and `X-Session-Id`. All three are in the default allowlist, so an unmodified OpenCode install of any of these versions gets session routing with no extra header. One caveat: OpenCode fills `x-session-affinity` and `X-Session-Id` with `parentID ?? fork.sessionID ?? id` (read from the OpenCode 2.4.5 binary). A **subagent's** requests carry its **parent's** id there, so without `x-opencode-session-id` they join the parent's Routy session and share its preferred model and its failure, latency and phase history. OpenCode 2.x and 1.19.x also send `x-opencode-session-id` (the session's own id), which is first in the allowlist, so there every subagent is a session of its own. Before R-38 every 1.18.x turn was routed per request (`session_id` NULL in `routing_decisions`). Its background title request carries the same id but has no tools. With `session.anchorRequiresTools` (default `true`), only a request that carries tools can set the session's first model. Side requests before that point are routed per request (action `no_anchor`).

### Request fields

```json
{
  "model": "auto",
  "messages": [...],
  "routing": {
    "session_id": "task-1234",
    "session_affinity": "adaptive",
    "session_metadata": { "repo": "routy", "ticket": "R-12" }
  }
}
```

- `session_affinity` takes `strict`, `adaptive` or `disabled`. The default is `session.defaultAffinity` (`adaptive`). It returns 400 when combined with an explicit model, or when `policy.allowClientAffinity` is `false`.
- `session_metadata` holds at most 8 keys (`[A-Za-z0-9_.-]{1,32}`), each value at most 64 characters. Use it only for non-sensitive labels, because it is stored.
- Explicit models (`"model": "nim-..."`) are still tracked as sessions for analytics but are never rerouted.

### Response headers

`x-routy-session-id` and `x-routy-session-action` are sent on streaming and non-streaming responses. The actions are:

| Action | Meaning |
|---|---|
| `initial` | First preferred model chosen for the session |
| `retain` | The preferred model was kept |
| `switch` | Adaptive switch for a stated reason (see below) |
| `forced_switch` | The preferred model could not be used: health, a hard constraint, a pre-response fallback, its previous agent turn was cut off at `max_tokens`, or its previous turn failed after the stream started |
| `no_affinity` | Session tracked; affinity disabled or explicit model |
| `no_anchor` | Tool-less request before the session has a model |
| `unavailable` | Session store unreadable or at capacity; routed per request |

## Affinity modes

Affinity runs **after** hard constraints and the strategy ranking, and only re-orders the *eligible* models. It can therefore never bring back a model that a capability check, exclusion, cost or latency limit, or health check rejected. A current model that is no longer eligible always produces a `forced_switch`.

- **disabled:** the Phase 2 ranking on every request.
- **strict:** keep the current model while it is eligible; otherwise `forced_switch` (`model_down`, `model_unavailable`, `hard_constraint:<reasons>`).
- **adaptive** (default): keep the current model unless one of these triggers fires:

| Trigger | Condition (defaults) |
|---|---|
| `repeated_failures` | ≥ 2 consecutive failed requests of the current model **in this session**. The target is preferably a model that has not failed before responding in the recent window (see *Failures before responding*). Client disconnects aren't failures, and neither is a 429 that limits the provider's whole key (`rateLimitScope: key`). A per-model 429 counts (see ROUTING_ARCHITECTURE, *Rate limits*). |
| `latency_exceeded` | The last ≥ 2 turns **since the model became current** above the limit, **and** an eligible alternative is estimated faster **for the same expected output** (its estimate is rescaled to the current model's expected output tokens with its own decode rate). The limit is `max_latency_ms` (request), else `session.switching.maxTurnLatencyMs`, both on the whole turn; else a relative limit of `relativeTurnLatencyFactor` (2) × the model's own history, at least `relativeTurnLatencyFloorMs` (10 s) so short noisy turns never trigger it (none while it only has the config fallback; `0` disables). The relative limit judges what the turn says about the model, not how much it wrote (R-53): when the model has a measured decode rate and the turns reported their output tokens, a turn's time **beyond decoding its output at that rate** is compared with the factor × the model's own time to first token; otherwise the whole turn is compared with the factor × its typical turn. A turn that writes a 2,000-token file at the model's usual 50 tokens/s takes 40 s and is not a breach |
| `quality_advantage` | The strategy's best alternative beats the current model by more than the margin, after ≥ 2 turns on the current model and ≥ 3 turns since the last switch |
| `provisional_anchor` | Within `provisionalAnchorTurns` (3) requests of the first anchor, and before the session's first switch, the complexity level has risen above the anchor's: the session re-anchors on the strategy's choice, with **no dwell or margin**. At most once. The anchor is taken from the prompt's wording on turn 1, before the agent has read anything; a short prompt that points at a spec scores low there (R-50). `0` disables |

  Otherwise the action is `retain`, with reason `strategy_agrees` or `retain_hysteresis`; the advantage and threshold are recorded.

### Hysteresis

Hysteresis comes from three mechanisms:

1. **Margin per strategy** (`session.switching.margins`):
   - `balanced`: 0.15 utility
   - `quality_first`: 0.05 quality
   - `cheapest`: a 20% known-cost saving
   - `research`: 0.10
2. **Minimum dwell:** 2 turns on a model before a non-forced switch.
3. **Cooldown:** 3 turns after a switch.

The margin is halved (`phaseChangeMarginFactor` 0.5) when the task phase changes, or when complexity jumps by ≥ 2 levels against the complexity at which the model was chosen. A phase change counts only when (R-51):

- the new phase has heuristic confidence ≥ 0.5 (`phaseChangeMinConfidence`) and has **held for 2 turns** in a row, this request included (`phaseChangeMinTurns`). It then reduces the margin on that one turn;
- it is not a move **inside the agent loop** (`code_analysis`, `implementation`, `testing`, `debugging`), where an agent reads, edits, tests and fixes code (`ignoreAgentLoopPhaseChanges`, default `true`). Moves into or out of the loop (`planning → implementation`, `testing → completion`, into `review`) count.

Before R-51, every confident change counted. In the 2026-12-11 field test the phase label changed on 70% of agent turns (138 of 198 in report B), so the margin was halved most of the time and switches passed at an advantage of 0.148 against a designed margin of 0.15. `phaseChangeMinTurns: 1` and `ignoreAgentLoopPhaseChanges: false` restore the earlier rule.

These values were set from first principles before any v2 benchmark run, and were not tuned on holdout data:
- In balanced utility units, 0.15 is about the gap between neighbouring tiers. Smaller gaps are within the noise of the rolling latency and quality estimates.
- A dwell of 2 lets a model see a task's first exchange before being judged.
- A cooldown of 3 prevents flip-flopping.

### Replies cut off at max_tokens

A reasoning model can spend the whole `max_tokens` budget thinking and stop with `finish_reason: "length"` and no tool call (v2 holdout, 2026-12-07: minimax did this on every h04 run). A streamed reply has already been delivered, so Routy can't retry it; a non-streaming reply is replaced before responding by the truncation fallback (see below). Across sessions, every cut-off also lowers that model's routing quality through its cut-off rate ([ROUTING_ARCHITECTURE.md](ROUTING_ARCHITECTURE.md)). Within a session, Routy reacts on the next turn:

- A turn counts as cut off only if the request carried tools (an agent turn), succeeded, ended with `finish_reason: "length"`, and returned no tool calls. A cut-off side request (for example title generation with a small `max_tokens`) never moves the session. Routy never changes the client's `max_tokens`.
- If the session's most recent turn (client disconnects skipped) was cut off on the preferred model, the next turn is a `forced_switch` with reason `length_truncation`, in **strict and adaptive** alike. Dwell and cooldown don't apply, as with any forced switch. The target is the best-ranked eligible model that wasn't itself cut off in the recent window.
- If every eligible alternative was also cut off, the current model is kept (`retain`, reason `length_truncation_no_alternative`).
- In adaptive mode, a model that was cut off within the recent window (`recentWindow`, 8 turns) is never a `quality_advantage` target, so the session doesn't switch straight back to it. This includes models whose cut-off reply the truncation fallback discarded (recorded on the turn as `cutOffDiscarded`).
- Affinity `disabled` gets no session switch. Request-level routing still learns from the cut-off rate, so the model may change through the normal ranking. Explicit-model requests are never switched.
- The rule is a boolean (`session.switching.switchOnTruncation`, default `true`); it has no tuned threshold.

### Failures after the stream started

A streamed turn can fail after output has reached the client: the upstream stalls past the idle timeout, the connection drops, or the upstream reports an error mid-stream. Routy can't replace a response that is already partly delivered, so the client receives an in-band error and typically retries the turn. Routy makes that retry go elsewhere:

- A turn counts as a mid-stream failure if it was streamed, output had started, and it failed with a provider error (`provider_timeout`, `provider_network_error`, `provider_unavailable`, …). Client disconnects and request errors never count. Failures **before** output started are pre-response failures, handled by fallback instead.
- If the session's most recent turn (client disconnects skipped) failed mid-stream on the preferred model, the next turn is a `forced_switch` with reason `mid_stream_failure`, in **strict and adaptive** alike. The target is the best-ranked eligible model that hasn't itself failed mid-stream or been cut off in the recent window.
- If there is no such model, the current model is kept (`retain`, reason `mid_stream_failure_no_alternative`).
- In adaptive mode, a model that failed mid-stream within the recent window is never a `quality_advantage` target.
- The rule is a boolean (`session.switching.switchOnMidStreamFailure`, default `true`).

### A session is one task (R-52)

Agents compact long conversations: OpenCode summarises the context and continues from the summary. Before R-52 the session was then classified as a different task. In the 2026-12-11 field test, after a compaction at 111,622 input tokens, the category changed from `code_generation` to `tool_orchestration` and complexity fell from very_high (6) to medium (3) for the remaining 60 requests. The quality source changed from `benchmark_dev_category` to `benchmark_dev_overall`, and that alone made a `quality_advantage` switch.

The session keeps its task in `affinity_state` (no migration):

- **Category:** taken from the session's first agent turn. Every request in the session estimates quality for this category, so the quality source (benchmark category or overall) stays the same for the whole session, side requests included.
- **Peak complexity:** the highest complexity the session's agent turns have reached. An agent turn that alone scores lower keeps the peak, so a task does not get easier because the conversation was compacted or the agent moved on to running tests.
- **Compaction:** an agent turn whose estimated input is below half the largest provider-reported input of the recent turns, after a summarization turn (the compaction call), is a compaction (`compactedAt`). From then on, agent turns keep the session's category.

Decisions say what was kept (`sessionTask` and the reasons: "context compaction detected", "kept the task's category …", "kept the task's peak complexity …"). Nothing changes with affinity `disabled`.

### Failures before responding (R-48)

A model can also fail **before** responding: a first-byte timeout, a 5xx, a network error, or a 429 that limits only that model. Fallback serves the turn from the next-ranked model, and the session remembers what happened. Before R-48 it didn't: in the 2026-12-11 field test, a hard session switched back to a model within 2–5 requests of each of its seven 429s, changing models 20 times in 121 requests.

- **Recorded on the turn.** The turn lists its `failedAttempts` (model, error code and kind, `latencyMs`, the 429's scope). A turn that failed outright before responding counts too. Client disconnects, key-wide 429s (`rateLimitScope: key`) and mid-stream failures are not counted here.
- **No switch back for the window.** In adaptive mode, a model with such a failure in the recent window (`recentWindow`, 8 turns) is never a `latency_exceeded` or `quality_advantage` target, the same rule that applies to cut-off and mid-stream-failed models. `repeated_failures` still leaves a failing current model, preferring a target that has not failed too.
- **A single 429 keeps the preferred model.** When the preferred model's only failure in a request is a per-model 429, and it has no other pre-response failure in the recent window, the fallback serves the turn but does not become preferred: `forced_switch`, reason `fallback:provider_rate_limited: … stays preferred (first failure in the recent window)`. A repeated failure, or any other kind (a timeout, a 5xx), makes the executed model preferred, as before. So one 429 causes at most one model change.
- **Retry-After holds the model.** A per-model 429 with `Retry-After` holds that model until it ends. While the preferred model is held, each turn goes to the best other model without calling it: `forced_switch`, reason `preferred_rate_limited`, not committed. The preferred model is used again once the hold ends. This applies in strict mode too.
- **The overridden switch stays visible.** When a fallback overrides a switch the decision had just made, `session_reason` names it (`overrode switch (quality_advantage) a -> b`).
- The rule is a boolean (`session.switching.avoidFailedModels`, default `true`). `false` restores the earlier behaviour.

### Interaction with fallback

If pre-response fallback runs a different model, the **executed** model becomes the session's preferred model (`forced_switch`, reason `fallback:<error code>`). The failure counts against the original model. For the truncation fallback the reason is `fallback:length_truncation`, and the discarded reply counts towards the original model's cut-off rate instead of against its reliability.

## Task lifecycle phase

`src/core/routing/lifecycle/task-phase-classifier.ts` is deterministic and makes no model calls. It classifies the current turn as one of:
- `planning`, `repository_exploration`, `code_analysis`
- `implementation`, `debugging`, `testing`
- `review`, `completion`, `unknown`

**Inputs:**
- whether the conversation has an assistant turn
- the role of the last message
- **names** of recent tool calls, mapped through `lifecycle.toolKinds`
- whether exec arguments look like a test command, and whether tool output shows test pass or fail patterns (bounded linear regexes run in memory; the text is never stored)
- first-turn keywords and the previous phase

The output is `{phase, confidence, confidenceKind: "heuristic", explanation, signals}`. Weak or conflicting signals give `unknown`.

**Uses:**
1. It is recorded on every decision and session turn.
2. A phase change lowers the adaptive switching margin.
3. `lifecycle.phaseQualityMultiplier` can weight balanced routing per phase. It ships **neutral** (1.0), because "phase X favours model Y" is unproven.

## Persistence

Migration `0003_routing_sessions` is additive only. It adds:
- **`routing_sessions`**: one row per session id. It holds lifecycle, generation, the initial routing settings, the current strategy and affinity, the current model, provider and phase, aggregate counters (requests, switches, errors, fallbacks, tool calls, tokens, latency), `model_history` (up to 50 segments), `recent` (a ring buffer of structured turns) and `version`. A turn's `latencyMs` is the served attempt's own time, and `failedAttempts` lists the attempts that failed before it (model, error code and kind, `latencyMs`), so a timeout stays with the model that timed out (R-47). `total_latency_ms` adds what the client waited.
- **`inference_requests.session_id`**
- **`routing_decisions`** columns: `session_id`, `session_action`, `session_reason`, `task_phase`, `task_phase_confidence`, `session_context` (counts and ids only).

Routy stores no prompts, completions or tool output.

## Lifecycle, concurrency and failure policy

**Lifecycle**
- A session expires after `idleTimeoutMs` (30 min) of inactivity or after `maxLifetimeMs` (24 h).
- A background sweeper marks idle rows expired. `pnpm sessions:cleanup [--days N]` deletes sessions that ended more than `retentionDays` (30) ago.
- `DELETE /v1/routing/sessions/:sessionId` terminates a session.
- Reusing an expired or terminated id revives the same row as `generation + 1`, with affinity reset and aggregates continuing.

**Cache and storage**
- `SessionManager` keeps an LRU cache (read-through, write-behind).
- A cache miss is one indexed read, bounded by `lookupTimeoutMs` (50 ms). Concurrent misses for one id share that read.
- Snapshots are saved through a per-session serialized queue with a version guard, so an older snapshot never overwrites a newer one.
- After a session's first save in the process, a save is an in-place `UPDATE` that rewrites a JSONB column (`model_history`, `recent`, `affinity_state`, `initial_routing`, `task_metadata`) only when it changed. No index covers `last_activity_at` and the table has fillfactor 80, so most saves are HOT updates (migration `0006_write_amplification`).

**Concurrency**
- The session-aware part of routing (context, decide, commit) runs under a per-session lock, so concurrent requests of one session see each other's commits.
- Only the decision is serialized, not inference.
- Twenty concurrent first requests of a new session produce one row, one preferred model and `request_count = 20` (tested).

**When the store is unavailable**
- A lookup error or timeout, an open circuit breaker (3 failures → 30 s), or a full cache all fall back to request-level routing with action `unavailable`. The cache only counts as full when `maxActiveSessions` sessions have a request in flight or a write pending: before refusing a new session, idle cached sessions (already persisted) are evicted, least recently used first, and reload from the store on their next request.
- Write failures are logged and never fail a request.
- On a cold PostgreSQL pool, the first connection can take longer than the 50 ms lookup budget (about 140 ms measured locally). That first request after startup is routed per request.

**Single instance only.** The session cache is in-process. Running several replicas needs sticky load balancing by session id.

## Analytics and explain (admin key)

| Endpoint | Purpose |
|---|---|
| `GET /v1/analytics/sessions/summary?since&until` | Totals by status, average requests, duration and switches, failure rates, tokens, affinity, model, source and phase distributions. Monetary cost is not aggregated. |
| `GET /v1/analytics/sessions?status&model&affinity&since&until&limit&cursor` | Keyset-paginated list (limit ≤ 100) |
| `GET /v1/analytics/sessions/:sessionId` | Session state, model history, provider history, recent requests |
| `GET /v1/analytics/sessions/:sessionId/decisions?limit&cursor` | The session's routing decisions in request order (`session_started_at`, then `session_request_number`, not insertion order: decisions are written asynchronously, and an id reused after its session row was deleted numbers from 1 again), with session action and reason, phase and context |
| `POST /v1/routing/session/explain` | Chat body plus session id. Dry run: shows the session context, the affinity outcome, and what request-level routing would have picked. Changes nothing. |

Without PostgreSQL, the analytics endpoints return `503 analytics_unavailable`.

## Performance

`pnpm bench:session-overhead` measures the in-process overhead. Results are in `benchmarks/results/*-session-overhead/report.md`. On a cache hit, session routing added about 0.2 ms p95 locally (target < 10 ms p95). A PostgreSQL cache miss was about 1.3 ms p95.

## Configuration reference

All fields have defaults (`src/core/routing/routing.config.ts`): `session.*`, `session.switching.*`, `lifecycle.*`, `policy.allowClientAffinity`. Set `session.enabled: false` to turn session tracking off completely.

### Prompt caching and switching (#137)

Switching model mid-conversation throws away the prompt-cache prefix the current model holds. With `session.cacheAwareSwitching: true` (off by default), an adaptive session keeps its model when a **voluntary** switch would not pay for that loss:

- switching cost = cached prefix tokens × (current input price − current cache-read price), where the cached prefix is the prompt size of the current model's last successful turn;
- the switch goes ahead only if (current estimate − alternative estimate) is larger than the switching cost; otherwise the decision is `retain_hysteresis` with the reason in the explanation.

The check only adds a reason to stay. It never blocks a forced switch (failures, model down, latency, cut-off replies), and it does nothing unless the current model has a `cacheReadPerMillionTokens` price (inline or through `priceRef`). It also stays out of switches to a pricier model (for quality or latency): only a switch made to save money is weighed against the cache loss.

`session.chatDefaultAffinity` (unset by default) sets the affinity for chat sessions, meaning `auto` requests without tools, when the client sends none. For example, `"strict"` keeps each conversation and its cache on one model. Unset, chat uses `session.defaultAffinity` as before.
