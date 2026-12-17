/**
 * An imperative handle on a mounted `GraphView`, as NVL's instance methods are: fit, zoom, select,
 * pin, relayout, inspect and export. Its reactive members (`selection`, `zoom`, `legend`, `settling`)
 * are signals, so JSX that reads them follows the graph.
 */
import { signal, OffscreenCanvas, Path2D, platform, type Accessor } from "nsh";
import type { GraphEngine } from "./engine";
import { renderGraph, type RenderTheme } from "./render";
import type { GraphBounds, GraphGroup, GraphNode, NodePlacement, ResolvedEdge, Selection } from "./types";

export interface LegendEntry {
  /** The category (or group) name; "" for nodes without one. */
  key: string;
  color: string;
  count: number;
}

export interface ToImageOptions {
  /** Pixel density of the image. Default 2. */
  scale?: number;
  /** Space around the graph, in points. Default 40. */
  padding?: number;
  /** Fill behind the graph; the view's background (or transparent) when unset. */
  background?: string;
  /** Image type. Default "image/png". */
  type?: string;
  /**
   * The longest side the image may have, in pixels (after `scale`). A graph too big for it is drawn smaller,
   * rather than asking for a canvas the device cannot hold. Default 8192 (clamped to NSH's 16384 limit).
   */
  maxSize?: number;
  /**
   * Maximum total pixel area (`width * scale * height * scale`). Defaults to 16 MiB pixels on mobile web
   * (WebKit's canvas backing-store cap) and 64 MiB pixels elsewhere (NSH's `OffscreenCanvas` quota).
   */
  maxPixels?: number;
}

export class GraphController {
  private engine: GraphEngine | null = null;
  private wake: () => void = () => {};
  private theme: () => RenderTheme | null = () => null;
  private sync: () => void = () => {};

  private readonly selectionSignal = signal<Selection>(null);
  private readonly zoomSignal = signal(1);
  private readonly legendSignal = signal<LegendEntry[]>([], {
    equals: (a, b) =>
      a.length === b.length && a.every((x, i) => x.key === b[i].key && x.color === b[i].color && x.count === b[i].count),
  });
  private readonly settlingSignal = signal(false);
  private readonly groupsSignal = signal<GraphGroup[]>([], {
    equals: (a, b) =>
      a.length === b.length &&
      a.every((x, i) => x.id === b[i].id && x.label === b[i].label && x.collapsed === b[i].collapsed && x.nodes.length === b[i].nodes.length),
  });

  /** The groups (communities) in the data, in the order they first appear, and whether each is collapsed. Reactive. */
  readonly groups: Accessor<GraphGroup[]> = () => this.groupsSignal();

  /** What is selected. */
  readonly selection: Accessor<Selection> = () => this.selectionSignal();
  /** The zoom factor (1: one graph point per screen point). */
  readonly zoom: Accessor<number> = () => this.zoomSignal();
  /** The categories (or groups) shown, in palette order, with their colors: what a legend lists. */
  readonly legend: Accessor<LegendEntry[]> = () => this.legendSignal();
  /** Whether the layout is still moving. */
  readonly settling: Accessor<boolean> = () => this.settlingSignal();

  /** @internal Called by `GraphView` when it mounts. */
  _attach(engine: GraphEngine, wake: () => void, theme: () => RenderTheme | null, sync: () => void) {
    this.engine = engine;
    this.wake = wake;
    this.theme = theme;
    this.sync = sync;
  }

  /** @internal Called by `GraphView` when it unmounts. */
  _detach(engine: GraphEngine) {
    if (this.engine !== engine) return;
    this.engine = null;
    this.wake = () => {};
    this.theme = () => null;
    this.sync = () => {};
  }

  /** @internal State `GraphView` reports after each frame. */
  _report(state: { selection?: Selection; zoom?: number; legend?: LegendEntry[]; settling?: boolean; groups?: GraphGroup[] }) {
    if (state.selection !== undefined) this.selectionSignal.set(state.selection);
    if (state.groups !== undefined) this.groupsSignal.set(state.groups);
    if (state.zoom !== undefined) this.zoomSignal.set(Math.round(state.zoom * 1000) / 1000);
    if (state.legend !== undefined) this.legendSignal.set(state.legend);
    if (state.settling !== undefined) this.settlingSignal.set(state.settling);
  }

  /** Whether a `GraphView` is using this controller. */
  get attached(): boolean {
    return this.engine !== null;
  }

  /** The engine with the view's latest props, also those set earlier in the event handler that is running. */
  private current(): GraphEngine | null {
    this.sync();
    return this.engine;
  }

  private run(fn: (engine: GraphEngine) => void) {
    const engine = this.current();
    if (!engine) return;
    // While a large graph loads (GraphEngine.setDataAsync), the call waits until it is shown.
    engine.whenLoaded(() => {
      if (this.engine !== engine) return;
      fn(engine);
      this.wake();
    });
  }

  // ---- Viewport

  /** Fits the whole graph in view; the view follows the layout again until the user pans or zooms. */
  fit() {
    this.run((e) => e.fit(true));
  }

  zoomIn(factor = 1.3) {
    this.run((e) => e.zoomBy(factor));
  }

  zoomOut(factor = 1.3) {
    this.run((e) => e.zoomBy(1 / factor));
  }

  setZoom(k: number) {
    this.run((e) => e.setZoom(k));
  }

  /** Centers a node, keeping the zoom. */
  centerOn(id: string) {
    this.run((e) => {
      const p = e.position(id);
      if (p) {
        e.autoFit = false;
        e.centerOn(p.x, p.y);
      }
    });
  }

  // ---- Selection

  /** Selects a node by id (null clears); `center` also brings it to the middle of the view. */
  select(id: string | null, options: { center?: boolean } = {}) {
    this.run((e) => {
      e.setSelected(id === null ? null : { kind: "node", id });
      if (id !== null && options.center) {
        const p = e.position(id);
        if (p) {
          e.autoFit = false;
          e.centerOn(p.x, p.y);
        }
      }
    });
  }

  /**
   * Selects several nodes: `replace` (the default) selects just `ids`, `add` and `remove` change the
   * selection by them, `toggle` flips each. The last one added becomes the primary selection.
   */
  selectNodes(ids: Iterable<string>, mode: "replace" | "add" | "remove" | "toggle" = "replace") {
    this.run((e) => e.selectNodes(ids, mode));
  }

  /** Selects every node (members of collapsed groups too). */
  selectAll() {
    this.run((e) => e.selectNodes(e.nodeIds()));
  }

  /** The selected nodes' ids, in the order they were selected (the primary one last). Reactive. */
  selectedIds(): string[] {
    const sel = this.selection();
    return sel?.kind === "node" ? sel.nodes.map((n) => n.id) : [];
  }

  /** Whether the node is selected. Reactive. */
  isSelected(id: string): boolean {
    const sel = this.selection();
    return sel?.kind === "node" && sel.nodes.some((n) => n.id === id);
  }

  /** Fits the selected nodes in view (the whole graph when none are). */
  fitSelection() {
    this.run((e) => {
      if (e.selected?.kind === "group") return e.fitNodes([e.superId(e.selected.id)]);
      if (e.selectedNodes.size === 0) return e.fit(true);
      e.fitNodes(e.selectedNodes);
    });
  }

  /** Selects an edge by id. */
  selectEdge(id: string) {
    this.run((e) => e.setSelected({ kind: "edge", id }));
  }

  clearSelection() {
    this.select(null);
  }

  /** Selects a collapsed group's super node. */
  selectGroup(id: string) {
    this.run((e) => e.setSelected({ kind: "group", id }));
  }

  // ---- Groups

  /**
   * Collapses a group into one super node, which shows its member count. Edges to and from it are
   * bundled per direction and captioned `×N`; edges inside it are hidden. The data is unchanged: `node`,
   * `degree`, `neighbors` and the legend still describe the whole graph, and selected members stay selected.
   */
  collapseGroup(id: string) {
    this.run((e) => e.setGroupsCollapsed([id], true));
  }

  /** Expands a collapsed group: its members come back around the super node, placed as they were. */
  expandGroup(id: string) {
    this.run((e) => e.setGroupsCollapsed([id], false));
  }

  toggleGroup(id: string) {
    this.run((e) => e.toggleGroup(id));
  }

  /** Collapses every group: an overview with one node per community. */
  collapseAllGroups() {
    this.run((e) => e.setGroupsCollapsed(null, true));
  }

  expandAllGroups() {
    this.run((e) => e.setGroupsCollapsed(null, false));
  }

  isCollapsed(id: string): boolean {
    return this.current()?.isCollapsed(id) ?? false;
  }

  /** A group with its members, or undefined when no node has it. */
  group(id: string): GraphGroup | undefined {
    return this.current()?.group(id);
  }

  /** What a group's hull and super node are captioned; null goes back to its id. */
  setGroupLabel(id: string, label: string | null) {
    this.run((e) => {
      e.setGroupLabel(id, label);
      const t = this.theme();
      this._report({
        groups: e.groups(),
        ...(t ? { legend: e.legend(t.palette, t.other) } : {}),
      });
    });
  }

  // ---- Layout and pinning

  /** Runs the layout again and fits the result. */
  relayout() {
    this.run((e) => e.relayout());
  }

  setPinned(id: string, pinned: boolean) {
    this.run((e) => e.setPinned(id, pinned));
  }

  isPinned(id: string): boolean {
    return this.current()?.isPinned(id) ?? false;
  }

  unpinAll() {
    this.run((e) => e.unpinAll());
  }

  /**
   * Moves nodes that are in the graph to the given graph coordinates, to put a saved layout back (`position(id)`
   * and `isPinned(id)` read one). `pinned` true pins a node there and false releases it; left out, the node keeps
   * the pin it has. While a large graph loads, this waits until it is shown, so it can follow the `data` change
   * that brings the nodes.
   */
  setPositions(positions: Iterable<NodePlacement>) {
    const list = [...positions];
    this.run((e) => e.setPositions(list));
  }

  // ---- Inspection

  node(id: string): GraphNode | undefined {
    return this.current()?.node(id);
  }

  /** A node's position in graph coordinates. */
  position(id: string): { x: number; y: number } | undefined {
    return this.current()?.position(id);
  }

  degree(id: string): number {
    return this.current()?.degree(id) ?? 0;
  }

  neighbors(id: string): GraphNode[] {
    return this.current()?.neighborsOf(id) ?? [];
  }

  edgesOf(id: string): ResolvedEdge[] {
    return this.current()?.edgesOf(id) ?? [];
  }

  // ---- Export

  /**
   * Renders the whole graph (not only what is on screen) to an image, as it looks now. Resolves to a Blob:
   * `URL.createObjectURL(blob)` shows it in an `<Image>`, `Clipboard.writeImage` or `Share` take it.
   */
  async toImage(options: ToImageOptions = {}): Promise<Blob> {
    const first = this.current();
    if (!first) throw new Error("GraphController.toImage: no GraphView is attached");
    // A large graph still loading: draw it once it is shown, not the one it replaces; reject if unmounted meanwhile.
    await new Promise<void>((resolve, reject) =>
      first.whenLoaded(resolve, () => reject(new Error("GraphController.toImage: no GraphView is attached"))),
    );
    const engine = this.engine;
    const theme = this.theme();
    if (!engine || !theme) throw new Error("GraphController.toImage: no GraphView is attached");
    const scale = resolveScale(options.scale);
    const { k, tx, ty, width, height } = imageFrame(engine.graphBounds(), options);
    const canvas = new OffscreenCanvas(width, height);
    const cx = canvas.getContext("2d");
    if (!cx) throw new Error("GraphController.toImage: 2D canvas context unavailable");
    // Draw with a viewport over the whole graph, then put the view's own back. This all happens in one call,
    // so no frame sees the borrowed viewport.
    const saved = { k: engine.k, tx: engine.tx, ty: engine.ty, w: engine.width, h: engine.height, hovered: engine.hovered };
    engine.k = k;
    engine.tx = tx;
    engine.ty = ty;
    engine.width = width;
    engine.height = height;
    engine.hovered = null;
    try {
      renderGraph(cx, engine, { ...theme, background: options.background ?? theme.background }, width, height, { path: (d) => new Path2D(d) });
    } finally {
      engine.k = saved.k;
      engine.tx = saved.tx;
      engine.ty = saved.ty;
      engine.width = saved.w;
      engine.height = saved.h;
      engine.hovered = saved.hovered;
      engine.dirty = true;
    }
    return canvas.convertToBlob({ type: options.type ?? "image/png", scale });
  }

}

const NSH_MAX_SIDE_PX = 16_384;
const NSH_MAX_PIXELS = 64 * 1024 * 1024;
const MOBILE_WEB_MAX_PIXELS = 16 * 1024 * 1024;

function resolveScale(scale: number | undefined): number {
  return scale !== undefined && Number.isFinite(scale) && scale > 0 ? scale : 2;
}

function defaultMaxPixels(): number {
  return platform.os === "web" && !platform.desktop ? MOBILE_WEB_MAX_PIXELS : NSH_MAX_PIXELS;
}

/**
 * Where `toImage` draws a graph with these node bounds (null: no nodes): the zoom, the offset and the canvas
 * size in points. Zoom 1, with room for captions under the nodes and `padding` around, unless the image would
 * pass `maxSize` pixels on a side or `maxPixels` total area at `scale`: then the graph is drawn as large as fits.
 */
export function imageFrame(bounds: GraphBounds | null, options: ToImageOptions = {}) {
  const rawPadding = options.padding !== undefined && Number.isFinite(options.padding) ? Math.max(0, options.padding) : 40;
  const scale = resolveScale(options.scale);
  const rawMaxSide = options.maxSize !== undefined && Number.isFinite(options.maxSize) && options.maxSize > 0 ? options.maxSize : 8192;
  const maxSidePx = Math.min(rawMaxSide, NSH_MAX_SIDE_PX);
  const rawMaxPixels =
    options.maxPixels !== undefined && Number.isFinite(options.maxPixels) && options.maxPixels > 0
      ? options.maxPixels
      : defaultMaxPixels();
  const maxPixels = Math.min(rawMaxPixels, NSH_MAX_PIXELS);

  const maxPointsSide = Math.max(1, Math.floor(maxSidePx / scale));
  const maxPointsArea = Math.max(1, Math.floor(maxPixels / (scale * scale)));
  const maxPadBySide = Math.max(0, Math.floor((maxPointsSide - 1) / 2));
  const maxPadByArea = Math.max(0, Math.floor((Math.floor(Math.sqrt(maxPointsArea)) - 1) / 2));
  const padding = Math.min(rawPadding, maxPadBySide, maxPadByArea);

  const b = bounds ?? { x0: 0, y0: 0, x1: 0, y1: 0 };
  const x0 = b.x0;
  const y0 = b.y0 - 4;
  const gw = Math.max(0, b.x1 - x0);
  const gh = Math.max(0, b.y1 + 20 - y0);
  const room = Math.max(1, maxPointsSide - padding * 2);
  let k = Math.min(1, room / Math.max(gw, 1e-6), room / Math.max(gh, 1e-6));

  // Ensure total pixel area stays within `maxPixels` (NSH's 64 MP quota / mobile WebKit's 16 MP cap).
  if ((gw * k + padding * 2) * (gh * k + padding * 2) > maxPointsArea) {
    const A = gw * gh;
    const B = 2 * padding * (gw + gh);
    const C = 4 * padding * padding - maxPointsArea;
    if (A > 0) {
      const disc = Math.max(0, B * B - 4 * A * C);
      k = Math.min(k, Math.max(0, (-B + Math.sqrt(disc)) / (2 * A)));
    } else if (B > 0) {
      k = Math.min(k, Math.max(0, -C / B));
    }
  }

  let width = Math.max(1, Math.min(maxPointsSide, Math.ceil(gw * k + padding * 2 - 1e-9)));
  let height = Math.max(1, Math.min(maxPointsSide, Math.ceil(gh * k + padding * 2 - 1e-9)));
  while (width * height > maxPointsArea && (width > 1 || height > 1)) {
    if (width >= height && width > 1) width--;
    else if (height > 1) height--;
  }
  return {
    k,
    tx: padding - x0 * k,
    ty: padding - y0 * k,
    width,
    height,
  };
}

/** Makes a controller to pass to `<GraphView controller={…}>`. */
export function createGraphController(): GraphController {
  return new GraphController();
}
