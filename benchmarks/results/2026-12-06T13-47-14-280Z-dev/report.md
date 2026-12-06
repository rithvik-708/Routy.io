# Routy routing benchmark: v1 / dev

- Run: 2026-12-06T13:47:14.474Z → 2026-12-06T14:12:38.577Z, 1 run(s) per task, temperature 0
- Git: `1af6387ac9f2e69b771cb4af52a04d2e2625d567` (clean)
- Tasks: 12 (dev); records: 48
- Config hashes: routing.json=518a14e023f4, models.json=b98de5b25419, quality-scores.json=absent, dataset=901842d52fcf
- Quality scores: none (tier heuristics only)
- Servable models: `nim-laguna-xs` (poolside/laguna-xs-2.1, pricing unknown), `nim-nemotron-lightning` (nvidia/nemotron-3.5-lightning-30b-a3b, pricing unknown), `nim-minimax-m3.1-flash` (minimaxai/minimax-m3.1-flash, pricing unknown), `nim-nemotron-ultra` (nvidia/nemotron-3-ultra-550b-a55b, pricing unknown)

## Read this first

- Small sample: 12 tasks × 1 run(s) per strategy. One task is 8.3 percentage points; differences of one or two tasks are not evidence of improvement.
- This is the DEVELOPMENT split. Quality scores are derived from it, so routed strategies evaluated here are not an unbiased test.
- 4/4 servable models have no pricing (NVIDIA NIM free tier: `pricing: null`). Monetary cost and cost per successful task are therefore UNKNOWN, not zero; a token-count proxy is shown instead. The `cheapest` strategy cannot rank by price and uses its documented fallback order.
- The gateway had no benchmark quality scores loaded: routed strategies used provisional tier heuristics.
- Routy's classifier disagreed with the author's label on 5/12 tasks (d02-race-order: unknown, d09-extract-contact: data_extraction, d10-agent-stats: code_generation, d11-agent-config: code_debugging, d12-long-logs: code_debugging).
- 1 run(s) ended in infrastructure errors (rate limits, timeouts, upstream failures). They are counted as non-passing in every rate.
- Model-written code ran in a temporary directory under Node's permission model (no reads/writes outside the workspace, no child processes) with a scrubbed environment and a hard timeout.

## Summary

| Strategy | Pass rate | Completion | Passed | Failed | Invalid | Incomplete | Error | p50 latency | p95 latency | TTFT p50 | Avg in tok | Avg out tok | Tokens / success | Avg tool calls (agent) | Retries/run |
|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 83.3% | 100.0% | 10 | 2 | 0 | 0 | 0 | 4035 ms | 13.5 s | 502 ms | 4815 | 318 | 6160 | 6.0 | 0.00 |
| `fixed:nim-nemotron-lightning` | 91.7% | 91.7% | 11 | 0 | 0 | 1 | 0 | 7915 ms | 45.1 s | 473 ms | 5560 | 2098 | 8354 | 7.5 | 0.00 |
| `fixed:nim-minimax-m3.1-flash` | 91.7% | 91.7% | 11 | 0 | 0 | 0 | 1 | 24.9 s | 107.8 s | 1315 ms | 3961 | 1350 | – | 7.0 | 0.00 |
| `fixed:nim-nemotron-ultra` | 91.7% | 91.7% | 11 | 0 | 0 | 1 | 0 | 22.0 s | 116.9 s | 1188 ms | 4812 | 1395 | 6771 | 6.5 | 0.00 |
| _oracle (hindsight, fixed best-of)_ | 100.0% | 100.0% | 12 | 0 | 0 | 0 | 0 | 4646 ms | 86.9 s | 461 ms | 4135 | 1067 | 5202 | 6.5 | 0.00 |

## Cost

| Strategy | Avg cost | Median cost | Runs with unknown cost | Cost per successful task |
|---|---|---|---|---|
| `fixed:nim-laguna-xs` | unknown | unknown | 12/12 | unknown: 12/12 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-lightning` | unknown | unknown | 12/12 | unknown: 12/12 runs used models without pricing (never treated as free) |
| `fixed:nim-minimax-m3.1-flash` | unknown | unknown | 12/12 | unknown: 12/12 runs used models without pricing (never treated as free) |
| `fixed:nim-nemotron-ultra` | unknown | unknown | 12/12 | unknown: 12/12 runs used models without pricing (never treated as free) |

`Tokens / success` in the summary is a **proxy** (input + output tokens per passed task), not money: token prices differ by model and are unknown here.

## Per-task results

| Task | Category | `fixed:nim-laguna-xs` | `fixed:nim-nemotron-lightning` | `fixed:nim-minimax-m3.1-flash` | `fixed:nim-nemotron-ultra` |
|---|---|---|---|---|---|
| d01-chem-symbol | simple_qa | ✅ | ✅ | ✅ | ✅ |
| d02-race-order | general_reasoning | ✅ | ✅ | ✅ | ✅ |
| d03-shop-total | mathematics | ✅ | ✅ | ✅ | ✅ |
| d04-divisible-count | mathematics | ❌ | ✅ | ✅ | ✅ |
| d05-parse-duration | code_generation | ✅ | ✅ | 💥 error | ✅ |
| d06-merge-intervals | code_generation | ✅ | ✅ | ✅ | ✅ |
| d07-fix-chunk | code_debugging | ✅ | ✅ | ✅ | ✅ |
| d08-review-falsy | code_review | ✅ | ✅ | ✅ | ✅ |
| d09-extract-contact | structured_output | ✅ | ✅ | ✅ | ✅ |
| d10-agent-stats | tool_orchestration | ✅ | ✅ | ✅ | ✅ |
| d11-agent-config | tool_orchestration | ✅ | ✅ | ✅ | ✅ |
| d12-long-logs | long_context | ❌ | ⏳ incomplete | ✅ | ⏳ incomplete |

## Every non-passing run

- `fixed:nim-laguna-xs` d04-divisible-count run 1: **failed** (nim-laguna-xs) got 196, expected 208
- `fixed:nim-laguna-xs` d12-long-logs run 1: **failed** (nim-laguna-xs) got 34, expected 20
- `fixed:nim-nemotron-lightning` d12-long-logs run 1: **incomplete** (nim-nemotron-lightning) truncated at max_tokens=8192
- `fixed:nim-minimax-m3.1-flash` d05-parse-duration run 1: **error** (nim-minimax-m3.1-flash) [client_timeout HTTP 200] client_timeout: The operation was aborted due to timeout
- `fixed:nim-nemotron-ultra` d12-long-logs run 1: **incomplete** (nim-nemotron-ultra) truncated at max_tokens=8192

## Definitions

- **passed**: evaluated correct by the task's deterministic evaluator (exact/normalised answer, numeric tolerance, JSON field equality, or `node --test` in a sandbox). No LLM judge.
- **failed**: complete but wrong answer, or tests fail. **invalid**: no evaluable answer (missing `ANSWER:` line, code block or JSON). **incomplete**: truncated (`finish_reason=length`) or the agent hit its turn limit with failing tests. **error**: infrastructure failure after retries (HTTP error, routing refusal, timeout).
- **Completion** = (passed + failed) / runs. **Pass rate** = passed / runs. Failures of every kind stay in the denominators.
- Latency = client-measured wall time for the whole task (summed over agent turns), excluding `error` runs. TTFT = first streamed delta of the first request (reasoning deltas count).
- Retries = client-side HTTP 429 / network retries. Gateway fallbacks are counted separately when routing telemetry is available.
