/**
 * Minimal line diff.
 *
 * diffLines(a, b): a and b are strings split on "\n" ("" is zero lines). Returns an array of
 * { op: "equal" | "delete" | "insert", line } that turns a into b with as few deletes + inserts as
 * possible (equal lines form a longest common subsequence).
 * Tie-break, so the result is unique: build the LCS length table from the ends of both inputs; walk from
 * the start; when the current lines are equal emit "equal"; otherwise emit "delete" (skip a line of a)
 * unless skipping a line of b keeps a strictly longer common subsequence, in which case emit "insert".
 */
export function diffLines(a, b) {
  throw new Error("not implemented");
}
