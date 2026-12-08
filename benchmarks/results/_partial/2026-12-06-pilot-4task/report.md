# Routy routing benchmark: v2 / dev

- Run: 2026-12-06T18:14:01.367Z → 2026-12-06T18:52:46.494Z, 1 run(s) per task, temperature 0
- Git: `04e05d236bd2c6fd8ceda218cd4e0c2c00736cbd` (**working tree had uncommitted config/source changes**)
- Tasks: 4 (dev); records: 24
- Config hashes: routing.json=518a14e023f4, models.json=b98de5b25419, quality-scores.json=44bf70af80c5, dataset=bec69243f533
- Quality scores: benchmark dev scores for dataset v1, generated at git 1af6387ac9f2e69b771cb4af52a04d2e2625d567
- Servable models: `nim-laguna-xs` (poolside/laguna-xs-2.1, pricing unknown), `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b, pricing unknown), `nim-minimax-m3.1-flash` (minimaxai/minimax-m3.1-flash, pricing unknown), `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b, pricing unknown)

## Read this first

- Small sample: 4 tasks × 1 run(s) per strategy. One task is 25.0 percentage points; differences of one or two tasks are not evidence of improvement.
- This is the DEVELOPMENT split. Quality scores are derived from it, so routed strategies evaluated here are not an unbiased test.
- 4/4 servable models have no pricing (NVIDIA NIM free tier: `pricing: null`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The `cheapest` strategy cannot rank by price: it uses its safe fallback order (safeDefaultModel first), so `auto:cheapest` effectively runs the safe default model.
- Routy's classifier disagreed with the author's label on 1/4 tasks (d01-repo-inventory: code_generation).
- Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.
- Run order: interleaved (seed 20261206): for each run and task, all strategies in a seeded shuffle. This spreads time-of-day latency drift and stats refreshes across strategies, but fixed-model traffic now runs alongside routed traffic and feeds the gateway's rolling latency/health statistics.
- Every v2 run is its own Routy session (fresh X-Routy-Session-ID per strategy, task, run and attempt). auto:* runs send session_affinity=disabled, i.e. request-level routing on every turn; session:* runs use affinity. The primary comparison (fixed before any run) is session:adaptive and session:strict, each paired against auto:balanced.

## Summary

| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 75.0% | 75.0% | 3 | 0 | 0 | 1 | 0 | 41.2 s | 107.3 s | 634 ms | 47933 | 3871 | 69071 | 12.5 | 0.00 |
| `fixed:nim-nemotron-lightning` | 25.0% | 100.0% | 1 | 3 | 0 | 0 | 0 | 24.3 s | 85.0 s | 489 ms | 43534 | 4996 | 194120 | 11.3 | 0.00 |
| `fixed:nim-minimax-m3.1-flash` | 75.0% | 75.0% | 3 | 0 | 0 | 1 | 0 | 99.6 s | 251.5 s | 4574 ms | 10249 | 4215 | 19285 | 10.3 | 0.00 |
| `fixed:nim-nemotron-ultra` | 75.0% | 75.0% | 3 | 0 | 0 | 1 | 0 | 79.3 s | 93.3 s | 1149 ms | 39521 | 2990 | 56681 | 13.3 | 0.00 |
| `auto:balanced` | 75.0% | 75.0% | 3 | 0 | 0 | 1 | 0 | 155.3 s | 191.2 s | 5383 ms | 16052 | 5266 | 28424 | 12.0 | 0.00 |
| `session:adaptive/balanced` | 75.0% | 75.0% | 3 | 0 | 0 | 1 | 0 | 129.1 s | 209.1 s | 3875 ms | 15753 | 4685 | 27250 | 11.0 | 0.00 |
| _oracle (hindsight, fixed best-of)_ | 75.0% | 100.0% | 3 | 1 | 0 | 0 | 0 | 41.2 s | 89.3 s | 634 ms | 52261 | 5181 | 76588 | 11.8 | 0.00 |

## Cost

| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | unknown | unknown | 4/4 | unknown: 4/4 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-lightning` | unknown | unknown | 4/4 | unknown: 4/4 runs used models without pricing (never treated as free) |
| `fixed:nim-minimax-m3.1-flash` | unknown | unknown | 4/4 | unknown: 4/4 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-ultra` | unknown | unknown | 4/4 | unknown: 4/4 runs used models without pricing (never treated as free) |
| `auto:balanced` | unknown | unknown | 4/4 | unknown: 4/4 runs used models without pricing (never treated as free) |
| `session:adaptive/balanced` | unknown | unknown | 4/4 | unknown: 4/4 runs used models without pricing (never treated as free) |

`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.

## Routing choices (auto strategies)

- `auto:balanced` executed: nim-minimax-m3.1-flash ×4; fallbacks: 0
- `session:adaptive/balanced` executed: nim-minimax-m3.1-flash ×4; fallbacks: 0

| Task | Author category | Routy category / complexity | `auto:balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|
| d01-repo-inventory | tool_orchestration | code_generation / very_high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) |
| d02-cart-discounts | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) |
| d03-tests-page-range | code_generation | code_generation / high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) |
| d04-semver-satisfies | code_generation | code_generation / high | nim-minimax-m3.1-flash (incomplete) | nim-minimax-m3.1-flash (incomplete) |

Paired comparison (same task and run): `wins / losses` = tasks the auto strategy passed and the fixed model failed, and vice versa. With 12 tasks, differences of 1–2 are noise.

| Auto strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 0 / 0 | 2 / 0 | 0 / 0 | 0 / 0 |
| `session:adaptive/balanced` | 0 / 0 | 2 / 0 | 0 / 0 | 0 / 0 |

## Per-task results

| Task | Category | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` | `auto:balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|
| d01-repo-inventory | tool_orchestration | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| d02-cart-discounts | code_debugging | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ |
| d03-tests-page-range | code_generation | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ |
| d04-semver-satisfies | code_generation | ⏳ incomplete | ❌ | ⏳ incomplete | ⏳ incomplete | ⏳ incomplete | ⏳ incomplete |

## Every non-passing run

- `fixed:nim-nemotron-lightning` d02-cart-discounts run 1: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 12 turns
- `fixed:nim-nemotron-lightning` d03-tests-page-range run 1: **failed** (nim-nemotron-lightning) no test cases found; ended by final_answer after 6 turns
- `fixed:nim-nemotron-lightning` d04-semver-satisfies run 1: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 18 turns
- `fixed:nim-laguna-xs` d04-semver-satisfies run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-minimax-m3.1-flash` d04-semver-satisfies run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `auto:balanced` d04-semver-satisfies run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `session:adaptive/balanced` d04-semver-satisfies run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-nemotron-ultra` d04-semver-satisfies run 1: **incomplete** (nim-nemotron-ultra) tests fail (exit 1); ended by max_turns after 20 turns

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
| `fixed:nim-laguna-xs` | 75.0% (3/4) | 30.1%–95.4% | 75.0% | 3 / 3 of 4 | 56.0 s | 41.5 s | 107.5 s | 13.3 | 50 | 191732 | 15482 | 0 | 69071 | 0.00 | 0/4 | – | unavailable |
| `fixed:nim-nemotron-lightning` | 25.0% (1/4) | 4.6%–69.9% | 25.0% | 1 / 1 of 4 | 40.1 s | 24.6 s | 85.7 s | 11.0 | 45 | 174137 | 19983 | 7320 | 194120 | 0.00 | 0/4 | – | unavailable |
| `fixed:nim-minimax-m3.1-flash` | 75.0% (3/4) | 30.1%–95.4% | 75.0% | 3 / 3 of 4 | 129.3 s | 99.9 s | 251.5 s | 5.0 | 41 | 40995 | 16861 | 13099 | 19285 | 0.00 | 0/4 | – | unavailable |
| `fixed:nim-nemotron-ultra` | 75.0% (3/4) | 30.1%–95.4% | 75.0% | 3 / 3 of 4 | 83.3 s | 79.9 s | 95.2 s | 14.0 | 53 | 158085 | 11958 | 4091 | 56681 | 0.00 | 0/4 | – | unavailable |
| `auto:balanced` | 75.0% (3/4) | 30.1%–95.4% | 75.0% | 3 / 3 of 4 | 140.6 s | 155.4 s | 191.6 s | 6.3 | 48 | 64207 | 21064 | 14311 | 28424 | 0.00 | 0/4 | 0 | unavailable |
| `session:adaptive/balanced` | 75.0% (3/4) | 30.1%–95.4% | 75.0% | 3 / 3 of 4 | 129.8 s | 129.4 s | 209.2 s | 5.8 | 44 | 63013 | 18738 | 13162 | 27250 | 0.00 | 0/4 | 0 | unavailable |

Cost is **unavailable** wherever a model has no pricing (NVIDIA NIM free tier): unknown cost is never counted as zero. `Tokens / success` is a proxy, not money.

### Failure taxonomy

| Strategy | passed | failed | invalid | incomplete_turns | incomplete_length | incomplete_timeout | error_infra | eval_error (excluded) |
|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 3 | 0 | 0 | 1 | 0 | 0 | 0 | 0 |
| `fixed:nim-nemotron-lightning` | 1 | 3 | 0 | 0 | 0 | 0 | 0 | 0 |
| `fixed:nim-minimax-m3.1-flash` | 3 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| `fixed:nim-nemotron-ultra` | 3 | 0 | 0 | 1 | 0 | 0 | 0 | 0 |
| `auto:balanced` | 3 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |
| `session:adaptive/balanced` | 3 | 0 | 0 | 0 | 1 | 0 | 0 | 0 |

- `error_infra`: gateway/provider/HTTP/timeout failure after client retries (not a model-quality signal, but kept in the pass-rate denominator). `eval_error`: the evaluator itself failed; excluded from every denominator.
- `incomplete_turns`: hit the turn limit; `incomplete_length`: final reply cut at max_tokens; `incomplete_timeout`: exceeded the task's wall-clock budget (slow picks are penalised by design).

### Primary comparison (named before the run)

Paired by (task, run) against `auto:balanced` (request-level routing, affinity disabled). Wins = treatment passed and baseline failed. p = exact two-sided sign test on discordant pairs. This is the only contrast that isolates session affinity.

| Treatment | Pairs | Wins | Losses | Both pass | Both fail | Sign-test p |
|---|---|---|---|---|---|---|
| `session:adaptive/balanced` | 4 | 0 | 0 | 3 | 1 | – (no discordant pairs) |

### Secondary: routed strategies vs each fixed model (paired wins / losses)

| Strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 0 / 0 | 2 / 0 | 0 / 0 | 0 / 0 |
| `session:adaptive/balanced` | 0 / 0 | 2 / 0 | 0 / 0 | 0 / 0 |

### Routing behaviour inside sessions

| Strategy | First-turn model | Session actions (all turns) | Task phases (gateway classifier) |
|---|---|---|---|
| `fixed:nim-laguna-xs` | nim-laguna-xs ×4 | no_affinity ×53 | – |
| `fixed:nim-nemotron-lightning` | nim-nemotron-lightning ×4 | no_affinity ×44 | – |
| `fixed:nim-minimax-m3.1-flash` | nim-minimax-m3.1-flash ×4 | no_affinity ×20 | – |
| `fixed:nim-nemotron-ultra` | nim-nemotron-ultra ×4 | no_affinity ×56 | – |
| `auto:balanced` | nim-minimax-m3.1-flash ×4 | no_affinity ×25 | implementation ×7, repository_exploration ×5, code_analysis ×5, completion ×4, planning ×3, debugging ×1 |
| `session:adaptive/balanced` | nim-minimax-m3.1-flash ×4 | retain ×19, initial ×4 | repository_exploration ×5, implementation ×5, code_analysis ×4, planning ×3, debugging ×3, completion ×3 |

### Pass rate by task type

| Task type | Tasks | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` | `auto:balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|
| bug_fix | 1 | 1/1 | 0/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| feature_implementation | 1 | 0/1 | 0/1 | 0/1 | 0/1 | 0/1 | 0/1 |
| repository_exploration | 1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| test_generation | 1 | 1/1 | 0/1 | 1/1 | 1/1 | 1/1 | 1/1 |
