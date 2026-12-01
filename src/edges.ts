/**
 * The drawn edges, as columns: typed arrays for what every frame reads (ends, curve, loop number), and the data's
 * edges by index instead of an object per drawn edge. On a big graph an object per edge, with an entry in a map by
 * id, cost about 390 bytes an edge in QuickJS; these columns cost about 24.
 */
import type { ResolvedEdge } from "./types";

/** What an edge to or from a collapsed group's super node stands for. */
export interface GroupEdge<E> {
  /** The data's edges it stands for (one or more). */
  members: ResolvedEdge<E>[];
  /** For a bundle of several, the edge drawn in their place: caption `×N`, thicker. Null for one. */
  made: ResolvedEdge<E> | null;
}

export class DrawnEdges<E = unknown> {
  /** Drawn edge i joins drawn nodes `source[i]` and `target[i]` (the same node for a loop). */
  readonly source: Uint32Array;
  readonly target: Uint32Array;
  /** Sideways offset of the curve, for parallel edges. */
  readonly bend: Float64Array;
  /** Which of the edges between its two nodes (or of a node's loops) this is, from 0. */
  readonly loopIndex: Uint32Array;
  /** The data's edge it draws (`modelEdges[modelEdge[i]]`); for a bundle, the first it stands for. */
  private readonly modelEdge: Uint32Array;
  private ids: Map<string, number> | null = null;

  constructor(
    readonly length: number,
    columns: { source: Uint32Array; target: Uint32Array; bend: Float64Array; loopIndex: Uint32Array; modelEdge: Uint32Array },
    private readonly modelEdges: readonly ResolvedEdge<E>[],
    /** By drawn edge index, for the edges to or from a collapsed group's super node only. */
    private readonly groupEdges: ReadonlyMap<number, GroupEdge<E>>,
  ) {
    this.source = columns.source;
    this.target = columns.target;
    this.bend = columns.bend;
    this.loopIndex = columns.loopIndex;
    this.modelEdge = columns.modelEdge;
  }

  /** The edge drawn as edge i: the data's own, or for a bundle of several, the one made up for it. */
  edge(i: number): ResolvedEdge<E> {
    const g = this.groupEdges.size > 0 ? this.groupEdges.get(i) : undefined;
    return g?.made ?? this.modelEdges[this.modelEdge[i]];
  }

  id(i: number): string {
    return this.edge(i).id;
  }

  /** Whether edge i is a loop. */
  self(i: number): boolean {
    return this.source[i] === this.target[i];
  }

  /**
   * For an edge to or from a collapsed group's super node, the data's edges it stands for (several when they are
   * bundled into one per direction). Null for other edges.
   */
  bundle(i: number): ResolvedEdge<E>[] | null {
    return this.groupEdges.size > 0 ? (this.groupEdges.get(i)?.members ?? null) : null;
  }

  /** Whether edge i stands for several of the data's edges. */
  isBundle(i: number): boolean {
    return this.groupEdges.size > 0 && (this.groupEdges.get(i)?.made ?? null) !== null;
  }

  /** The drawn edges that stand for several, with their indices. */
  bundles(): number[] {
    const out: number[] = [];
    for (const [i, g] of this.groupEdges) if (g.made) out.push(i);
    return out.sort((a, b) => a - b);
  }

  /**
   * The index of the drawn edge or bundle with this id, or -1. The map from ids is made on the first call: most
   * graphs are never asked (selecting an edge asks), and on a big one it costs as much as the columns.
   */
  indexOf(id: string): number {
    if (!this.ids) {
      const ids = new Map<string, number>();
      for (let i = 0; i < this.length; i++) ids.set(this.id(i), i);
      this.ids = ids;
    }
    return this.ids.get(id) ?? -1;
  }
}

export function emptyEdges<E>(): DrawnEdges<E> {
  const none = new Uint32Array(0);
  return new DrawnEdges<E>(0, { source: none, target: none, bend: new Float64Array(0), loopIndex: none, modelEdge: none }, [], new Map());
}
