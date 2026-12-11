# Routy routing benchmark: v2 / dev (subset: d01-repo-inventory)

- Run: 2026-12-08T17:08:59.913Z → 2026-12-08T17:09:19.890Z, 1 run(s) per task, temperature 0
- Limits: per-request client timeout 600 s for every strategy and model (4 client retries; timeouts are not retried); requests over 300 s are reported separately; session budget: each task's timeoutMs, checked before every turn (a session can exceed it by at most one request)
- Git: `6428d59c08f8e2ee083bee575b54a2eb7a5572fa` (**working tree had uncommitted config/source changes**)
- Tasks: 1 (dev (subset: d01-repo-inventory)); records: 1
- Config hashes: routing.json=518a14e023f4, models.json=0f85eeec9669, quality-scores.json=017967e13e94, dataset=5b757f529f32
- Quality scores: benchmark dev scores for dataset v1+v2, generated at git 381c71eae938205a87e2645cadccb28d65661a7e
- Servable models: `nim-laguna-xs` (poolside/laguna-xs-2.1, pricing known), `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b, pricing known), `nim-minimax-m3.1-flash` (minimaxai/minimax-m3.1-flash, pricing known), `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b, pricing known)

## Read this first

- Small sample: 1 tasks × 1 run(s) per strategy. One task is 100.0 percentage points; differences of one or two tasks are not evidence of improvement.
- This is the DEVELOPMENT split. Quality scores are derived from it, so routed strategies evaluated here are not an unbiased test.
- Routy's classifier disagreed with the author's label on 1/1 tasks (d01-repo-inventory: code_generation).
- Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.
- Run order: interleaved (seed 20261206): for each run and task, all strategies in a seeded shuffle. This spreads time-of-day latency drift and stats refreshes across strategies, but fixed-model traffic now runs alongside routed traffic and feeds the gateway's rolling latency/health statistics.
- A reply cut off at max_tokens with no tool calls ends the session as incomplete_length (--on-truncation end, the default).
- Every v2 run is its own Routy session (fresh X-Routy-Session-ID per strategy, task, run and attempt). auto:* runs send session_affinity=disabled, i.e. request-level routing on every turn; session:* runs use affinity. The primary comparison (fixed before any run) is session:adaptive and session:strict, each paired against auto:balanced.
- Session transcripts and final workspaces are in `sessions/` (--artifacts all; not committed to git; local paths redacted). Read one with `pnpm bench:show <file>`.

## Summary

| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 100.0% | 100.0% | 1 | 0 | 0 | 0 | 0 | 19.8 s | 19.8 s | 1222 ms | 14266 | 889 | 15155 | 10.0 | 0.00 |

## Cost

| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | $0.000963 | $0.000963 | 0/1 | $0.000963 |

`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.

## Per-task results

| Task | Category | `fixed:nim-laguna-xs` |
|---|---|---|
| d01-repo-inventory | tool_orchestration | ✅ |

## Every non-passing run

None.

## Definitions

- **passed**: evaluated correct by the task's deterministic evaluator (exact/normalised answer, numeric tolerance, JSON field equality, or `node --test` in a sandbox). No LLM judge.
- **failed**: complete but wrong answer, or tests fail. **invalid**: no evaluable answer (missing `ANSWER:` line, code block or JSON). **incomplete**: truncated (`finish_reason=length`) or the agent hit its turn limit with failing tests. **error**: infrastructure failure after retries (HTTP error, routing refusal, timeout).
- **Completion** = (passed + failed) / runs. **Pass rate** = passed / runs. Failures of every kind stay in the denominators.
- Latency = client-measured wall time for the whole task (summed over agent turns), excluding `error` runs. TTFT = first streamed delta of the first request (reasoning deltas count).
- Retries = client-side HTTP 429 / network retries. Gateway fallbacks are counted separately when routing telemetry is available.

## Session-level results (v2)

Each run is one agent session. **Pass rate CI** is a Wilson 95% interval over runs; repeated runs of the same task are not independent, so it overstates precision. Tasks passed in all / any run is the task-level view. Wall time includes tool execution and excludes infrastructure errors.

| Strategy | Pass rate | 95% CI (runs) | Pass rate excl. infra errors | Tasks passed all runs / any run | Mean wall | Median wall | p95 wall | Avg turns | Tool calls | Input tok | Output tok | Reasoning tok | Tokens / success | Avg model switches | Sessions with a switch | Fallbacks | Cost |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 100.0% (1/1) | 20.7%–100.0% | 100.0% | 1 / 1 of 1 | 19.8 s | 19.8 s | 19.8 s | 11.0 | 10 | 14266 | 889 | 0 | 15155 | 0.00 | 0/1 | – | $0.000963 |

Cost is **unavailable** wherever a model has no pricing (NVIDIA NIM free tier): unknown cost is never counted as zero. `Tokens / success` is a proxy, not money (all tokens spent, failed sessions included, per passed session).

### Requests over 300 s

Single requests slower than 300 s, reported separately. They count normally in every rate (a request is only cut off at the client timeout, which is the same for every strategy and model).

| Strategy | Slow requests | Sessions with one | Slowest request |
|---|---|---|---|
| `fixed:nim-laguna-xs` | 0 | 0/1 | 8.5 s |

### Failure taxonomy

| Strategy | passed | failed | invalid | incomplete_turns | incomplete_length | incomplete_timeout | error_infra | eval_error (excluded) |
|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 1 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |

- `error_infra`: gateway/provider/HTTP/timeout failure after client retries (not a model-quality signal, but kept in the pass-rate denominator). `eval_error`: the evaluator itself failed; excluded from every denominator.
- `incomplete_turns`: hit the turn limit; `incomplete_length`: final reply cut at max_tokens; `incomplete_timeout`: exceeded the task's wall-clock budget (slow picks are penalised by design).

### Primary comparison (named before the run)

Paired by (task, run) against `auto:balanced` (request-level routing, affinity disabled). Wins = treatment passed and baseline failed. p = exact two-sided sign test on discordant pairs. This is the only contrast that isolates session affinity.

| Treatment | Pairs | Wins | Losses | Both pass | Both fail | Sign-test p |
|---|---|---|---|---|---|---|

### Routing behaviour inside sessions

Session actions come from the gateway's persisted routing decisions when telemetry is available (otherwise from the `x-routy-session-action` response headers); `forced_switch` includes switches caused by a pre-response fallback.

| Strategy | First-turn model | Session actions (all turns) | Source | Task phases (gateway classifier) |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | nim-laguna-xs ×1 | no_affinity ×11 | response headers | – |

### Pass rate by task type

| Task type | Tasks | `fixed:nim-laguna-xs` |
|---|---|---|
| repository_exploration | 1 | 1/1 |
