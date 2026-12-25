/**
 * The graph view's state and behavior, apart from NSH: the nodes and edges with their positions, the
 * layouts, the viewport (pan and zoom), hit testing, hover, selection, dragging and pinning.
 * `GraphView` connects it to a canvas and input; it can also be driven and tested on its own.
 */
import { edgeDistance, edgeShape, strokeWidth, type EdgeShape, type Pt } from "./geometry";
import {
  EMPTY_ADJACENCY,
  SEP,
  applyExpandTravel,
  bundleId,
  centroid,
  collectGroupMembers,
  groupIdsOf,
  incidenceSteps,
  pairKey,
  projectDrawnGraphSteps,
  superId as groupSuperId,
  type Adjacency,
  type Incidence,
  type StagedDrawnNode,
  type StagedModelNode,
  type StagedProjection,
} from "./groups";
import { circularLayout, gridLayout, hierarchicalLayout, type LayoutNode, type Positions } from "./layouts";
import { nativeBackend, type NativeBackend, type NativeGraphPainter } from "./native";
import { OTHER, SlotAssigner, naturalCompare } from "./palette";
import { DrawnEdges, ModelEdges, emptyEdges, emptyModelEdges, madeEdgeId } from "./edges";
import { pivotLayout } from "./pivot";
import { DEFAULT_FORCE, ForceSimulation, lcg, phyllotaxis, type SimNode } from "./simulation";
import { isStandIn, markStandIn } from "./standins";
import type {
  ColorBy,
  ForceConfig,
  GraphBounds,
  GraphData,
  GraphDataInput,
  GraphEdge,
  GraphGroup,
  GraphNode,
  HierarchicalConfig,
  HitTarget,
  LabelMode,
  LayoutKind,
  NodePlacement,
  NodeSizing,
  ResolvedEdge,
  Selection,
  SelectionTarget,
} from "./types";

export interface EngineNode<N = unknown> extends SimNode {
  id: string;
  /** Its position among the drawn nodes (`nodes`). */
  index: number;
  /** Its position among the data's nodes (`modelNodes`); -1 for a super node. */
  modelIndex: number;
  node: GraphNode<N>;
  degree: number;
  category: string;
  /** Whether `pinned` came from the data (so a later `pinned: false` releases it). */
  pinnedByData: boolean;
  /** For a collapsed group's super node, the group's id; null for the data's own nodes. */
  superOf: string | null;
  /** How many nodes a super node stands for (0 for the data's own nodes). */
  members: number;
}

/**
 * A drawn edge as one object, as `engine.edges` gives them (made on demand: the engine keeps its edges as columns,
 * `engine.drawnEdges`).
 */
export interface EngineEdge<E = unknown> {
  /** Position of this edge in `engine.edges`. */
  index: number;
  id: string;
  edge: ResolvedEdge<E>;
  source: number;
  target: number;
  /** Sideways offset of the curve, for parallel edges. */
  bend: number;
  self: boolean;
  loopIndex: number;
  /**
   * For an edge to or from a collapsed group's super node, the data's edges it stands for: several are
   * bundled into one per direction (`edge` is then made up: caption `×N`, thicker). Null for other edges.
   */
  bundle: ResolvedEdge<E>[] | null;
}

/** The nodes' fills, as `GraphEngine.nodeColors` gives them. */
export interface NodeColors {
  /** Node i's fill. */
  fills: string[];
  /** The distinct fills, sorted. */
  distinct: string[];
  /** Node i's fill's index in `distinct`. */
  rank: Uint32Array;
}

export interface EngineOptions {
  layout: LayoutKind;
  force: Partial<ForceConfig>;
  hierarchical: Partial<HierarchicalConfig>;
  nodeSizing: NodeSizing;
  colorBy: ColorBy;
  labelMode: LabelMode;
  arrows: boolean;
  edgeLabels: boolean;
  groupHulls: boolean;
  /** A dragged node stays pinned where it is dropped. */
  stickyDrag: boolean;
  minZoom: number;
  maxZoom: number;
  /** Settle layouts and viewport moves without animating them. */
  reduceMotion: boolean;
  /** Padding around the graph when fitting, in points. */
  fitPadding: number;
}

/** Constructor options for `GraphEngine`, optionally overriding the registered native backend. */
export type GraphEngineInit = Partial<EngineOptions> & {
  /** Overrides `nativeBackend()` for this engine instance (`null` forces pure TypeScript). */
  native?: NativeBackend | null;
};

export const DEFAULT_OPTIONS: EngineOptions = {
  layout: "force",
  force: {},
  hierarchical: {},
  nodeSizing: { kind: "degree", min: 14, max: 30 },
  colorBy: "category",
  labelMode: "auto",
  arrows: true,
  edgeLabels: false,
  groupHulls: false,
  stickyDrag: false,
  minZoom: 0.05,
  maxZoom: 6,
  reduceMotion: false,
  fitPadding: 40,
};

/** What the engine reports to its host. */
export type EngineEvent<N = unknown, E = unknown> =
  | { type: "selection"; selection: Selection<N, E> }
  | { type: "hover"; target: HitTarget<N, E> | null }
  | { type: "group"; group: GraphGroup<N>; collapsed: boolean };

interface Viewport {
  k: number;
  tx: number;
  ty: number;
}

interface PainterSyncState {
  edgesVersion: number;
  geometryVersion: number;
  nodes: readonly EngineNode<unknown>[] | null;
  radiiVersion: number;
  /** The smallest radius the painter's circles were given (see `paintPositions`). */
  minR: number;
}

interface StagedModel<N, E> {
  model: Map<string, StagedModelNode<N>>;
  modelNodes: StagedModelNode<N>[];
  modelEdges: ModelEdges<E>;
  modelIncidence: Incidence;
  collapsed: Set<string>;
}

/** How long the first load may tick before its first frame, in ms. */
const WARM_UP_MS = 60;
/** How long `setDataAsync` works before it lets the event loop have a turn, in ms. */
const LOAD_SLICE_MS = 40;
/** Loading checks whether to yield once every this + 1 items. */
const CHUNK_MASK = 2047;
/** From this many nodes, a first force layout starts from graph distances (pivot MDS) instead of next to neighbors. */
const PIVOT_MIN_NODES = 100;
/** How hot the force layout starts on positions from pivot MDS, which only need polishing. */
const PIVOT_ALPHA = 0.5;
/**
 * How fast that settle cools, unless the app set `alphaDecay`: about 150 ticks instead of 270. Measured on a
 * 13,000-node tree, a 60 × 60 grid and a 5,000-node scale-free graph: as even and as uncrowded as the default
 * rate (the grid more even), in 45% fewer ticks.
 */
const PIVOT_ALPHA_DECAY = 0.04;
const TWEEN_MS = 450;
/**
 * While the layout animates, each frame ticks for up to this long (at least once, at most `MAX_TICKS_PER_FRAME`
 * times), so a cheap tick does not make the layout wait on drawing. 8 ms, as VivaGraphJS budgets on desktops.
 */
const FRAME_LAYOUT_MS = 8;
/** At most this many ticks a frame, so a small graph is still seen settling rather than jumping into place. */
const MAX_TICKS_PER_FRAME = 4;
/**
 * When drawing a frame takes longer than the budget, the layout gets about as long as the drawing does, up to
 * this: on a big graph drawing dominates (34 ms of JS a frame at 13,000 nodes, before the host paints), and one
 * tick a frame would leave the layout waiting on it.
 */
const MAX_FRAME_LAYOUT_MS = 40;
/**
 * While the user pans, zooms or drags a node, a layout tick that costs more than this (ms) gives way to their
 * hand: panning and zooming hold the layout, and dragging a node rests it between ticks. Half a frame at 120 Hz,
 * so a tick and the drawing still fit in one.
 */
const INTERACTIVE_TICK_MS = 4;
const VIEW_TWEEN_MS = 300;

export class GraphEngine<N = unknown, E = unknown> {
  nodes: EngineNode<N>[] = [];
  /** The drawn edges and bundles, as columns. */
  drawnEdges: DrawnEdges<E> = emptyEdges<E>();
  private edgeObjects: { version: number; edges: EngineEdge<E>[] } | null = null;
  options: EngineOptions;
  readonly sim: ForceSimulation;

  /** The canvas size in points. */
  width = 0;
  height = 0;
  /** Viewport: screen = graph * k + (tx, ty). */
  k = 1;
  tx = 0;
  ty = 0;
  /** The viewport follows the layout until the user pans or zooms. */
  autoFit = true;

  /** The hovered target (pointer over it), or null. */
  hovered: { kind: "node"; index: number } | { kind: "edge"; index: number } | null = null;
  /**
   * The primary selection, by id: the edge/bundle selected, collapsed group id, or the node selected last.
   * With several nodes selected, `selectedNodes` holds them all.
   */
  selected: { kind: "node" | "edge" | "group" | "bundle"; id: string } | null = null;
  /** The selected nodes' ids, in the order they were selected: the primary one is last. Empty for an edge/group/bundle. */
  selectedNodes: ReadonlySet<string> = new Set();
  /** The selection box being dragged, in screen points, or null. */
  marquee: { x0: number; y0: number; x1: number; y1: number } | null = null;
  /** The node being dragged, or -1. */
  dragging = -1;

  /** Something changed that the next frame must draw. */
  dirty = true;
  /** Bumped whenever positions or radii change, to invalidate cached edge shapes and bounds. */
  geometryVersion = 0;

  onEvent: ((e: EngineEvent<N, E>) => void) | null = null;

  /** What is drawn, by id: the visible nodes of the data and the super nodes of collapsed groups. */
  private byId = new Map<string, EngineNode<N>>();
  /** The drawn nodes' neighbors and incident edges, for O(deg) focus computation. */
  private adj: Adjacency = EMPTY_ADJACENCY;
  /** Every node of the data by id, members of collapsed groups too (they keep their positions there). */
  private model = new Map<string, EngineNode<N>>();
  private modelNodes: EngineNode<N>[] = [];
  /** Every edge of the data with both ends present, its id resolved. */
  private modelEdges: ModelEdges<E> = emptyModelEdges<E>();
  /**
   * Each data node's incident edges (indices into `modelEdges`) by its `modelIndex`, for O(deg) `degree`,
   * `edgesOf` and `neighborsOf`.
   */
  private modelIncidence: Incidence = EMPTY_ADJACENCY;
  /** The collapsed groups, and their super nodes. */
  private collapsed = new Set<string>();
  private supers = new Map<string, EngineNode<N>>();
  /** Where a collapsed group's members were centered when it collapsed: expanding moves them by the super node's travel. */
  private anchors = new Map<string, Pt>();
  private groupLabels = new Map<string, string>();
  /** How many edge bundles are drawn (they are captioned even without `edgeLabels`). */
  bundleCount = 0;
  private slots = new SlotAssigner(8);
  private random = lcg(42);
  private loaded = false;
  /** The last load placed its nodes by pivot MDS. */
  private pivotPlaced = false;
  private tween: { from: Positions; to: Positions; start: number } | null = null;
  private viewTween: { from: Viewport; to: Viewport; start: number } | null = null;
  private shapes: EdgeShape[] = [];
  private shapeStamp: number[] = [];
  private dragWasPinned = false;
  /** The other selected nodes that move with the dragged one: index, offset, and whether it was pinned. */
  private dragGroup: { index: number; dx: number; dy: number; wasPinned: boolean }[] = [];
  /** Indices currently being dragged (primary + co-dragged). */
  private dragIndices = new Set<number>();
  /** Indices whose `fx`/`fy` were temporarily set only for the current drag (not genuinely pinned). */
  private tempPinned = new Set<number>();
  /** The selection a box drag started from (it adds to it), or null for a fresh one. */
  private marqueeBase: string[] | null = null;
  /** Layout ticks wait until then (ms, `performance.now`) while the user pans or zooms. */
  private layoutHold = 0;
  /** What drawing the last frame cost in JS, in ms: the view sets it, and the layout gets about as long (see `step`). */
  lastDrawMs = 0;
  /** When the last frame's `step` ran, and how long its layout took (ms): the rest of a frame is drawing. */
  private lastStepAt = -1;
  private lastLayoutMs = 0;
  /** What the last layout tick cost, in ms. */
  lastTickMs = 0;
  /** While a node is dragged and ticks are expensive: when the last tick ended, or -1 once a frame rested since. */
  private dragTickedAt = -1;
  /**
   * The degree from which a node is a hub (Infinity when the graph has none): at least three times the
   * typical (median) degree and a quarter of the busiest node's. Graphs whose nodes are alike, such as a
   * grid, have no hubs. The renderer captions hubs even when they are small on screen.
   */
  hubDegree = Infinity;
  /** The busiest drawn node's degree. */
  maxDegree = 0;
  /** The drawn hubs' indices, busiest first: what the renderer captions when the graph is seen whole. */
  hubIndices: number[] = [];
  /** When the last reduced-motion progress was shown (ms). */
  private lastQuietDraw = -Infinity;

  /** Optional Rust painter constructor captured at creation time; instantiated lazily on first access. */
  private painterCtor: (new () => NativeGraphPainter) | null;
  private _painter: NativeGraphPainter | null = null;
  private readonly painterStates = new WeakMap<NativeGraphPainter, PainterSyncState>();
  /** The edges with a color or width of their own, which are drawn one by one (the rest are batched). */
  customEdges: number[] = [];
  /** `widestEdge`'s answer for the edges drawn now. */
  private widest: { edges: DrawnEdges<E>; width: number } | null = null;

  /** Bumped when the data changes (nodes' own colors); slot changes have the slots' version. */
  private colorStamp = 0;
  private colorCache: { palette: string[]; other: string; stamp: number; slots: number; colors: NodeColors } | null = null;
  /** Cached bounding box of drawn nodes, keyed by `geometryVersion`. */
  private boundsCache: { version: number; bounds: GraphBounds | null } | null = null;
  private paintBuffer = new Float64Array(0);
  /** The load `setDataAsync` has under way, the data waiting for its turn, and the loop running them. */
  private loadSteps_: Generator<void, void, void> | null = null;
  private pendingData: GraphDataInput<N, E> | null = null;
  private pendingSliceMs = LOAD_SLICE_MS;
  private loadRun: Promise<void> | null = null;
  private afterLoad: { onLoaded: () => void; onCancelled?: () => void }[] = [];
  /** Set while a commit reconciles the selection: its events wait in `heldEvents` until the load is over. */
  private committing = false;
  private heldEvents = { selection: false, hover: false };
  /** Bumped when radii or drawn edges change; tracked per painter via `painterStates`. */
  private radiiVersion = 0;
  private edgesVersion = 0;

  constructor(options: GraphEngineInit = {}, native?: NativeBackend | null) {
    const { native: optionNative, ...engineOptions } = options;
    const backend = native !== undefined ? native : optionNative !== undefined ? optionNative : nativeBackend();
    this.options = { ...DEFAULT_OPTIONS, ...engineOptions };
    this.sim = new ForceSimulation(this.options.force, backend);
    this.painterCtor = backend?.GraphPainter ?? null;
  }

  /**
   * Traces edges and nodes into batched paths in Rust, when a backend with `GraphPainter` is active.
   * Instantiated lazily so headless engines incur no native painter overhead.
   */
  get painter(): NativeGraphPainter | null {
    if (this._painter === null && this.painterCtor !== null) {
      this._painter = new this.painterCtor();
    }
    if (this._painter !== null) {
      this.syncPainterEdges(this._painter);
    }
    return this._painter;
  }

  // -------------------------------------------------------------------------------------------
  // Data

  /**
   * Shows `data`. Nodes are matched by id with what is shown already: they keep their positions, pins
   * and selection; new ones start next to a neighbor that is already placed.
   */
  setData(data: GraphDataInput<N, E>) {
    // Supersede any in-flight or queued async load without wasting work draining it.
    this.loadSteps_ = null;
    this.pendingData = null;
    drain(this.loadSteps(data));
    this.emitHeld();
    this.flushAfterLoad();
  }

  /**
   * Shows `data` as `setData` does, but at most about `sliceMs` at a time, with turns of the event loop in
   * between: a graph too large to load in one call (NSH stops any call into JS after 2 s) still loads, and
   * the app keeps answering meanwhile. Staging never mutates the live graph until a single atomic commit at
   * the end. Data given again while one loads aborts the superseded load immediately, and only the latest is
   * loaded; the promise resolves once it is shown (or cancelled via `cancelLoad`).
   */
  setDataAsync(data: GraphDataInput<N, E>, sliceMs = LOAD_SLICE_MS): Promise<void> {
    this.pendingData = data;
    this.pendingSliceMs = sliceMs;
    // Immediately abort any superseded in-flight generator (live state is untouched).
    if (this.loadSteps_) this.loadSteps_ = null;
    if (!this.loadRun) this.loadRun = this.runAllLoads();
    return this.loadRun;
  }

  /**
   * Runs loads until none waits. Data can be given after `runLoads` took its last look (by a `whenLoaded` callback,
   * or before the promise settles), so it looks again in the same turn as it lets go of `loadRun`.
   */
  private async runAllLoads() {
    try {
      do await this.runLoads();
      while (this.pendingData);
    } finally {
      this.loadRun = null;
    }
  }

  /** Cancels any in-flight or queued `setDataAsync` load and notifies or drops pending `whenLoaded` callbacks. */
  cancelLoad() {
    this.loadSteps_ = null;
    this.pendingData = null;
    if (this.afterLoad.length > 0) {
      const cancelled = this.afterLoad;
      this.afterLoad = [];
      for (const w of cancelled) w.onCancelled?.();
    }
  }

  /**
   * Cancels any pending load and frees native Rust `ForceLayout` and `GraphPainter` instances immediately.
   * Idempotent; safe to call on view unmount.
   */
  dispose() {
    this.cancelLoad();
    this.painterCtor = null;
    if (this._painter !== null) {
      const painter = this._painter;
      this._painter = null;
      painter.dispose?.();
    }
    this.sim.dispose();
  }

  /** Whether `setDataAsync` is part way through or has queued a load. */
  get loading(): boolean {
    return this.loadSteps_ !== null || this.pendingData !== null;
  }

  /** Runs `fn` now, or once the data `setDataAsync` is loading is shown (`onCancelled` runs if `cancelLoad` aborts it). */
  whenLoaded(fn: () => void, onCancelled?: () => void) {
    if (this.loading) this.afterLoad.push({ onLoaded: fn, onCancelled });
    else fn();
  }

  /** Finishes the load `setDataAsync` has under way (or queued), in this call. */
  finishLoad() {
    if (this.pendingData !== null) {
      const data = this.pendingData;
      this.pendingData = null;
      this.loadSteps_ = null;
      drain(this.loadSteps(data));
      this.emitHeld();
      this.flushAfterLoad();
      return;
    }
    const g = this.loadSteps_;
    if (!g) return;
    this.loadSteps_ = null;
    drain(g);
    this.emitHeld();
    this.flushAfterLoad();
  }

  /**
   * Reports what a commit changed, once its load is over: a handler may change the data or the options, which
   * must not happen inside the commit (nor inside the generator running it).
   */
  private emitHeld() {
    const { selection, hover } = this.heldEvents;
    this.heldEvents = { selection: false, hover: false };
    if (selection) this.onEvent?.({ type: "selection", selection: this.selection() });
    if (hover && this.hovered === null) this.onEvent?.({ type: "hover", target: null });
  }

  private flushAfterLoad() {
    if (this.loading || this.afterLoad.length === 0) return;
    const queued = this.afterLoad;
    this.afterLoad = [];
    for (const w of queued) w.onLoaded();
  }

  private async runLoads() {
    while (this.pendingData) {
      const data = this.pendingData;
      const sliceMs = this.pendingSliceMs;
      this.pendingData = null;
      const g = this.loadSteps(data);
      this.loadSteps_ = g;
      try {
        for (;;) {
          const end = now() + sliceMs;
          let r = g.next();
          while (!r.done && this.loadSteps_ === g && now() < end) r = g.next();
          if (r.done || this.loadSteps_ !== g) break; // done, cancelled, superseded, or drained by `finishLoad`
          await new Promise((resolve) => setTimeout(resolve, 0));
          if (this.loadSteps_ !== g) break;
        }
      } finally {
        if (this.loadSteps_ === g) this.loadSteps_ = null;
      }
      this.emitHeld();
    }
    this.flushAfterLoad();
  }

  private *loadSteps(data: GraphDataInput<N, E>): Generator<void, void, void> {
    const previous = this.model;
    const model = new Map<string, StagedModelNode<N>>();
    const modelNodes: StagedModelNode<N>[] = [];
    let work = 0;
    for (const node of data.nodes) {
      if ((++work & CHUNK_MASK) === 0) yield;
      if (model.has(node.id)) continue; // first one wins
      const existing = previous.get(node.id);
      const ref = existing ?? newEngineNode<N>(node.id, node);
      const staged: StagedModelNode<N> = {
        ref,
        index: modelNodes.length,
        id: node.id,
        node,
        group: node.group ?? null,
        category: node.category ?? "",
        x: existing ? existing.x : NaN,
        y: existing ? existing.y : NaN,
      };
      model.set(node.id, staged);
      modelNodes.push(staged);
    }

    // In a generator of its own, so what it needs only while it works (a set of every edge id, a count per
    // pair of nodes) is gone before the layout starts, which is when a load needs the most memory.
    const { modelEdges, incidence } = yield* resolveEdgesSteps<N, E>(data.edges, model, modelNodes.length);

    // Groups that are gone are no longer collapsed (staged; live `this.collapsed` stays untouched until commit).
    const present = groupIdsOf(modelNodes);
    const collapsed = new Set<string>();
    for (const g of this.collapsed) if (present.has(g)) collapsed.add(g);

    yield* this.stageAndCommit(
      { model, modelNodes, modelEdges, modelIncidence: incidence, collapsed },
      null,
    );
  }

  /**
   * Works out what is drawn from the data and the collapsed groups: the data's nodes, less the members of
   * collapsed groups, plus a super node for each of those; edges to and from a super node merge into one
   * per direction, and edges inside a collapsed group are left out. `alpha`: how hard to rerun the layout
   * when nodes came or went (null: as for a data change).
   */
  private rebuild(alpha: number | null) {
    this.finishLoad();
    const model = new Map<string, StagedModelNode<N>>();
    const modelNodes: StagedModelNode<N>[] = new Array(this.modelNodes.length);
    for (let i = 0; i < this.modelNodes.length; i++) {
      const n = this.modelNodes[i];
      const staged: StagedModelNode<N> = {
        ref: n,
        index: i,
        id: n.id,
        node: n.node,
        group: n.group,
        category: n.category,
        x: n.x,
        y: n.y,
      };
      modelNodes[i] = staged;
      model.set(n.id, staged);
    }
    drain(
      this.stageAndCommit(
        {
          model,
          modelNodes,
          modelEdges: this.modelEdges,
          modelIncidence: this.modelIncidence,
          collapsed: new Set(this.collapsed),
        },
        alpha,
      ),
    );
    this.emitHeld();
  }

  private *stageAndCommit(stagedModel: StagedModel<N, E>, alpha: number | null): Generator<void, void, void> {
    const proj: StagedProjection<N, E> = yield* projectDrawnGraphSteps<N, E>({
      model: stagedModel.model,
      modelNodes: stagedModel.modelNodes,
      modelEdges: stagedModel.modelEdges,
      collapsed: stagedModel.collapsed,
      existingSupers: this.supers,
      existingAnchors: this.anchors,
      groupLabels: this.groupLabels,
      previousById: this.byId,
      createNode: newEngineNode,
      chunkMask: CHUNK_MASK,
      packForPainter: this._painter !== null,
    });

    const { hubDegree, maxDegree } = computeHubs(proj.drawn);
    computeRadii(proj.drawn, this.options.nodeSizing);
    yield;
    yield* this.placeStagedNodes(proj.drawn, proj.adjacency);

    // The data's nodes by id, made ahead: on a big graph the map alone takes a good part of the commit.
    const model = new Map<string, EngineNode<N>>();
    const modelNodes: EngineNode<N>[] = new Array(stagedModel.modelNodes.length);
    for (let i = 0; i < stagedModel.modelNodes.length; i++) {
      if ((i & CHUNK_MASK) === CHUNK_MASK) yield;
      const m = stagedModel.modelNodes[i];
      model.set(m.id, m.ref);
      modelNodes[i] = m.ref;
    }

    const sameNodes = proj.added === 0 && proj.returned === 0 && proj.removed === 0;
    const relinked = sameNodes && !(yield* this.sameLinksSteps(proj));

    // Single synchronous atomic commit: no yields past this point.
    this.commitStaged(stagedModel, model, modelNodes, proj, hubDegree, maxDegree, alpha, relinked);
  }

  /**
   * Whether `proj`, which draws the same nodes as now, joins the same ones: the same edges by their ends and
   * direction, in any order (a query repeated may give its rows in another).
   */
  private *sameLinksSteps(proj: StagedProjection<N, E>): Generator<void, boolean, void> {
    const { source, target, length: m } = this.drawnEdges;
    const next = proj.edges;
    if (next.length !== m) return false;
    const n = proj.drawn.length;
    // Where each node drawn now is drawn next.
    const to = new Uint32Array(n);
    let work = 0;
    for (let i = 0; i < n; i++) {
      if ((++work & CHUNK_MASK) === 0) yield;
      to[proj.drawn[i].ref.index] = i;
    }
    let k = 0;
    while (k < m && to[source[k]] === next.source[k] && to[target[k]] === next.target[k]) {
      k++;
      if ((++work & CHUNK_MASK) === 0) yield;
    }
    if (k === m) return true;
    const count = new Map<number, number>();
    for (let i = k; i < m; i++) {
      if ((++work & CHUNK_MASK) === 0) yield;
      const key = to[source[i]] * n + to[target[i]];
      count.set(key, (count.get(key) ?? 0) + 1);
    }
    for (let i = k; i < m; i++) {
      if ((++work & CHUNK_MASK) === 0) yield;
      const key = next.source[i] * n + next.target[i];
      const left = count.get(key) ?? 0;
      if (left === 0) return false;
      count.set(key, left - 1);
    }
    return true;
  }

  private commitStaged(
    stagedModel: StagedModel<N, E>,
    model: Map<string, EngineNode<N>>,
    modelNodes: EngineNode<N>[],
    proj: StagedProjection<N, E>,
    hubDegree: number,
    maxDegree: number,
    alpha: number | null,
    relinked: boolean,
  ) {
    // A drag goes on in the new graph. Its temporary pins are let go first, so the data's own apply as usual.
    const drag = this.suspendDrag();
    this.marquee = null;
    this.marqueeBase = null;
    // A layout on its way goes on too when nothing it depends on changed (else it runs again, below).
    const tween = this.tween;
    const tweened = tween ? new Map(this.nodes.map((n, i) => [n, { from: tween.from[i], to: tween.to[i] }])) : null;
    this.tween = null;

    // Update model nodes (including hidden members of collapsed groups).
    for (let i = 0; i < stagedModel.modelNodes.length; i++) {
      const m = stagedModel.modelNodes[i];
      const ref = m.ref;
      ref.node = m.node;
      ref.group = m.group;
      ref.category = m.category;
      ref.modelIndex = i;
    }

    // Apply staged drawn-node metadata and placed positions onto the node objects.
    const nodes: EngineNode<N>[] = new Array(proj.drawn.length);
    for (let i = 0; i < proj.drawn.length; i++) {
      const d = proj.drawn[i];
      const ref = d.ref;
      ref.index = d.index;
      // A group may have been renamed since its super node was staged.
      ref.node = d.superOf === null ? d.node : { ...d.node, caption: this.groupLabel(d.superOf) };
      ref.group = d.group;
      ref.category = d.category;
      ref.superOf = d.superOf;
      ref.members = d.members;
      ref.degree = d.degree;
      ref.r = d.r;
      if (Number.isNaN(ref.x) || Number.isNaN(ref.y)) {
        ref.x = d.x;
        ref.y = d.y;
      }
      // The data's pin applies when the data is given (and to a node drawn for the first time); a group collapsing
      // does not put back one the user released.
      if (ref.node.pinned === true && (alpha === null || !ref.pinnedByData)) {
        ref.fx = ref.x;
        ref.fy = ref.y;
        ref.pinnedByData = true;
      } else if (ref.node.pinned === false && ref.pinnedByData) {
        ref.fx = ref.fy = null;
        ref.pinnedByData = false;
      }
      nodes[i] = ref;
    }

    this.model = model;
    this.modelNodes = modelNodes;
    this.modelEdges = stagedModel.modelEdges;
    this.modelIncidence = stagedModel.modelIncidence;
    this.collapsed = stagedModel.collapsed;
    this.supers = proj.supers;
    this.anchors = proj.anchors;

    this.nodes = nodes;
    this.drawnEdges = proj.edges;
    this.adj = proj.adjacency;
    this.customEdges = proj.customEdges;
    this.bundleCount = proj.bundleCount;
    this.byId = proj.byId;
    this.hubDegree = hubDegree;
    this.maxDegree = maxDegree;
    const hubs: number[] = [];
    if (hubDegree !== Infinity) for (const n of nodes) if (n.superOf === null && n.degree >= hubDegree) hubs.push(n.index);
    this.hubIndices = hubs.sort((a, b) => nodes[b].degree - nodes[a].degree || a - b);

    // Truncate cached edge shapes so shrinking a large graph does not leak memory.
    this.shapes.length = 0;
    this.shapeStamp.length = 0;
    this.colorStamp++;
    this.radiiVersion++;
    this.edgesVersion++;

    this.resumeDrag(drag);
    this.sim.setGraph(nodes, proj.ends);

    // Clear hover (notifying listeners) and reconcile selection.
    if (this.hovered !== null) this.heldEvents.hover = true;
    this.hovered = null;
    this.committing = true;
    if (this.selected?.kind === "edge" || this.selected?.kind === "bundle") {
      if (proj.edges.indexOf(this.selected.id) < 0) this.setSelected(null);
    } else if (this.selected?.kind === "group") {
      if (!proj.supers.has(this.selected.id)) this.setSelected(null);
    } else if (this.selected) {
      const kept = [...this.selectedNodes].filter((id) => {
        const m = model.get(id);
        return m !== undefined && m.node.hidden !== true;
      });
      if (kept.length !== this.selectedNodes.size) this.commitNodes(kept);
    }
    this.committing = false;

    this.prepareColors();
    const first = !this.loaded;
    this.loaded = this.loaded || nodes.length > 0;
    // Nodes shown again come back where they were: the layout only makes room, as when nodes go.
    if (first || relinked || proj.added > 0 || proj.returned > 0 || proj.removed > 0) {
      this.runLayout(first ? 1 : alpha ?? (proj.added > 0 ? 0.6 : 0.3), first);
    } else if (tween && tweened) {
      const ways = nodes.map((n) => tweened.get(n)!);
      this.tween = { from: ways.map((w) => w.from), to: ways.map((w) => w.to), start: tween.start };
      for (const n of nodes) if (n.fx !== null || n.fy !== null) this.stayInTween(n);
    }
    this.geometryVersion++;
    this.dirty = true;

    if (this._painter !== null && proj.packedEdges !== null) {
      this._painter.setEdges(proj.packedEdges);
      this.getPainterState(this._painter).edgesVersion = this.edgesVersion;
    }
  }

  // -------------------------------------------------------------------------------------------
  // Groups

  /** The groups (communities) in the data, in the order they first appear. */
  groups(): GraphGroup<N>[] {
    const members = collectGroupMembers(this.modelNodes);
    const out: GraphGroup<N>[] = [];
    for (const [id, list] of members) {
      out.push(this.groupInfo(id, list.map((n) => n.node)));
    }
    return out;
  }

  /** A group by id, or undefined when no node has it. */
  group(id: string): GraphGroup<N> | undefined {
    const nodes: GraphNode<N>[] = [];
    for (const n of this.modelNodes) if (n.group === id) nodes.push(n.node);
    return nodes.length > 0 ? this.groupInfo(id, nodes) : undefined;
  }

  private groupInfo(id: string, nodes: GraphNode<N>[]): GraphGroup<N> {
    return { id, label: this.groupLabels.get(id) ?? id, collapsed: this.collapsed.has(id), nodes };
  }

  isCollapsed(id: string): boolean {
    return this.collapsed.has(id);
  }

  /** The id of a group's super node (drawn only while the group is collapsed). */
  superId(group: string): string {
    return groupSuperId(group);
  }

  /** How many super nodes are drawn. */
  get supersShown(): number {
    return this.supers.size;
  }

  /** What a group is captioned. */
  groupLabel(id: string): string {
    return this.groupLabels.get(id) ?? id;
  }

  /** The group a super node stands for, by the super node's id; null for other ids. */
  groupOfSuper(id: string): string | null {
    return this.byId.get(id)?.superOf ?? null;
  }

  /**
   * Collapses groups into super nodes (`collapse` true) or expands them again. `ids` null means every
   * group. A super node starts where its members' center was; expanded, the members come back around
   * wherever the super node went, as they were placed before. Reports a `group` event for each change.
   */
  setGroupsCollapsed(ids: Iterable<string> | null, collapse: boolean) {
    this.finishLoad();
    const byGroup = collectGroupMembers(this.modelNodes);
    const targets = [...new Set(ids ?? byGroup.keys())].filter(
      (g) => byGroup.has(g) && this.collapsed.has(g) !== collapse,
    );
    if (targets.length === 0) return;
    for (const g of targets) {
      const members = byGroup.get(g)!;
      if (collapse) {
        const c = centroid(members);
        const sid = groupSuperId(g);
        const s = newEngineNode<N>(sid, { id: sid });
        s.x = c.x;
        s.y = c.y;
        this.supers.set(g, s);
        this.anchors.set(g, c);
        this.collapsed.add(g);
      } else {
        applyExpandTravel(members, this.supers.get(g), this.anchors.get(g));
        this.supers.delete(g);
        this.anchors.delete(g);
        this.collapsed.delete(g);
      }
    }
    this.rebuild(0.35);
    for (const g of targets) {
      const members = byGroup.get(g)!;
      this.onEvent?.({
        type: "group",
        group: this.groupInfo(g, members.map((n) => n.node)),
        collapsed: collapse,
      });
    }
  }

  /** Collapses a group if it is expanded, expands it if collapsed. */
  toggleGroup(id: string) {
    this.setGroupsCollapsed([id], !this.collapsed.has(id));
  }

  /** What a group's hull and super node are captioned; null goes back to its id. */
  setGroupLabel(id: string, label: string | null) {
    const prev = this.groupLabels.get(id);
    if (label === null) this.groupLabels.delete(id);
    else this.groupLabels.set(id, label);
    const s = this.supers.get(id);
    if (s) s.node = { ...s.node, caption: label ?? id };
    this.dirty = true;
    if ((label ?? undefined) !== prev && this.selected?.kind === "group" && this.selected.id === id) {
      this.changedSelection();
    }
  }

  /** How many nodes and edges the data has (members of collapsed groups and bundled edges too). */
  get nodeCount(): number {
    return this.modelNodes.length;
  }

  get edgeCount(): number {
    return this.modelEdges.length;
  }

  /** The ids of every node of the data. */
  nodeIds(): string[] {
    return this.modelNodes.map((n) => n.id);
  }

  /**
   * The index (in `nodes`) of what draws a node of the data: the node itself, or the super node of its
   * collapsed group. A super node's own id gives its index too. -1 for unknown ids.
   */
  drawnIndex(id: string): number {
    const n = this.byId.get(id);
    if (n) return n.index;
    const m = this.model.get(id);
    if (m && m.node.hidden === true) return -1;
    if (m && m.group !== null) return this.supers.get(m.group)?.index ?? -1;
    return -1;
  }

  /**
   * The drawn edges and bundles as objects, made when first asked for and kept until the edges change. The engine
   * itself reads `drawnEdges`, which holds them as columns: on a big graph, these objects cost far more.
   */
  get edges(): EngineEdge<E>[] {
    if (this.edgeObjects?.version === this.edgesVersion) return this.edgeObjects.edges;
    const e = this.drawnEdges;
    const edges: EngineEdge<E>[] = new Array(e.length);
    for (let i = 0; i < e.length; i++) {
      const edge = e.edge(i);
      edges[i] = {
        index: i,
        id: edge.id,
        edge,
        source: e.source[i],
        target: e.target[i],
        bend: e.bend[i],
        self: e.self(i),
        loopIndex: e.loopIndex[i],
        bundle: e.bundle(i),
      };
    }
    this.edgeObjects = { version: this.edgesVersion, edges };
    return edges;
  }

  /** The index (in `edges`) of a drawn edge or bundle by id, or -1. */
  edgeIndex(id: string): number {
    return this.drawnEdges.indexOf(id);
  }

  /** The index (in `edges`) of the currently selected edge or bundle, or -1. */
  selectedEdgeIndex(): number {
    const s = this.selected;
    if (!s || (s.kind !== "edge" && s.kind !== "bundle")) return -1;
    return this.drawnEdges.indexOf(s.id);
  }

  /** Gives palette slots to the categories (or groups) shown, biggest first. */
  private prepareColors(reset = false) {
    const counts = new Map<string, number>();
    // Over the data, so a group collapsing does not shuffle colors.
    for (const n of this.modelNodes) {
      const key = this.colorKey(n);
      if (key !== "") counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const keys = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || naturalCompare(a, b));
    if (reset) this.slots.reset();
    this.slots.prepare(keys);
  }

  private updateRadii() {
    computeRadii(this.nodes, this.options.nodeSizing);
    this.radiiVersion++;
  }

  private *placeStagedNodes(drawn: StagedDrawnNode<N>[], adj: Adjacency): Generator<void, void, void> {
    const { nbrStart, nbr } = adj;
    const fresh: StagedDrawnNode<N>[] = [];
    for (const d of drawn) if (Number.isNaN(d.x)) fresh.push(d);
    let work = 0;
    if (fresh.length === 0) return;
    const placedBefore = drawn.length - fresh.length;
    this.pivotPlaced = false;
    if (placedBefore === 0 && fresh.length >= PIVOT_MIN_NODES && this.options.layout === "force") {
      // Every node is new: start from graph distances.
      // Each pair of neighbors once (both lists have it, so there are nbr.length / 2).
      const ends = new Uint32Array(nbr.length);
      let o = 0;
      for (let i = 0; i < drawn.length; i++) {
        for (let p = nbrStart[i], end = nbrStart[i + 1]; p < end; p++) {
          const j = nbr[p];
          if (j > i) { ends[o++] = i; ends[o++] = j; }
        }
      }
      if (ends.length > 0) {
        const xy = new Float64Array(drawn.length * 2);
        yield* pivotLayout(drawn.length, ends, this.sim.config.linkDistance, this.random, xy);
        for (let i = 0; i < drawn.length; i++) {
          if ((++work & CHUNK_MASK) === 0) yield;
          const d = drawn[i];
          const own = Number.isFinite(d.node.x) && Number.isFinite(d.node.y);
          d.x = own ? d.node.x! : xy[2 * i];
          d.y = own ? d.node.y! : xy[2 * i + 1];
        }
        this.pivotPlaced = true;
        return;
      }
    }
    const center = placedBefore > 0 ? this.screenToGraph(this.width / 2, this.height / 2) : { x: 0, y: 0 };
    const linkDistance = this.sim.config.linkDistance;
    let spiral = 0;
    // Several passes, so chains of new nodes each start next to the one before.
    for (let pass = 0; pass < 3; pass++) {
      for (const n of fresh) {
        if ((++work & CHUNK_MASK) === 0) yield;
        if (!Number.isNaN(n.x)) continue;
        if (Number.isFinite(n.node.x) && Number.isFinite(n.node.y)) {
          n.x = n.node.x!;
          n.y = n.node.y!;
          continue;
        }
        let anchor: StagedDrawnNode<N> | null = null;
        for (let p = nbrStart[n.index], end = nbrStart[n.index + 1]; p < end; p++) {
          const m = drawn[nbr[p]];
          if (!Number.isNaN(m.x)) { anchor = m; break; }
        }
        if (anchor && (placedBefore > 0 || pass > 0)) {
          const angle = this.random() * Math.PI * 2;
          const d = linkDistance * (0.4 + this.random() * 0.4) + anchor.r;
          n.x = anchor.x + Math.cos(angle) * d;
          n.y = anchor.y + Math.sin(angle) * d;
        } else if (pass === 2 || placedBefore === 0) {
          const p = phyllotaxis(spiral++, center.x, center.y, 18);
          n.x = p.x;
          n.y = p.y;
        }
      }
    }
  }

  // -------------------------------------------------------------------------------------------
  // Options and layout

  setOptions(options: Partial<EngineOptions>) {
    this.finishLoad();
    const prev = this.options;
    this.options = { ...prev, ...options };
    const o = this.options;

    let forceChanged = false;
    if (options.force) {
      // `force` replaces the settings given before: one left out goes back to its default.
      const cur = this.sim.config;
      const changes: Partial<ForceConfig> = {};
      for (const key of Object.keys(DEFAULT_FORCE) as (keyof ForceConfig)[]) {
        const v = options.force[key] ?? DEFAULT_FORCE[key];
        if (v === cur[key]) continue;
        changes[key] = v;
        forceChanged = true;
      }
      if (forceChanged) this.sim.setConfig(changes);
    }

    const sizingChanged = options.nodeSizing !== undefined && !sameNodeSizing(options.nodeSizing, prev.nodeSizing);
    if (sizingChanged) {
      this.updateRadii();
      this.sim.changedAll();
      if (o.layout === "force") this.sim.reheat(0.3);
    }

    if (options.colorBy !== undefined && options.colorBy !== prev.colorBy) {
      this.prepareColors(true);
    }

    const hierarchicalChanged =
      options.hierarchical !== undefined && !sameHierarchical(options.hierarchical, prev.hierarchical);
    const layoutChanged =
      (options.layout !== undefined && options.layout !== prev.layout) ||
      (o.layout === "hierarchical" && hierarchicalChanged);

    if (layoutChanged) {
      this.runLayout(0.8, false);
    } else if (forceChanged && o.layout === "force") {
      this.sim.reheat(0.5);
    }

    if (sizingChanged || layoutChanged) this.geometryVersion++;
    this.dirty = true;
  }

  /** Runs the current layout again from where the nodes are. */
  relayout() {
    this.autoFit = true;
    this.runLayout(1, false);
  }

  private runLayout(alpha: number, first: boolean) {
    const o = this.options;
    this.lastQuietDraw = -Infinity;
    if (o.layout === "force") {
      this.tween = null;
      if (first && this.pivotPlaced) {
        // Positions from graph distances only need polishing: start cooler, and cool faster.
        this.sim.start(PIVOT_ALPHA, o.force?.alphaDecay === undefined ? PIVOT_ALPHA_DECAY : null);
      } else {
        this.sim.reheat(alpha);
      }
      if (first) {
        this.warmUp();
        if (this.autoFit) this.fit(false);
      }
      return;
    }
    this.sim.stop();
    const layoutNodes: LayoutNode[] = this.nodes.map((n) => ({
      r: n.r,
      category: n.category,
      group: n.group,
      degree: n.degree,
    }));
    const de = this.drawnEdges;
    const layoutEdges = Array.from({ length: de.length }, (_, i) => ({ source: de.source[i], target: de.target[i] }));
    const targets =
      o.layout === "hierarchical"
        ? hierarchicalLayout(layoutNodes, layoutEdges, o.hierarchical)
        : o.layout === "circular"
          ? circularLayout(layoutNodes)
          : gridLayout(layoutNodes);
    // Pinned nodes stay where they are.
    this.nodes.forEach((n, i) => {
      if (n.fx !== null || n.fy !== null) {
        targets[i] = { x: n.fx ?? targets[i].x, y: n.fy ?? targets[i].y };
      }
    });
    const from = this.nodes.map((n) => ({ x: n.x, y: n.y }));
    if (o.reduceMotion || first) {
      this.applyPositions(targets);
      this.tween = null;
    } else {
      this.tween = { from, to: targets, start: -1 };
    }
    if (this.autoFit) this.fitTo(targets, !first);
  }

  /** On the first load, settle the roughest part of the layout before the first frame. */
  private warmUp() {
    // A TypeScript tick costs about 0.03 ms per node on QuickJS: past ~2000 nodes even the first one would
    // overrun the budget and hold the first frame (a 5000-node tick takes 150 ms or more).
    if (!this.sim.isNative && this.nodes.length * 0.03 > WARM_UP_MS) return;
    const start = now();
    // Positions are only looked at once the warm-up is over.
    while (this.sim.alpha > 0.35 && now() - start < WARM_UP_MS) this.sim.tick(1, false);
    this.sim.sync();
    this.geometryVersion++;
  }

  private applyPositions(p: Positions) {
    this.nodes.forEach((n, i) => {
      n.x = p[i].x;
      n.y = p[i].y;
      n.vx = n.vy = 0;
    });
    this.sim.changedAll(true);
    this.geometryVersion++;
  }

  // -------------------------------------------------------------------------------------------
  // Frames

  /**
   * Advances the layout and the viewport animations to `time` (ms). Returns whether another frame is
   * needed. Call `consumeDirty()` to learn whether to redraw.
   */
  step(time: number): boolean {
    let busy = false;
    if (this.tween) {
      const t = this.tween;
      if (t.start < 0) t.start = time;
      const u = clamp((time - t.start) / TWEEN_MS, 0, 1);
      const e = easeInOut(u);
      this.nodes.forEach((n, i) => {
        if (this.dragIndices.has(i)) return;
        n.x = t.from[i].x + (t.to[i].x - t.from[i].x) * e;
        n.y = t.from[i].y + (t.to[i].y - t.from[i].y) * e;
      });
      this.sim.changedAll();
      this.geometryVersion++;
      this.dirty = true;
      if (u >= 1) this.tween = null;
      else busy = true;
    }
    const viewMoving = now() < this.layoutHold;
    const held = this.lastTickMs > INTERACTIVE_TICK_MS && (viewMoving || this.restsWhileDragging());
    if (this.options.layout === "force" && this.sim.running && held) {
      busy = true;
    } else if (this.options.layout === "force" && this.sim.running && this.options.reduceMotion && this.dragging < 0) {
      // No animation: settle in slices small enough to keep the app responsive (on QuickJS a whole settle
      // can take seconds), without drawing the steps. The result shows once it settles, as a jump, or every
      // half second when settling takes long.
      const start = now();
      let ticks = 0;
      do {
        this.sim.tick(1, false);
        ticks++;
      } while (this.sim.running && now() - start < (viewMoving ? INTERACTIVE_TICK_MS : 10));
      this.sim.sync();
      this.lastTickMs = (now() - start) / ticks;
      this.geometryVersion++;
      if (!this.sim.running || time - this.lastQuietDraw >= 500) {
        this.lastQuietDraw = time;
        this.dirty = true;
        if (this.autoFit) this.fit(false);
      }
      busy = busy || this.sim.running;
    } else if (this.options.layout === "force" && this.sim.running) {
      // The rest of the last frame (drawing, in JS and natively) gives the layout's budget for this one. A long
      // gap means the layout was idle (or the app was in the background), which says nothing about drawing.
      const since = this.lastStepAt >= 0 ? time - this.lastStepAt : Infinity;
      const interval = since < 250 ? since : 0;
      this.lastStepAt = time;
      const otherMs = Math.max(this.lastDrawMs, interval - this.lastLayoutMs);
      // One tick a frame while the user moves something: the rest of the frame is for following their hand.
      const budget = viewMoving || this.dragging >= 0 ? 0 : this.frameLayoutBudget(otherMs);
      const t0 = now();
      let ticks = 0;
      do {
        this.sim.tick(1, false);
        ticks++;
        // Another tick only if one more, at this frame's pace, still fits the budget.
      } while (this.sim.running && ticks < MAX_TICKS_PER_FRAME && ((now() - t0) * (ticks + 1)) / ticks <= budget);
      this.sim.sync();
      this.lastLayoutMs = now() - t0;
      this.lastTickMs = this.lastLayoutMs / ticks;
      if (this.dragging >= 0) this.dragTickedAt = now();
      this.geometryVersion++;
      this.dirty = true;
      busy = busy || this.sim.running;
      if (this.autoFit && this.dragging < 0) this.followLayout();
    }
    if (this.viewTween) {
      const v = this.viewTween;
      if (v.start < 0) v.start = time;
      const u = clamp((time - v.start) / VIEW_TWEEN_MS, 0, 1);
      const e = easeInOut(u);
      this.k = v.from.k + (v.to.k - v.from.k) * e;
      this.tx = v.from.tx + (v.to.tx - v.from.tx) * e;
      this.ty = v.from.ty + (v.to.ty - v.from.ty) * e;
      this.dirty = true;
      if (u >= 1) this.viewTween = null;
      else busy = true;
    }
    return busy;
  }

  /**
   * Whether this frame of a node's drag goes without a tick: at least one does after each tick, and more after a
   * tick that took longer than a frame, so the node keeps up with the pointer while its neighbors follow.
   */
  private restsWhileDragging(): boolean {
    if (this.dragging < 0 || this.dragTickedAt < 0) return false;
    if (now() - this.dragTickedAt >= this.lastTickMs) this.dragTickedAt = -1; // rested enough after this frame
    return true;
  }

  /** How long this frame's layout may tick: the base budget, or about as long as the rest of a frame takes when that is more. */
  private frameLayoutBudget(otherMs: number): number {
    return Math.max(FRAME_LAYOUT_MS, Math.min(otherMs, MAX_FRAME_LAYOUT_MS));
  }

  /** Whether to redraw; clears the flag. */
  consumeDirty(): boolean {
    const d = this.dirty;
    this.dirty = false;
    return d;
  }

  /** Whether `step` has more to do. */
  get animating(): boolean {
    return this.tween !== null || this.viewTween !== null || (this.options.layout === "force" && this.sim.running);
  }

  // -------------------------------------------------------------------------------------------
  // Viewport

  setSize(width: number, height: number) {
    if (!Number.isFinite(width) || !Number.isFinite(height)) return;
    if (width === this.width && height === this.height) return;
    const first = this.width === 0 || this.height === 0;
    if (!first && !this.autoFit) {
      // Keep the center where it was.
      this.tx += (width - this.width) / 2;
      this.ty += (height - this.height) / 2;
    }
    this.width = width;
    this.height = height;
    if (this.autoFit || first) this.fit(false);
    this.dirty = true;
  }

  graphToScreen(x: number, y: number): Pt {
    return { x: x * this.k + this.tx, y: y * this.k + this.ty };
  }

  screenToGraph(x: number, y: number): Pt {
    return { x: (x - this.tx) / this.k, y: (y - this.ty) / this.k };
  }

  /** Zooms by `factor` keeping the screen point (sx, sy) still. */
  zoomAt(factor: number, sx: number, sy: number) {
    if (!Number.isFinite(factor) || factor <= 0 || !Number.isFinite(sx) || !Number.isFinite(sy)) return;
    const minK = this.minZoomNow();
    const maxK = Math.max(minK, this.options.maxZoom);
    const k = clamp(this.k * factor, minK, maxK);
    if (!Number.isFinite(k) || k === this.k) return;
    const p = this.screenToGraph(sx, sy);
    this.k = k;
    this.tx = sx - p.x * k;
    this.ty = sy - p.y * k;
    this.userMovedView();
  }

  /** Zooms by `factor` around the center, animated. */
  zoomBy(factor: number) {
    if (!Number.isFinite(factor) || factor <= 0) return;
    const target = this.viewTween ? this.viewTween.to : { k: this.k, tx: this.tx, ty: this.ty };
    const minK = this.minZoomNow();
    const maxK = Math.max(minK, this.options.maxZoom);
    const k = clamp(target.k * factor, minK, maxK);
    if (!Number.isFinite(k)) return;
    const cx = this.width / 2;
    const cy = this.height / 2;
    const px = (cx - target.tx) / target.k;
    const py = (cy - target.ty) / target.k;
    this.userMovedView();
    this.animateView({ k, tx: cx - px * k, ty: cy - py * k });
  }

  /** minZoom, or less when the graph only fits further out. */
  private minZoomNow(): number {
    const fit = this.fitViewport(this.nodes);
    return fit ? Math.min(this.options.minZoom, fit.k * 0.8) : this.options.minZoom;
  }

  setZoom(k: number) {
    if (!Number.isFinite(k) || k <= 0) return;
    const base = this.viewTween ? this.viewTween.to.k : this.k;
    if (!Number.isFinite(base) || base <= 0) return;
    this.zoomBy(k / base);
  }

  panBy(dx: number, dy: number) {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    this.tx += dx;
    this.ty += dy;
    this.userMovedView();
  }

  /** Centers the graph point (x, y), animated. Stops auto-fit and keeps any in-flight target zoom. */
  centerOn(x: number, y: number) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    const k = this.viewTween ? this.viewTween.to.k : this.k;
    this.autoFit = false;
    this.animateView({ k, tx: this.width / 2 - x * k, ty: this.height / 2 - y * k });
  }

  /** Axis-aligned bounds of all finite drawn nodes (including radii), cached per `geometryVersion`. */
  graphBounds(): GraphBounds | null {
    const b = this.computeBounds();
    return b ? { ...b } : null;
  }

  private computeBounds(): GraphBounds | null {
    if (this.boundsCache && this.boundsCache.version === this.geometryVersion) return this.boundsCache.bounds;
    const bounds = nodeBounds(this.nodes);
    this.boundsCache = { version: this.geometryVersion, bounds };
    return bounds;
  }

  /** Fits the whole graph in view; the viewport then follows the layout again until the user moves it. */
  fit(animated = true) {
    this.autoFit = true;
    this.fitTo(this.nodes, animated);
  }

  /** Fits these nodes in view (the rest of the graph may fall outside); the view stops following the layout. */
  fitNodes(ids: Iterable<string>, animated = true) {
    const seen = new Set<EngineNode<N>>();
    const picked: EngineNode<N>[] = [];
    for (const id of ids) {
      const i = this.drawnIndex(id);
      if (i >= 0) {
        const n = this.nodes[i];
        if (!seen.has(n)) {
          seen.add(n);
          picked.push(n);
        }
      }
    }
    if (picked.length === 0) return;
    this.autoFit = false;
    this.fitTo(
      picked.map((n) => ({ x: n.x, y: n.y })),
      animated,
      picked.map((n) => n.r),
    );
  }

  private fitTo(points: Positions, animated: boolean, radii?: number[]) {
    const v = this.fitViewport(points, radii);
    if (!v) return;
    if (animated && !this.options.reduceMotion) this.animateView(v);
    else {
      this.viewTween = null;
      this.k = v.k;
      this.tx = v.tx;
      this.ty = v.ty;
      this.dirty = true;
    }
  }

  /** The viewport that fits `points`: often the nodes themselves, every frame while the layout runs. */
  private fitViewport(points: Positions, radii?: number[]): Viewport | null {
    if (this.width <= 0 || this.height <= 0 || points.length === 0) return null;
    let bounds: GraphBounds | null;
    if (points === this.nodes && !radii) {
      bounds = this.computeBounds();
    } else {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (let i = 0; i < points.length; i++) {
        const p = points[i];
        if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
        const rawR = (radii ? radii[i] : this.nodes[i]?.r) ?? 0;
        const r = Number.isFinite(rawR) && rawR > 0 ? rawR : 0;
        if (p.x - r < x0) x0 = p.x - r;
        if (p.y - r < y0) y0 = p.y - r;
        if (p.x + r > x1) x1 = p.x + r;
        if (p.y + r > y1) y1 = p.y + r;
      }
      bounds = Number.isFinite(x0) ? { x0, y0, x1, y1 } : null;
    }
    if (!bounds) return null;
    const { x0, y0, x1, y1 } = bounds;
    const pad = this.options.fitPadding;
    const w = Math.max(1, x1 - x0);
    const h = Math.max(1, y1 - y0);
    const availW = Math.max(1, this.width - pad * 2);
    const availH = Math.max(1, this.height - pad * 2);
    // Below minZoom when that is what showing everything takes: minZoom limits the user, not fitting.
    const lo = Math.min(this.options.minZoom, 1e-4);
    const hi = Math.max(lo, Math.min(this.options.maxZoom, 1.5));
    const k = clamp(Math.min(availW / w, availH / h), lo, hi);
    return { k, tx: this.width / 2 - ((x0 + x1) / 2) * k, ty: this.height / 2 - ((y0 + y1) / 2) * k };
  }

  /** While the layout runs, glide toward the fitted viewport. */
  private followLayout() {
    if (this.viewTween) return;
    const v = this.fitViewport(this.nodes);
    if (!v) return;
    const s = this.options.reduceMotion ? 1 : 0.18;
    // Zoom out promptly, zoom in only slowly, so the view does not pump.
    const ks = v.k < this.k ? s : s * 0.4;
    this.k += (v.k - this.k) * ks;
    const cx = (this.width / 2 - this.tx) / this.k;
    const cy = (this.height / 2 - this.ty) / this.k;
    const tcx = (this.width / 2 - v.tx) / v.k;
    const tcy = (this.height / 2 - v.ty) / v.k;
    const ncx = cx + (tcx - cx) * s;
    const ncy = cy + (tcy - cy) * s;
    this.tx = this.width / 2 - ncx * this.k;
    this.ty = this.height / 2 - ncy * this.k;
  }

  private animateView(to: Viewport) {
    if (this.options.reduceMotion) {
      this.viewTween = null;
      this.k = to.k;
      this.tx = to.tx;
      this.ty = to.ty;
    } else {
      this.viewTween = { from: { k: this.k, tx: this.tx, ty: this.ty }, to, start: -1 };
    }
    this.dirty = true;
  }

  /**
   * The user is panning or zooming: hold expensive layout ticks (`INTERACTIVE_TICK_MS`) for `ms`, and run cheap
   * ones once a frame, so the view follows the fingers.
   */
  holdLayout(ms = 150) {
    this.layoutHold = now() + ms;
  }

  private userMovedView() {
    this.autoFit = false;
    this.viewTween = null;
    this.dirty = true;
  }

  // -------------------------------------------------------------------------------------------
  // Edge shapes and hit testing

  /** Edge i's shape at the current positions, computed when first asked for and kept until they move. */
  edgeShape(i: number): EdgeShape {
    if (this.shapeStamp[i] === this.geometryVersion) return this.shapes[i];
    const e = this.drawnEdges;
    const s = this.nodes[e.source[i]];
    const t = this.nodes[e.target[i]];
    const shape = edgeShape(s, s.r, t, t.r, e.bend[i], s === t, e.loopIndex[i]);
    this.shapes[i] = shape;
    this.shapeStamp[i] = this.geometryVersion;
    return shape;
  }

  /** Every edge's shape. */
  edgeShapes(): EdgeShape[] {
    return Array.from({ length: this.drawnEdges.length }, (_, i) => this.edgeShape(i));
  }

  /**
   * Whether edge i may reach into the graph-space rectangle: a cheap test on its ends (grown by its curve or
   * loop), so off-screen edges and edges far from a pointer are skipped without computing their shapes.
   */
  edgeMayTouch(i: number, x0: number, y0: number, x1: number, y1: number): boolean {
    const e = this.drawnEdges;
    const s = this.nodes[e.source[i]];
    const t = this.nodes[e.target[i]];
    const pad = Math.max(s.r, t.r) + (s === t ? s.r * 3.2 + 18 : Math.abs(e.bend[i]) * 2);
    return !(
      Math.max(s.x, t.x) + pad < x0 ||
      Math.min(s.x, t.x) - pad > x1 ||
      Math.max(s.y, t.y) + pad < y0 ||
      Math.min(s.y, t.y) - pad > y1
    );
  }

  /**
   * What is under the screen point (sx, sy). `slop` widens targets, in screen points (more for touch).
   * Nodes win over edges; the topmost node (drawn last) wins.
   */
  hitTest(sx: number, sy: number, slop = 2): HitTarget<N, E> {
    const hit = this.hitIndex(sx, sy, slop);
    return hit ? this.targetOf(hit.kind, hit.index) : { kind: "background" };
  }

  /** What node or edge i is to the host: a node, a group (a super node), an edge or a bundle of edges. */
  private targetOf(kind: "node" | "edge", index: number): HitTarget<N, E> {
    if (kind === "node") {
      const n = this.nodes[index];
      const group = n.superOf !== null ? this.group(n.superOf) : undefined;
      return group ? { kind: "group", group } : { kind: "node", node: n.node };
    }
    return this.edgeTarget(index);
  }

  /** Drawn edge i to the host: a bundle of the data's edges, or one edge. */
  private edgeTarget(i: number): HitTarget<N, E> & { kind: "edge" | "bundle" } {
    const e = this.drawnEdges;
    return e.isBundle(i) ? { kind: "bundle", edges: e.bundle(i)! } : { kind: "edge", edge: e.edge(i) };
  }

  hitIndex(sx: number, sy: number, slop = 2): { kind: "node" | "edge"; index: number } | null {
    const p = this.screenToGraph(sx, sy);
    const s = slop / this.k;
    for (let i = this.nodes.length - 1; i >= 0; i--) {
      const n = this.nodes[i];
      const r = n.r + s;
      const dx = p.x - n.x;
      const dy = p.y - n.y;
      if (dx * dx + dy * dy <= r * r) return { kind: "node", index: i };
    }
    let best = -1;
    let bestD = Infinity;
    // Most edges are straight and far away: a look at their ends' box, as wide as the widest edge needs, skips them
    // without a call each (this runs on every move of the pointer).
    const { source, target, bend } = this.drawnEdges;
    const reach = Math.max(3, this.widestEdge() / 2) / this.k + s;
    const x0 = p.x - reach;
    const x1 = p.x + reach;
    const y0 = p.y - reach;
    const y1 = p.y + reach;
    for (let i = 0; i < this.drawnEdges.length; i++) {
      if (bend[i] === 0 && source[i] !== target[i]) {
        const a = this.nodes[source[i]];
        const b = this.nodes[target[i]];
        if ((a.x < x0 && b.x < x0) || (a.x > x1 && b.x > x1) || (a.y < y0 && b.y < y0) || (a.y > y1 && b.y > y1)) continue;
      }
      const tolerance = Math.max(3, strokeWidth(this.drawnEdges.look(i).width) / 2) / this.k + s;
      if (!this.edgeMayTouch(i, p.x - tolerance, p.y - tolerance, p.x + tolerance, p.y + tolerance)) continue;
      const d = edgeDistance(p, this.edgeShape(i));
      if (d <= tolerance && d < bestD) {
        bestD = d;
        best = i;
      }
    }
    return best >= 0 ? { kind: "edge", index: best } : null;
  }

  /** The width of the widest drawn edge. Only edges with a look of their own differ from the default. */
  private widestEdge(): number {
    if (this.widest?.edges !== this.drawnEdges) {
      let width = strokeWidth(undefined);
      for (const i of this.customEdges) width = Math.max(width, strokeWidth(this.drawnEdges.look(i).width));
      this.widest = { edges: this.drawnEdges, width };
    }
    return this.widest.width;
  }

  // -------------------------------------------------------------------------------------------
  // Hover and selection

  /** Hover what is under (sx, sy); null clears. Returns whether it changed. */
  hoverAt(sx: number | null, sy = 0): boolean {
    const hit = sx === null ? null : this.hitIndex(sx, sy, 2);
    const same =
      (hit === null && this.hovered === null) ||
      (hit !== null && this.hovered !== null && hit.kind === this.hovered.kind && hit.index === this.hovered.index);
    if (same) return false;
    this.hovered = hit as typeof this.hovered;
    this.dirty = true;
    this.onEvent?.({ type: "hover", target: this.hoverTarget() });
    return true;
  }

  hoverTarget(): HitTarget<N, E> | null {
    const h = this.hovered;
    return h ? this.targetOf(h.kind, h.index) : null;
  }

  /**
   * Selects one node, edge, collapsed group, or bundle (by id or by `{ from, to }` node/group ids),
   * replacing the selection (`null` clears).
   */
  setSelected(sel: SelectionTarget | null) {
    if (sel && sel.kind === "node") return this.commitNodes(this.selectable(sel.id) ? [sel.id] : []);
    let next: { kind: "edge" | "group" | "bundle"; id: string } | null = null;
    if (sel) {
      if (sel.kind === "group") {
        if (this.supers.has(sel.id)) next = { kind: "group", id: sel.id };
      } else if (sel.kind === "bundle") {
        const id = "id" in sel ? sel.id : bundleId(this.resolveDrawnId(sel.from), this.resolveDrawnId(sel.to));
        const i = this.drawnEdges.indexOf(id);
        if (i >= 0 && this.drawnEdges.isBundle(i)) next = { kind: "bundle", id };
      } else if (sel.kind === "edge") {
        const i = this.drawnEdges.indexOf(sel.id);
        if (i >= 0) next = { kind: this.drawnEdges.isBundle(i) ? "bundle" : "edge", id: sel.id };
      }
    }
    const a = this.selected;
    const same = a === next || (a !== null && next !== null && a.kind === next.kind && a.id === next.id);
    if (same && this.selectedNodes.size === 0) return;
    this.selected = next;
    this.selectedNodes = new Set();
    this.changedSelection();
  }

  private resolveDrawnId(id: string): string {
    if (this.byId.has(id)) return id;
    if (this.supers.has(id)) return groupSuperId(id);
    return id;
  }

  /**
   * Changes which nodes are selected: `replace` selects just `ids`, `add` and `remove` change the
   * selection by them, and `toggle` flips each. Ids not in the graph are skipped. A node added becomes
   * the primary one; a selected edge is let go.
   */
  selectNodes(ids: Iterable<string>, mode: "replace" | "add" | "remove" | "toggle" = "replace") {
    const next = new Set(mode === "replace" ? [] : this.selectedNodes);
    for (const id of ids) {
      if (!this.selectable(id)) continue;
      const had = next.delete(id);
      if (mode === "remove" || (mode === "toggle" && had)) continue;
      next.add(id); // last: the primary one
    }
    this.commitNodes([...next]);
  }

  /** Whether `id` is a node of the data that can be selected: one that is not hidden. */
  private selectable(id: string): boolean {
    const m = this.model.get(id);
    return m !== undefined && m.node.hidden !== true;
  }

  /** Whether the node is selected (the primary one or another). */
  isSelected(id: string): boolean {
    return this.selectedNodes.has(id);
  }

  /** Makes `ids` the selected nodes, the last one primary, and reports it when anything changed. */
  private commitNodes(ids: string[]) {
    const cur = [...this.selectedNodes];
    const same =
      (this.selected === null || this.selected.kind === "node") && cur.length === ids.length && cur.every((id, i) => id === ids[i]);
    if (same) return;
    this.selectedNodes = new Set(ids);
    this.selected = ids.length > 0 ? { kind: "node", id: ids[ids.length - 1] } : null;
    this.changedSelection();
  }

  private changedSelection() {
    this.dirty = true;
    if (this.committing) {
      this.heldEvents.selection = true;
      return;
    }
    this.onEvent?.({ type: "selection", selection: this.selection() });
  }

  selection(): Selection<N, E> {
    const s = this.selected;
    if (!s) return null;
    if (s.kind === "node") {
      const n = this.model.get(s.id);
      if (!n) return null;
      const nodes: GraphNode<N>[] = [];
      for (const id of this.selectedNodes) {
        const m = this.model.get(id);
        if (m) nodes.push(m.node);
      }
      return { kind: "node", node: n.node, nodes };
    }
    if (s.kind === "group") {
      const group = this.group(s.id);
      return group ? { kind: "group", group } : null;
    }
    const i = this.drawnEdges.indexOf(s.id);
    return i >= 0 ? this.edgeTarget(i) : null;
  }

  /** Selects what is under (sx, sy), or clears the selection over the background. */
  selectAt(sx: number, sy: number, slop = 2): HitTarget<N, E> {
    const hit = this.hitIndex(sx, sy, slop);
    if (!hit) this.setSelected(null);
    else if (hit.kind === "node") this.selectDrawn(hit.index);
    else this.selectEdgeAt(hit.index);
    return hit ? this.targetOf(hit.kind, hit.index) : { kind: "background" };
  }

  /**
   * Extends the selection at (sx, sy) (Shift/Ctrl/⌘-tap): toggles a data node in the multi-selection,
   * selects a super node/edge/bundle, and leaves the selection unchanged over the background.
   */
  extendSelectAt(sx: number, sy: number, slop = 2): HitTarget<N, E> {
    const hit = this.hitIndex(sx, sy, slop);
    if (!hit) return { kind: "background" };
    if (hit.kind === "node") {
      const n = this.nodes[hit.index];
      if (n.superOf === null) this.selectNodes([n.id], "toggle");
      else this.selectDrawn(hit.index);
    } else {
      this.selectEdgeAt(hit.index);
    }
    return this.targetOf(hit.kind, hit.index);
  }

  /**
   * Single-pass hit-test and selection for context menus: keeps multi-selection when right-clicking an
   * already-selected node (making it primary), selects any other hit target, and keeps selection over background.
   */
  selectForContextMenu(sx: number, sy: number, slop = 2): HitTarget<N, E> {
    const hit = this.hitIndex(sx, sy, slop);
    if (!hit) return { kind: "background" };
    if (hit.kind === "node") {
      const n = this.nodes[hit.index];
      if (n.superOf !== null) {
        this.setSelected({ kind: "group", id: n.superOf });
      } else if (this.isSelected(n.id)) {
        if (this.selected?.kind !== "node" || this.selected.id !== n.id) this.selectNodes([n.id], "add");
      } else {
        this.setSelected({ kind: "node", id: n.id });
      }
    } else {
      this.selectEdgeAt(hit.index);
    }
    return this.targetOf(hit.kind, hit.index);
  }

  private selectEdgeAt(index: number) {
    const e = this.drawnEdges;
    if (!(index >= 0 && index < e.length)) return;
    const id = e.id(index);
    this.setSelected(e.isBundle(index) ? { kind: "bundle", id } : { kind: "edge", id });
  }

  /** Selects drawn node i: a node of the data, or a collapsed group by its super node. */
  selectDrawn(index: number) {
    const n = this.nodes[index];
    if (!n) return;
    if (n.superOf !== null) this.setSelected({ kind: "group", id: n.superOf });
    else this.setSelected({ kind: "node", id: n.id });
  }

  /** The drawn index of the primary selected node or group, or -1. */
  private selectedIndex(): number {
    const s = this.selected;
    if (!s || s.kind === "edge" || s.kind === "bundle") return -1;
    return s.kind === "group" ? (this.supers.get(s.id)?.index ?? -1) : this.drawnIndex(s.id);
  }

  /** The ids of the nodes whose centers are inside a screen rectangle (its corners in any order). */
  nodesInRect(x0: number, y0: number, x1: number, y1: number): string[] {
    const a = this.screenToGraph(Math.min(x0, x1), Math.min(y0, y1));
    const b = this.screenToGraph(Math.max(x0, x1), Math.max(y0, y1));
    const out: string[] = [];
    for (const n of this.nodes) {
      if (n.superOf === null && n.x >= a.x && n.x <= b.x && n.y >= a.y && n.y <= b.y) out.push(n.id);
    }
    return out;
  }

  /** Starts a selection box at (sx, sy); with `add` it adds to what is selected, else it starts over. */
  marqueeStart(sx: number, sy: number, add: boolean) {
    this.marquee = { x0: sx, y0: sy, x1: sx, y1: sy };
    this.marqueeBase = add ? [...this.selectedNodes] : [];
    if (!add) this.setSelected(null);
    this.dirty = true;
  }

  /** Stretches the selection box to (sx, sy). The nodes inside it are selected as it moves. */
  marqueeMove(sx: number, sy: number) {
    const m = this.marquee;
    if (!m) return;
    m.x1 = sx;
    m.y1 = sy;
    const base = this.marqueeBase ?? [];
    const seen = new Set(base);
    this.commitNodes([...base, ...this.nodesInRect(m.x0, m.y0, m.x1, m.y1).filter((id) => !seen.has(id))]);
    this.dirty = true;
  }

  marqueeEnd() {
    this.marquee = null;
    this.marqueeBase = null;
    this.dirty = true;
  }

  /**
   * What to emphasize: the hovered node (else the selected one) with its neighbors and edges, or an
   * edge/bundle with its two ends. Null when nothing is in focus.
   */
  focus(): { nodes: Set<number>; edges: Set<number> } | null {
    if (!this.hovered && this.selectedNodes.size > 1) {
      // Several nodes selected: all of them (or the super nodes of their groups), their neighbors and edges.
      const sel = new Set<number>();
      for (const id of this.selectedNodes) {
        const i = this.drawnIndex(id);
        if (i >= 0) sel.add(i);
      }
      const nodes = new Set(sel);
      const edges = new Set<number>();
      for (const i of sel) {
        this.addNeighbors(i, nodes);
        this.addIncident(i, edges);
      }
      return { nodes, edges };
    }
    const f =
      this.hovered ??
      (this.selected
        ? this.selected.kind === "edge" || this.selected.kind === "bundle"
          ? { kind: "edge" as const, index: this.drawnEdges.indexOf(this.selected.id) }
          : { kind: "node" as const, index: this.selectedIndex() }
        : null);
    if (!f || f.index < 0) return null;
    if (f.kind === "node") {
      const nodes = new Set<number>();
      this.addNeighbors(f.index, nodes);
      nodes.add(f.index);
      const edges = new Set<number>();
      this.addIncident(f.index, edges);
      return { nodes, edges };
    }
    const e = this.drawnEdges;
    return { nodes: new Set([e.source[f.index], e.target[f.index]]), edges: new Set([f.index]) };
  }

  /** Adds drawn node i's neighbors to `into`. */
  private addNeighbors(i: number, into: Set<number>) {
    const { nbrStart, nbr } = this.adj;
    if (i + 1 >= nbrStart.length) return;
    for (let p = nbrStart[i], end = nbrStart[i + 1]; p < end; p++) into.add(nbr[p]);
  }

  /** Adds drawn node i's incident edges to `into`. */
  private addIncident(i: number, into: Set<number>) {
    const { incStart, inc } = this.adj;
    if (i + 1 >= incStart.length) return;
    for (let p = incStart[i], end = incStart[i + 1]; p < end; p++) into.add(inc[p]);
  }

  /**
   * The node nearest the selected one in a direction, for arrow-key navigation. A collapsed group's super
   * node counts (`groupOfSuper` tells it by its id).
   */
  nearestInDirection(dx: number, dy: number): GraphNode<N> | null {
    if (this.nodes.length === 0) return null;
    const sel = this.nodes[this.selectedIndex()] as EngineNode<N> | undefined;
    if (!sel) {
      // Start from the node nearest the center of the view.
      const c = this.screenToGraph(this.width / 2, this.height / 2);
      let best = this.nodes[0];
      let bestD = Infinity;
      for (const n of this.nodes) {
        const d = (n.x - c.x) ** 2 + (n.y - c.y) ** 2;
        if (d < bestD) { bestD = d; best = n; }
      }
      return best.node;
    }
    let best: EngineNode<N> | null = null;
    let bestScore = Infinity;
    for (const n of this.nodes) {
      if (n === sel) continue;
      const vx = n.x - sel.x;
      const vy = n.y - sel.y;
      const d = Math.hypot(vx, vy);
      if (d === 0) continue;
      const cos = (vx * dx + vy * dy) / d;
      if (cos < 0.5) continue; // within 60° of the direction
      const score = d * (1 + 2 * (1 - cos));
      if (score < bestScore) { bestScore = score; best = n; }
    }
    return best ? best.node : null;
  }

  // -------------------------------------------------------------------------------------------
  // Dragging and pinning

  /** Starts dragging a node. When it is one of several selected nodes, they all move with it. */
  dragStart(index: number) {
    const n = this.nodes[index];
    if (!n) return;
    if (this.dragging >= 0) this.dragEnd();
    this.dragging = index;
    this.dragTickedAt = -1;
    this.dragWasPinned = n.fx !== null || n.fy !== null;
    this.dragIndices.clear();
    this.dragIndices.add(index);
    this.tempPinned.clear();
    if (!this.dragWasPinned) this.tempPinned.add(index);
    n.fx = n.x;
    n.fy = n.y;
    this.dragGroup = [];
    if (this.selectedNodes.size > 1 && this.selectedNodes.has(n.id)) {
      for (const id of this.selectedNodes) {
        const m = this.byId.get(id);
        if (!m || m === n) continue;
        const wasPinned = m.fx !== null || m.fy !== null;
        this.dragGroup.push({ index: m.index, dx: m.x - n.x, dy: m.y - n.y, wasPinned });
        this.dragIndices.add(m.index);
        if (!wasPinned) this.tempPinned.add(m.index);
        m.fx = m.x;
        m.fy = m.y;
      }
    }
    this.draggedChanged();
    if (this.options.layout === "force") {
      this.sim.alphaTarget = 0.3;
      this.sim.reheat(0.3);
    }
    this.dirty = true;
  }

  /** Moves the dragged node to the screen point (sx, sy). */
  dragMove(sx: number, sy: number) {
    const n = this.nodes[this.dragging];
    if (!n) return;
    const p = this.screenToGraph(sx, sy);
    n.fx = n.x = p.x;
    n.fy = n.y = p.y;
    for (const g of this.dragGroup) {
      const m = this.nodes[g.index];
      if (!m) continue;
      m.fx = m.x = p.x + g.dx;
      m.fy = m.y = p.y + g.dy;
    }
    this.draggedChanged();
    this.geometryVersion++;
    this.dirty = true;
  }

  /** Tells the layout the dragged node (and those moving with it) changed. */
  private draggedChanged() {
    if (this.dragging >= 0) this.sim.changed(this.dragging);
    for (const g of this.dragGroup) this.sim.changed(g.index);
  }

  dragEnd() {
    const n = this.nodes[this.dragging];
    this.releaseDragPins(!this.options.stickyDrag);
    if (n) this.draggedChanged();
    // Dropped while a layout is on its way: they stay where they were dropped.
    for (const i of this.dragIndices) if (this.nodes[i]) this.stayInTween(this.nodes[i]);
    this.dragging = -1;
    this.sim.alphaTarget = 0;
    this.dragGroup = [];
    this.dragIndices.clear();
    this.tempPinned.clear();
    if (!n) return;
    this.dirty = true;
  }

  /**
   * Takes an active drag off the graph about to be replaced, by node rather than by index, and lets go of the pins
   * it made; `resumeDrag` puts it on the new one. Null when nothing is dragged.
   */
  private suspendDrag(): { node: EngineNode<N>; with: { node: EngineNode<N>; dx: number; dy: number }[] } | null {
    const node = this.nodes[this.dragging];
    if (!node) return null;
    const others = this.dragGroup.map((g) => ({ node: this.nodes[g.index], dx: g.dx, dy: g.dy }));
    this.releaseDragPins(true);
    this.dragging = -1;
    this.dragGroup = [];
    this.dragIndices.clear();
    this.tempPinned.clear();
    return { node, with: others };
  }

  /**
   * Goes on with a suspended drag in the new graph, before `sim.setGraph` takes the pins. Nodes no longer drawn drop
   * out of it, and without the one under the pointer it ends; where they are dropped, `stickyDrag` pins them.
   */
  private resumeDrag(drag: ReturnType<GraphEngine<N, E>["suspendDrag"]>) {
    if (!drag) return;
    const drawn = (n: EngineNode<N>) => this.nodes[n.index] === n;
    const on = drawn(drag.node);
    const hold = (n: EngineNode<N>): boolean => {
      const wasPinned = n.fx !== null || n.fy !== null;
      const held = on && drawn(n);
      if (held) {
        this.dragIndices.add(n.index);
        if (!wasPinned) this.tempPinned.add(n.index);
      }
      if (held || this.options.stickyDrag) {
        n.fx = n.x;
        n.fy = n.y;
      }
      return wasPinned;
    };
    const wasPinned = hold(drag.node);
    if (on) {
      this.dragging = drag.node.index;
      this.dragWasPinned = wasPinned;
    } else {
      this.sim.alphaTarget = 0;
    }
    for (const o of drag.with) {
      const pinned = hold(o.node);
      if (on && drawn(o.node)) this.dragGroup.push({ index: o.node.index, dx: o.dx, dy: o.dy, wasPinned: pinned });
    }
  }

  /** Keeps a drawn node where it is while a layout animates the others. */
  private stayInTween(n: EngineNode<N>) {
    if (this.tween) this.tween.from[n.index] = this.tween.to[n.index] = { x: n.x, y: n.y };
  }

  private releaseDragPins(unpinUnsticky: boolean) {
    if (!unpinUnsticky) return;
    const n = this.nodes[this.dragging];
    if (n && !this.dragWasPinned) n.fx = n.fy = null;
    for (const g of this.dragGroup) {
      const m = this.nodes[g.index];
      if (m && !g.wasPinned) m.fx = m.fy = null;
    }
  }

  /**
   * Whether drawn node `i` is genuinely pinned (excludes nodes whose `fx`/`fy` are only set
   * temporarily while being dragged or co-dragged).
   */
  isPinnedIndex(i: number): boolean {
    const n = this.nodes[i];
    return !!n && (n.fx !== null || n.fy !== null) && !this.tempPinned.has(i);
  }

  /** Pins and their state apply to nodes of the data (hidden ones too) and to super nodes by their ids. */
  isPinned(id: string): boolean {
    const n = this.model.get(id) ?? this.byId.get(id);
    if (!n || (n.fx === null && n.fy === null)) return false;
    return !(this.nodes[n.index] === n && this.tempPinned.has(n.index));
  }

  setPinned(id: string, pinned: boolean) {
    const n = this.model.get(id) ?? this.byId.get(id);
    if (!n) return;
    // A hidden node that was never drawn has no place to pin it at.
    if (pinned && (Number.isNaN(n.x) || Number.isNaN(n.y))) return;
    if (pinned) {
      n.fx = n.x;
      n.fy = n.y;
      if (this.nodes[n.index] === n) {
        this.tempPinned.delete(n.index);
        this.stayInTween(n);
      }
    } else {
      n.fx = n.fy = null;
      if (this.options.layout === "force") this.sim.reheat(0.3);
    }
    // A hidden member of a collapsed group is not in the layout; its pin goes over when it is drawn again.
    if (this.nodes[n.index] === n) this.sim.changed(n.index);
    this.dirty = true;
  }

  /**
   * Moves nodes of the data to the given graph coordinates: a saved layout put back. `pinned` true pins a node
   * there and false releases it; left out, a pinned node stays pinned, at the new place. Ids the graph does not
   * have and coordinates that are not finite are skipped. With the force layout, placing every drawn node stops
   * the layout (the nodes are where they were asked to be), and placing some reheats it gently so the rest
   * make room; the other layouts put an unpinned node back the next time they run.
   */
  setPositions(positions: Iterable<NodePlacement>) {
    let moved = 0;
    for (const p of positions) {
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) continue;
      const n = this.model.get(p.id) ?? this.byId.get(p.id);
      if (!n) continue;
      const drawn = this.nodes[n.index] === n;
      // A node being dragged follows the pointer.
      if (drawn && this.dragIndices.has(n.index)) continue;
      n.x = p.x;
      n.y = p.y;
      if (p.pinned === false) {
        n.fx = n.fy = null;
      } else if (p.pinned === true || n.fx !== null || n.fy !== null) {
        n.fx = p.x;
        n.fy = p.y;
      }
      // A hidden member of a collapsed group is not in the layout; its place goes over when it is drawn again.
      if (!drawn) continue;
      this.stayInTween(n);
      this.sim.changed(n.index);
      moved++;
    }
    if (moved === 0) return;
    if (this.options.layout === "force") {
      if (moved >= this.nodes.length) {
        // The whole layout was given: nothing carries on from the one before.
        for (const n of this.nodes) n.vx = n.vy = 0;
        this.sim.changedAll(true);
        this.sim.stop();
      } else {
        this.sim.reheat(0.3);
      }
    }
    this.geometryVersion++;
    this.dirty = true;
  }

  unpinAll() {
    for (const n of this.modelNodes) n.fx = n.fy = null;
    for (const n of this.nodes) n.fx = n.fy = null;
    this.tempPinned.clear();
    this.sim.changedAll();
    if (this.options.layout === "force") this.sim.reheat(0.3);
    this.dirty = true;
  }

  // -------------------------------------------------------------------------------------------
  // Inspection

  /** A node of the data (members of collapsed groups too). */
  node(id: string): GraphNode<N> | undefined {
    return this.model.get(id)?.node;
  }

  /** A drawn node: a visible node of the data, or a super node by its id. */
  engineNode(id: string): EngineNode<N> | undefined {
    return this.byId.get(id);
  }

  /**
   * Where a node is drawn: for a member of a collapsed group, where its super node is; for a hidden node, where
   * it will come back (undefined when it has not been drawn yet).
   */
  position(id: string): Pt | undefined {
    const m = this.model.get(id);
    if (m && m.node.hidden === true) return Number.isNaN(m.x) || Number.isNaN(m.y) ? undefined : { x: m.x, y: m.y };
    const n = this.nodes[this.drawnIndex(id)];
    return n ? { x: n.x, y: n.y } : undefined;
  }

  /** A node's degree, neighbors and edges in the data, whatever is collapsed. */
  degree(id: string): number {
    const [p, end] = this.modelRow(id);
    return end - p;
  }

  neighborsOf(id: string): GraphNode<N>[] {
    const { inc } = this.modelIncidence;
    const seen = new Set<string>();
    for (let [p, end] = this.modelRow(id); p < end; p++) {
      const e = this.modelEdges.get(inc[p]);
      if (e.from === id && e.to !== id) seen.add(e.to);
      else if (e.to === id && e.from !== id) seen.add(e.from);
    }
    return [...seen].map((m) => this.model.get(m)!.node);
  }

  edgesOf(id: string): ResolvedEdge<E>[] {
    const { inc } = this.modelIncidence;
    const edges: ResolvedEdge<E>[] = [];
    for (let [p, end] = this.modelRow(id); p < end; p++) edges.push(this.modelEdges.resolved(inc[p]));
    return edges;
  }

  /** Where data node `id`'s incident edges are in `modelIncidence.inc` (empty when it is not in the data). */
  private modelRow(id: string): [number, number] {
    const i = this.model.get(id)?.modelIndex ?? -1;
    const { incStart } = this.modelIncidence;
    if (i < 0 || i + 1 >= incStart.length) return [0, 0];
    return [incStart[i], incStart[i + 1]];
  }

  /** The key a node is colored by (a super node: its group, or its members' most common category). */
  colorKey(n: EngineNode<N>): string {
    return this.options.colorBy === "group" ? (n.superOf ?? n.group ?? "") : n.category;
  }

  /** A node's fill: its own color, else its category's (or group's) palette slot. */
  colorOf(n: EngineNode<N>, palette: readonly string[], other = OTHER): string {
    if (n.node.color) return n.node.color;
    return this.keyColor(this.colorKey(n), palette, other);
  }

  /**
   * Every node's fill (`colorOf`), and the distinct fills sorted, with each node's rank among them, for
   * batching nodes by color. Kept until the data, `colorBy` or the palette contents change, so a frame does
   * not look every node's color up again.
   */
  nodeColors(palette: readonly string[], other = OTHER): NodeColors {
    const c = this.colorCache;
    // `setCapacity` first: a palette of another length gives new slots.
    this.slots.setCapacity(palette.length);
    if (
      c &&
      c.other === other &&
      c.stamp === this.colorStamp &&
      c.slots === this.slots.version &&
      sameStringArray(c.palette, palette)
    ) {
      return c.colors;
    }
    const fills = this.nodes.map((n) => this.colorOf(n, palette, other));
    const distinct = [...new Set(fills)].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const rankOf = new Map(distinct.map((f, i) => [f, i]));
    const rank = new Uint32Array(fills.length);
    for (let i = 0; i < fills.length; i++) rank[i] = rankOf.get(fills[i])!;
    const colors = { fills, distinct, rank };
    // Snapshot palette contents and the slots' version after lookups (which may assign new slots).
    this.colorCache = { palette: Array.from(palette), other, stamp: this.colorStamp, slots: this.slots.version, colors };
    return colors;
  }

  private getPainterState(painter: NativeGraphPainter): PainterSyncState {
    let state = this.painterStates.get(painter);
    if (!state) {
      state = { edgesVersion: -1, geometryVersion: -1, nodes: null, radiiVersion: -1, minR: 0 };
      this.painterStates.set(painter, state);
    }
    return state;
  }

  private syncPainterEdges(painter: NativeGraphPainter) {
    const state = this.getPainterState(painter);
    if (state.edgesVersion === this.edgesVersion) return;
    const e = this.drawnEdges;
    const packed = new Float64Array(e.length * 5);
    for (let i = 0, o = 0; i < e.length; i++, o += 5) {
      packed[o] = e.source[i];
      packed[o + 1] = e.target[i];
      packed[o + 2] = e.bend[i];
      packed[o + 3] = e.source[i] === e.target[i] ? 1 : 0;
      packed[o + 4] = e.loopIndex[i];
    }
    painter.setEdges(new Uint8Array(packed.buffer));
    state.edgesVersion = this.edgesVersion;
  }

  /**
   * Hands the nodes' positions and radii (and edges if stale) to `painter`, tracked per painter instance.
   * Radii below `minR` are sent as `minR`, so specks stay visible when zoomed out.
   */
  paintPositions(painter: NativeGraphPainter, minR = 0) {
    this.syncPainterEdges(painter);
    const state = this.getPainterState(painter);
    const sameMin = state.minR === minR;
    if (sameMin && state.geometryVersion === this.geometryVersion && state.nodes === this.nodes) return;
    // Straight after a Rust tick, with nothing moved in JS since: the tick's own buffer is the positions,
    // and the painter has the radii already.
    const fresh = this.sim.positions;
    if (fresh && sameMin && painter.setPositions && state.nodes === this.nodes && state.radiiVersion === this.radiiVersion) {
      painter.setPositions(fresh);
      state.geometryVersion = this.geometryVersion;
      return;
    }
    const nodes = this.nodes;
    const n = nodes.length;
    if (this.paintBuffer.length !== n * 3) this.paintBuffer = new Float64Array(n * 3);
    const pos = this.paintBuffer;
    for (let i = 0, j = 0; i < n; i++, j += 3) {
      const node = nodes[i];
      pos[j] = node.x;
      pos[j + 1] = node.y;
      pos[j + 2] = node.r < minR ? minR : node.r;
    }
    painter.setNodes(new Uint8Array(pos.buffer));
    state.geometryVersion = this.geometryVersion;
    state.nodes = nodes;
    state.radiiVersion = this.radiiVersion;
    state.minR = minR;
  }

  /** The color of a category (or group): its palette slot; nodes without one, and those past the palette's end, share `other`. */
  private keyColor(key: string, palette: readonly string[], other: string): string {
    if (key === "") return other;
    this.slots.setCapacity(palette.length);
    const slot = this.slots.slot(key);
    return slot >= 0 ? palette[slot] : other;
  }

  /**
   * The categories (or groups) shown, in palette order, with their colors and node counts. Members of
   * collapsed groups count; hidden nodes do not. With `colorBy: "group"`, custom `setGroupLabel` captions are used as `key`. When every
   * node of an entry has the same color of its own (`node.color`), that is its color, since that is what is drawn.
   */
  legend(palette: readonly string[], other = OTHER): { key: string; color: string; count: number }[] {
    // `own`: the color every node of the entry has of its own (`node.color`), which is what is drawn; null once
    // two differ, or one has none, and then the palette's color stands.
    const counts = new Map<string, { label: string; color: string; count: number; slot: number; own: string | null }>();
    const byGroup = this.options.colorBy === "group";
    this.slots.setCapacity(palette.length);
    for (const n of this.modelNodes) {
      if (n.node.hidden === true) continue;
      const rawKey = this.colorKey(n);
      let entry = counts.get(rawKey);
      if (!entry) {
        const slot = rawKey === "" ? -1 : this.slots.slot(rawKey);
        const label = byGroup && rawKey !== "" ? this.groupLabel(rawKey) : rawKey;
        entry = { label, color: slot >= 0 ? palette[slot] : other, count: 0, slot: slot >= 0 ? slot : Infinity, own: n.node.color ?? null };
        counts.set(rawKey, entry);
      } else if (entry.own !== null && entry.own !== n.node.color) {
        entry.own = null;
      }
      entry.count++;
    }
    return [...counts.values()]
      .sort((a, b) => a.slot - b.slot || naturalCompare(a.label, b.label))
      .map((v) => ({ key: v.label, color: v.own ?? v.color, count: v.count }));
  }
}

/**
 * Merges `more` into `data`: nodes merge by id (defined fields in `more` win without clobbering existing
 * fields with `undefined`, and a stand-in from `fromGremlin` / `fromOpenCypher` never wins over a node known
 * already), edges with explicit `id` merge by id, and parallel id-less edges are preserved.
 */
export function mergeGraphData<N, E>(data: GraphDataInput<N, E>, more: GraphDataInput<N, E>): GraphData<N, E> {
  const nodes = new Map<string, GraphNode<N>>();
  for (const n of data.nodes) nodes.set(n.id, n);
  for (const n of more.nodes) {
    const prev = nodes.get(n.id);
    if (!prev) {
      nodes.set(n.id, n);
    } else if (!isStandIn(n) || isStandIn(prev)) {
      const merged: Record<string, unknown> = { ...prev };
      for (const [k, v] of Object.entries(n)) if (v !== undefined) merged[k] = v;
      const node = merged as unknown as GraphNode<N>;
      nodes.set(n.id, isStandIn(n) ? markStandIn(node) : node);
    }
  }
  const edges = new Map<string, GraphEdge<E>>();
  const addEdges = (list: readonly GraphEdge<E>[]) => {
    const parallel = new Map<string, number>();
    for (const e of list) {
      let key: string;
      if (e.id !== undefined) {
        key = `id:${e.id}`;
      } else {
        const base = `${e.from}${SEP}${e.to}${SEP}${e.caption ?? ""}`;
        const nth = parallel.get(base) ?? 0;
        parallel.set(base, nth + 1);
        key = `${SEP}noid:${base}${SEP}${nth}`;
      }
      edges.set(key, e);
    }
  };
  addEdges(data.edges);
  addEdges(more.edges);
  return { nodes: [...nodes.values()], edges: [...edges.values()] };
}

/**
 * The box around the nodes with finite positions, radii included (null when none has one). Written for QuickJS,
 * which runs it several times faster than `for...of` with `Number.isFinite`: an indexed loop, `var` locals, and
 * `v - v === 0`, which is true exactly when v is finite.
 */
function nodeBounds(nodes: readonly { x: number; y: number; r: number }[]): GraphBounds | null {
  var x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
  var i, n, x, y, r;
  for (i = 0; i < nodes.length; i++) {
    n = nodes[i];
    x = n.x;
    y = n.y;
    if (!(x - x === 0 && y - y === 0)) continue;
    r = n.r;
    if (!(r - r === 0 && r > 0)) r = 0;
    if (x - r < x0) x0 = x - r;
    if (y - r < y0) y0 = y - r;
    if (x + r > x1) x1 = x + r;
    if (y + r > y1) y1 = y + r;
  }
  return x0 - x0 === 0 ? { x0, y0, x1, y1 } : null;
}

/** An id that looks like one `madeEdgeId` makes: `->`, and at the end `#` and a number. */
const MADE_ID = /->[^]*#\d+$/;

/**
 * The data's edges with both ends among the `n` staged nodes, each with a unique id (parallel ones are numbered
 * per pair of nodes), and each node's incident edges.
 */
function* resolveEdgesSteps<N, E>(
  edges: readonly GraphEdge<E>[],
  model: ReadonlyMap<string, StagedModelNode<N>>,
  n: number,
): Generator<void, { modelEdges: ModelEdges<E>; incidence: Incidence }, void> {
  let work = 0;
  // A made id (`from->to#n`) has exactly one `->` when no node id has one, so two pairs never make the same id;
  // and an edge's own id can only equal a made one if it looks like one. When neither can happen (as almost
  // always), only the edges' own ids are checked for repeats, and no made id is made now: they are made when
  // asked for. Otherwise every id is made and checked, as one set.
  let ambiguous = false;
  for (const id of model.keys()) {
    if ((++work & CHUNK_MASK) === 0) yield;
    if (id.includes("->")) {
      ambiguous = true;
      break;
    }
  }
  if (!ambiguous) {
    for (const edge of edges) {
      if ((++work & CHUNK_MASK) === 0) yield;
      if (edge.id !== undefined && MADE_ID.test(edge.id)) {
        ambiguous = true;
        break;
      }
    }
  }
  const ids = new Set<string>(); // every id when ambiguous; else only the edges' own
  const kept: GraphEdge<E>[] = [];
  const nth = new Uint32Array(edges.length);
  const renamed = new Map<number, string>();
  const pairCount = new Map<number, number>();
  let ends = new Uint32Array(edges.length * 2);
  for (const edge of edges) {
    if ((++work & CHUNK_MASK) === 0) yield;
    const from = model.get(edge.from);
    const to = model.get(edge.to);
    if (!from || !to) continue;
    const k = kept.length;
    const pair = pairKey(from.index, to.index, n);
    const count = pairCount.get(pair) ?? 0;
    pairCount.set(pair, count + 1);
    nth[k] = count;
    if (ambiguous || edge.id !== undefined) {
      const base = edge.id ?? madeEdgeId(edge.from, edge.to, count);
      let id = base;
      if (ids.has(id)) {
        let suffix = k;
        do {
          id = `${base}~${suffix++}`;
        } while (ids.has(id));
        renamed.set(k, id);
      }
      ids.add(id);
    }
    ends[2 * k] = from.index;
    ends[2 * k + 1] = to.index;
    kept.push(edge);
  }
  if (ends.length > kept.length * 2) ends = ends.slice(0, kept.length * 2);
  const incidence = yield* incidenceSteps(n, ends, CHUNK_MASK);
  return { modelEdges: new ModelEdges<E>(kept, nth.slice(0, kept.length), renamed), incidence };
}

function newEngineNode<N>(id: string, node: GraphNode<N>): EngineNode<N> {
  return {
    id,
    index: 0,
    modelIndex: -1,
    node,
    x: NaN,
    y: NaN,
    vx: 0,
    vy: 0,
    fx: null,
    fy: null,
    r: 0,
    group: null,
    degree: 0,
    category: "",
    pinnedByData: false,
    superOf: null,
    members: 0,
  };
}

function computeHubs(nodes: readonly { superOf: string | null; degree: number }[]): { hubDegree: number; maxDegree: number } {
  // The degrees' median by counting: no sort.
  let max = 0;
  let count = 0;
  for (const n of nodes) {
    if (n.superOf !== null) continue;
    count++;
    if (n.degree > max) max = n.degree;
  }
  const histogram = new Uint32Array(max + 1);
  for (const n of nodes) if (n.superOf === null) histogram[n.degree]++;
  let median = 0;
  for (let d = 0, seen = 0; d <= max; d++) {
    seen += histogram[d];
    if (seen * 2 >= count) {
      median = d;
      break;
    }
  }
  const cut = Math.max(3 * Math.max(1, median), max / 4, 3);
  return { maxDegree: max, hubDegree: max >= cut ? cut : Infinity };
}

function computeRadii<N>(
  nodes: readonly { superOf: string | null; members: number; degree: number; node: GraphNode<N>; r: number }[],
  sizing: NodeSizing,
) {
  let maxDeg = 1;
  for (const n of nodes) if (n.superOf === null && n.degree > maxDeg) maxDeg = n.degree;
  const biggest = sizing.kind === "fixed" ? sizing.radius : sizing.max;
  for (const n of nodes) {
    if (n.superOf !== null) {
      // A super node: bigger than any node, growing slowly with its member count.
      n.r = Math.max(1, biggest) * Math.min(2.2, 1.1 + 0.12 * Math.sqrt(n.members));
      continue;
    }
    const own = n.node.size;
    n.r =
      own !== undefined && Number.isFinite(own) && own > 0
        ? own
        : sizing.kind === "fixed"
          ? sizing.radius
          : sizing.min + (sizing.max - sizing.min) * Math.sqrt(n.degree / maxDeg);
    if (!(n.r > 0)) n.r = 1;
  }
}

function sameNodeSizing(a: NodeSizing, b: NodeSizing): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === "fixed"
    ? a.radius === (b as { kind: "fixed"; radius: number }).radius
    : a.min === (b as { kind: "degree"; min: number; max: number }).min &&
        a.max === (b as { kind: "degree"; min: number; max: number }).max;
}

function sameHierarchical(a: Partial<HierarchicalConfig>, b: Partial<HierarchicalConfig>): boolean {
  return a.direction === b.direction && a.layerGap === b.layerGap && a.nodeGap === b.nodeGap;
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

function clamp(v: number, lo: number, hi: number) {
  return Math.max(lo, Math.min(hi, v));
}

function easeInOut(t: number) {
  return t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2;
}

/** Runs a generator to its end. */
function drain(g: Generator<void, void, void>) {
  while (!g.next().done);
}

function now(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}
