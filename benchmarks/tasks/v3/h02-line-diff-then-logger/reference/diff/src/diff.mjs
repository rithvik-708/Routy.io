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
  const A = a === "" ? [] : a.split("\n");
  const B = b === "" ? [] : b.split("\n");
  const L = Array.from({ length: A.length + 1 }, () => new Array(B.length + 1).fill(0));
  for (let i = A.length - 1; i >= 0; i--)
    for (let j = B.length - 1; j >= 0; j--) L[i][j] = A[i] === B[j] ? L[i + 1][j + 1] + 1 : Math.max(L[i + 1][j], L[i][j + 1]);
  const out = [];
  let i = 0;
  let j = 0;
  while (i < A.length || j < B.length) {
    if (i < A.length && j < B.length && A[i] === B[j]) {
      out.push({ op: "equal", line: A[i] });
      i++;
      j++;
    } else if (j >= B.length || (i < A.length && L[i + 1][j] >= L[i][j + 1])) {
      out.push({ op: "delete", line: A[i] });
      i++;
    } else {
      out.push({ op: "insert", line: B[j] });
      j++;
    }
  }
  return out;
}
