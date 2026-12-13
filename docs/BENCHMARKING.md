# Benchmarking routing

The benchmark compares routing strategies on real tasks through a running Routy
gateway. It uses objective, deterministic evaluation and no LLM judge.

```
benchmarks/
  tasks/v1/            versioned dataset: manifest.json + one directory per task
  tasks/generate-v1.mjs  deterministic generator (seeded PRNG for long-context data)
  lib/                 task loader, evaluators, sandbox, streaming client, agent loop, report
  run.ts               pnpm bench
  show-session.ts      pnpm bench:show <session file>
  routing-overhead.ts  pnpm bench:routing-overhead
  streaming-overhead.ts  pnpm bench:streaming
  results/<timestamp>-<split>/  runs.jsonl, results.json, report.md
    sessions/          one .json.gz per session: transcript + final workspace (gitignored)
```

## Dataset v1

There are 24 tasks, split **12 dev / 12 holdout** with the same category mix in each
half. They were written together before any run, and the holdout tasks were not
exercised live during development.

| Category | Dev | Holdout | Evaluation |
|---|---|---|---|
| simple_qa | d01 element symbol | h01 capital city | normalised `ANSWER:` match |
| general_reasoning | d02 ordering puzzle | h02 knights & knaves | normalised `ANSWER:` match |
| mathematics | d03 unit prices, d04 inclusion–exclusion | h03 time arithmetic, h04 twin-prime sum | numeric / regex |
| code_generation | d05 duration parser, d06 merge intervals | h05 Roman numerals, h06 LRU cache | `node --test` on the extracted module |
| code_debugging | d07 fix chunk/flatten | h07 fix binary search | `node --test` |
| code_review | d08 falsy-zero bug line | h08 pagination off-by-one line | numeric line number |
| structured_output | d09 contact → JSON | h09 invoice → typed JSON | JSON field equality, no extra keys |
| tool_orchestration | d10 implement stats, d11 fix config loader | h10 slugify, h11 CSV parser | agent loop, then pristine tests |
| long_context | d12 count log lines (~74 KB) | h12 filter + sum table (~67 KB) | numeric |

Every task ships a reference answer that must pass and a wrong answer that must fail.
`tests/unit/benchmark/` checks both offline, along with the sandbox. Run it with `pnpm test`.

### Coding tasks and sandboxing

- **Code tasks:** the last fenced code block is written to a fresh temp workspace and the task's test file is run.
- **Tool-oriented tasks:** a minimal agent loop works through Routy's tool calling.
  - v1 has four tools: `list_files`, `read_file`, `write_file`, `run_tests`, all confined to the workspace. v2 adds `search_files`, lets `run_tests` target files, and by default adds `edit_file` (see "Agent tools" below).
  - Turns are capped at 12–14 per task.
  - At the end, **pristine** test files are restored, so editing the tests doesn't help, and the tests are run.

Model-written code runs:

- in a directory under the OS temp dir, never inside the repo
- under **Node's permission model**: reads and writes only inside the workspace, and no child processes or workers. A canary test proves the repo's files are unreadable.
- with a **scrubbed environment** (PATH, SYSTEMROOT, TEMP/TMP): no API keys
- with a hard timeout that kills the process tree

Node's permission model does **not** block network access. The tests need none.

## Running

Start Routy (`pnpm start`, which builds and runs the compiled gateway) with real credentials. The runner reads `ROUTY_API_KEY` and
`ROUTY_ADMIN_API_KEY` from `.env` and never prints them.

```bash
# 1. Development split: fixed models only, then derive quality scores from it
pnpm bench --split dev --strategies fixed --write-quality-scores
git add config/quality-scores.json && git commit -m "bench: dev quality scores"
# restart Routy so it loads config/quality-scores.json

# 2. Holdout comparison (auto strategies run first, then fixed models)
pnpm bench --split holdout --strategies auto:balanced,auto:cheapest,auto:research,fixed --runs 2

# Routing overhead (in-process, no network)
pnpm bench:routing-overhead

# Per-token streaming path (in-process, no network): parser, chunk check, serializer, socket writes
pnpm bench:streaming [--events 20000] [--per-read 8]
```

`bench:streaming` feeds a synthetic upstream stream through the provider adapter,
the chunk serializer and the SSE writer, one network read per event-loop turn. It reports
CPU time per token and the number of socket writes. Its result in R-34 (20 000 tokens, about
6 per read, Node 24): socket writes went from 20 004 to 1 667 (the tokens of one upstream
read are written together), and CPU per token from 2.36 µs to 2.21 µs. It measures a loop on
one machine, not a load test.

Options: `--tasks id,id` (subset, flagged in the report), `--runs N`,
`--pause-ms` (between strategy blocks; defaults to the model-health cooldown),
`--timeout-ms`, `--resume <dir>` and the `--infra-*` flags (see "Infrastructure errors"
below), `--toolset edit|write-only` and `--on-truncation continue|end` (both below).
`--artifacts all|failed|none` (default `all`) controls which sessions are saved for
diagnosis (see below).

`--concurrency N` (default 1) runs N sessions at once. Sessions are almost all model wait
time: the v2 holdout's 216 sessions took 11.2 h one at a time, with 61 s of tool time. Two
sessions never run at once on the same fixed model, so each model carries one benchmark
session as with concurrency 1. Each routed strategy also runs one session at a time, though
a routed session can land on a model a fixed session is using. The infrastructure-error
guard is global (one error count, pauses hold every new session). The `--pause-ms` gap
between strategy blocks applies only at concurrency 1. The value is recorded in
`results.json` (`meta.concurrency`) and in the report. Compare runs with the same
concurrency: more load can change provider latency and error rates. In CI, set the
workflow's `concurrency` input; 3 should fit a holdout in one 6-hour job (about 4 h, an
estimate, not measured).

### Infrastructure errors (`--infra-*`, `--resume`)

**Decision (issue #12):** an infrastructure error is not a model outcome, so the harness
re-attempts it, pauses during an outage instead of burning sessions on it, and reports how
provider conditions differed between runs. In the 2026-12-07 v2 holdout, 26 of 29
infrastructure errors fell in run 2 during a provider slowdown (ultra: 10/12 passes in run 1,
4/12 in run 2). The harness ran straight through it, and nothing in the report said the runs
were not comparable.

- **What counts:** an infrastructure error is a session that got no answer it could be scored on
  (timeout, rate limit, provider or network failure; v2 `error_infra`, v1 `error`). Evaluator
  errors are harness faults: they are never re-attempted.
- **Same-turn retry first** (`--turn-infra-retries`, default 2): a 503/504, or an in-band
  `provider_timeout`/`provider_unavailable`, that arrives **before any content** is retried as
  the same turn after 10 s, then 20 s (or the server's `Retry-After`, at most 120 s). A 503/504
  whose error code is not a transient one (a routing refusal such as `no_eligible_provider`, a
  policy rejection) is not retried. Nothing reached the agent, so the session continues where it
  was instead of being rerun from turn 1. No retry is made whose back-off would end past the
  task's `timeoutMs`. These retries count in `retries` and separately as `infraRetries` per turn
  and per session. A retried turn's `latencyMs` and `ttftMs` include the failed attempts and
  back-offs (from the first infra failure; `infraRetryMs` says how much), so a strategy that
  hits 503/504s does not look faster than it was. Client timeouts are not retried. Only when
  these retries are exhausted does the session end as an infrastructure error.
- **Re-attempt** (`--infra-retries`, default 1; `--infra-retry-cooldown-ms`, default 300000):
  - After the main pass, every session whose latest attempt is an infrastructure error runs
    again, after the cooldown, up to N rounds.
  - Each attempt is a fresh Routy session (new session id) with its own artifacts.
  - Every attempt is kept in `runs.jsonl` with its `attempt` number. Only a session's latest
    attempt is scored.
- **Pause** (`--infra-pause-after`, default 3; `--infra-pause-ms`, default 600000):
  - After N consecutive infrastructure errors, across sessions, the run pauses before
    continuing. Any other outcome resets the count. `--infra-pause-after 0` never pauses.
- **Stop** (`--infra-max-pause-ms`, default 3600000):
  - Once another pause would exceed this total, the run stops cleanly. It writes the results and
    report for what ran, says how many sessions were not run, does not write quality scores,
    prints the `--resume` command, and exits with code 3. CI still uploads the result directory.
- **`--resume <dir>`** continues a result directory:
  - Sessions whose latest attempt was scored (passed, failed, invalid, incomplete) are kept.
  - Sessions whose latest attempt was an error (infrastructure or evaluator) run again as the next
    attempt, and so do sessions never reached.
  - It must use the same `--toolset` and `--on-truncation`.
  - Re-attempts from a resume are reported like in-run ones. Records written before the
    `attempt` field existed are ordered by their position in `runs.jsonl`.
- **Report:** an "Infrastructure errors and re-attempts" section with:
  - the policy used
  - infrastructure errors per run, counted on *first* attempts (they reflect provider
    conditions) and after re-attempts
  - **a warning that runs are not comparable** when runs' first-attempt infrastructure-error rates
    differ by 10 points or more. This is a heuristic, not a statistical test; compare such runs on
    the rates that exclude infrastructure errors.
  - per strategy: first-attempt errors, recovered and still failing
  - every re-attempted session, with each attempt's outcome and time
  - every pause, and an early stop
- **Caveat:** a re-attempt runs later than the original session, under whatever conditions hold
  then. That is why the first-attempt figures are reported alongside the scored outcome.

### Agent tools (`--toolset`)

**Decision (issue #10):** v2 agents get an exact-text edit tool by default, as interactive
coding agents do.

- `edit` (default): `list_files`, `read_file`, `write_file`, `edit_file`, `search_files`,
  `run_tests`. `edit_file { path, old_text, new_text }` replaces one exact piece of text in an
  existing file:
  - `old_text` must occur exactly once. If it occurs zero times or more than once, nothing
    changes and the error says which, so the model can re-read the file or add context.
  - The replacement is literal (`$&` stays `$&`), the result is capped like `write_file`, and the
    path is confined to the workspace.
  - Appending is an edit of the file's last line. Creating or fully rewriting a file is still
    `write_file`.
  - The system prompt names the tool and suggests it for changes to existing files.
- `write-only`: the tool set of the committed 2026-12-07 v2 results. A file can only be changed
  by rewriting all of it with `write_file`. Use it to reproduce those results.
- Without `edit_file`, adding one row to a README means reproducing the entire file perfectly.
  The issue names this as the likely cause of the `h08` failures. That was not confirmed (no
  transcripts existed); session artifacts (#9) make it checkable in the next run.
- v1 is frozen and always uses its original four tools; `--toolset edit` with v1 is an error.
- The harness only executes tools it offered in the run: a model that calls `edit_file` in a
  `write-only` run gets "unknown tool", exactly as for any other tool it was not given.
- Runs with different tool sets are not comparable. Every v2 run record stores `toolset`
  (records written before this field existed used `write-only`). The report header and notes
  state it, and `--resume` refuses to mix tool sets in one result directory.
- `--write-quality-scores` records the tool set behind each v2 dataset's counts in
  `quality-scores.json` (`toolsets`; a file without it came from `write-only` runs). A v2
  holdout run with routed strategies refuses quality scores from the other tool set
  (`--allow-toolset-mismatch` overrides). It checks the scores the gateway has loaded
  (`benchmark_toolsets` in `GET /v1/routing/models`), so restart Routy after regenerating
  them. The committed scores predate `edit_file`, so regenerate them on dev with the default
  tool set before a default holdout run.
- The offline classifier evaluation (`pnpm bench:classifier`) uses the default tool set, like a
  default run. Adding `edit_file` did not change its results.

### Cut-off replies (`--on-truncation`)

**Decision (issue #8):** the harness **continues** after a cut-off by default.

- `continue` (default): when an agent reply is cut off at `max_tokens` with no tool calls, the
  harness asks the agent to carry on (`TRUNCATION_CONTINUE_PROMPT`), as an interactive agent
  client would. The turn counts against the task's turn limit, so repeated cut-offs still end
  in `incomplete_turns`. This is the only policy under which gateway recovery can show up:
  after a cut-off Routy moves a session to another model on the *next* turn
  ([SESSION_ROUTING.md](SESSION_ROUTING.md)), and under `end` there is no next turn.
- `end`: the first such reply ends the session as `incomplete_length`. This is the strict rule
  the committed 2026-12-07 v2 holdout used, and it remains available to reproduce it. Under it,
  cut-offs count fully against whichever model produced them, which overstates their effect
  on an agent that would have continued.
- A cut-off reply that still carried tool calls runs the tools under both policies.
- v1 chat tasks are single-turn: a truncated answer is `incomplete` under either policy.

Runs with different policies are not comparable. Every v2 run record stores its policy
(`onTruncation`; records written before this field existed used `end`), the report header and
notes state it, and `--resume` refuses to mix policies in one result directory. The manually
triggered workflow (`.github/workflows/benchmark.yml`) also defaults to `continue`.

The session report has a **Cut-off replies** table per strategy: sessions with a cut-off,
how many of those still passed, how many a cut-off ended, and the number of cut-off turns.

### Diagnosing a session

Every session's transcript and final workspace are saved to
`results/<run>/sessions/<strategy>__<task>__r<run>-a<attempt>.json.gz`, and the session's
`runs.jsonl` record names the file in `artifact`. Each file holds:

- `record`: the same record as in `runs.jsonl`.
- `request`: the request base (model, routing), `max_tokens` and `--on-truncation`.
- `transcript`: the system prompt and task, then every turn. A turn carries the reply's
  content, the **reasoning text**, the tool calls with their full arguments, the model,
  the finish reason, tokens, latency and session action, followed by each tool's result.
  Replies that never went back to the model are kept too: a final cut-off reply, the
  continue prompt and a failed turn (`role: "error"`).
- `workspace`: what the agent changed against the task's seed workspace (files added or
  modified, with their final content, and files deleted), captured **before** evaluation
  copies the pristine and hidden tests back in. Files over 200 KB and binary files are
  listed but not stored.
- `evaluation`: the evaluator's status, detail and test output (last 4,000 characters).

```bash
pnpm bench:show benchmarks/results/<run>/sessions/<file>.json.gz          # turn by turn, long text clipped
pnpm bench:show benchmarks/results/<run>/sessions/<file>.json.gz --full --files
```

Local paths (temp and home directories, which include the OS user name) are redacted
before the file is written. `sessions/` is not committed to git. The GitHub Actions
benchmark artifact does include it, and that artifact is public like the repository.
A resumed run writes a new file for each session it reruns (a new attempt number), so
the earlier attempt's file is kept.

Strategies:
- `fixed:<model>`: one model, or `fixed` for every servable model
- `auto:<strategy>`: `model: "auto"` with `routing.strategy`
- `auto:research`: reported as **skipped**, with the reason, when no predictor is configured

The **oracle** row is a hindsight best-of over the fixed runs. It is an upper
reference, not a strategy.

### Discipline: no tuning on holdout

**Holdout registry (issue #14):** `benchmarks/tasks/holdouts.json` records whether each dataset's
holdout is sealed (never run, content hash recorded) or burned (results seen). The runner refuses
burned holdouts, refuses sealed holdouts that changed since sealing, and burns a sealed holdout when
it runs it. The v1 and v2 holdouts are burned, and v4 is the fresh, sealed holdout. See
[SPLIT_HYGIENE.md](SPLIT_HYGIENE.md).


- Quality scores come from the dev split only: fixed runs, first run, infrastructure errors excluded.
- The runner **refuses a holdout run** while `config/`, `src/` or the benchmark tasks and library have uncommitted changes (`--allow-dirty` overrides this and is reported).
- It also refuses when the gateway hasn't loaded quality scores for this dataset version (`--allow-tier-quality` overrides), or, for v2, when they came from the other agent tool set (`--allow-toolset-mismatch` overrides).
- Each report records:
  - the git sha
  - hashes of `routing.json`, `models.json`, `quality-scores.json` and the rendered dataset
  - the servable models with their provider model ids
- Temperature is 0. The models are hosted, so outputs can still vary between runs.
  Use `--runs` and read the per-run variability.

## Dataset v3: two-phase tasks (session-affinity experiment)

`--dataset v3` runs 8 two-phase agent tasks (4 dev, 4 holdout), built for issue #13. Each task
has a mechanical phase that any model passes and a reasoning phase that only strong models pass,
in either order, so the best model changes partway through the session. Each phase is scored by
its own evaluators. The run record stores, per phase, the turns, the models, the wall time and
the status, and whether the model changed at the phase boundary. The session report adds a
**Two-phase sessions** table.

The hypotheses, precondition, analysis, power rule and procedure are pre-registered in
[EXPERIMENT_V3.md](EXPERIMENT_V3.md). The dataset is regenerated by
`node benchmarks/tasks/generate-v3.mjs benchmarks/tasks/v3`, and the self-tests check that it
matches the generator byte for byte.

## OpenCode field test

The benchmark drives Routy with its own agent loop. The field test drives it with a real
coding agent instead: OpenCode runs headless against `routy/auto` on three Node tasks (easy,
medium, hard), each scored with hidden tests. Routy's telemetry is then checked against four
pass criteria:
- every turn carries a session id;
- the hard task anchors on a model with dev quality ≥ 0.9;
- the easy task's complexity is below the medium task's;
- no run ends on a stall or a reasoning-only cut-off.

It found #82–#89, which the benchmark didn't. See
[`experiments/opencode-auto-routing/`](../experiments/opencode-auto-routing/README.md). CI keeps
its fixtures consistent (`tests/unit/benchmark/opencode-field-test.test.ts`). The run itself
needs OpenCode and an upstream, so it's run by hand.

## Classifier evaluation

`pnpm bench:classifier` runs Routy's feature extraction, task classifier and complexity
estimator on the exact first request the benchmark sends for each task (same system prompt
and tools), and compares the result with the author's labels. It is offline: no gateway, no
network, no cost.

```
pnpm bench:classifier                    # dev split of v1 and v2 (default)
pnpm bench:classifier --split holdout    # evaluation only: never tune on it
pnpm bench:classifier --json
```

Only v2 tasks have an author complexity (`simple`, `moderate`, `complex`). It is compared as
simple ~ `low`, moderate ~ `medium`, complex ~ `high` or `very_high`.

**Label conventions differ between the datasets.** v1 labels every agent task
`tool_orchestration`. v2 labels agent tasks by the work they do (`code_generation`,
`code_debugging`), and keeps `tool_orchestration` for exploration and analysis. Routy follows
the v2 convention, so the v1 agent tasks that change code count as disagreements. The
benchmark report's "classifier disagreed" note now compares labels exactly. It used to treat
all code categories (including `coding`) as one family, which hid debugging-vs-generation
mistakes.

**Issue #7 results.** The classifier was changed using the dev split only. The holdout split
was then evaluated once, and nothing was tuned on it afterwards.

| | Before | After |
|---|---|---|
| Category agreement, dev (v1 + v2) | 12/20 | 18/20 |
| Category agreement, holdout (v1 + v2) | 12/24 | 17/24 |
| Complexity agreement, dev (v2) | 3/8 | 4/8 |
| Complexity agreement, holdout (v2) | 6/12 | 5/12 |
| Holdout tasks rated `high` or `very_high` | 12/24 | 6/24 |

- Categories improved on both splits, and the generic `coding` label (for example v2 h05) is
  gone.
- Complexity no longer piles up at the top, but holdout agreement did not improve: three
  tasks the author rated `complex` (h04, h11, h12) now score `medium`, and h05 (a rename
  across the codebase) scores `low`, because "rename" is not read as a code change. These
  are holdout findings and were deliberately not tuned on.
- Routing impact, measured offline with the shipped config and quality scores and no latency
  history: `auto:balanced` picks the same first-turn model for 43 of 44 tasks. The exception
  is v2 h05, which moves from minimax to laguna. A live dev run is needed before drawing
  conclusions about pass rates.

## Metrics

Each `report.md` contains, per strategy:

- **Outcome counts and rates:**
  - pass rate and task completion rate
  - counts of passed, failed, invalid, incomplete and error runs
- **Latency:** p50 and p95 (client wall time for the whole task) and TTFT p50
- **Tokens and agent activity:** average input and output tokens, average tool calls (agent tasks), retries per run
- **Cost:** average and median cost, cost per successful task (total cost / passed), and the number of runs with unknown cost

The report also includes:

- the routing choices per task (auto strategies), with Routy's classification next to the author's label
- paired wins and losses against each fixed model
- a per-task matrix
- **every non-passing run with its reason**

Nothing is excluded from any denominator.

**Cost in this deployment:** every NVIDIA NIM model has `pricing: null`, so monetary
cost is reported as **unknown**, never zero. "Tokens per successful task" is shown as
a clearly labelled proxy.

### Token counts: provider-reported, flagged, and estimated separately

A request that fails or times out reports no token usage, so the token figures of any run
containing one are lower bounds (issue #11; 29 sessions in the 2026-12-07 v2 holdout).

- **Provider counts are never mixed with estimates.** A run record's `inputTokens`,
  `outputTokens` and `reasoningTokens` are the sums of what the provider reported, and
  `tokenCoverage` says how many requests reported usage. Routy's own telemetry never
  estimates tokens either.
- **Flagged in both reports:**
  - v2 marks lower bounds with `≥N` and lists every affected session.
  - v1 averages state their coverage when some runs are incomplete (`750 (1/3 runs complete)`),
    and tokens per success is `≥N`.
- **Estimates, kept separate:** for each request without provider usage, the harness records an
  estimate in the turn and in the run's `estimatedTokens` (`input`, `output`, `turns`, `method`).
  - Input is the request as sent: messages, tool calls, tool results and the tool definitions
    offered. A request that never reached a provider (a connection failure, a 4xx such as a
    429 after the retries, or another gateway error) consumed nothing, so its input estimate
    is 0. Timeouts count as reached: the provider was still working.
  - Output is what arrived before the request ended: content, reasoning and tool calls. For a
    stream that failed midway this is a lower bound, because the provider may have generated
    more than reached the client.
  - The method is the gateway's routing heuristic: characters ÷ 4, plus 4 tokens per message.
    Models use different tokenizers, so an estimate can be off by tens of percent.
- **Where they appear:**
  - The v2 session report has a **Token counts** table per strategy: provider counts, how many
    sessions and requests lacked usage, the estimates for those requests, and totals including
    estimates (`~N`).
  - The v1 report lists the same per strategy under the summary table.
  - Records written before estimates existed have none. Their totals stay lower bounds (`≥N`, or
    `≥~N` when mixed with estimated runs), and the report says so.
- Only the final attempt of a retried request is estimated. Earlier attempts were rejected
  before any output (429s, network errors) and are counted in the retry figures.

## Interpreting results

- One task is 8.3 percentage points of a 12-task split. Differences of one or two
  tasks aren't evidence. The paired win/loss table shows exactly where strategies differ.
- Quality scores rest on 12 dev tasks. Most (model, category) cells are below `minSamples`,
  so routing usually uses each model's overall dev pass rate. In v1, `code_generation`
  (n=3) and `code_debugging` (n=4) qualify, and their category scores were used
  for 6 of the 24 `auto:balanced` holdout runs.
- `auto:cheapest` runs the safe default model in this deployment, because there is no pricing. **This no longer applies (issue #6):** `cheapest` now ranks by verified prices or declared `relativeCost` values and is refused otherwise, so it is no longer in the default strategy list. The committed results below were produced under the old behaviour.
- Hosted free-tier latency includes queueing and varies by time of day.

## Results

See `benchmarks/results/` for the committed reports. The summary below is copied
from them.

### Live run, 2026-12-06 (NVIDIA NIM free tier, dataset v1)

**Dev split** (`benchmarks/results/2026-12-06T13-47-14-280Z-dev/`): fixed models, 1 run, used only to derive `config/quality-scores.json`.

| Model | Passed (of 12) | p95 latency |
|---|---|---|
| nim-laguna-xs | 10 | 13.5 s |
| nim-nemotron-lightning | 11 | 45.1 s |
| nim-minimax-m3.1-flash | 11 (+1 client timeout at 300 s) | 107.8 s |
| nim-nemotron-ultra | 11 | 116.9 s |

The resulting quality scores (overall dev pass rate, smoothed toward the tier prior) are:
laguna 0.793, lightning 0.864, minimax 0.946, ultra 0.893. They were committed in
`1cf7ee9` **before** the holdout run. Routing weights and tiers were not changed.

**Holdout split** (`benchmarks/results/2026-12-06T14-13-19-929Z-holdout/`): 12 tasks × 2 runs = 24 runs per strategy, git `1cf7ee9`, clean tree.

| Strategy | Pass rate | Passed / failed / incomplete / error | p50 latency | p95 latency | Tokens per success (proxy) |
|---|---|---|---|---|---|
| `auto:balanced` | 83.3% | 20 / 1 / 2 / 1 | 26.7 s | 191.5 s | – (1 run without usage) |
| `auto:cheapest` (= laguna, no pricing) | 83.3% | 20 / 2 / 2 / 0 | 4.8 s | 43.0 s | 8,985 |
| `fixed:nim-laguna-xs` | 87.5% | 21 / 0 / 3 / 0 | 6.5 s | 144.9 s | 8,386 |
| `fixed:nim-nemotron-lightning` | 70.8% | 17 / 1 / 6 / 0 | 15.6 s | 85.7 s | 19,613 |
| `fixed:nim-minimax-m3.1-flash` | 87.5% | 21 / 0 / 2 / 1 | 30.1 s | 130.9 s | – (1 run without usage) |
| `fixed:nim-nemotron-ultra` | 87.5% | 21 / 0 / 3 / 0 | 21.5 s | 211.6 s | 9,935 |
| _oracle (hindsight best-of fixed)_ | 91.7% | 22 / 0 / 2 / 0 | 6.1 s | 55.0 s | 7,159 |

- Research routing was skipped: no predictor is deployed.
- Monetary cost is **unknown** for every run, because no NIM model has pricing.

**Conclusion: on this benchmark, intelligent routing did not improve correctness or latency.**
- `auto:balanced` passed 20/24. Three fixed models passed 21/24 each.
- `auto:balanced` sent most hard tasks to `nim-minimax-m3.1-flash`, the top model by dev quality, and its p95 latency was the second worst.
- The paired comparison shows balanced was better than `nim-nemotron-lightning` (4 wins / 1 loss), but 1 win / 2 losses against each of the other three models.
- The oracle row (91.7%) shows there is little headroom on these tasks: the four models are nearly interchangeable here.
- No cost conclusion is possible.

**Known defects and caveats in this run (not corrected in the primary numbers):**
- **h02 prompt-template defect:** the `ANSWER:` format hint contained a parenthetical, and one model copied it after a correct answer (`auto:balanced` run 1, minimax). The frozen evaluator scored that run as failed. Re-scored post hoc, treating that one run as passed, `auto:balanced` would be 21/24 (87.5%): equal to the best fixed models, still not better. Dataset v2 should drop the parenthetical. v1 stays frozen.
- **h12 truncation:** h12 (long context, ~67 KB) was truncated at `max_tokens=8192` in 11 of its 12 runs across the six strategies, and the twelfth was wrong: no strategy solved it. The reasoning models spend their whole budget thinking. The task measures the token budget as much as correctness.
- **Classifier errors:** Routy's classifier disagreed with the author's label on 7/12 holdout tasks. Examples: invoice JSON → `mathematics`, logic puzzle → `unknown`, long-context table → `mathematics`. Labels in the same code family, such as code review → `code_debugging`, are not counted as disagreements.
- **Small sample and measured noise:** 24 runs per strategy, so one run is 4.2 points. `auto:cheapest` and `fixed:nim-laguna-xs` executed the *same model* and scored 20 vs 21. One task of difference is the observed noise floor.
- **Balanced was dominated by a single fixed model:** `fixed:nim-laguna-xs` beat `auto:balanced` on pass rate (21 vs 20), p50 latency (6.5 s vs 26.7 s) and p95 latency (144.9 s vs 191.5 s).
- **Dev scores did not predict holdout:** laguna was lowest on dev (10/12) and joint-highest on holdout (21/24). Lightning went from 11/12 on dev to 17/24 on holdout.
- **Sensitivity to one excluded run:** quality scores exclude infrastructure errors.
  - Minimax's dev timeout was therefore dropped, leaving it 11/11 (0.946), the top score, which balanced then favoured.
  - Counted as a failure, it would be 11/12 (≈0.879), below ultra (0.893), and its `code_generation` cell would be 2/3.
  - The rule was fixed before holdout and was not changed afterwards. Whether timeouts should count against quality is an open design question for v2.
- **Routing decisions are not reproducible across runs:** historical latency and success statistics refresh during a run. For example, h02 went to minimax in run 1 and to lightning in run 2.
- **The v1 holdout is now spent:** any weight or rule change informed by these results needs a fresh holdout set (dataset v2) to evaluate.

`pnpm bench:routing-overhead` (shipped config with quality scores, Windows laptop):
p50 0.07 ms, p95 0.42 ms, p99 0.61 ms, max 1.2 ms over 1,026 decisions. The worst synthetic agent-sized input (~150K chars, 30 tools) had a p95 of 0.60 ms. This is in-process only and excludes the network (`benchmarks/results/2026-12-06T15-47-24-150Z-overhead/`).

## Dataset v2: pre-run change log

v2 (20 multi-turn agent tasks, 8 dev / 12 holdout) is generated by `benchmarks/tasks/generate-v2.mjs`. These spec-text corrections were made **before any full dev run and before any holdout run**. Graders, hidden tests and references are unchanged; only what the agent is told changed.

| Commit | Split | Task | Clarification |
|---|---|---|---|
| `da71007` | dev | d04 | README: unlisted forms (e.g. `~>1.2`) are invalid. The hidden test required this; npm semver accepts `~>`. Found from the 4-task pilot. |
| `da71007` | dev | d06 | Prompt: listeners removed during an emit still receive it; listeners added do not. |
| `da71007` | dev | d08 | Prompt: README row style; CHANGELOG bullet directly under `## Unreleased`. |
| `432da81` | holdout | h02 | README: a committed or released order no longer exists. |
| `432da81` | holdout | h05 | Prompt: declaration forms the grader accepts for `displayName` / `getUserName`. |
| `432da81` | holdout | h08 | Prompt: only an absent variable takes the default (empty string is invalid); README row format. |

The holdout items came from an offline check of every graded assertion against its prompt and README. No model output on holdout tasks informed them. The incomplete pilot and the memory-killed first dev attempt are archived in `benchmarks/results/_partial/` and are not results.

### Holdout configuration (fixed before any v2 holdout run)

Changes after the v2 dev run (`benchmarks/results/2026-12-07T02-18-59-347Z-dev`) and before any holdout run. The motivating dev-run failure is listed for transparency; no task specs, references, quality scores, routing algorithms or thresholds changed.

| Setting | Dev run (2026-12-07) | Holdout |
|---|---|---|
| Per-request client timeout | 300 s | **600 s**, the same for every strategy and model (`--timeout-ms`, default 600000). The gateway's own `REQUEST_TIMEOUT_MS` is an idle gap between stream chunks and is unchanged. |
| Client retries | HTTP 429 and network errors, up to 4; timeouts not retried | unchanged |
| Session budget | each task's `timeoutMs`, checked before every turn | unchanged (holdout tasks: 600 s; a session can exceed it by at most one request) |
| Requests over 300 s | not reported | reported separately per strategy and per request (`### Requests over 300 s`); they count normally |
| Token totals | null if any session lacked usage | known values summed; a partial total is shown as `≥N` with the affected sessions listed |
| Session actions in the report | response headers | the gateway's persisted decisions when telemetry is available. The `x-routy-session-action` header now also reports `forced_switch` after a pre-response fallback on streaming requests, so headers and decisions agree. |

Why: in the dev run, `session:adaptive/balanced` on d04 ended as `error_infra` when one minimax reasoning turn passed the 300 s client timeout. Its two completed turns were then missing from that strategy's token totals. Separately, provider 429s caused four pre-response fallbacks. The decision rows recorded them as `forced_switch`, but the streaming response headers said `retain`. The committed dev report is left exactly as produced. Its `session:adaptive` token cells show `–`, and its session-action table undercounts forced switches.

Holdout command (run only after approval):

```
pnpm bench --dataset v2 --split holdout --runs 2 --order interleaved --seed 20261206 \
  --timeout-ms 600000 \
  --strategies fixed,auto:balanced,auto:cheapest,auto:quality_first,session:strict,session:adaptive
```

### Live run: v2 holdout, 2026-12-07 (NVIDIA NIM free tier)

`benchmarks/results/2026-12-07T09-05-45-311Z-holdout/`. Frozen command above, plus `NODE_OPTIONS=--max-old-space-size=768`. Git `9ec3ba4` (clean), quality scores `v1+v2` (generated at `381c71e`). 9 configurations × 12 tasks × 2 runs = 216 sessions, all present (`verification/verification.json` recomputes every count from `runs.jsonl` independently, and they match `results.json`). Run 14:35 → 01:45 IST, sequential, interleaved order. Nothing was resumed or rerun.

| Strategy | Pass (of 24) | 95% CI (Wilson, runs) | Excl. infra errors | Model failures | Infra errors | Median / p95 session wall | Tokens per success (proxy) | Sessions with a model switch | Fallbacks |
|---|---|---|---|---|---|---|---|---|---|
| `fixed:nim-laguna-xs` | 10 (41.7%) | 24.5–61.2% | 10/20 | 10 | 4 | 67 s / 290 s | ≥117k | – | – |
| `fixed:nim-nemotron-lightning` | 11 (45.8%) | 27.9–64.9% | 11/24 | 13 | 0 | 49 s / 440 s | 146k | – | – |
| `fixed:nim-minimax-m3.1-flash` | 18 (75.0%) | 55.1–88.0% | 18/22 | 4 | 2 | 144 s / 629 s | ≥38k | – | – |
| `fixed:nim-nemotron-ultra` | 14 (58.3%) | 38.8–75.5% | 14/17 | 3 | 7 | 68 s / 200 s | ≥52k | – | – |
| `auto:balanced` (request-level) | **19 (79.2%)** | 59.5–90.8% | 19/22 | 3 | 2 | 97 s / 960 s | ≥42k | 11/24 | 15 |
| `auto:cheapest` (= laguna, no pricing) | 11 (45.8%) | 27.9–64.9% | 11/21 | 10 | 3 | 59 s / 265 s | ≥101k | 0/24 | 0 |
| `auto:quality_first` | 15 (62.5%) | 42.7–78.8% | 15/20 | 5 | 4 | 107 s / 908 s | ≥45k | 5/24 | 8 |
| `session:strict/balanced` | 17 (70.8%) | 50.8–85.1% | 17/20 | 3 | 4 | 165 s / 921 s | ≥41k | 6/24 | 9 |
| `session:adaptive/balanced` | 16 (66.7%) | 46.7–82.0% | 16/21 | 5 | 3 | 105 s / 995 s | ≥53k | 6/24 | 11 |
| _oracle (hindsight best-of fixed)_ | 21 (87.5%) | | | | | | | | |

Primary comparison (named before the run), paired by (task, run) against `auto:balanced`, exact two-sided sign test:

| Treatment | Wins / losses (all 24 pairs) | p | Wins / losses (pairs without an infra error) | p | Pass-rate difference, task-clustered bootstrap 95% CI |
|---|---|---|---|---|---|
| `session:adaptive/balanced` | 0 / 3 | 0.25 | 0 / 2 (21 pairs) | 0.50 | −12.5 pp [−33.3, 0.0] |
| `session:strict/balanced` | 1 / 3 | 0.625 | 0 / 1 (19 pairs) | 1.00 | −8.3 pp [−25.0, +8.3] |

**Conclusions**
- **Session affinity did not improve task completion over request-level routing.** Neither session strategy won a single pair without an infrastructure error. The point estimates are negative but not significant: they are 2–3 tasks of difference.
- **Request-level `auto:balanced` matched, but did not beat, the best fixed model.** It sent 86% of its turns to minimax. Against `fixed:nim-minimax-m3.1-flash` it went 3 wins / 2 losses (p = 1.0), or 1 / 0 on pairs without an infrastructure error. Its p95 session wall time was higher than minimax's (960 s vs 629 s). That is largely a selection effect: wall time excludes infrastructure-error sessions. `auto:balanced`'s two longest sessions (h11 r1, 1,107 s; h12 r1, 968 s) ran on minimax alone with no fallback. Their `fixed:minimax` counterparts on h11 r1 and h12 r2 ended in infrastructure errors and are excluded.
- **The strong-model strategies used 2.5–3.5× fewer tokens per success** than laguna and lightning (about 40–50k vs 100–146k), because they finish in fewer turns. Monetary cost is **unavailable**: no NIM model has pricing.
- **The oracle (87.5%) is 2 tasks above `auto:balanced`.** The headroom for better model selection on this set is small.

**Infrastructure errors (29/216 sessions, 13%)**
- They are counted as non-passing in every rate, and reported separately from model failures.
- 27 are `provider_timeout`, 1 is `provider_unavailable`, and 1 is a client timeout at 600 s.
  - `provider_timeout` is Routy's own streaming limit (`REQUEST_TIMEOUT_MS` = 60 s, the default), which fires when the upstream sends no first byte or no chunk for 60 s.
  - All 7 `fixed:nim-nemotron-ultra` errors are exactly this, at 60 s on turn 1.
- **26 of the 29 fell in run 2.** Errors ran steadily from 20:34 to 01:08 IST. (Since issue #12 the harness pauses during such a burst, re-attempts infrastructure errors and flags runs that are not comparable; see "Infrastructure errors". This run predates that and was not re-run.)
  - Gateway logs show upstream 429s and 60 s stalls starting around 20:00 IST. They peaked at 23:00 (52 rate limits and 15 timeouts in that hour), against 0–2 per hour earlier in the day.
  - Request volume was similar at 16:00 (333 successful requests, 2 rate limits) and 23:00 (342 successful requests, 52 rate limits). The benchmark's own traffic therefore doesn't explain it on its own. The cause on the provider side (load or a tighter free-tier limit) can't be determined from Routy's side.
- **Fixed and routed configurations don't get the same protection** (`src/api/routes/chat-completions.ts`):
  - Pre-response fallback runs only for routed (`model: "auto"`) requests.
  - An explicit-model request that fails before the response starts is returned to the client as is. The client then retries 429s and network errors (up to 4) but not timeouts.
  - So all 32 client retries were `fixed:nim-minimax-m3.1-flash` rate limits in run 2, and fixed models absorbed 60 s stalls as session-ending errors.
  - Routed strategies recorded 43 fallbacks (7 in run 1, 36 in run 2). In the session strategies these appear as 20 `forced_switch` decisions: 16 `provider_rate_limited`, 3 `provider_timeout`, 1 `provider_unavailable`.
  - Infrastructure-error counts therefore partly reflect this difference in handling, not only provider luck. Routed configurations had 2–4 errors each; `fixed:nim-nemotron-ultra` had 7.
  - **This is intentional (issue #5).** A `fixed:` configuration measures one model, so it must never be served by another. Explicit models stay exact by default; clients can opt in per request with `routing.fallback_models` ([ROUTING_POLICIES.md](ROUTING_POLICIES.md#explicit-models-and-fallback)). The benchmark does not use it, so fixed configurations keep measuring a single model. Compare fixed and routed configurations on the rates that exclude infrastructure errors.
- The paired comparisons excluding infrastructure errors (above) lead to the same conclusions. Because of the difference in handling, those exclusions are not perfectly like-for-like between fixed and routed configurations.

**Timeouts and slow requests**
- 15 single requests took over 300 s: 14 on minimax and 1 that hit 600 s. They fell in `fixed:minimax` 5, `auto:balanced` 3, `auto:quality_first` 3, `session:adaptive` 3 and `session:strict` 1, and nowhere in laguna, lightning or ultra.
- 1 client timeout (the 600 s request above, `auto:quality_first` h12 r1, counted as an infrastructure error).
- 11 sessions reached the 600 s session budget (`endedBy = timeout`).
  - 10 had already written passing code. They were graded as passed, all on h11 or h12: `session:adaptive` 3, `auto:balanced` 2, `auto:quality_first` 2, `session:strict` 2, `fixed:minimax` 1.
  - 1 failed: `fixed:nim-nemotron-lightning` h07 r2, recorded as `incomplete_timeout`.

**Session behaviour**
- `strict` made only forced switches: 9, all fallbacks.
- `adaptive` made 11 forced switches and 5 `quality_advantage` switches. All 5 went *back to* minimax after a fallback had moved the session to ultra or laguna; 3 used the halved margin after a phase change.
- No session switched away from a working model for latency.
- `auto:balanced` (affinity disabled) switched models in 11/24 sessions (23 switches).

**Limitations**
- **Sample size:** 12 tasks × 2 runs per configuration. One task is 8.3 points. The two runs of a task aren't independent, so run-level Wilson intervals overstate precision; the task-clustered bootstrap is the more honest interval.
- **Infrastructure errors are unevenly spread** across configurations (0–7 errors each), partly because only routed requests get fallback. This alone moves headline rates by up to 29 points (ultra).
- **One provider** (NVIDIA NIM free tier) and 4 models, with rate limits and time-of-day queueing. Results may not carry over to paid tiers or other providers.
- **Sequential, interleaved runs:** fixed-model traffic shared the gateway's rolling latency and health statistics with routed traffic.
- **Minimax dominates routing.** Balanced, quality_first and both session strategies mostly ran the same model, so this set barely tests what affinity is meant to protect against.
- **h04 (glob matching) hit the token limit** in all minimax sessions: the task partly measures `max_tokens`. On h03 run 2, every minimax-routed session also hit the token limit after 2–3 turns, against 8/9 passes in run 1; the cause is unknown.
- **Launch gate:** at the owner's direction, the free-RAM launch gate was lowered from 6 GB to 1.5 GB. Free RAM never fell below 3.16 GB and the watchdog never acted (`verification/memory-watchdog.csv`).
- **The v2 holdout is now spent.** Any change informed by these results needs a new holdout set.
