# Split hygiene: burned holdouts, dev validation, a fresh holdout

Issue #14. The R-01..R-07 fixes (issues #1–#7) were found by reading the v2 holdout results:

- the h04 and h03 cut-offs gave R-01 and R-02
- ultra's 60 s first-byte errors gave R-03
- the HTTP-200 stalls gave R-04
- the fixed vs routed infrastructure-error gap gave R-05
- `auto:cheapest` always picking laguna gave R-06
- the h05 `coding` label gave R-07

Anything learnt from a holdout and then fixed is fitted to it. Re-running that holdout would
partly measure the fit, not how routing generalises. So:

1. the v1 and v2 holdouts are **burned**;
2. the fixes are **validated on the dev split** instead;
3. a **fresh holdout** (dataset v4), sealed before anyone runs it, gives the final, unbiased
   estimate. It may be run **once**.

## Rules

- **Never tune on a holdout.** No routing rule, weight, prompt, classifier pattern, quality score
  or task may be changed because of a holdout result. Dev results are for development.
- **A holdout is sealed until its first run.** `benchmarks/tasks/holdouts.json` records its
  content hash (`pnpm bench:holdout seal <version>`, once). The runner refuses to start a holdout
  run if the files changed since sealing. Never edit a sealed holdout: build a new dataset version.
- **Running a holdout burns it.** When a holdout run on a sealed holdout starts, before its first
  session (results show as each session finishes), the runner marks it burned in the registry and
  records the run directory, so an interrupted run cannot be followed by a "first" run. Commit the
  registry together with the results. Only runs that select a holdout task count: `--split all
  --tasks <dev ids>` does not touch the registry.
- **A burned holdout is refused.** It only runs with `--allow-burned-holdout`; the report header
  then says, in bold, that the results are not an unbiased estimate. Resuming the run that burned
  it (`--resume` of that directory) is allowed.
- **Unregistered holdouts are refused.** Seal a dataset's holdout before anyone runs it.
- **Reading a sealed holdout's labels counts too.** `pnpm bench:classifier` refuses a sealed
  holdout.
- `pnpm bench:holdout status` shows the registry, and `pnpm bench:holdout verify` checks that every
  sealed holdout is unchanged (the test suite checks this as well).

## Ledger

| Dataset | Holdout | Status | Since | Runs | What its results informed |
|---|---|---|---|---|---|
| v1 | 12 single-turn tasks | **burned** | 2026-12-06 | `2026-12-06T14-13-19-929Z-holdout` | Phase 3 session routing (turn-to-turn model flip-flopping), the v2 design |
| v2 | 12 multi-turn agent tasks | **burned** | 2026-12-07 | `2026-12-07T09-05-45-311Z-holdout` | R-01..R-07 (PRs #15, #17, #18, #19, #20, #22, #21) and harness issues H-08..H-12 |
| v3 | 4 two-phase tasks (session-affinity experiment, PR #29) | to seal | – | none | nothing (never run). Seal with `pnpm bench:holdout seal v3` once #29 is merged, before its pilot |
| v4 | 12 multi-turn agent tasks | **sealed** | 2026-12-08 | none | nothing (never run) |

The registry is the source of truth. This table is a snapshot.

**v4 exposure note.** While the registry was being built, the classifier evaluation was run once on
v4 by mistake. One row was seen: h01 is labelled `code_generation`/`high` by Routy and
`tool_orchestration`/`moderate` by its author. No model was run and no routing result was seen. No
classifier change may be informed by v4. `bench:classifier` now refuses sealed holdouts, and the
note is kept in the registry.

## Validating R-01..R-07 on the dev split

The fixes must earn their place on data they were not derived from. The v2 dev split (8 tasks) was
not where these failures were seen; it is where the quality scores were derived, and it is safe to
iterate on.

### Design: same harness, same time window, gateway before and after

- **Baseline:** the gateway at `9ec3ba4`, the commit of the 2026-12-07 v2 holdout, before every
  R-fix.
- **Candidate:** the gateway at the current `dev` head.
- **Harness:** both are driven by the same current harness, so harness changes (edit tool,
  continue-after-cut-off, infrastructure policy, artifacts) apply equally to both. Only the gateway
  differs.

```
# terminal 1: baseline gateway on :4001 (a git worktree at 9ec3ba4, same .env)
git worktree add ../routy-baseline 9ec3ba4 && (cd ../routy-baseline && pnpm install && PORT=4001 pnpm start)
# terminal 2: candidate gateway on :4002 (this checkout)
PORT=4002 pnpm start
# terminals 3 and 4, started together, so both see the same provider conditions:
ROUTY_BASE_URL=http://127.0.0.1:4001 pnpm bench --dataset v2 --split dev --runs 3 --seed 20261211 \
  --strategies fixed:nim-minimax-m3.1-flash,fixed:nim-nemotron-ultra,auto:balanced,auto:quality_first,session:adaptive/balanced
ROUTY_BASE_URL=http://127.0.0.1:4002 pnpm bench --dataset v2 --split dev --runs 3 --seed 20261211 \
  --strategies fixed:nim-minimax-m3.1-flash,fixed:nim-nemotron-ultra,auto:balanced,auto:quality_first,session:adaptive/balanced
```

That is 8 tasks × 3 runs × 5 strategies = 120 sessions per arm. Both arms share one provider
account; if the infrastructure section flags the arms or runs as not comparable (issue #12),
re-run before concluding anything.

### What each fix should change

| Fix | What changed | Check | Expected on dev (candidate vs baseline) | Checked now |
|---|---|---|---|---|
| R-01 (#1, PR #15) | sessions switch model after a cut-off agent turn | live | fewer `incomplete_length` sessions in session strategies; "passed after a cut-off" > 0 (Cut-off replies table) | unit and integration tests |
| R-02 (#2, PR #17) | quality scaled by cut-off rate; non-streaming cut-off falls back | live | fewer cut-off turns on routed strategies as the rate accumulates; no change for fixed models | unit and integration tests |
| R-03 (#3, PR #18) | per-model first-byte limits (minimax and ultra 120 s) | live | fewer first-attempt `provider_timeout` errors on minimax and ultra (Infrastructure section) | contract tests (both adapters) |
| R-04 (#4, PR #19) | stream commits at the first data event; session switch after a mid-stream failure | live | fewer infrastructure errors on routed strategies during stalls; recoveries visible as fallbacks | integration tests |
| R-05 (#5, PR #20) | opt-in `routing.fallback_models` | deterministic | no effect on these runs (opt-in, unused by the benchmark) | integration tests: default unchanged, opt-in works |
| R-06 (#6, PR #22) | `cheapest` ranks by price, else declared `relativeCost`, else refuses | deterministic | `auto:cheapest` returns 400 with no prices and no relative costs (the shipped config has relative costs since R-44) | integration tests |
| R-44 (#88) | `balanced` uses declared `relativeCost` when nothing is priced; shipped tier placeholders 1/2/4 | deterministic (placeholders by tier, not tuned) | one-word answers and hard tasks go to different models with the shipped config | unit tests |
| R-07 (#7, PR #21) | classifier detectors, labels, complexity grouping | offline | category agreement 12/20 → 18/20 on dev (`pnpm bench:classifier`) | **yes**, 18/20 on this branch |

**Decision rule** (stated before any run):

- The fixes are validated if, for each live row, the metric moves in the expected direction or is
  unchanged, **and** the candidate's pass rate is not lower than the baseline's on any strategy by
  more than the run-to-run noise (one task, 1/8 of a strategy's sessions).
- A fix that makes its metric worse is reverted or reworked **on dev**.

Only after that does v4 run.

## The fresh holdout: dataset v4

`benchmarks/tasks/v4`, written by `benchmarks/tasks/generate-v4.mjs` (byte-for-byte reproducible),
sealed on 2026-12-08:

```
sha256 0d7dce90f83e0623a4663677c69109c20497cf9a62a261f01acd5fc98b22cdd6
```

- **Holdout only.** Its dev counterpart is the v2 dev split (`devCounterpart: "v2"` in the
  manifest). The quality scores derived on v2 dev are the ones its runs use, and the runner accepts
  them for v4.
- **Mirrors the v2 holdout's task types one for one**, so results are comparable in kind:

| Task | Type | Evaluator |
|---|---|---|
| h01-service-inventory | repository_exploration | JSON answers |
| h02-invoice-rounding | bug_fix | hidden tests |
| h03-recurrence-bugs | bug_fix | hidden tests |
| h04-tests-word-wrap | test_generation | 5 mutants |
| h05-cron-next-run | feature_implementation | hidden tests |
| h06-json-pointer | feature_implementation | hidden tests |
| h07-extract-money-helper | refactoring | hidden tests + file patterns |
| h08-debug-retry-queue | debugging | hidden tests |
| h09-package-graph | dependency_analysis | JSON answers |
| h10-cli-dry-run-docs | documentation_update | hidden tests + file patterns |
| h11-rename-user-field | multi_file_change | hidden tests + file patterns |
| h12-license-headers | repeated_tool_calls | tests + file patterns |

- **Self-tests:** every untouched workspace fails, every reference passes, and the reference
  test suite kills all 5 mutants.
- **Author bias.** v4 was written by the same assistant that wrote the R-fixes, so it could
  unconsciously favour them. Mitigations:
  - the tasks copy v2's task-type mix instead of being chosen freely;
  - none was written to exercise a fixed failure mode (cut-offs, first-byte timeouts, stalls,
    pinned fallback, `cheapest`, classifier labels);
  - the set was sealed before any dev validation result existed, so no result could shape it.

  The remaining risk is stated rather than removed. A second holdout written by someone else would
  remove it.
- **The one run:** after dev validation, from a committed tree. This burns v4.

  ```
  pnpm bench --dataset v4 --split holdout --runs 2 --seed 20261212 \
    --strategies fixed,auto:balanced,auto:quality_first,session:adaptive/balanced,session:strict/balanced
  ```

  Report it whatever it shows. Any change it inspires needs a v5 holdout to evaluate.
