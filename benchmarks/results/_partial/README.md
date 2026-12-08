# Partial runs: reference only, NOT benchmark results

These files are kept for transparency. Do not cite them as Phase 3 results.

| Directory | What it is | Why it is incomplete |
|---|---|---|
| `2026-12-06-pilot-4task/` | Dev pilot: tasks d01–d04, 1 run, strategies fixed (4 models), `auto:balanced`, `session:adaptive/balanced` | 4 of 8 dev tasks only. Ran with the old per-turn `max_tokens` of 8192 (since raised to 16384) and before the d04 README fix. |
| `2026-12-06-dev-killed/` | First full dev attempt (8 tasks × 7 strategies = 56 sessions planned) | Stopped after 12 sessions because the host ran out of memory (ambient desktop load, not the harness). Only `runs.jsonl` exists; no report was produced. Dataset predates the d04 README fix. |

Known issue found from the pilot: hidden test `d04` expects `~>1.2` to throw, but the task README did not say so (npm semver accepts `~>`). The README was corrected on the dev split before the full dev run; see `docs/BENCHMARKING.md`.

Local filesystem paths in test-output tails were replaced with `<sandbox>` / `<local-path>`.
