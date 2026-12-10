# scheduler

Runs a set of jobs that depend on each other, with priorities, a concurrency limit and
retries. `src/scheduler.js` must export `runJobs`.

## `runJobs(jobs, options?)` → `Promise<Report>`

### Jobs

`jobs` is an array of objects:

| field | type | default | meaning |
|---|---|---|---|
| `id` | non-empty string | required | unique job id |
| `deps` | string[] | `[]` | ids of jobs that must **succeed** before this one starts |
| `priority` | number | `0` | among jobs ready at the same moment, higher starts first |
| `run` | `(ctx) => any \| Promise<any>` | required | the work; its return (or resolved) value is the job's result |

`run` is called with `ctx = { attempt, results }`: `attempt` is 1 for the first try, 2 for the
first retry, and so on; `results` is an object holding the result of each of the job's
dependencies, keyed by id (and nothing else).

### Options

| option | type | default | meaning |
|---|---|---|---|
| `concurrency` | integer ≥ 1 | `1` | jobs running at the same time, at most |
| `retries` | integer ≥ 0 | `0` | extra attempts after a failure |
| `backoffMs` | number ≥ 0 | `0` | base retry delay |
| `sleep` | `(ms) => Promise` | a `setTimeout` promise | how retry delays are waited for |

An invalid option rejects with a `RangeError` (a `TypeError` for a `sleep` that is not a
function), before any job runs.

### Validation (before any job runs)

`runJobs` rejects, without calling any `run`, with an `Error` whose message is exactly:

- `duplicate job id: <id>` when two jobs share an id (the second occurrence's id);
- `unknown dependency: <id> -> <dep>` when a job depends on an id that is not in `jobs` (the
  first such pair, in job order and then `deps` order);
- `dependency cycle: <a> -> <b> -> ... -> <a>` when the dependencies contain a cycle. Search
  the jobs in input order, following `deps` in order, depth-first; report the first cycle
  found, starting and ending at the job where it closes. For example, jobs `a` (deps `[b]`)
  and `b` (deps `[a]`) give `dependency cycle: a -> b -> a`.

A job that is not an object with a non-empty string `id` and a function `run` rejects with a
`TypeError`.

### Scheduling

- A job is **ready** when every dependency has succeeded. Jobs without dependencies are ready
  at the start.
- Whenever fewer than `concurrency` jobs are running, the ready job with the **highest
  priority** starts; ties go to the job that comes **first in `jobs`**. Jobs are started in
  that order until the limit is reached or nothing is ready.
- A job that throws (or returns a rejected promise) is retried, up to `retries` times. Before
  retry `k` (k = 1, 2, …) the scheduler awaits `sleep(backoffMs * 2 ** (k - 1))`. A retrying
  job keeps its slot: it counts towards `concurrency` while it waits and runs again.
- A job that has failed every attempt **fails**. Every job that depends on it, directly or
  through other jobs, is **skipped** and never runs.
- A job failure never rejects `runJobs`.

### Report

`runJobs` resolves with:

```js
{
  results: { [id]: value },   // succeeded jobs only
  failed: { [id]: message },  // the error message of the last attempt
  skipped: [id, ...],         // in jobs order
  order: [id, ...],           // ids in the order their first attempt started
}
```
