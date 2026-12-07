# Routy routing benchmark: v2 / holdout

- Run: 2026-12-07T09:05:45.373Z → 2026-12-07T20:15:05.364Z, 2 run(s) per task, temperature 0
- Limits: per-request client timeout 600 s for every strategy and model (4 client retries; timeouts are not retried); requests over 300 s are reported separately; session budget: each task's timeoutMs, checked before every turn (a session can exceed it by at most one request)
- Git: `9ec3ba4ec33e3d44c1bcb51ce613735979633572` (clean)
- Tasks: 12 (holdout); records: 216
- Config hashes: routing.json=518a14e023f4, models.json=b98de5b25419, quality-scores.json=017967e13e94, dataset=8c1cc49cec97
- Quality scores: benchmark dev scores for dataset v1+v2, generated at git 381c71eae938205a87e2645cadccb28d65661a7e
- Servable models: `nim-laguna-xs` (poolside/laguna-xs-2.1, pricing unknown), `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b, pricing unknown), `nim-minimax-m3.1-flash` (minimaxai/minimax-m3.1-flash, pricing unknown), `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b, pricing unknown)

## Read this first

- Small sample: 12 tasks × 2 run(s) per strategy. One task is 8.3 percentage points; differences of one or two tasks are not evidence of improvement.
- This is the HOLDOUT split. Routing weights, tiers and quality scores were committed before this run (see git sha); nothing was tuned on these tasks.
- 4/4 servable models have no pricing (NVIDIA NIM free tier: `pricing: null`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The `cheapest` strategy cannot rank by price: it uses its safe fallback order (safeDefaultModel first), so `auto:cheapest` effectively runs the safe default model.
- Routy's classifier disagreed with the author's label on 3/12 tasks (h01-repo-config-audit: code_generation, h07-layer-violations: general_reasoning, h10-locale-keys: code_generation).
- 29 run(s) ended in infrastructure errors (rate limits, timeouts, upstream failures). They are counted as non-passing in every rate.
- Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.
- Run order: interleaved (seed 20261206): for each run and task, all strategies in a seeded shuffle. This spreads time-of-day latency drift and stats refreshes across strategies, but fixed-model traffic now runs alongside routed traffic and feeds the gateway's rolling latency/health statistics.
- Every v2 run is its own Routy session (fresh X-Routy-Session-ID per strategy, task, run and attempt). auto:* runs send session_affinity=disabled, i.e. request-level routing on every turn; session:* runs use affinity. The primary comparison (fixed before any run) is session:adaptive and session:strict, each paired against auto:balanced.

## Summary

| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 41.7% | 66.7% | 10 | 6 | 0 | 4 | 4 | 66.9 s | 289.5 s | 796 ms | 45412 | 3505 | ≥117400 | 13.4 | 0.00 |
| `fixed:nim-nemotron-lightning` | 45.8% | 62.5% | 11 | 4 | 0 | 9 | 0 | 48.3 s | 439.5 s | 493 ms | 55680 | 11058 | 145610 | 16.4 | 0.00 |
| `fixed:nim-minimax-m3.1-flash` | 75.0% | 79.2% | 18 | 1 | 0 | 3 | 2 | 128.4 s | 618.2 s | 1503 ms | 20280 | 8195 | ≥37966 | 13.6 | 1.33 |
| `fixed:nim-nemotron-ultra` | 58.3% | 62.5% | 14 | 1 | 0 | 2 | 7 | 68.2 s | 197.1 s | 993 ms | 39770 | 2800 | ≥51693 | 11.6 | 0.00 |
| `auto:balanced` | 79.2% | 79.2% | 19 | 0 | 0 | 3 | 2 | 96.4 s | 960.1 s | 2158 ms | 24368 | 9262 | ≥42480 | 14.6 | 0.00 |
| `auto:cheapest` | 45.8% | 66.7% | 11 | 5 | 0 | 5 | 3 | 59.0 s | 264.3 s | 841 ms | 43296 | 2946 | ≥100893 | 14.1 | 0.00 |
| `auto:quality_first` | 62.5% | 66.7% | 15 | 1 | 0 | 4 | 4 | 107.2 s | 908.1 s | 3378 ms | 19859 | 8153 | ≥44819 | 13.0 | 0.00 |
| `session:strict/balanced` | 70.8% | 75.0% | 17 | 1 | 0 | 2 | 4 | 165.1 s | 920.8 s | 2279 ms | 20897 | 8434 | ≥41408 | 14.1 | 0.00 |
| `session:adaptive/balanced` | 66.7% | 75.0% | 16 | 2 | 0 | 3 | 3 | 104.7 s | 994.3 s | 1646 ms | 26854 | 8749 | ≥53404 | 13.4 | 0.00 |
| _oracle (hindsight, fixed best-of)_ | 87.5% | 87.5% | 21 | 0 | 0 | 1 | 2 | 37.7 s | 261.5 s | 740 ms | 25318 | 4172 | ≥30895 | 14.0 | 0.38 |

Pass rate per run (variability):

- `fixed:nim-laguna-xs`: 50.0%, 33.3% (sd 11.8%)
- `fixed:nim-nemotron-lightning`: 50.0%, 41.7% (sd 5.9%)
- `fixed:nim-minimax-m3.1-flash`: 75.0%, 75.0% (sd 0.0%)
- `fixed:nim-nemotron-ultra`: 83.3%, 33.3% (sd 35.4%)
- `auto:balanced`: 91.7%, 66.7% (sd 17.7%)
- `auto:cheapest`: 58.3%, 33.3% (sd 17.7%)
- `auto:quality_first`: 75.0%, 50.0% (sd 17.7%)
- `session:strict/balanced`: 75.0%, 66.7% (sd 5.9%)
- `session:adaptive/balanced`: 83.3%, 50.0% (sd 23.6%)

## Cost

| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-lightning` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-minimax-m3.1-flash` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-ultra` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `auto:balanced` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `auto:cheapest` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `auto:quality_first` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `session:strict/balanced` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `session:adaptive/balanced` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |

`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.

## Routing choices (auto strategies)

- `auto:balanced` executed: nim-minimax-m3.1-flash ×24, nim-nemotron-ultra ×6, nim-laguna-xs ×5; fallbacks: 15
- `auto:cheapest` executed: nim-laguna-xs ×24; fallbacks: 0
- `auto:quality_first` executed: nim-minimax-m3.1-flash ×24, nim-nemotron-ultra ×5; fallbacks: 8
- `session:strict/balanced` executed: nim-minimax-m3.1-flash ×22, nim-nemotron-ultra ×5, nim-laguna-xs ×3; fallbacks: 9
- `session:adaptive/balanced` executed: nim-minimax-m3.1-flash ×23, nim-nemotron-ultra ×5, nim-laguna-xs ×2; fallbacks: 11

| Task | Author category | Routy category / complexity | `auto:balanced` | `auto:cheapest` | `auto:quality_first` | `session:strict/balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|
| h01-repo-config-audit | tool_orchestration | code_generation / very_high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-laguna-xs (passed); nim-laguna-xs (failed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed); nim-laguna-xs→nim-minimax-m3.1-flash (passed) |
| h02-inventory-reservations | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed); nim-minimax-m3.1-flash→nim-laguna-xs (error) | nim-laguna-xs (passed); nim-laguna-xs (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed); nim-minimax-m3.1-flash (error) |
| h03-tests-duration | code_generation | code_generation / high | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed); nim-minimax-m3.1-flash (incomplete) | nim-laguna-xs (passed); nim-laguna-xs (error) | nim-minimax-m3.1-flash (incomplete); nim-minimax-m3.1-flash (incomplete) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (incomplete) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (incomplete) |
| h04-glob-match | code_generation | code_generation / high | nim-minimax-m3.1-flash (incomplete); nim-minimax-m3.1-flash (incomplete) | nim-laguna-xs (incomplete); nim-laguna-xs (error) | nim-minimax-m3.1-flash (incomplete); nim-minimax-m3.1-flash (incomplete) | nim-minimax-m3.1-flash (incomplete); nim-minimax-m3.1-flash→nim-laguna-xs (error) | nim-minimax-m3.1-flash (incomplete); nim-minimax-m3.1-flash (incomplete) |
| h05-refactor-rename | code_generation | coding / medium | nim-minimax-m3.1-flash (passed); nim-laguna-xs→nim-minimax-m3.1-flash (passed) | nim-laguna-xs (incomplete); nim-laguna-xs (failed) | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed); nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-laguna-xs (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-laguna-xs (passed) |
| h06-debug-lru | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-laguna-xs (incomplete); nim-laguna-xs (failed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-nemotron-ultra (passed); nim-minimax-m3.1-flash (passed) | nim-minimax-m3.1-flash→nim-nemotron-ultra (passed); nim-minimax-m3.1-flash (error) |
| h07-layer-violations | tool_orchestration | general_reasoning / very_high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-laguna-xs (failed); nim-laguna-xs (failed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) |
| h08-config-env-docs | code_generation | code_generation / very_high | nim-laguna-xs→nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-laguna-xs (passed) | nim-laguna-xs (passed); nim-laguna-xs (error) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (failed) | nim-minimax-m3.1-flash (failed); nim-minimax-m3.1-flash→nim-laguna-xs (passed) | nim-minimax-m3.1-flash (failed); nim-minimax-m3.1-flash (failed) |
| h09-todo-priority | code_generation | code_generation / very_high | nim-minimax-m3.1-flash→nim-laguna-xs (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-nemotron-ultra (passed) |
| h10-locale-keys | tool_orchestration | code_generation / high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) |
| h11-business-days | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash (passed); nim-nemotron-ultra→nim-minimax-m3.1-flash (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (error); nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) |
| h12-expression-evaluator | code_generation | code_generation / high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-laguna-xs (incomplete); nim-laguna-xs (incomplete) | nim-minimax-m3.1-flash (error); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash→nim-nemotron-ultra (passed) |

Paired comparison (same task and run): `wins / losses` = tasks the auto strategy passed and the fixed model failed, and vice versa. With 12 tasks, differences of 1–2 are noise.

| Auto strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 9 / 0 | 9 / 1 | 3 / 2 | 6 / 1 |
| `auto:cheapest` | 3 / 2 | 6 / 6 | 2 / 9 | 1 / 4 |
| `auto:quality_first` | 7 / 2 | 7 / 3 | 3 / 6 | 3 / 2 |
| `session:strict/balanced` | 9 / 2 | 7 / 1 | 1 / 2 | 6 / 3 |
| `session:adaptive/balanced` | 9 / 3 | 9 / 4 | 2 / 4 | 5 / 3 |

## Per-task results

| Task | Category | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` | `auto:balanced` | `auto:cheapest` | `auto:quality_first` | `session:strict/balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|---|---|---|
| h01-repo-config-audit | tool_orchestration | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ 💥 error | ✅ ✅ | ✅ ❌ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h02-inventory-reservations | code_debugging | ✅ 💥 error | ❌ ❌ | ✅ ✅ | ✅ 💥 error | ✅ 💥 error | ✅ ✅ | ✅ 💥 error | ✅ 💥 error | ✅ 💥 error |
| h03-tests-duration | code_generation | ✅ 💥 error | ✅ ⏳ incomplete | ✅ ⏳ incomplete | ✅ 💥 error | ✅ ⏳ incomplete | ✅ 💥 error | ⏳ incomplete ⏳ incomplete | ✅ ⏳ incomplete | ✅ ⏳ incomplete |
| h04-glob-match | code_generation | ⏳ incomplete 💥 error | ⏳ incomplete ⏳ incomplete | ⏳ incomplete ⏳ incomplete | ✅ 💥 error | ⏳ incomplete ⏳ incomplete | ⏳ incomplete 💥 error | ⏳ incomplete ⏳ incomplete | ⏳ incomplete 💥 error | ⏳ incomplete ⏳ incomplete |
| h05-refactor-rename | code_generation | ❌ ❌ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ⏳ incomplete ❌ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h06-debug-lru | code_debugging | ❌ ❌ | ❌ ✅ | ✅ ✅ | ✅ 💥 error | ✅ 💥 error | ⏳ incomplete ❌ | ✅ 💥 error | ✅ ✅ | ✅ 💥 error |
| h07-layer-violations | tool_orchestration | ❌ ❌ | ✅ ⏳ incomplete | ✅ ✅ | ❌ 💥 error | ✅ ✅ | ❌ ❌ | ✅ 💥 error | ✅ 💥 error | ✅ ✅ |
| h08-config-env-docs | code_generation | ✅ ✅ | ✅ ✅ | ❌ ✅ | ✅ 💥 error | ✅ ✅ | ✅ 💥 error | ✅ ❌ | ❌ ✅ | ❌ ❌ |
| h09-todo-priority | code_generation | ⏳ incomplete 💥 error | ❌ ⏳ incomplete | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h10-locale-keys | tool_orchestration | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ 💥 error |
| h11-business-days | code_debugging | ✅ ✅ | ⏳ incomplete ⏳ incomplete | 💥 error ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | 💥 error ✅ | ✅ ✅ |
| h12-expression-evaluator | code_generation | ⏳ incomplete ⏳ incomplete | ⏳ incomplete ⏳ incomplete | ✅ 💥 error | ⏳ incomplete ⏳ incomplete | ✅ ✅ | ⏳ incomplete ⏳ incomplete | 💥 error ✅ | ✅ ✅ | ✅ ✅ |

## Every non-passing run

- `fixed:nim-nemotron-lightning` h02-inventory-reservations run 1: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 7 turns
- `auto:quality_first` h03-tests-duration run 1: **incomplete** (nim-minimax-m3.1-flash) test file(s) not written: test/duration.test.mjs; ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `auto:quality_first` h04-glob-match run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-laguna-xs` h04-glob-match run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `auto:cheapest` h04-glob-match run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-lightning` h04-glob-match run 1: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by truncated after 5 turns (1 turn(s) hit max_tokens)
- `auto:balanced` h04-glob-match run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-minimax-m3.1-flash` h04-glob-match run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `session:adaptive/balanced` h04-glob-match run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `session:strict/balanced` h04-glob-match run 1: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-laguna-xs` h05-refactor-rename run 1: **failed** (nim-laguna-xs) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: src/index.mjs still has /getUserName/; ended by final_answer after 14 turns
- `auto:cheapest` h05-refactor-rename run 1: **incomplete** (nim-laguna-xs) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: src/index.mjs still has /getUserName/; ended by max_turns after 16 turns
- `auto:cheapest` h06-debug-lru run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 16 turns
- `fixed:nim-laguna-xs` h06-debug-lru run 1: **failed** (nim-laguna-xs) tests fail (exit 1); ended by final_answer after 5 turns
- `fixed:nim-nemotron-lightning` h06-debug-lru run 1: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 7 turns
- `auto:cheapest` h07-layer-violations run 1: **failed** (nim-laguna-xs) layers.json mismatched: violations, mostImported, maxDepth; ended by final_answer after 15 turns
- `fixed:nim-nemotron-ultra` h07-layer-violations run 1: **failed** (nim-nemotron-ultra) layers.json mismatched: violations, mostImported; ended by final_answer after 5 turns
- `fixed:nim-laguna-xs` h07-layer-violations run 1: **failed** (nim-laguna-xs) layers.json mismatched: violations; ended by final_answer after 15 turns
- `fixed:nim-minimax-m3.1-flash` h08-config-env-docs run 1: **failed** (nim-minimax-m3.1-flash) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: .env.example lacks /^PORT=8080/; ended by final_answer after 5 turns
- `session:strict/balanced` h08-config-env-docs run 1: **failed** (nim-minimax-m3.1-flash) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: .env.example lacks /^PORT=8080/; ended by final_answer after 6 turns
- `session:adaptive/balanced` h08-config-env-docs run 1: **failed** (nim-minimax-m3.1-flash) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: .env.example lacks /^PORT=8080/; ended by final_answer after 5 turns
- `fixed:nim-laguna-xs` h09-todo-priority run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-lightning` h09-todo-priority run 1: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 13 turns
- `fixed:nim-nemotron-lightning` h11-business-days run 1: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns
- `session:strict/balanced` h11-business-days run 1: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 200] turn 5: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-minimax-m3.1-flash` h11-business-days run 1: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 200] turn 6: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-laguna-xs` h12-expression-evaluator run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-ultra` h12-expression-evaluator run 1: **incomplete** (nim-nemotron-ultra) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-lightning` h12-expression-evaluator run 1: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns
- `auto:quality_first` h12-expression-evaluator run 1: **error** (nim-minimax-m3.1-flash) [client_timeout HTTP 200] turn 3: client_timeout: The operation was aborted due to timeout
- `auto:cheapest` h12-expression-evaluator run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `auto:cheapest` h01-repo-config-audit run 2: **failed** (nim-laguna-xs) answers.json mismatched: oldAuthCallers; ended by final_answer after 12 turns
- `fixed:nim-nemotron-ultra` h01-repo-config-audit run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-lightning` h02-inventory-reservations run 2: **failed** (nim-nemotron-lightning) tests fail (exit 1); ended by final_answer after 9 turns
- `session:strict/balanced` h02-inventory-reservations run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 6: provider_timeout: The upstream provider did not respond in time.
- `auto:quality_first` h02-inventory-reservations run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 2: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-ultra` h02-inventory-reservations run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `session:adaptive/balanced` h02-inventory-reservations run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 8: provider_timeout: The upstream provider did not respond in time.
- `auto:balanced` h02-inventory-reservations run 2: **error** (nim-minimax-m3.1-flash→nim-laguna-xs) [provider_timeout HTTP 504] turn 15: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-laguna-xs` h02-inventory-reservations run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 8: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-ultra` h03-tests-duration run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-lightning` h03-tests-duration run 2: **incomplete** (nim-nemotron-lightning) agent tests fail on the reference implementation; ended by max_turns after 14 turns
- `fixed:nim-laguna-xs` h03-tests-duration run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 4: provider_timeout: The upstream provider did not respond in time.
- `session:strict/balanced` h03-tests-duration run 2: **incomplete** (nim-minimax-m3.1-flash) test file(s) not written: test/duration.test.mjs; ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `auto:balanced` h03-tests-duration run 2: **incomplete** (nim-minimax-m3.1-flash) test file(s) not written: test/duration.test.mjs; ended by truncated after 2 turns (1 turn(s) hit max_tokens)
- `session:adaptive/balanced` h03-tests-duration run 2: **incomplete** (nim-minimax-m3.1-flash) test file(s) not written: test/duration.test.mjs; ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-minimax-m3.1-flash` h03-tests-duration run 2: **incomplete** (nim-minimax-m3.1-flash) test file(s) not written: test/duration.test.mjs; ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `auto:quality_first` h03-tests-duration run 2: **incomplete** (nim-minimax-m3.1-flash) test file(s) not written: test/duration.test.mjs; ended by truncated after 2 turns (1 turn(s) hit max_tokens)
- `auto:cheapest` h03-tests-duration run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 4: provider_timeout: The upstream provider did not respond in time.
- `session:adaptive/balanced` h04-glob-match run 2: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `session:strict/balanced` h04-glob-match run 2: **error** (nim-minimax-m3.1-flash→nim-laguna-xs) [provider_timeout HTTP 200] turn 3: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-lightning` h04-glob-match run 2: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-ultra` h04-glob-match run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `auto:quality_first` h04-glob-match run 2: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-minimax-m3.1-flash` h04-glob-match run 2: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `auto:balanced` h04-glob-match run 2: **incomplete** (nim-minimax-m3.1-flash) tests fail (exit 1); ended by truncated after 3 turns (1 turn(s) hit max_tokens)
- `fixed:nim-laguna-xs` h04-glob-match run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 4: provider_timeout: The upstream provider did not respond in time.
- `auto:cheapest` h04-glob-match run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 4: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-laguna-xs` h05-refactor-rename run 2: **failed** (nim-laguna-xs) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: src/index.mjs still has /getUserName/; ended by final_answer after 15 turns
- `auto:cheapest` h05-refactor-rename run 2: **failed** (nim-laguna-xs) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: src/index.mjs still has /getUserName/; ended by final_answer after 15 turns
- `auto:quality_first` h06-debug-lru run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 3: provider_timeout: The upstream provider did not respond in time.
- `auto:cheapest` h06-debug-lru run 2: **failed** (nim-laguna-xs) tests fail (exit 1); ended by final_answer after 6 turns
- `auto:balanced` h06-debug-lru run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 3: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-ultra` h06-debug-lru run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `session:adaptive/balanced` h06-debug-lru run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 4: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-laguna-xs` h06-debug-lru run 2: **failed** (nim-laguna-xs) tests fail (exit 1); ended by final_answer after 5 turns
- `fixed:nim-nemotron-lightning` h07-layer-violations run 2: **incomplete** (nim-nemotron-lightning) layers.json mismatched: violations, maxDepth; ended by timeout after 10 turns
- `auto:quality_first` h07-layer-violations run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 4: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-ultra` h07-layer-violations run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `auto:cheapest` h07-layer-violations run 2: **failed** (nim-laguna-xs) layers.json mismatched: violations, mostImported; ended by final_answer after 15 turns
- `session:strict/balanced` h07-layer-violations run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 4: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-laguna-xs` h07-layer-violations run 2: **failed** (nim-laguna-xs) layers.json mismatched: violations; ended by final_answer after 15 turns
- `auto:cheapest` h08-config-env-docs run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 11: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-ultra` h08-config-env-docs run 2: **error** (–) [provider_timeout HTTP 504] turn 1: provider_timeout: The upstream provider did not respond in time.
- `session:adaptive/balanced` h08-config-env-docs run 2: **failed** (nim-minimax-m3.1-flash) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: .env.example lacks /^PORT=8080/; ended by final_answer after 5 turns
- `auto:quality_first` h08-config-env-docs run 2: **failed** (nim-minimax-m3.1-flash) [agent_tests] passed: tests pass (incl. 1 hidden); [agent_files_regex] failed: .env.example lacks /^PORT=8080/; ended by final_answer after 8 turns
- `fixed:nim-laguna-xs` h09-todo-priority run 2: **error** (nim-laguna-xs) [provider_timeout HTTP 200] turn 12: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-lightning` h09-todo-priority run 2: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns
- `session:adaptive/balanced` h10-locale-keys run 2: **error** (nim-minimax-m3.1-flash) [provider_timeout HTTP 504] turn 2: provider_timeout: The upstream provider did not respond in time.
- `fixed:nim-nemotron-lightning` h11-business-days run 2: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-nemotron-ultra` h12-expression-evaluator run 2: **incomplete** (nim-nemotron-ultra) tests fail (exit 1); ended by max_turns after 20 turns
- `auto:cheapest` h12-expression-evaluator run 2: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-laguna-xs` h12-expression-evaluator run 2: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 20 turns
- `fixed:nim-minimax-m3.1-flash` h12-expression-evaluator run 2: **error** (nim-minimax-m3.1-flash) [provider_unavailable HTTP 503] turn 4: provider_unavailable: The upstream provider is currently unavailable.
- `fixed:nim-nemotron-lightning` h12-expression-evaluator run 2: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 20 turns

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
| `fixed:nim-laguna-xs` | 41.7% (10/24) | 24.5%–61.2% | 50.0% | 4 / 6 of 12 | 93.5 s | 67.1 s | 289.8 s | 14.2 | 322 | ≥1089887 | ≥84113 | ≥0 | ≥117400 | 0.00 | 0/24 | – | unavailable |
| `fixed:nim-nemotron-lightning` | 45.8% (11/24) | 27.9%–64.9% | 45.8% | 4 / 7 of 12 | 112.7 s | 48.5 s | 439.9 s | 11.9 | 393 | 1336311 | 265394 | 209995 | 145610 | 0.00 | 0/24 | – | unavailable |
| `fixed:nim-minimax-m3.1-flash` | 75.0% (18/24) | 55.1%–88.0% | 81.8% | 7 / 11 of 12 | 228.8 s | 143.7 s | 629.2 s | 6.8 | 327 | ≥486721 | ≥196672 | ≥157642 | ≥37966 | 0.00 | 0/24 | – | unavailable |
| `fixed:nim-nemotron-ultra` | 58.3% (14/24) | 38.8%–75.5% | 82.4% | 4 / 10 of 12 | 82.5 s | 68.2 s | 199.6 s | 9.8 | 278 | ≥676098 | ≥47605 | ≥19138 | ≥51693 | 0.00 | 0/24 | – | unavailable |
| `auto:balanced` | 79.2% (19/24) | 59.5%–90.8% | 86.4% | 8 / 11 of 12 | 265.6 s | 96.5 s | 960.3 s | 8.1 | 350 | ≥584835 | ≥222286 | ≥176735 | ≥42480 | 0.96 | 11/24 | 15 | unavailable |
| `auto:cheapest` | 45.8% (11/24) | 27.9%–64.9% | 52.4% | 4 / 7 of 12 | 85.5 s | 59.1 s | 264.9 s | 14.8 | 339 | ≥1039112 | ≥70712 | ≥0 | ≥100893 | 0.00 | 0/24 | 0 | unavailable |
| `auto:quality_first` | 62.5% (15/24) | 42.7%–78.8% | 75.0% | 5 / 10 of 12 | 254.7 s | 107.4 s | 908.4 s | 6.5 | 311 | ≥476621 | ≥195660 | ≥163972 | ≥44819 | 0.42 | 5/24 | 8 | unavailable |
| `session:strict/balanced` | 70.8% (17/24) | 50.8%–85.1% | 85.0% | 6 / 11 of 12 | 262.1 s | 165.2 s | 921.3 s | 7.8 | 339 | ≥501522 | ≥202418 | ≥160892 | ≥41408 | 0.33 | 6/24 | 9 | unavailable |
| `session:adaptive/balanced` | 66.7% (16/24) | 46.7%–82.0% | 76.2% | 6 / 10 of 12 | 261.7 s | 105.0 s | 994.9 s | 8.3 | 322 | ≥644489 | ≥209979 | ≥164611 | ≥53404 | 0.50 | 6/24 | 11 | unavailable |

Cost is **unavailable** wherever a model has no pricing (NVIDIA NIM free tier): unknown cost is never counted as zero. `Tokens / success` is a proxy, not money (all tokens spent, failed sessions included, per passed session).

`≥N` marks a lower bound: 29 session(s) lack token usage for some turns (a request that failed or timed out reports none); their known turns are still counted: `session:strict/balanced` h11-business-days r1 (4/5 turns); `fixed:nim-minimax-m3.1-flash` h11-business-days r1 (5/6 turns); `auto:quality_first` h12-expression-evaluator r1 (2/3 turns); `fixed:nim-nemotron-ultra` h01-repo-config-audit r2 (0/1 turns); `session:strict/balanced` h02-inventory-reservations r2 (5/6 turns); `auto:quality_first` h02-inventory-reservations r2 (1/2 turns); `fixed:nim-nemotron-ultra` h02-inventory-reservations r2 (0/1 turns); `session:adaptive/balanced` h02-inventory-reservations r2 (7/8 turns); `auto:balanced` h02-inventory-reservations r2 (14/15 turns); `fixed:nim-laguna-xs` h02-inventory-reservations r2 (7/8 turns); `fixed:nim-nemotron-ultra` h03-tests-duration r2 (0/1 turns); `fixed:nim-laguna-xs` h03-tests-duration r2 (3/4 turns); `auto:cheapest` h03-tests-duration r2 (3/4 turns); `session:strict/balanced` h04-glob-match r2 (2/3 turns); `fixed:nim-nemotron-ultra` h04-glob-match r2 (0/1 turns); `fixed:nim-laguna-xs` h04-glob-match r2 (3/4 turns); `auto:cheapest` h04-glob-match r2 (3/4 turns); `auto:quality_first` h06-debug-lru r2 (2/3 turns); `auto:balanced` h06-debug-lru r2 (2/3 turns); `fixed:nim-nemotron-ultra` h06-debug-lru r2 (0/1 turns); `session:adaptive/balanced` h06-debug-lru r2 (3/4 turns); `auto:quality_first` h07-layer-violations r2 (3/4 turns); `fixed:nim-nemotron-ultra` h07-layer-violations r2 (0/1 turns); `session:strict/balanced` h07-layer-violations r2 (3/4 turns); `auto:cheapest` h08-config-env-docs r2 (10/11 turns); `fixed:nim-nemotron-ultra` h08-config-env-docs r2 (0/1 turns); `fixed:nim-laguna-xs` h09-todo-priority r2 (11/12 turns); `session:adaptive/balanced` h10-locale-keys r2 (1/2 turns); `fixed:nim-minimax-m3.1-flash` h12-expression-evaluator r2 (3/4 turns).

### Requests over 300 s

Single requests slower than 300 s, reported separately. They count normally in every rate (a request is only cut off at the client timeout, which is the same for every strategy and model).

| Strategy | Slow requests | Sessions with one | Slowest request |
|---|---|---|---|
| `fixed:nim-laguna-xs` | 0 | 0/24 | 84.7 s |
| `fixed:nim-nemotron-lightning` | 0 | 0/24 | 129.9 s |
| `fixed:nim-minimax-m3.1-flash` | 5 | 4/24 | 467.1 s |
| `fixed:nim-nemotron-ultra` | 0 | 0/24 | 92.0 s |
| `auto:balanced` | 3 | 3/24 | 427.5 s |
| `auto:cheapest` | 0 | 0/24 | 80.2 s |
| `auto:quality_first` | 3 | 3/24 | 600.0 s |
| `session:strict/balanced` | 1 | 1/24 | 372.1 s |
| `session:adaptive/balanced` | 3 | 2/24 | 450.2 s |

- `auto:quality_first` h04-glob-match run 1, turn 3: nim-minimax-m3.1-flash, 376.3 s (session incomplete/incomplete_length)
- `auto:balanced` h04-glob-match run 1, turn 3: nim-minimax-m3.1-flash, 427.5 s (session incomplete/incomplete_length)
- `fixed:nim-minimax-m3.1-flash` h04-glob-match run 1, turn 3: nim-minimax-m3.1-flash, 444.2 s (session incomplete/incomplete_length)
- `session:strict/balanced` h04-glob-match run 1, turn 3: nim-minimax-m3.1-flash, 372.1 s (session incomplete/incomplete_length)
- `session:adaptive/balanced` h11-business-days run 1, turn 3: nim-minimax-m3.1-flash, 325.5 s (session passed)
- `session:adaptive/balanced` h11-business-days run 1, turn 9: nim-minimax-m3.1-flash, 320.5 s (session passed)
- `fixed:nim-minimax-m3.1-flash` h11-business-days run 1, turn 3: nim-minimax-m3.1-flash, 408.1 s (session error/error_infra)
- `fixed:nim-minimax-m3.1-flash` h11-business-days run 1, turn 6: nim-minimax-m3.1-flash, 379.0 s (session error/error_infra)
- `fixed:nim-minimax-m3.1-flash` h12-expression-evaluator run 1, turn 5: nim-minimax-m3.1-flash, 307.1 s (session passed)
- `auto:balanced` h12-expression-evaluator run 1, turn 3: nim-minimax-m3.1-flash, 311.3 s (session passed)
- `auto:quality_first` h12-expression-evaluator run 1, turn 3: nim-minimax-m3.1-flash, 600.0 s (session error/error_infra)
- `session:adaptive/balanced` h04-glob-match run 2, turn 3: nim-minimax-m3.1-flash, 450.2 s (session incomplete/incomplete_length)
- `auto:quality_first` h04-glob-match run 2, turn 3: nim-minimax-m3.1-flash, 514.5 s (session incomplete/incomplete_length)
- `fixed:nim-minimax-m3.1-flash` h04-glob-match run 2, turn 3: nim-minimax-m3.1-flash, 467.1 s (session incomplete/incomplete_length)
- `auto:balanced` h04-glob-match run 2, turn 3: nim-minimax-m3.1-flash, 377.3 s (session incomplete/incomplete_length)

### Failure taxonomy

| Strategy | passed | failed | invalid | incomplete_turns | incomplete_length | incomplete_timeout | error_infra | eval_error (excluded) |
|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 10 | 6 | 0 | 4 | 0 | 0 | 4 | 0 |
| `fixed:nim-nemotron-lightning` | 11 | 4 | 0 | 7 | 1 | 1 | 0 | 0 |
| `fixed:nim-minimax-m3.1-flash` | 18 | 1 | 0 | 0 | 3 | 0 | 2 | 0 |
| `fixed:nim-nemotron-ultra` | 14 | 1 | 0 | 2 | 0 | 0 | 7 | 0 |
| `auto:balanced` | 19 | 0 | 0 | 0 | 3 | 0 | 2 | 0 |
| `auto:cheapest` | 11 | 5 | 0 | 5 | 0 | 0 | 3 | 0 |
| `auto:quality_first` | 15 | 1 | 0 | 0 | 4 | 0 | 4 | 0 |
| `session:strict/balanced` | 17 | 1 | 0 | 0 | 2 | 0 | 4 | 0 |
| `session:adaptive/balanced` | 16 | 2 | 0 | 0 | 3 | 0 | 3 | 0 |

- `error_infra`: gateway/provider/HTTP/timeout failure after client retries (not a model-quality signal, but kept in the pass-rate denominator). `eval_error`: the evaluator itself failed; excluded from every denominator.
- `incomplete_turns`: hit the turn limit; `incomplete_length`: final reply cut at max_tokens; `incomplete_timeout`: exceeded the task's wall-clock budget (slow picks are penalised by design).

### Primary comparison (named before the run)

Paired by (task, run) against `auto:balanced` (request-level routing, affinity disabled). Wins = treatment passed and baseline failed. p = exact two-sided sign test on discordant pairs. This is the only contrast that isolates session affinity.

| Treatment | Pairs | Wins | Losses | Both pass | Both fail | Sign-test p |
|---|---|---|---|---|---|---|
| `session:adaptive/balanced` | 24 | 0 | 3 | 16 | 5 | 0.250 |
| `session:strict/balanced` | 24 | 1 | 3 | 16 | 4 | 0.625 |

### Secondary: routed strategies vs each fixed model (paired wins / losses)

| Strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 9 / 0 | 9 / 1 | 3 / 2 | 6 / 1 |
| `auto:cheapest` | 3 / 2 | 6 / 6 | 2 / 9 | 1 / 4 |
| `auto:quality_first` | 7 / 2 | 7 / 3 | 3 / 6 | 3 / 2 |
| `session:strict/balanced` | 9 / 2 | 7 / 1 | 1 / 2 | 6 / 3 |
| `session:adaptive/balanced` | 9 / 3 | 9 / 4 | 2 / 4 | 5 / 3 |

### Routing behaviour inside sessions

Session actions come from the gateway's persisted routing decisions when telemetry is available (otherwise from the `x-routy-session-action` response headers); `forced_switch` includes switches caused by a pre-response fallback.

| Strategy | First-turn model | Session actions (all turns) | Source | Task phases (gateway classifier) |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | nim-laguna-xs ×24 | no_affinity ×340 | response headers | – |
| `fixed:nim-nemotron-lightning` | nim-nemotron-lightning ×24 | no_affinity ×284, unavailable ×1 | response headers | – |
| `fixed:nim-minimax-m3.1-flash` | nim-minimax-m3.1-flash ×24 | no_affinity ×163, none ×1 | response headers | – |
| `fixed:nim-nemotron-ultra` | nim-nemotron-ultra ×17 | no_affinity ×227, none ×7 | response headers | – |
| `auto:balanced` | nim-minimax-m3.1-flash ×21, nim-laguna-xs ×2, nim-nemotron-ultra ×1 | no_affinity ×193 | gateway telemetry | implementation ×53, completion ×36, repository_exploration ×34, code_analysis ×34, debugging ×22, planning ×14 |
| `auto:cheapest` | nim-laguna-xs ×24 | no_affinity ×355, unavailable ×1 | gateway telemetry | code_analysis ×154, implementation ×81, debugging ×56, repository_exploration ×23, completion ×23, planning ×14, testing ×5 |
| `auto:quality_first` | nim-minimax-m3.1-flash ×24 | no_affinity ×152 | gateway telemetry | implementation ×37, repository_exploration ×32, code_analysis ×26, completion ×23, debugging ×20, planning ×14 |
| `session:strict/balanced` | nim-minimax-m3.1-flash ×22, nim-nemotron-ultra ×2 | retain ×153, initial ×23, forced_switch ×9, unavailable ×1 | gateway telemetry | code_analysis ×42, implementation ×42, completion ×34, repository_exploration ×30, debugging ×22, planning ×14, testing ×2 |
| `session:adaptive/balanced` | nim-minimax-m3.1-flash ×22, nim-laguna-xs ×1, nim-nemotron-ultra ×1 | retain ×155, initial ×23, forced_switch ×11, switch ×5, unavailable ×1 | gateway telemetry | implementation ×51, code_analysis ×42, completion ×35, repository_exploration ×29, debugging ×24, planning ×14 |

### Pass rate by task type

| Task type | Tasks | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` | `auto:balanced` | `auto:cheapest` | `auto:quality_first` | `session:strict/balanced` | `session:adaptive/balanced` |
|---|---|---|---|---|---|---|---|---|---|---|
| bug_fix | 2 | 3/4 | 0/4 | 3/4 | 3/4 | 3/4 | 4/4 | 3/4 | 2/4 | 3/4 |
| debugging | 1 | 0/2 | 1/2 | 2/2 | 1/2 | 1/2 | 0/2 | 1/2 | 2/2 | 1/2 |
| dependency_analysis | 1 | 0/2 | 1/2 | 2/2 | 0/2 | 2/2 | 0/2 | 1/2 | 1/2 | 2/2 |
| documentation_update | 1 | 2/2 | 2/2 | 1/2 | 1/2 | 2/2 | 1/2 | 1/2 | 1/2 | 0/2 |
| feature_implementation | 2 | 0/4 | 0/4 | 1/4 | 1/4 | 2/4 | 0/4 | 1/4 | 2/4 | 2/4 |
| multi_file_change | 1 | 0/2 | 0/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 |
| refactoring | 1 | 0/2 | 2/2 | 2/2 | 2/2 | 2/2 | 0/2 | 2/2 | 2/2 | 2/2 |
| repeated_tool_calls | 1 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 | 2/2 | 1/2 |
| repository_exploration | 1 | 2/2 | 2/2 | 2/2 | 1/2 | 2/2 | 1/2 | 2/2 | 2/2 | 2/2 |
| test_generation | 1 | 1/2 | 1/2 | 1/2 | 1/2 | 1/2 | 1/2 | 0/2 | 1/2 | 1/2 |
