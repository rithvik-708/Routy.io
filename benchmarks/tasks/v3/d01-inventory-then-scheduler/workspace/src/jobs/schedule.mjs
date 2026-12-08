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
  throw new Error("not implemented");
}
