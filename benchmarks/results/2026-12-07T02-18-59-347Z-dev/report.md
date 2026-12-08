# Routy routing benchmark: v2 / dev

- Run: 2026-12-07T02:18:59.499Z → 2026-12-07T04:28:51.329Z, 1 run(s) per task, temperature 0
- Git: `381c71eae938205a87e2645cadccb28d65661a7e` (clean)
- Tasks: 8 (dev); records: 56
- Config hashes: routing.json=518a14e023f4, models.json=b98de5b25419, quality-scores.json=44bf70af80c5, dataset=f73c94020ccf
- Quality scores: benchmark dev scores for dataset v1, generated at git 1af6387ac9f2e69b771cb4af52a04d2e2625d567
- Servable models: `nim-laguna-xs` (poolside/laguna-xs-2.1, pricing unknown), `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b, pricing unknown), `nim-minimax-m3.1-flash` (minimaxai/minimax-m3.1-flash, pricing unknown), `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b, pricing unknown)

## Read this first

- Small sample: 8 tasks × 1 run(s) per strategy. One task is 12.5 percentage points; differences of one or two tasks are not evidence of improvement.
- This is the DEVELOPMENT split. Quality scores are derived from it, so routed strategies evaluated here are not an unbiased test.
- 4/4 servable models have no pricing (NVIDIA NIM free tier: `pricing: null`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The `cheapest` strategy cannot rank by price: it uses its safe fallback order (safeDefaultModel first), so `auto:cheapest` effectively runs the safe default model.
- Routy's classifier disagreed with the author's label on 2/8 tasks (d01-repo-inventory: code_generation, d07-dependency-graph: general_reasoning).
- 1 run(s) ended in infrastructure errors (rate limits, timeouts, upstream failures). They are counted as non-passing in every rate.
- Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.
- Run order: interleaved (seed 20261206): for each run and task, all strategies in a seeded shuffle. This spreads time-of-day latency drift and stats refreshes across strategies, but fixed-model traffic now runs alongside routed traffic and feeds the gateway's rolling latency/health statistics.
- Every v2 run is its own Routy session (fresh X-Routy-Session-ID per strategy, task, run and attempt). auto:* runs send session_affinity=disabled, i.e. request-level routing on every turn; session:* runs use affinity. The primary comparison (fixed before any run) is session:adaptive and session:strict, each paired against auto:balanced.

## Summary

| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 62.5% | 75.0% | 5 | 1 | 0 | 2 | 0 | 17.5 s | 108.4 s | 591 ms | 45503 | 3328 | 78129 | 12.5 | 0.00 |
| `fixed:nim-nemotron-lightning` | 37.5% | 75.0% | 3 | 3 | 0 | 2 | 0 | 25.4 s | 142.9 s | 445 ms | 40010 | 6664 | 124465 | 14.6 | 0.00 |
| `fixed:nim-minimax-m3.1-flash` | 100.0% | 100.0% | 8 | 0 | 0 | 0 | 0 | 45.9 s | 906.7 s | 2777 ms | 37894 | 12384 | 50278 | 15.1 | 0.13 |
| `fixed:nim-nemotron-ultra` | 75.0% | 87.5% | 6 | 1 | 0 | 1 | 0 | 45.9 s | 86.8 s | 1050 ms | 30078 | 2045 | 42831 | 12.6 | 0.00 |
| `auto:balanced` | 100.0% | 100.0% | 8 | 0 | 0 | 0 | 0 | 100.2 s | 871.9 s | 1108 ms | 40991 | 11745 | 52736 | 16.5 | 0.00 |
| `session:strict/balanced` | 100.0% | 100.0% | 8 | 0 | 0 | 0 | 0 | 36.0 s | 490.7 s | 745 ms | 25906 | 5551 | 31457 | 12.8 | 0.00 |
| `session:adaptive/balanced` | 87.5% | 87.5% | 7 | 0 | 0 | 0 | 1 | 46.2 s | 259.8 s | 682 ms | 21933 | 3021 | – | 12.4 | 0.00 |
| _oracle (hindsight, fixed best-of)_ | 100.0% | 100.0% | 8 | 0 | 0 | 0 | 0 | 25.7 s | 649.0 s | 763 ms | 33683 | 7811 | 41495 | 12.0 | 0.00 |

## Cost

| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-lightning` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |
| `fixed:nim-minimax-m3.1-flash` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-ultra` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |
| `auto:balanced` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |
| `session:strict/balanced` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |
| `session:adaptive/balanced` | unknown | unknown | 8/8 | unknown: 8/8 runs used models without pricing (never treated as free) |

`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.

## Routing choices (auto strategies)

- `auto:balanced` executed: nim-minimax-m3.1-flash ×8, nim-nemotron-lightning ×1; fallbacks: 1
- `session:strict/balanced` executed: nim-minimax-m3.1-flash ×8, nim-laguna-xs ×1; fallbacks: 1
- `session:adaptive/balanced` executed: nim-minimax-m3.1-flash ×8, nim-nemotron-ultra ×2, nim-laguna-xs ×1; fallbacks: 3

| Task | Author category | Routy category / complexity | `auto:balanced` | `session:strict/balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|
| d01-repo-inventory | tool_orchestration | code_generation / very_high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) |
| d02-cart-discounts | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash→nim-laguna-xs (passed) | nim-minimax-m3.1-flash (passed) |
| d03-tests-page-range | code_generation | code_generation / high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) |
| d04-semver-satisfies | code_generation | code_generation / high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (error) |
| d05-refactor-validation | code_generation | code_generation / high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) |
| d06-debug-emitter | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash→nim-laguna-xs (passed) |
| d07-dependency-graph | tool_orchestration | general_reasoning / high | nim-minimax-m3.1-flash→nim-nemotron-lightning (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) |
| d08-cli-json-flag-docs | code_generation | code_generation / very_high | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed) |

Paired comparison (same task and run): `wins / losses` = tasks the auto strategy passed and the fixed model failed, and vice versa. With 12 tasks, differences of 1–2 are noise.

| Auto strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 3 / 0 | 5 / 0 | 0 / 0 | 2 / 0 |
| `session:strict/balanced` | 3 / 0 | 5 / 0 | 0 / 0 | 2 / 0 |
| `session:adaptive/balanced` | 2 / 0 | 4 / 0 | 0 / 1 | 1 / 0 |

## Per-task results

| Task | Category | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` | `auto:balanced` | `session:strict/balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|---|
| d01-repo-inventory | tool_orchestration | ✅ | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ |
| d02-cart-discounts | code_debugging | ⏳ incomplete | ❌ | ✅ | ✅ | ✅ | ✅ | ✅ |
| d03-tests-page-range | code_generation | ✅ | ⏳ incomplete | ✅ | ✅ | ✅ | ✅ | ✅ |
| d04-semver-satisfies | code_generation | ⏳ incomplete | ⏳ incomplete | ✅ | ⏳ incomplete | ✅ | ✅ | 💥 error |
| d05-refactor-validation | code_generation | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| d06-debug-emitter | code_debugging | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |
| d07-dependency-graph | tool_orchestration | ❌ | ❌ | ✅ | ❌ | ✅ | ✅ | ✅ |
| d08-cli-json-flag-docs | code_generation | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ | ✅ |

## Every non-passing run

- `fixed:nim-nemotron-lightning` d01-repo-inventory run 1: **failed** (nim-nemotron-lightning) answers.json mismatched: unusedUtilExports; ended by final_answer after 7 turns
- `fixed:nim-nemotron-lightning` d02-cart-discounts run 1: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 12 turns
- `fixed:nim-laguna-xs` d02-cart-discounts run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-lightning` d03-tests-page-range run 1: **incomplete** (nim-nemotron-lightning) agent tests fail on the reference implementation; ended by max_turns after 14 turns
- `fixed:nim-nemotron-ultra` d04-semver-satisfies run 1: **incomplete** (nim-nemotron-ultra) tests fail (exit 1); ended by max_turns after 20 turns
- `session:adaptive/balanced` d04-semver-satisfies run 1: **error** (nim-minimax-m3.1-flash) [client_timeout HTTP 200] turn 3: client_timeout: The operation was aborted due to timeout
- `fixed:nim-laguna-xs` d04-semver-satisfies run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-lightning` d04-semver-satisfies run 1: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-laguna-xs` d07-dependency-graph run 1: **failed** (nim-laguna-xs) deps.json mismatched: cycle, dependsOnDb; ended by final_answer after 16 turns
- `fixed:nim-nemotron-ultra` d07-dependency-graph run 1: **failed** (nim-nemotron-ultra) deps.json mismatched: dependsOnDb; ended by final_answer after 16 turns
- `fixed:nim-nemotron-lightning` d07-dependency-graph run 1: **failed** (nim-nemotron-lightning) deps.json mismatched: dependsOnDb; ended by final_answer after 12 turns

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
| `fixed:nim-laguna-xs` | 62.5% (5/8) | 30.6%–86.3% | 62.5% | 5 / 5 of 8 | 35.3 s | 17.7 s | 108.8 s | 13.3 | 100 | 364021 | 26622 | 0 | 78129 | 0.00 | 0/8 | – | unavailable |
| `fixed:nim-nemotron-lightning` | 37.5% (3/8) | 13.7%–69.4% | 37.5% | 3 / 3 of 8 | 49.2 s | 25.6 s | 143.4 s | 11.3 | 117 | 320081 | 53314 | 35348 | 124465 | 0.00 | 0/8 | – | unavailable |
| `fixed:nim-minimax-m3.1-flash` | 100.0% (8/8) | 67.6%–100.0% | 100.0% | 8 / 8 of 8 | 276.6 s | 48.6 s | 907.4 s | 8.9 | 121 | 303150 | 99072 | 76953 | 50278 | 0.00 | 0/8 | – | unavailable |
| `fixed:nim-nemotron-ultra` | 75.0% (6/8) | 40.9%–92.9% | 75.0% | 6 / 6 of 8 | 54.3 s | 46.4 s | 87.8 s | 13.1 | 101 | 240622 | 16361 | 6679 | 42831 | 0.00 | 0/8 | – | unavailable |
| `auto:balanced` | 100.0% (8/8) | 67.6%–100.0% | 100.0% | 8 / 8 of 8 | 303.6 s | 100.3 s | 872.5 s | 10.0 | 132 | 327928 | 93956 | 70325 | 52736 | 0.25 | 1/8 | 1 | unavailable |
| `session:strict/balanced` | 100.0% (8/8) | 67.6%–100.0% | 100.0% | 8 / 8 of 8 | 136.4 s | 36.0 s | 491.3 s | 7.9 | 102 | 207245 | 44409 | 28330 | 31457 | 0.13 | 1/8 | 1 | unavailable |
| `session:adaptive/balanced` | 87.5% (7/8) | 52.9%–97.8% | 100.0% | 7 / 7 of 8 | 90.1 s | 46.2 s | 260.4 s | 6.9 | 99 | – | – | 10550 | – | 0.63 | 3/8 | 3 | unavailable |

Cost is **unavailable** wherever a model has no pricing (NVIDIA NIM free tier): unknown cost is never counted as zero. `Tokens / success` is a proxy, not money.

### Failure taxonomy

| Strategy | passed | failed | invalid | incomplete_turns | incomplete_length | incomplete_timeout | error_infra | eval_error (excluded) |
|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 5 | 1 | 0 | 2 | 0 | 0 | 0 | 0 |
| `fixed:nim-nemotron-lightning` | 3 | 3 | 0 | 2 | 0 | 0 | 0 | 0 |
| `fixed:nim-minimax-m3.1-flash` | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `fixed:nim-nemotron-ultra` | 6 | 1 | 0 | 1 | 0 | 0 | 0 | 0 |
| `auto:balanced` | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `session:strict/balanced` | 8 | 0 | 0 | 0 | 0 | 0 | 0 | 0 |
| `session:adaptive/balanced` | 7 | 0 | 0 | 0 | 0 | 0 | 1 | 0 |

- `error_infra`: gateway/provider/HTTP/timeout failure after client retries (not a model-quality signal, but kept in the pass-rate denominator). `eval_error`: the evaluator itself failed; excluded from every denominator.
- `incomplete_turns`: hit the turn limit; `incomplete_length`: final reply cut at max_tokens; `incomplete_timeout`: exceeded the task's wall-clock budget (slow picks are penalised by design).

### Primary comparison (named before the run)

Paired by (task, run) against `auto:balanced` (request-level routing, affinity disabled). Wins = treatment passed and baseline failed. p = exact two-sided sign test on discordant pairs. This is the only contrast that isolates session affinity.

| Treatment | Pairs | Wins | Losses | Both pass | Both fail | Sign-test p |
|---|---|---|---|---|---|---|
| `session:adaptive/balanced` | 8 | 0 | 1 | 7 | 0 | 1.000 |
| `session:strict/balanced` | 8 | 0 | 0 | 8 | 0 | – (no discordant pairs) |

### Secondary: routed strategies vs each fixed model (paired wins / losses)

| Strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 3 / 0 | 5 / 0 | 0 / 0 | 2 / 0 |
| `session:strict/balanced` | 3 / 0 | 5 / 0 | 0 / 0 | 2 / 0 |
| `session:adaptive/balanced` | 2 / 0 | 4 / 0 | 0 / 1 | 1 / 0 |

### Routing behaviour inside sessions

| Strategy | First-turn model | Session actions (all turns) | Task phases (gateway classifier) |
|---|---|---|---|
| `fixed:nim-laguna-xs` | nim-laguna-xs ×8 | no_affinity ×106 | – |
| `fixed:nim-nemotron-lightning` | nim-nemotron-lightning ×8 | no_affinity ×90 | – |
| `fixed:nim-minimax-m3.1-flash` | nim-minimax-m3.1-flash ×8 | no_affinity ×71 | – |
| `fixed:nim-nemotron-ultra` | nim-nemotron-ultra ×8 | no_affinity ×105 | – |
| `auto:balanced` | nim-minimax-m3.1-flash ×8 | no_affinity ×80 | implementation ×28, completion ×17, repository_exploration ×13, code_analysis ×9, debugging ×8, planning ×5 |
| `session:strict/balanced` | nim-minimax-m3.1-flash ×8 | retain ×55, initial ×8 | implementation ×19, completion ×12, repository_exploration ×11, code_analysis ×8, debugging ×8, planning ×5 |
| `session:adaptive/balanced` | nim-minimax-m3.1-flash ×8 | retain ×45, initial ×8, switch ×2 | implementation ×13, code_analysis ×10, repository_exploration ×9, debugging ×9, completion ×9, planning ×5 |

### Pass rate by task type

| Task type | Tasks | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` | `auto:balanced` | `session:strict/balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|---|
| bug_fix | 1 | 0/1 | 0/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| debugging | 1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| dependency_analysis | 1 | 0/1 | 0/1 | 1/1 | 0/1 | 1/1 | 1/1 | 1/1 |
| documentation_update | 1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| feature_implementation | 1 | 0/1 | 0/1 | 1/1 | 0/1 | 1/1 | 1/1 | 0/1 |
| refactoring | 1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| repository_exploration | 1 | 1/1 | 0/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
| test_generation | 1 | 1/1 | 0/1 | 1/1 | 1/1 | 1/1 | 1/1 | 1/1 |
