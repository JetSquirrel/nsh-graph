/**
 * The drawn edges, as columns: typed arrays for what every frame reads (ends, curve, loop number), and the data's
 * edges by index instead of an object per drawn edge. On a big graph an object per edge, with an entry in a map by
 * id, cost about 390 bytes an edge in QuickJS; these columns cost about 24.
 */
import type { GraphEdge, ResolvedEdge } from "./types";

/**
 * The data's edges with both ends present, as given, and each one's unique id. An edge without an id of its own
 * gets `from->to#n` (n numbers the edges between the same two nodes); a repeated id gets `~` and a number. Those
 * ids are made when asked for, and so is the copy of the edge that carries one (`resolved`): a copy and an id
 * string per edge cost about 230 bytes an edge in QuickJS, and most are never asked for.
 */
export class ModelEdges<E = unknown> {
  private copies = new Map<number, ResolvedEdge<E>>();

  constructor(
    /** The data's edges, as given. */
    private readonly data: readonly GraphEdge<E>[],
    /** For an edge without an id: its n in `from->to#n`. */
    private readonly nth: Uint32Array,
    /** The ids that are neither the edge's own nor `from->to#n`: repeated ones, renamed. */
    private readonly renamed: ReadonlyMap<number, string>,
  ) {}

  get length(): number {
    return this.data.length;
  }

  /** Edge k as the data gave it: its ends and look (`id` may be missing or repeated; `id(k)` is its id). */
  get(k: number): GraphEdge<E> {
    return this.data[k];
  }

  id(k: number): string {
    if (this.renamed.size > 0) {
      const r = this.renamed.get(k);
      if (r !== undefined) return r;
    }
    const e = this.data[k];
    return e.id ?? madeEdgeId(e.from, e.to, this.nth[k]);
  }

  /** Edge k with its id: the data's own object when that is its id, else a copy (the same one each time). */
  resolved(k: number): ResolvedEdge<E> {
    const e = this.data[k];
    if (e.id !== undefined && (this.renamed.size === 0 || !this.renamed.has(k))) return e as ResolvedEdge<E>;
    let copy = this.copies.get(k);
    if (!copy) {
      copy = { ...e, id: this.id(k) };
      this.copies.set(k, copy);
    }
    return copy;
  }
}

/** The id an edge without one gets: `from->to#n`, n numbering the edges between the same two nodes. */
export function madeEdgeId(from: string, to: string, nth: number): string {
  return `${from}->${to}#${nth}`;
}

export function emptyModelEdges<E>(): ModelEdges<E> {
  return new ModelEdges<E>([], new Uint32Array(0), new Map());
}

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
  /** The data's edge it draws (`modelEdges.get(modelEdge[i])`); for a bundle, the first it stands for. */
  private readonly modelEdge: Uint32Array;
  private ids: Map<string, number> | null = null;

  constructor(
    readonly length: number,
    columns: { source: Uint32Array; target: Uint32Array; bend: Float64Array; loopIndex: Uint32Array; modelEdge: Uint32Array },
    private readonly modelEdges: ModelEdges<E>,
    /** By drawn edge index, for the edges to or from a collapsed group's super node only. */
    private readonly groupEdges: ReadonlyMap<number, GroupEdge<E>>,
  ) {
    this.source = columns.source;
    this.target = columns.target;
    this.bend = columns.bend;
    this.loopIndex = columns.loopIndex;
    this.modelEdge = columns.modelEdge;
  }

  private made(i: number): ResolvedEdge<E> | null {
    return this.groupEdges.size > 0 ? (this.groupEdges.get(i)?.made ?? null) : null;
  }

  /** The edge drawn as edge i, with its id: the data's, or for a bundle of several, the one made up for it. */
  edge(i: number): ResolvedEdge<E> {
    return this.made(i) ?? this.modelEdges.resolved(this.modelEdge[i]);
  }

  /** How edge i looks (caption, color, width): as `edge`, without making a copy to carry an id. */
  look(i: number): GraphEdge<E> {
    return this.made(i) ?? this.modelEdges.get(this.modelEdge[i]);
  }

  id(i: number): string {
    return this.made(i)?.id ?? this.modelEdges.id(this.modelEdge[i]);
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
  return new DrawnEdges<E>(0, { source: none, target: none, bend: new Float64Array(0), loopIndex: none, modelEdge: none }, emptyModelEdges<E>(), new Map());
}
