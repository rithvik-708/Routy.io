/**
 * Schedule jobs on unlimited parallel workers.
 *
 * jobs: [{ id: string, duration: number, after: string[] }]  ("after" lists the ids that must finish first)
 * Returns { starts: { [id]: number }, makespan: number }:
 *   - a job starts when the last of its dependencies finishes (0 when it has none);
 *   - makespan is the latest finish time (start + duration), 0 for no jobs.
 * Throws Error with exactly these messages:
 *   - "duplicate job: <id>"                      the same id twice
 *   - "invalid duration: <id>"                   duration not a finite number >= 0
 *   - "unknown dependency: <dep> (in <id>)"      "after" names an id that is not a job
 *   - "cycle: <a> -> <b> -> ... -> <a>"          the dependencies contain a cycle: report one cycle, following
 *                                                "after" edges, starting and ending at the lexicographically
 *                                                smallest id on that cycle
 * Checks run in that order over the whole input (all duplicates, then all durations, ...).
 */
export function schedule(jobs) {
  const byId = new Map();
  for (const j of jobs) {
    if (byId.has(j.id)) throw new Error(`duplicate job: ${j.id}`);
    byId.set(j.id, j);
  }
  for (const j of jobs) {
    if (typeof j.duration !== "number" || !Number.isFinite(j.duration) || j.duration < 0) throw new Error(`invalid duration: ${j.id}`);
  }
  for (const j of jobs) for (const d of j.after) if (!byId.has(d)) throw new Error(`unknown dependency: ${d} (in ${j.id})`);

  const reaches = (from, to) => {
    const seen = new Set();
    const stack = [from];
    while (stack.length) {
      const x = stack.pop();
      if (x === to) return true;
      if (seen.has(x)) continue;
      seen.add(x);
      stack.push(...byId.get(x).after);
    }
    return false;
  };
  const onCycle = [...byId.keys()].filter((id) => byId.get(id).after.some((d) => reaches(d, id))).sort();
  if (onCycle.length) {
    const start = onCycle[0];
    const path = [start];
    let cur = start;
    for (;;) {
      const next = [...byId.get(cur).after].sort().find((d) => d === start || (!path.includes(d) && reaches(d, start)));
      path.push(next);
      if (next === start) break;
      cur = next;
    }
    throw new Error(`cycle: ${path.join(" -> ")}`);
  }

  const starts = {};
  const startOf = (id) => {
    if (id in starts) return starts[id];
    const j = byId.get(id);
    const s = j.after.reduce((m, d) => Math.max(m, startOf(d) + byId.get(d).duration), 0);
    starts[id] = s;
    return s;
  };
  for (const j of jobs) startOf(j.id);
  const ordered = Object.fromEntries(jobs.map((j) => [j.id, starts[j.id]]));
  const makespan = jobs.reduce((m, j) => Math.max(m, ordered[j.id] + j.duration), 0);
  return { starts: ordered, makespan };
}
