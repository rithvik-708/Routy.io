# Benchmarking routing

The benchmark compares routing strategies on real tasks through a running Routy
gateway. It uses objective, deterministic evaluation and no LLM judge.

```
benchmarks/
  tasks/v1/            versioned dataset: manifest.json + one directory per task
  tasks/generate-v1.mjs  deterministic generator (seeded PRNG for long-context data)
  lib/                 task loader, evaluators, sandbox, streaming client, agent loop, report
  run.ts               pnpm bench
  routing-overhead.ts  pnpm bench:routing-overhead
  results/<timestamp>-<split>/  runs.jsonl, results.json, report.md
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
  - It has four tools: `list_files`, `read_file`, `write_file`, `run_tests`, all confined to the workspace.
  - Turns are capped at 12–14 per task.
  - At the end, **pristine** test files are restored, so editing the tests doesn't help, and the tests are run.

Model-written code runs:

- in a directory under the OS temp dir, never inside the repo
- under **Node's permission model**: reads and writes only inside the workspace, and no child processes or workers. A canary test proves the repo's files are unreadable.
- with a **scrubbed environment** (PATH, SYSTEMROOT, TEMP/TMP): no API keys
- with a hard timeout that kills the process tree

Node's permission model does **not** block network access. The tests need none.

## Running

Start Routy (`pnpm start`) with real credentials. The runner reads `ROUTY_API_KEY` and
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
```

Options: `--tasks id,id` (subset, flagged in the report), `--runs N`,
`--pause-ms` (between strategy blocks; defaults to the model-health cooldown),
`--timeout-ms`, and `--resume <dir>` (keeps completed non-error runs).

Strategies:
- `fixed:<model>`: one model, or `fixed` for every servable model
- `auto:<strategy>`: `model: "auto"` with `routing.strategy`
- `auto:research`: reported as **skipped**, with the reason, when no predictor is configured

The **oracle** row is a hindsight best-of over the fixed runs. It is an upper
reference, not a strategy.

### Discipline: no tuning on holdout

- Quality scores come from the dev split only: fixed runs, first run, infrastructure errors excluded.
- The runner **refuses a holdout run** while `config/`, `src/` or the benchmark tasks and library have uncommitted changes (`--allow-dirty` overrides this and is reported).
- It also refuses when the gateway hasn't loaded quality scores for this dataset version (`--allow-tier-quality` overrides).
- Each report records:
  - the git sha
  - hashes of `routing.json`, `models.json`, `quality-scores.json` and the rendered dataset
  - the servable models with their provider model ids
- Temperature is 0. The models are hosted, so outputs can still vary between runs.
  Use `--runs` and read the per-run variability.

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

## Interpreting results

- One task is 8.3 percentage points of a 12-task split. Differences of one or two
  tasks aren't evidence. The paired win/loss table shows exactly where strategies differ.
- Quality scores rest on 12 dev tasks, so routing mostly uses each model's overall dev
  pass rate (the category cells are below `minSamples`).
- `auto:cheapest` runs the safe default model in this deployment, because there is no pricing.
- Hosted free-tier latency includes queueing and varies by time of day.

## Results

See `benchmarks/results/` for the committed reports. The summary below is copied
from them.

_(filled in after the live runs; see the final section of this file)_
