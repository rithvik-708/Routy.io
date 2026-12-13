# OpenCode field test (`routy/auto`)

A repeatable end-to-end check of automatic routing under a real coding agent. OpenCode runs
headless against Routy's `routy/auto` on three Node tasks. Each workspace is then scored with
hidden tests, and Routy's telemetry is checked against four pass criteria.

It found problems the benchmark didn't: #82–#89 come from its first run (2026-12-10,
OpenCode 1.18.18, NIM as the only upstream, one run per task). That tester's scripts were
never committed. This directory is a re-creation from the report: three tasks of the same
shape (an easy one-function change; medium and hard tasks whose difficulty is in a README
spec), hidden tests, reference solutions, and the same four criteria. Numbers from this
harness aren't directly comparable to the first report's.

## Layout

```
tasks/<easy|medium|hard>/
  prompt.txt       what OpenCode is asked (verbatim)
  workspace/       the starting project the agent works in
  hidden/          tests the agent never sees, run after it finishes
  reference/       a solution that passes every hidden test (files overlaid on workspace/)
  expected.json    expected routing, written before any run
run.sh             runs OpenCode on each task, then scores it (writes results/<run-id>/)
opencode-config.mjs  the opencode.json for the installed OpenCode version (1.x or 2.x)
summarize.py       reads Routy's telemetry for each task's time window and checks the criteria
explain.py         dry-runs routing for each prompt (/v1/routing/explain), no upstream calls
results/           run outputs: workspaces, OpenCode logs, hidden-test TAP. Git-ignored.
```

`tests/unit/benchmark/opencode-field-test.test.ts` keeps the fixtures honest in CI:
- every reference solution passes its hidden tests, and every starting workspace fails them;
- every prompt classifies as expected;
- the config generator emits both OpenCode shapes;
- `summarize.py` passes a good run and fails each criterion when it's broken.

## Running it

Prerequisites:
- OpenCode (1.x or 2.x) on `PATH`, plus `node`, `python3`, `psql`, `curl` and `perl`.
- Routy running with an upstream (for example NIM) and `TELEMETRY_SINK=postgres`.
- **No session-header workaround**: the run checks that OpenCode's own session headers reach Routy.

```bash
pnpm dev                                         # Routy on http://127.0.0.1:4000
export ROUTY_API_KEY=... DATABASE_URL=postgres://...   # the same database Routy writes to
python3 experiments/opencode-auto-routing/explain.py   # optional: first-turn routing only
experiments/opencode-auto-routing/run.sh               # all three tasks, then the summary
```

| Variable | Default | |
|---|---|---|
| `ROUTY_BASE_URL` | `http://127.0.0.1:4000/v1` | |
| `TASKS` | `easy medium hard` | run a subset, e.g. `TASKS=hard` |
| `TASK_TIMEOUT_S` | `1800` | per task |
| `OUTPUT_LIMIT` | `16384` | OpenCode's `limit.output` for `routy/auto` (the request's `max_tokens`); the first run used 16384 |
| `RUN_ID` | UTC timestamp | results go to `results/<RUN_ID>/` |

Tasks run one after another. Each task's telemetry is the automatic-routing decisions written
between its start and end, so **nothing else should use the same Routy instance during a run**.
Re-summarise a finished run with `python3 summarize.py results/<RUN_ID>`. Add `--dump rows.json`
to keep the rows, which you can then re-check offline with `--rows rows.json`.

Each task costs real upstream calls: roughly 5–40 agent turns of 15–30K input tokens each.

## Pass criteria

`summarize.py` exits 0 only if all four hold (1 if one fails, 2 if data is missing):

1. **Every turn carries a session id** (#82): every `routing_decisions` row of the run has a `session_id`.
2. **The hard task anchors on a model with dev quality ≥ 0.9** (#83): the session's `initial` decision has `quality_score ≥ minAnchorQuality` (`tasks/hard/expected.json`).
3. **The easy task's complexity is below the medium task's** (#85): the highest `complexity_score` over the easy task's agent turns is below the medium task's. On the first turn they can tie: the medium task's difficulty only shows once the agent reads its README.
4. **No run ends on a stall or a reasoning-only cut-off** (#84): the last agent turn of each task is neither a failure after output started nor a reply cut off at `max_tokens` with no tool call.

Hidden-test pass rates are reported but aren't a criterion. They depend on the models and
vary between runs (n = 1 per task). Run it several times before drawing conclusions about
quality.

## Expected routing (written before any run)

From `tasks/*/expected.json`, with the shipped `config/routing.json` and dev-split quality scores:

| task | category | complexity rank | anchor |
|---|---|---|---|
| easy | `code_generation` | lowest | any tool-capable model; a small one is fine |
| medium | `code_generation` | above easy once the spec is read | — |
| hard | `code_generation` | highest | a model with dev quality ≥ 0.9 for `code_generation` (with the shipped scores: `nim-minimax-m3.1-flash`, 0.922) |
