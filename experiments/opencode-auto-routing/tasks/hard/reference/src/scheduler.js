/** Dependency-aware job scheduler with priorities, a concurrency limit and retries (see README.md). */
export async function runJobs(jobs, options = {}) {
  const { concurrency = 1, retries = 0, backoffMs = 0, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = options;
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new RangeError("concurrency must be an integer >= 1");
  if (!Number.isInteger(retries) || retries < 0) throw new RangeError("retries must be an integer >= 0");
  if (typeof backoffMs !== "number" || !(backoffMs >= 0)) throw new RangeError("backoffMs must be a number >= 0");
  if (typeof sleep !== "function") throw new TypeError("sleep must be a function");
  if (!Array.isArray(jobs)) throw new TypeError("jobs must be an array");

  for (const j of jobs) {
    if (j === null || typeof j !== "object" || typeof j.id !== "string" || j.id === "" || typeof j.run !== "function") {
      throw new TypeError("each job needs a non-empty string id and a run function");
    }
  }
  const byId = new Map();
  for (const j of jobs) {
    if (byId.has(j.id)) throw new Error(`duplicate job id: ${j.id}`);
    byId.set(j.id, j);
  }
  const depsOf = (j) => j.deps ?? [];
  for (const j of jobs) for (const d of depsOf(j)) if (!byId.has(d)) throw new Error(`unknown dependency: ${j.id} -> ${d}`);
  // Depth-first in input order; the first back edge closes the reported cycle.
  const state = new Map(); // id -> "visiting" | "done"
  const stack = [];
  const visit = (id) => {
    state.set(id, "visiting");
    stack.push(id);
    for (const d of depsOf(byId.get(id))) {
      if (state.get(d) === "visiting") throw new Error(`dependency cycle: ${[...stack.slice(stack.indexOf(d)), d].join(" -> ")}`);
      if (!state.has(d)) visit(d);
    }
    stack.pop();
    state.set(id, "done");
  };
  for (const j of jobs) if (!state.has(j.id)) visit(j.id);

  const index = new Map(jobs.map((j, i) => [j.id, i]));
  const results = {};
  const failed = {};
  const skipped = new Set();
  const order = [];
  const pending = new Set(jobs.map((j) => j.id));
  let running = 0;

  const isReady = (j) => depsOf(j).every((d) => Object.hasOwn(results, d));
  const skipDependentsOf = (id) => {
    for (const j of jobs) {
      if (pending.has(j.id) && depsOf(j).includes(id)) {
        pending.delete(j.id);
        skipped.add(j.id);
        skipDependentsOf(j.id);
      }
    }
  };

  return new Promise((resolve) => {
    const finishIfDone = () => {
      if (running === 0 && pending.size === 0) {
        resolve({ results, failed, skipped: jobs.map((j) => j.id).filter((id) => skipped.has(id)), order });
      }
    };
    const execute = async (j) => {
      const ctx = { results: Object.fromEntries(depsOf(j).map((d) => [d, results[d]])) };
      for (let attempt = 1; ; attempt++) {
        try {
          results[j.id] = await j.run({ ...ctx, attempt });
          return;
        } catch (err) {
          if (attempt > retries) {
            failed[j.id] = err instanceof Error ? err.message : String(err);
            skipDependentsOf(j.id);
            return;
          }
          await sleep(backoffMs * 2 ** (attempt - 1));
        }
      }
    };
    const pump = () => {
      while (running < concurrency) {
        let next = null;
        for (const id of pending) {
          const j = byId.get(id);
          if (!isReady(j)) continue;
          const better = next === null || (j.priority ?? 0) > (next.priority ?? 0) || ((j.priority ?? 0) === (next.priority ?? 0) && index.get(j.id) < index.get(next.id));
          if (better) next = j;
        }
        if (next === null) break;
        pending.delete(next.id);
        running++;
        order.push(next.id);
        execute(next).then(() => {
          running--;
          pump();
          finishIfDone();
        });
      }
      finishIfDone();
    };
    pump();
  });
}
