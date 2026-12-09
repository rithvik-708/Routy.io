/**
 * Stable topological sort.
 *
 * topoSort(nodes, edges): nodes is an array of distinct ids; edges is an array of [from, to] pairs
 * meaning "from" must come before "to".
 *   - Any edge endpoint that is not in nodes: throw Error("unknown node: <id>") for the first such
 *     endpoint in edge order (from before to).
 *   - Return every node once, respecting all edges. Whenever several nodes are ready, take the one that
 *     comes first in `nodes`.
 *   - If no order exists, throw Error("cycle among: <ids>") listing every node that could not be placed,
 *     in their `nodes` order, separated by ", ".
 */
export function topoSort(nodes, edges) {
  const index = new Map(nodes.map((n, i) => [n, i]));
  for (const [from, to] of edges) {
    if (!index.has(from)) throw new Error(`unknown node: ${from}`);
    if (!index.has(to)) throw new Error(`unknown node: ${to}`);
  }
  const indegree = new Map(nodes.map((n) => [n, 0]));
  const out = new Map(nodes.map((n) => [n, []]));
  for (const [from, to] of edges) {
    out.get(from).push(to);
    indegree.set(to, indegree.get(to) + 1);
  }
  const placed = [];
  const done = new Set();
  for (;;) {
    const next = nodes.find((n) => !done.has(n) && indegree.get(n) === 0);
    if (next === undefined) break;
    done.add(next);
    placed.push(next);
    for (const to of out.get(next)) indegree.set(to, indegree.get(to) - 1);
  }
  if (placed.length < nodes.length) throw new Error(`cycle among: ${nodes.filter((n) => !done.has(n)).join(", ")}`);
  return placed;
}
