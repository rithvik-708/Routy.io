# Routy routing benchmark: v1 / holdout

- Run: 2026-12-06T14:13:20.063Z → 2026-12-06T15:46:31.797Z, 2 run(s) per task, temperature 0
- Git: `1cf7ee90b77bddfc968f08c0e19c9be96466eb18` (clean)
- Tasks: 12 (holdout); records: 144
- Config hashes: routing.json=518a14e023f4, models.json=b98de5b25419, quality-scores.json=44bf70af80c5, dataset=208322985a04
- Quality scores: benchmark dev scores for dataset v1, generated at git 1af6387ac9f2e69b771cb4af52a04d2e2625d567
- Servable models: `nim-laguna-xs` (poolside/laguna-xs-2.1, pricing unknown), `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b, pricing unknown), `nim-minimax-m3.1-flash` (minimaxai/minimax-m3.1-flash, pricing unknown), `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b, pricing unknown)
- Skipped strategies: `auto:research`: research predictor not configured (see docs/RESEARCH_MODEL_INTEGRATION.md)

## Read this first

- Small sample: 12 tasks × 2 run(s) per strategy. One task is 8.3 percentage points; differences of one or two tasks are not evidence of improvement.
- This is the HOLDOUT split. Routing weights, tiers and quality scores were committed before this run (see git sha); nothing was tuned on these tasks.
- 4/4 servable models have no pricing (NVIDIA NIM free tier: `pricing: null`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The `cheapest` strategy cannot rank by price: it uses its safe fallback order (safeDefaultModel first), so `auto:cheapest` effectively runs the safe default model.
- Research-model routing was not run: no predictor is deployed (docs/RESEARCH_MODEL_INTEGRATION.md). No numbers are reported for it.
- Routy's classifier disagreed with the author's label on 7/12 tasks (h02-knights-knaves: unknown, h03-train-arrival: unknown, h04-twin-prime-sum: simple_qa, h09-invoice-json: mathematics, h10-agent-slugify: coding, h11-agent-csv: code_debugging, h12-long-employees: mathematics).
- 2 run(s) ended in infrastructure errors (rate limits, timeouts, upstream failures). They are counted as non-passing in every rate.
- Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.

## Summary

| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `auto:balanced` | 83.3% | 87.5% | 20 | 1 | 0 | 2 | 1 | 26.7 s | 191.5 s | 624 ms | 5151 | 2052 | – | 7.5 | 0.00 |
| `auto:cheapest` | 83.3% | 91.7% | 20 | 2 | 0 | 2 | 0 | 4812 ms | 43.0 s | 424 ms | 6670 | 817 | 8985 | 7.5 | 0.00 |
| `fixed:nim-laguna-xs` | 87.5% | 87.5% | 21 | 0 | 0 | 3 | 0 | 6503 ms | 144.9 s | 414 ms | 6183 | 1155 | 8386 | 7.0 | 0.00 |
| `fixed:nim-nemotron-lightning` | 70.8% | 75.0% | 17 | 1 | 0 | 6 | 0 | 15.6 s | 85.7 s | 430 ms | 10337 | 3555 | 19613 | 11.0 | 0.00 |
| `fixed:nim-minimax-m3.1-flash` | 87.5% | 87.5% | 21 | 0 | 0 | 2 | 1 | 30.1 s | 130.9 s | 1651 ms | 4004 | 1635 | – | 5.0 | 0.08 |
| `fixed:nim-nemotron-ultra` | 87.5% | 87.5% | 21 | 0 | 0 | 3 | 0 | 21.5 s | 211.6 s | 684 ms | 6952 | 1741 | 9935 | 8.3 | 0.00 |
| _oracle (hindsight, fixed best-of)_ | 91.7% | 91.7% | 22 | 0 | 0 | 2 | 0 | 6078 ms | 55.0 s | 465 ms | 5395 | 1167 | 7159 | 6.0 | 0.00 |

Pass rate per run (variability):

- `auto:balanced`: 83.3%, 83.3% (sd 0.0%)
- `auto:cheapest`: 83.3%, 83.3% (sd 0.0%)
- `fixed:nim-laguna-xs`: 83.3%, 91.7% (sd 5.9%)
- `fixed:nim-nemotron-lightning`: 75.0%, 66.7% (sd 5.9%)
- `fixed:nim-minimax-m3.1-flash`: 91.7%, 83.3% (sd 5.9%)
- `fixed:nim-nemotron-ultra`: 83.3%, 91.7% (sd 5.9%)

## Cost

| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |
|---|---|---|---|---|
| `auto:balanced` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `auto:cheapest` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-laguna-xs` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-lightning` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-minimax-m3.1-flash` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-ultra` | unknown | unknown | 24/24 | unknown: 24/24 runs used models without pricing (never treated as free) |

`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.

## Routing choices (auto strategies)

- `auto:balanced` executed: nim-nemotron-lightning ×11, nim-minimax-m3.1-flash ×15; fallbacks: 0
- `auto:cheapest` executed: nim-laguna-xs ×24; fallbacks: 0

| Task | Author category | Routy category / complexity | `auto:balanced` | `auto:cheapest` |
|---|---|---|---|---|
| h01-capital | simple_qa | simple_qa / low | nim-nemotron-lightning (passed); nim-nemotron-lightning (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h02-knights-knaves | general_reasoning | unknown / medium | nim-minimax-m3.1-flash (failed); nim-nemotron-lightning (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h03-train-arrival | mathematics | unknown / low | nim-nemotron-lightning (passed); nim-nemotron-lightning (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h04-twin-prime-sum | mathematics | simple_qa / medium | nim-nemotron-lightning (passed); nim-nemotron-lightning (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h05-roman | code_generation | code_generation / high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h06-lru-cache | code_generation | code_generation / very_high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-laguna-xs (passed); nim-laguna-xs (failed) |
| h07-fix-binary-search | code_debugging | code_debugging / medium | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h08-review-pagination | code_review | code_debugging / high | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h09-invoice-json | structured_output | mathematics / medium | nim-nemotron-lightning (passed); nim-nemotron-lightning (passed) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h10-agent-slugify | tool_orchestration | coding / medium | nim-nemotron-lightning→nim-minimax-m3.1-flash (passed); nim-nemotron-lightning→nim-minimax-m3.1-flash (passed) | nim-laguna-xs (incomplete); nim-laguna-xs (passed) |
| h11-agent-csv | tool_orchestration | code_debugging / medium | nim-minimax-m3.1-flash (passed); nim-minimax-m3.1-flash (error) | nim-laguna-xs (passed); nim-laguna-xs (passed) |
| h12-long-employees | long_context | mathematics / high | nim-minimax-m3.1-flash (incomplete); nim-minimax-m3.1-flash (incomplete) | nim-laguna-xs (incomplete); nim-laguna-xs (failed) |

Paired comparison (same task and run): `wins / losses` = tasks the auto strategy passed and the fixed model failed, and vice versa. With 12 tasks, differences of 1–2 are noise.

| Auto strategy | vs `nim-laguna-xs` | vs `nim-nemotron-lightning` | vs `nim-minimax-m3.1-flash` | vs `nim-nemotron-ultra` |
|---|---|---|---|---|
| `auto:balanced` | 1 / 2 | 4 / 1 | 1 / 2 | 1 / 2 |
| `auto:cheapest` | 0 / 1 | 3 / 0 | 1 / 2 | 0 / 1 |

## Per-task results

| Task | Category | `auto:balanced` | `auto:cheapest` | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` |
|---|---|---|---|---|---|---|---|
| h01-capital | simple_qa | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h02-knights-knaves | general_reasoning | ❌ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h03-train-arrival | mathematics | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h04-twin-prime-sum | mathematics | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h05-roman | code_generation | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h06-lru-cache | code_generation | ✅ ✅ | ✅ ❌ | ✅ ✅ | ✅ ❌ | ✅ ✅ | ✅ ✅ |
| h07-fix-binary-search | code_debugging | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h08-review-pagination | code_review | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h09-invoice-json | structured_output | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ | ✅ ✅ |
| h10-agent-slugify | tool_orchestration | ✅ ✅ | ⏳ incomplete ✅ | ⏳ incomplete ✅ | ⏳ incomplete ⏳ incomplete | ✅ 💥 error | ⏳ incomplete ✅ |
| h11-agent-csv | tool_orchestration | ✅ 💥 error | ✅ ✅ | ✅ ✅ | ⏳ incomplete ⏳ incomplete | ✅ ✅ | ✅ ✅ |
| h12-long-employees | long_context | ⏳ incomplete ⏳ incomplete | ⏳ incomplete ❌ | ⏳ incomplete ⏳ incomplete | ⏳ incomplete ⏳ incomplete | ⏳ incomplete ⏳ incomplete | ⏳ incomplete ⏳ incomplete |

## Every non-passing run

- `auto:balanced` h02-knights-knaves run 1: **failed** (nim-minimax-m3.1-flash) answer "knave, knight, knave   (each 'knight' or 'knave')", expected "knave, knight, knave"
- `auto:balanced` h12-long-employees run 1: **incomplete** (nim-minimax-m3.1-flash) truncated at max_tokens=8192
- `auto:balanced` h11-agent-csv run 2: **error** (nim-minimax-m3.1-flash) [client_timeout HTTP 200] turn 3: client_timeout: The operation was aborted due to timeout
- `auto:balanced` h12-long-employees run 2: **incomplete** (nim-minimax-m3.1-flash) truncated at max_tokens=8192
- `auto:cheapest` h10-agent-slugify run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 12 turns
- `auto:cheapest` h12-long-employees run 1: **incomplete** (nim-laguna-xs) truncated at max_tokens=8192
- `auto:cheapest` h06-lru-cache run 2: **failed** (nim-laguna-xs) tests fail (exit 1)
- `auto:cheapest` h12-long-employees run 2: **failed** (nim-laguna-xs) got 1055500, expected 13273000
- `fixed:nim-laguna-xs` h10-agent-slugify run 1: **incomplete** (nim-laguna-xs) tests fail (exit 1); ended by max_turns after 12 turns
- `fixed:nim-laguna-xs` h12-long-employees run 1: **incomplete** (nim-laguna-xs) truncated at max_tokens=8192
- `fixed:nim-laguna-xs` h12-long-employees run 2: **incomplete** (nim-laguna-xs) truncated at max_tokens=8192
- `fixed:nim-nemotron-lightning` h10-agent-slugify run 1: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 12 turns
- `fixed:nim-nemotron-lightning` h11-agent-csv run 1: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by truncated after 3 turns
- `fixed:nim-nemotron-lightning` h12-long-employees run 1: **incomplete** (nim-nemotron-lightning) truncated at max_tokens=8192
- `fixed:nim-nemotron-lightning` h06-lru-cache run 2: **failed** (nim-nemotron-lightning) tests fail (exit 1)
- `fixed:nim-nemotron-lightning` h10-agent-slugify run 2: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 12 turns
- `fixed:nim-nemotron-lightning` h11-agent-csv run 2: **incomplete** (nim-nemotron-lightning) tests fail (exit 1); ended by max_turns after 14 turns
- `fixed:nim-nemotron-lightning` h12-long-employees run 2: **incomplete** (nim-nemotron-lightning) truncated at max_tokens=8192
- `fixed:nim-minimax-m3.1-flash` h12-long-employees run 1: **incomplete** (nim-minimax-m3.1-flash) truncated at max_tokens=8192
- `fixed:nim-minimax-m3.1-flash` h10-agent-slugify run 2: **error** (–) [provider_unavailable HTTP 503] turn 1: provider_unavailable: The upstream provider is currently unavailable.
- `fixed:nim-minimax-m3.1-flash` h12-long-employees run 2: **incomplete** (nim-minimax-m3.1-flash) truncated at max_tokens=8192
- `fixed:nim-nemotron-ultra` h10-agent-slugify run 1: **incomplete** (nim-nemotron-ultra) tests fail (exit 1); ended by max_turns after 12 turns
- `fixed:nim-nemotron-ultra` h12-long-employees run 1: **incomplete** (nim-nemotron-ultra) truncated at max_tokens=8192
- `fixed:nim-nemotron-ultra` h12-long-employees run 2: **incomplete** (nim-nemotron-ultra) truncated at max_tokens=8192

## Definitions

- **passed**: evaluated correct by the task's deterministic evaluator (exact/normalised answer, numeric tolerance, JSON field equality, or `node --test` in a sandbox). No LLM judge.
- **failed**: complete but wrong answer, or tests fail. **invalid**: no evaluable answer (missing `ANSWER:` line, code block or JSON). **incomplete**: truncated (`finish_reason=length`) or the agent hit its turn limit with failing tests. **error**: infrastructure failure after retries (HTTP error, routing refusal, timeout).
- **Completion** = (passed + failed) / runs. **Pass rate** = passed / runs. Failures of every kind stay in the denominators.
- Latency = client-measured wall time for the whole task (summed over agent turns), excluding `error` runs. TTFT = first streamed delta of the first request (reasoning deltas count).
- Retries = client-side HTTP 429 / network retries. Gateway fallbacks are counted separately when routing telemetry is available.
