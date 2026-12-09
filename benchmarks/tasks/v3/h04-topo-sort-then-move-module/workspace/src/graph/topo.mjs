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
  throw new Error("not implemented");
}
