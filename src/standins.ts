/**
 * Stand-in nodes: what a query result names without describing (an edge's end that is not in it). They are told
 * apart by object, not by a field, so nothing shows in the data an app reads. Plain TypeScript, no NSH imports.
 */
const standIns = new WeakSet<object>();

/** Marks `node` as a stand-in and returns it. */
export function markStandIn<T extends object>(node: T): T {
  standIns.add(node);
  return node;
}

export function isStandIn(node: object): boolean {
  return standIns.has(node);
}
