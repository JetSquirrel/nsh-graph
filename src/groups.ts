/**
 * Internal helpers for community (group) collapsing, super-node synthesis, edge bundling, and atomic
 * draw-graph projection. Pure TypeScript, no NSH imports.
 */
import { strokeWidth, type Pt } from "./geometry";
import { DrawnEdges, type GroupEdge, type ModelEdges } from "./edges";
import type { EngineNode } from "./engine";
import type { GraphNode, ResolvedEdge } from "./types";

/**
 * Joins ids into keys (node pairs, bundles) and starts the ids of super nodes and edge bundles, so they never
 * meet the data's own: a private-use character, which no real id has. Not NUL: the release build's minifier
 * writes a NUL in a string (escaped or built with `String.fromCharCode(0)`) as a raw NUL byte, and the web
 * packager refuses a bundle with one.
 */
export const SEP = String.fromCharCode(0xe000);
export const SUPER_PREFIX = SEP + "group:";
export const BUNDLE_PREFIX = SEP + "bundle:";

const PARALLEL_SPACING = 22;

/**
 * One number per unordered pair of node indices below `n`, to count parallel edges by: a number rather than the
 * two ids joined, which made a string per edge. Exact while n² stays under 2^53 (n up to 94 million).
 */
export function pairKey(a: number, b: number, n: number): number {
  return a < b ? a * n + b : b * n + a;
}

/** The synthetic drawn id of a collapsed group's super node. */
export function superId(group: string): string {
  return SUPER_PREFIX + group;
}

/** The synthetic drawn id of a bundled edge between two drawn node ids. */
export function bundleId(fromId: string, toId: string): string {
  return `${BUNDLE_PREFIX}${fromId}${SEP}${toId}`;
}

/** A node of the data model as staged for projection (never mutates live `EngineNode` until commit). */
export interface StagedModelNode<N> {
  ref: EngineNode<N>;
  /** Its position among the data's nodes (`modelNodes`). */
  index: number;
  id: string;
  node: GraphNode<N>;
  group: string | null;
  category: string;
  x: number;
  y: number;
}

/** A drawn node (data node or super node) staged before atomic commit. */
export interface StagedDrawnNode<N> {
  ref: EngineNode<N>;
  id: string;
  index: number;
  node: GraphNode<N>;
  group: string | null;
  category: string;
  superOf: string | null;
  members: number;
  degree: number;
  x: number;
  y: number;
  r: number;
}

/**
 * Each node's incident edges as compressed rows: node i's are `inc[incStart[i] .. incStart[i + 1])`, in edge
 * order, a loop once (so the row's length is the node's degree). Two typed arrays instead of an array per node
 * (and a map entry per node when keyed by id), which cost hundreds of bytes a node in QuickJS.
 */
export interface Incidence {
  incStart: Uint32Array;
  inc: Uint32Array;
}

/**
 * The drawn graph's adjacency: its `Incidence`, and as compressed rows too, node i's distinct neighbors (itself
 * left out) `nbr[nbrStart[i] .. nbrStart[i + 1])`, in the order their first edge comes.
 */
export interface Adjacency extends Incidence {
  nbrStart: Uint32Array;
  nbr: Uint32Array;
}

export const EMPTY_ADJACENCY: Adjacency = {
  nbrStart: new Uint32Array(1),
  nbr: new Uint32Array(0),
  incStart: new Uint32Array(1),
  inc: new Uint32Array(0),
};

/**
 * Builds the `Incidence` of `n` nodes and the edges `ends` gives (edge k joins `ends[2k]` and `ends[2k + 1]`),
 * yielding every `chunkMask + 1` items of work.
 */
export function* incidenceSteps(n: number, ends: Uint32Array, chunkMask: number): Generator<void, Incidence, void> {
  let work = 0;
  const m = ends.length >> 1;
  const incStart = new Uint32Array(n + 1);
  for (let k = 0; k < m; k++) {
    if ((++work & chunkMask) === 0) yield;
    const s = ends[2 * k];
    const t = ends[2 * k + 1];
    incStart[s + 1]++;
    if (s !== t) incStart[t + 1]++;
  }
  for (let i = 0; i < n; i++) incStart[i + 1] += incStart[i];
  const inc = new Uint32Array(incStart[n]);
  const fill = incStart.slice(0, n);
  for (let k = 0; k < m; k++) {
    if ((++work & chunkMask) === 0) yield;
    const s = ends[2 * k];
    const t = ends[2 * k + 1];
    inc[fill[s]++] = k;
    if (s !== t) inc[fill[t]++] = k;
  }
  return { incStart, inc };
}

/** Builds the `Adjacency` of `n` nodes and the edges `ends` gives, as `incidenceSteps` does. */
export function* adjacencySteps(n: number, ends: Uint32Array, chunkMask: number): Generator<void, Adjacency, void> {
  const { incStart, inc } = yield* incidenceSteps(n, ends, chunkMask);
  let work = 0;
  // `seen[j] === i`: j is listed for i already (parallel edges give one neighbor).
  const seen = new Int32Array(n).fill(-1);
  const nbrStart = new Uint32Array(n + 1);
  let nbr = new Uint32Array(inc.length);
  let o = 0;
  for (let i = 0; i < n; i++) {
    if ((++work & chunkMask) === 0) yield;
    nbrStart[i] = o;
    for (let p = incStart[i], end = incStart[i + 1]; p < end; p++) {
      const k = inc[p];
      const j = ends[2 * k] === i ? ends[2 * k + 1] : ends[2 * k];
      if (j === i || seen[j] === i) continue;
      seen[j] = i;
      nbr[o++] = j;
    }
  }
  nbrStart[n] = o;
  if (o < nbr.length) nbr = nbr.slice(0, o);
  return { nbrStart, nbr, incStart, inc };
}

/** Output of staging a draw-graph projection before committing it atomically onto `GraphEngine`. */
export interface StagedProjection<N, E> {
  drawn: StagedDrawnNode<N>[];
  byId: Map<string, EngineNode<N>>;
  edges: DrawnEdges<E>;
  customEdges: number[];
  bundleCount: number;
  added: number;
  /** Drawn nodes that were not drawn before but have a place: hidden ones shown again. */
  returned: number;
  removed: number;
  supers: Map<string, EngineNode<N>>;
  anchors: Map<string, Pt>;
  /** Edge k joins drawn nodes `ends[2k]` and `ends[2k + 1]`: what `ForceSimulation.setGraph` takes. */
  ends: Uint32Array;
  packedEdges: Uint8Array | null;
  adjacency: Adjacency;
}

export interface ProjectInput<N, E> {
  model: Map<string, StagedModelNode<N>>;
  modelNodes: StagedModelNode<N>[];
  modelEdges: ModelEdges<E>;
  collapsed: ReadonlySet<string>;
  existingSupers: ReadonlyMap<string, EngineNode<N>>;
  existingAnchors: ReadonlyMap<string, Pt>;
  groupLabels: ReadonlyMap<string, string>;
  previousById: ReadonlyMap<string, EngineNode<N>>;
  createNode: (id: string, node: GraphNode<N>) => EngineNode<N>;
  chunkMask: number;
  packForPainter: boolean;
}

/** The groups present in `nodes`. */
export function groupIdsOf<T extends { group: string | null }>(nodes: readonly T[]): Set<string> {
  const ids = new Set<string>();
  for (const n of nodes) if (n.group !== null) ids.add(n.group);
  return ids;
}

/** Groups `nodes` by their non-null `group` id in a single O(N) pass, preserving encounter order. */
export function collectGroupMembers<T extends { group: string | null }>(nodes: readonly T[]): Map<string, T[]> {
  const members = new Map<string, T[]>();
  for (const n of nodes) {
    if (n.group === null) continue;
    const list = members.get(n.group);
    if (list) list.push(n);
    else members.set(n.group, [n]);
  }
  return members;
}

/** The center of the nodes that have a finite position (NaN when none has). */
export function centroid(nodes: readonly { x: number; y: number }[]): Pt {
  let x = 0;
  let y = 0;
  let n = 0;
  for (const m of nodes) {
    if (!Number.isFinite(m.x) || !Number.isFinite(m.y)) continue;
    x += m.x;
    y += m.y;
    n++;
  }
  return n > 0 ? { x: x / n, y: y / n } : { x: NaN, y: NaN };
}

/** The category most of the nodes have (the first such in data order on a tie), or "". */
export function majorityCategory(nodes: readonly { category: string }[]): string {
  const counts = new Map<string, number>();
  let best = "";
  let bestCount = 0;
  for (const n of nodes) {
    if (n.category === "") continue;
    const c = (counts.get(n.category) ?? 0) + 1;
    counts.set(n.category, c);
    if (c > bestCount) {
      best = n.category;
      bestCount = c;
    }
  }
  return best;
}

/**
 * Shifts expanded group members by the super node's travel since collapse.
 * Pure helper operating on the member `EngineNode`s when `setGroupsCollapsed(..., false)` runs.
 */
export function applyExpandTravel<N>(members: readonly EngineNode<N>[], superNode: Pt | undefined, anchor: Pt | undefined) {
  if (!superNode || !anchor) return;
  const dx = superNode.x - anchor.x;
  const dy = superNode.y - anchor.y;
  if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
  for (const n of members) {
    n.x += dx;
    n.y += dy;
    n.vx = 0;
    n.vy = 0;
    if (n.fx !== null) n.fx += dx;
    if (n.fy !== null) n.fy += dy;
  }
}

/**
 * Projects the data model and collapsed groups into staged drawn nodes, super nodes, bundled/parallel
 * edges, and painter edge buffers. Yields periodically for chunked async loading and NEVER mutates any
 * live `EngineNode` or engine field.
 */
export function* projectDrawnGraphSteps<N, E>(input: ProjectInput<N, E>): Generator<void, StagedProjection<N, E>, void> {
  const {
    model,
    modelNodes,
    modelEdges,
    collapsed,
    existingSupers,
    existingAnchors,
    groupLabels,
    previousById,
    createNode,
    chunkMask,
    packForPainter,
  } = input;

  let work = 0;
  const drawn: StagedDrawnNode<N>[] = [];
  const byId = new Map<string, EngineNode<N>>();
  const drawnIndexByModelId = new Map<string, number>();
  const supers = new Map<string, EngineNode<N>>();
  const anchors = new Map<string, Pt>();
  const superIndexByGroup = new Map<string, number>();

  const hidden = new Map<string, StagedModelNode<N>[]>();
  for (const m of modelNodes) {
    if ((++work & chunkMask) === 0) yield;
    // A hidden node is not drawn, nor counted in a collapsed group's super node.
    if (m.node.hidden === true) continue;
    if (m.group !== null && collapsed.has(m.group)) {
      const list = hidden.get(m.group);
      if (list) list.push(m);
      else hidden.set(m.group, [m]);
    } else {
      const idx = drawn.length;
      drawn.push({
        ref: m.ref,
        id: m.id,
        index: idx,
        node: m.node,
        group: m.group,
        category: m.category,
        superOf: null,
        members: 0,
        degree: 0,
        x: m.x,
        y: m.y,
        r: 0,
      });
      byId.set(m.id, m.ref);
      drawnIndexByModelId.set(m.id, idx);
    }
  }

  for (const [g, members] of hidden) {
    const sid = superId(g);
    let s = existingSupers.get(g);
    let sx: number;
    let sy: number;
    if (s) {
      sx = s.x;
      sy = s.y;
      const existingAnchor = existingAnchors.get(g);
      if (existingAnchor) anchors.set(g, existingAnchor);
    } else {
      const c = centroid(members);
      s = createNode(sid, { id: sid });
      s.x = c.x;
      s.y = c.y;
      sx = c.x;
      sy = c.y;
      anchors.set(g, c);
    }
    supers.set(g, s);
    const cat = majorityCategory(members);
    const superNode: GraphNode<N> = {
      id: sid,
      caption: groupLabels.get(g) ?? g,
      category: cat || undefined,
      group: g,
    };
    const idx = drawn.length;
    drawn.push({
      ref: s,
      id: sid,
      index: idx,
      node: superNode,
      group: null,
      category: cat,
      superOf: g,
      members: members.length,
      degree: 0,
      x: sx,
      y: sy,
      r: 0,
    });
    byId.set(sid, s);
    superIndexByGroup.set(g, idx);
  }

  // New to the drawing: placed for the first time (`added`), or coming back where it was (`returned`).
  let added = 0;
  let returned = 0;
  for (const d of drawn) {
    if (previousById.has(d.id)) continue;
    if (Number.isNaN(d.x) || Number.isNaN(d.y)) added++;
    else returned++;
  }
  let removed = 0;
  for (const id of previousById.keys()) if (!byId.has(id)) removed++;
  yield;

  /** Where a node of the data is drawn; -1 for a hidden one. */
  const slotIndex = (id: string): number => {
    const m = model.get(id)!;
    if (m.node.hidden === true) return -1;
    if (m.group !== null && collapsed.has(m.group)) return superIndexByGroup.get(m.group)!;
    return drawnIndexByModelId.get(id)!;
  };

  // The drawn edges, as columns (at most one per data edge; trimmed below).
  const cap = modelEdges.length;
  const source = new Uint32Array(cap);
  const target = new Uint32Array(cap);
  const modelEdge = new Uint32Array(cap);
  // Edges to or from a super node merge into one per direction: by drawn index, and by their ends.
  const groupEdges = new Map<number, GroupEdge<E>>();
  const merged = new Map<string, number>();
  let m = 0;
  for (let k = 0; k < modelEdges.length; k++) {
    if ((++work & chunkMask) === 0) yield;
    const edge = modelEdges.get(k);
    const si = slotIndex(edge.from);
    const ti = slotIndex(edge.to);
    if (si < 0 || ti < 0) continue; // to or from a hidden node
    const touchesGroup = drawn[si].superOf !== null || drawn[ti].superOf !== null;
    if (touchesGroup && si === ti) continue; // inside a collapsed group
    if (touchesGroup) {
      const key = `${si},${ti}`;
      const into = merged.get(key);
      if (into !== undefined) {
        groupEdges.get(into)!.members.push(modelEdges.resolved(k));
        continue;
      }
      merged.set(key, m);
      groupEdges.set(m, { members: [modelEdges.resolved(k)], made: null });
    }
    source[m] = si;
    target[m] = ti;
    modelEdge[m] = k;
    m++;
  }

  let bundleCount = 0;
  for (const [i, g] of groupEdges) {
    const count = g.members.length;
    if (count < 2) continue; // one edge: drawn as it is, only its end moved
    const from = drawn[source[i]].id;
    const to = drawn[target[i]].id;
    const id = bundleId(from, to);
    g.made = { id, from, to, caption: `×${count}`, width: Math.min(6, 1.5 + Math.sqrt(count - 1)) };
    bundleCount++;
  }

  // Number parallel edges and loops, and count degrees as drawn (neighbors and incident edges: `adjacencySteps`).
  const loopIndex = new Uint32Array(m);
  const bend = new Float64Array(m);
  const pairCount = new Map<number, number>();
  const pairs = new Float64Array(m);
  const ends = new Uint32Array(m * 2);
  for (let i = 0; i < m; i++) {
    if ((++work & chunkMask) === 0) yield;
    const si = source[i];
    const ti = target[i];
    const pair = pairKey(si, ti, drawn.length);
    const nth = pairCount.get(pair) ?? 0;
    pairCount.set(pair, nth + 1);
    loopIndex[i] = nth;
    pairs[i] = pair;
    ends[2 * i] = si;
    ends[2 * i + 1] = ti;
    drawn[si].degree++;
    if (si !== ti) drawn[ti].degree++;
  }
  const adjacency = yield* adjacencySteps(drawn.length, ends, chunkMask);
  const edges = new DrawnEdges<E>(
    m,
    { source: source.slice(0, m), target: target.slice(0, m), bend, loopIndex, modelEdge: modelEdge.slice(0, m) },
    modelEdges,
    groupEdges,
  );

  const customEdges: number[] = [];
  for (let i = 0; i < m; i++) {
    if ((++work & chunkMask) === 0) yield;
    const e = edges.look(i);
    if (e.color || strokeWidth(e.width) !== 1.5) customEdges.push(i);
    if (source[i] === target[i]) continue;
    const count = pairCount.get(pairs[i])!;
    if (count < 2) continue;
    // Spread parallel edges symmetrically; flip for edges drawn the other way round.
    const offset = (loopIndex[i] - (count - 1) / 2) * PARALLEL_SPACING;
    bend[i] = drawn[source[i]].id < drawn[target[i]].id ? offset : -offset;
  }
  yield;

  let packedEdges: Uint8Array | null = null;
  if (packForPainter) {
    yield;
    const packed = new Float64Array(m * 5);
    for (let i = 0, o = 0; i < m; i++, o += 5) {
      if ((++work & chunkMask) === 0) yield;
      packed[o] = source[i];
      packed[o + 1] = target[i];
      packed[o + 2] = bend[i];
      packed[o + 3] = source[i] === target[i] ? 1 : 0;
      packed[o + 4] = loopIndex[i];
    }
    packedEdges = new Uint8Array(packed.buffer);
  }

  return {
    drawn,
    byId,
    edges,
    customEdges,
    bundleCount,
    added,
    returned,
    removed,
    supers,
    anchors,
    ends,
    packedEdges,
    adjacency,
  };
}
