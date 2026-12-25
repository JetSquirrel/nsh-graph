/**
 * `<GraphView>`: an interactive network graph drawn on a native canvas.
 *
 * Drag the background to pan, drag a node to move it, scroll / pinch to zoom, tap to select, double-tap
 * (or Enter) to activate a node, right-click for a context menu, and use the arrow keys to walk the graph
 * when it has the keyboard focus.
 */
import {
  Canvas,
  Path2D,
  cleanup,
  colorScheme,
  computed,
  effect,
  lifecycle,
  platform,
  reduceMotion,
  signal,
  token,
  untracked,
  View,
  type JSX,
  type ContextMenuEvent,
  type GestureResponderEvent,
  type KeyEvent,
  type Modifiers,
  type MouseEvent,
  type PinchEvent,
  type Point,
  type PointerType,
  type StyleProp,
  type TouchPoint,
  type ViewRef,
  type ViewStyle,
  type WheelEvent,
} from "nsh";
import type { GraphController } from "./controller";
import { GraphEngine, type EngineOptions } from "./engine";
import { OTHER, PALETTE_DARK, PALETTE_LIGHT, withAlpha } from "./palette";
import { renderGraph, type RenderTheme } from "./render";
import { GraphTooltip } from "./GraphTooltip";
import { tooltipInfo, type TooltipTarget } from "./tooltip";
import type {
  ColorBy,
  ForceConfig,
  GraphColors,
  GraphDataInput,
  GraphGroup,
  GraphNode,
  HierarchicalConfig,
  HitTarget,
  LabelMode,
  LayoutKind,
  NodeSizing,
  Selection,
} from "./types";

export interface GraphViewProps<N = unknown, E = unknown> {
  /** What to show. Changes are merged by id: nodes keep their positions, pins and selection. */
  data: GraphDataInput<N, E>;
  /** An imperative handle: fit, zoom, select, pin, export (`createGraphController()`). */
  controller?: GraphController;

  /** Default "force". Switching animates the nodes to their new places. */
  layout?: LayoutKind;
  /** Force layout settings (d3-force's). */
  force?: Partial<ForceConfig>;
  /** Hierarchical layout settings. */
  hierarchical?: Partial<HierarchicalConfig>;

  /** Default: by degree, 14 to 30 points. */
  nodeSizing?: NodeSizing;
  /** What node colors stand for. Default "category". */
  colorBy?: ColorBy;
  /** When captions are drawn. Default "auto". */
  labelMode?: LabelMode;
  /** Arrow heads on edges. Default true. */
  arrows?: boolean;
  /** Edge captions along the edges. Default false. */
  edgeLabels?: boolean;
  /** Outlines around each group of nodes. Default false. */
  groupHulls?: boolean;
  /** Dropped nodes stay pinned. Default false. */
  stickyDrag?: boolean;
  /**
   * Several nodes can be selected: Shift-, Ctrl- or ⌘-click adds or removes a node, Shift-drag on the
   * background draws a selection box, Shift + arrow keys add the next node, and Ctrl/⌘ + A selects all.
   * Dragging one of the selected nodes moves them all. Default true.
   */
  multiSelect?: boolean;
  /** Default 0.05. */
  minZoom?: number;
  /** Default 6. */
  maxZoom?: number;
  /**
   * Settle without animating: the layout runs in short slices and shows its progress twice a second.
   * Default: the system setting.
   */
  reduceMotion?: boolean;

  /** Colors over the theme's. */
  colors?: GraphColors;
  /** Caption font family. Default "system-ui". */
  fontFamily?: string;

  /** The selection changed (a tap, the keyboard, or the controller). */
  onSelectionChange?: (selection: Selection<N, E>) => void;
  /** A node was double-tapped, double-clicked, or Enter was pressed on it: expand it, open it. */
  onNodeActivate?: (node: GraphNode<N>) => void;
  /**
   * A group was collapsed into a super node or expanded: by the controller, or by double-tapping (or
   * pressing Enter on) a super node, which expands it.
   */
  onGroupToggle?: (group: GraphGroup<N>, collapsed: boolean) => void;
  /** The pointer moved onto a node or edge, or off it (null). Desktops and the web. */
  onHover?: (target: HitTarget<N, E> | null) => void;
  /**
   * A card beside the pointer over a node, edge, group or bundle: what it is, its caption, and how many
   * relationships or members it has. Desktops and the web (there is no hover on touch). Default true.
   */
  tooltips?: boolean;
  /**
   * The tooltip's content in place of the built-in card; null shows none for that target. Return a
   * `<GraphTooltip>` to keep the card's look with lines of your own.
   */
  tooltip?: (target: TooltipTarget<N, E>) => JSX.Element | null;
  /** A context menu was asked for over a node, an edge or the background. Open one with `Menu.popup(items, e.pagePosition)`. */
  onContextMenu?: (target: HitTarget<N, E>, e: { position: Point; pagePosition: Point }) => void;

  style?: StyleProp<ViewStyle>;
  class?: string;
  testID?: string;
  /** What screen readers call the graph; its size and selection are added. Default "Graph". */
  accessibilityLabel?: string;
}

const KEYS = [
  "up", "down", "left", "right", "enter", "escape",
  "plus", "minus", "shift+plus", "shift+minus", "0", "p", "shift+p",
  "shift+up", "shift+down", "shift+left", "shift+right", "mod+a",
] as const;
const TAP_SLOP = 5;
/** Lets the renderer draw the Rust painter's batches (SVG path data). */
const PATHS = { path: (d: string) => new Path2D(d) };
const HIT_SLOP_TOUCH = 8;
const HIT_SLOP_FINE = 2;
const DOUBLE_TAP_MS = 350;
const DOUBLE_TAP_DIST_TOUCH = 24;
const DOUBLE_TAP_DIST_FINE = 14;
/**
 * Past this many nodes + edges, data loads a slice at a time (`GraphEngine.setDataAsync`): one call would
 * take over ~300 ms on QuickJS (a first load places the nodes by pivot MDS too), and on big graphs more than
 * the 2 s NSH allows a call into JS.
 */
const CHUNKED_LOAD = 8_000;
/** How long scrolling or pinching rests before the hover follows what came under the pointer, in ms. */
const HOVER_REST_MS = 80;
/** The tooltip's distance from the pointer, in points. */
const TIP_OFFSET = 14;

/** The canvas's accessibility hint: Shift adds to the selection only when the view allows several. */
export const keyboardHint = (multiSelect: boolean): string =>
  multiSelect
    ? "Arrow keys move between nodes, Shift adds them to the selection, Enter opens one, plus and minus zoom, 0 fits"
    : "Arrow keys move between nodes, Enter opens one, plus and minus zoom, 0 fits";

/** Hit-test slop matches pointer precision: generous on fingers, crisp (matching hover) on mouse and pen. */
const slopFor = (pointerType?: PointerType | null): number =>
  pointerType === "touch" ? HIT_SLOP_TOUCH : HIT_SLOP_FINE;

const doubleTapDistFor = (pointerType?: PointerType | null): number =>
  pointerType === "touch" ? DOUBLE_TAP_DIST_TOUCH : DOUBLE_TAP_DIST_FINE;

/**
 * Platform shortcut modifier (`⌘` on Apple platforms where Control-click is secondary click, `Ctrl` or `⌘`
 * in browsers, `Ctrl` on Windows/Linux).
 */
const isMod = (m?: Modifiers | null): boolean => {
  if (!m) return false;
  if (platform.os === "macos" || platform.os === "ios") return m.platform;
  if (platform.os === "web") return m.platform || m.control;
  return m.control;
};

/** What reading some props gave. NSH reports an error thrown in a `computed` even if its reader catches it. */
type Attempt<T> = { ok: true; value: T } | { ok: false; error: unknown };

function attempt<T>(read: () => T): Attempt<T> {
  try {
    return { ok: true, value: read() };
  } catch (error) {
    return { ok: false, error };
  }
}

/** Where the tooltip sits in the view: beside the pointer, on the side with room. */
type TipPlace = { left?: number; right?: number; top?: number; bottom?: number; maxWidth: number };

type Gesture = {
  mode: "pending-pan" | "pending-drag" | "pending-box" | "pan" | "drag" | "box" | "pinch";
  pointerType: PointerType;
  touchId: number;
  pinchIds: [number, number];
  /** Shift, Ctrl or ⌘ was held when the press began: a tap adds or removes, a drag on the background draws a box. */
  extend: boolean;
  /** Converts page coordinates to the canvas's: local = page - origin. */
  origin: Point;
  start: Point;
  last: Point;
  startTime: number;
  node: number;
  /**
   * The pressed node's id: its index can change before the drag starts (a load committing, a group
   * collapsing), so the drag looks it up again.
   */
  nodeId: string | null;
  moved: boolean;
  pinchDistance: number;
  pinchCenter: Point;
};

export function GraphView<N = unknown, E = unknown>(props: GraphViewProps<N, E>) {
  const engine = new GraphEngine();
  let canvasRef: ViewRef | null = null;
  let raf: number | undefined;
  let gesture: Gesture | null = null;
  let lastTap: { time: number; x: number; y: number; node: string | null } | null = null;
  let lastTouchEnd = 0;
  let lastZoom = NaN;
  let lastSettling = false;

  // Bumped to redraw the canvas.
  const frame = signal(0);
  // Bumped when the data or options change (what the legend and the accessibility label read).
  const dataVersion = signal(0);
  const selection = signal<Selection>(null);
  const multi = () => props.multiSelect ?? true;
  // The tooltip: what the pointer is over (set as the hover changes), and where it goes (as the pointer
  // moves; null hides it: the pointer left, pressed, or the graph moved under it).
  const tipTarget = signal<TooltipTarget | null>(null);
  const tipPlace = signal<TipPlace | null>(null);

  const theme = computed<RenderTheme>(() => {
    const c = props.colors ?? {};
    const dark = colorScheme() === "dark";
    const fg = token("foreground");
    const muted = token("muted-foreground");
    return {
      background: c.background ?? null,
      text: c.text ?? fg,
      surface: c.surface ?? c.background ?? token("background"),
      edge: c.edge ?? withAlpha(muted, dark ? 0.55 : 0.5),
      edgeHighlight: c.edgeHighlight ?? withAlpha(fg, 0.85),
      edgeText: c.edgeText ?? muted,
      selection: c.selection ?? token("primary"),
      palette: c.palette ?? (dark ? PALETTE_DARK : PALETTE_LIGHT),
      other: c.other ?? OTHER,
      fontFamily: props.fontFamily ?? "system-ui",
      // Edges take their nodes' colors unless the app gave them one.
      edgeTint: c.edge === undefined,
    };
  });

  // False once the view unmounts: nothing may wake the frame loop after that (a load finishing, say).
  let alive = true;
  const wake = () => {
    if (alive && raf === undefined && untracked(lifecycle) !== "background") {
      raf = requestAnimationFrame(loop);
    }
  };

  const report = () => {
    const c = props.controller;
    if (!c) return;
    const settling = engine.animating;
    if (engine.k === lastZoom && settling === lastSettling) return;
    c._report({ zoom: engine.k, settling });
    lastZoom = engine.k;
    lastSettling = settling;
  };

  const loop = (time: number) => {
    raf = undefined;
    const more = engine.step(time);
    if (engine.consumeDirty()) frame.update((n) => n + 1);
    report();
    if (more || engine.dirty) wake();
  };

  /** Something changed: draw it on the next frame. */
  const invalidate = () => {
    engine.dirty = true;
    wake();
  };

  engine.onEvent = (e) => {
    if (e.type === "selection") {
      selection.set(e.selection);
      props.controller?._report({ selection: e.selection });
      props.onSelectionChange?.(e.selection as Selection<N, E>);
    } else if (e.type === "group") {
      untracked(() => {
        dataVersion.update((n) => n + 1);
        tipTarget.set(null); // what was hovered may be gone
      });
      props.onGroupToggle?.(e.group as GraphGroup<N>, e.collapsed);
    } else {
      untracked(() => tipTarget.set(e.target === null || e.target.kind === "background" ? null : e.target));
      props.onHover?.(e.target as HitTarget<N, E> | null);
    }
  };

  // ---- Props into the engine

  // Each is a new object whenever what it reads changes, so `applied…` tells whether the engine has it yet.
  const latestOptions = computed(() => attempt((): Partial<EngineOptions> => ({
    layout: props.layout ?? "force",
    force: props.force ?? {},
    hierarchical: props.hierarchical ?? {},
    nodeSizing: props.nodeSizing ?? { kind: "degree", min: 14, max: 30 },
    colorBy: props.colorBy ?? "category",
    labelMode: props.labelMode ?? "auto",
    arrows: props.arrows ?? true,
    edgeLabels: props.edgeLabels ?? false,
    groupHulls: props.groupHulls ?? false,
    stickyDrag: props.stickyDrag ?? false,
    minZoom: props.minZoom ?? 0.05,
    maxZoom: props.maxZoom ?? 6,
    reduceMotion: props.reduceMotion ?? reduceMotion(),
  })));
  const latestData = computed(() => attempt(() => props.data));
  let appliedOptions: Attempt<Partial<EngineOptions>> | null = null;
  let appliedData: Attempt<GraphDataInput<N, E>> | null = null;

  let lastColorBy: ColorBy | null = null;
  const applyOptions = (latest: Attempt<Partial<EngineOptions>>) => {
    if (latest === appliedOptions) return;
    if (!latest.ok) throw latest.error;
    appliedOptions = latest;
    const options = latest.value;
    untracked(() => {
      // While a large graph loads, the options wait for it: applying them now would finish the load in one
      // call (`setOptions` does), which on a big graph runs past the 2 s NSH allows. The graph on screen
      // keeps the options it has until then.
      engine.whenLoaded(() => {
        if (!alive) return;
        engine.setOptions(options);
        // The legend and the groups depend on colorBy, not on the other options.
        if (options.colorBy !== lastColorBy) {
          lastColorBy = options.colorBy!;
          dataVersion.update((n) => n + 1);
        }
        invalidate();
      });
    });
  };

  const applyData = (latest: Attempt<GraphDataInput<N, E>>) => {
    if (latest === appliedData) return;
    if (!latest.ok) throw latest.error;
    appliedData = latest;
    const d = latest.value;
    untracked(() => {
      const shown = () => {
        if (!alive) return;
        tipTarget.set(null); // a data change lets go of the hover
        dataVersion.update((n) => n + 1);
        invalidate();
      };
      if (d.nodes.length + d.edges.length > CHUNKED_LOAD) {
        tipTarget.set(null);
        engine.setDataAsync(d).then(shown, (err) => console.error("nsh-graph: loading the data failed", err));
        invalidate(); // the graph shown stays live meanwhile ("Loading…" when there is none yet)
      } else {
        engine.setData(d);
        shown();
      }
    });
  };

  effect(() => applyOptions(latestOptions()));
  effect(() => applyData(latestData()));

  /**
   * Applies the props an event handler has changed so far. NSH runs effects once the handler returns, but the
   * handler may already call the controller about the data it just gave (`data.set(…); graph.setPositions(…)`).
   */
  const sync = () =>
    untracked(() => {
      const options = latestOptions();
      const data = latestData();
      // The handler took away what the props read: the view is about to unmount. If not, the effects throw.
      if (!options.ok || !data.ok || !data.value) return;
      applyOptions(options);
      applyData(data);
    });

  effect(() => {
    const c = props.controller;
    if (!c) return;
    c._attach(engine, invalidate, () => untracked(theme), sync);
    untracked(() => c._report({ selection: selection(), zoom: engine.k, settling: engine.animating }));
    lastZoom = engine.k;
    cleanup(() => c._detach(engine));
  });

  // The legend and the groups follow the data, the palette, colorBy and collapsing.
  effect(() => {
    const t = theme();
    dataVersion();
    const c = props.controller;
    if (!c) return;
    c._report({ legend: engine.legend(t.palette, t.other), groups: engine.groups() });
  });

  // Pause the simulation loop and release active gestures while the app is backgrounded or minimized.
  let wasBackground = false;
  effect(() => {
    const state = lifecycle();
    if (state === "background") {
      wasBackground = true;
      if (raf !== undefined) {
        cancelAnimationFrame(raf);
        raf = undefined;
      }
      if (gesture) {
        if (gesture.mode === "drag") engine.dragEnd();
        if (gesture.mode === "box") engine.marqueeEnd();
        gesture = null;
      }
      untracked(() => tipPlace.set(null));
    } else if (wasBackground) {
      wasBackground = false;
      untracked(() => {
        if (engine.animating || engine.dirty) wake();
      });
    }
  });

  cleanup(() => {
    alive = false;
    cancelHoverAtRest();
    if (raf !== undefined) cancelAnimationFrame(raf);
    raf = undefined;
    engine.onEvent = null;
    engine.dispose();
  });

  // ---- Pointer and touch

  const local = (g: Gesture, t: { pageX: number; pageY: number }): Point => ({
    x: t.pageX - g.origin.x,
    y: t.pageY - g.origin.y,
  });

  const findTouch = (touches: TouchPoint[], id: number): TouchPoint | undefined => {
    for (let i = 0; i < touches.length; i++) {
      if (touches[i].identifier === id) return touches[i];
    }
    return undefined;
  };

  const startPinch = (g: Gesture, a: TouchPoint, b: TouchPoint) => {
    if (g.mode === "drag") engine.dragEnd();
    if (g.mode === "box") engine.marqueeEnd();
    const pa = local(g, a);
    const pb = local(g, b);
    g.mode = "pinch";
    g.moved = true;
    g.pinchIds = [a.identifier, b.identifier];
    g.pinchDistance = Math.max(1, Math.hypot(pb.x - pa.x, pb.y - pa.y));
    g.pinchCenter = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
  };

  const onGrant = (e: GestureResponderEvent) => {
    cancelHoverAtRest();
    const pt: PointerType = e.pointerType ?? "touch";
    if (pt === "touch") {
      if (engine.hoverAt(null)) invalidate();
    } else {
      canvasRef?.focus();
    }
    const origin = { x: e.pageX - e.locationX, y: e.pageY - e.locationY };
    const p = { x: e.locationX, y: e.locationY };
    const hit = engine.hitIndex(p.x, p.y, slopFor(pt));
    const m = e.modifiers;
    const extend = multi() && !!m && !m.altGraph && (m.shift || isMod(m));
    gesture = {
      mode: hit?.kind === "node" ? "pending-drag" : extend && m.shift ? "pending-box" : "pending-pan",
      pointerType: pt,
      touchId: e.identifier ?? 0,
      pinchIds: [0, 0],
      extend,
      origin,
      start: p,
      last: p,
      startTime: Date.now(),
      node: hit?.kind === "node" ? hit.index : -1,
      nodeId: hit?.kind === "node" ? engine.nodes[hit.index].id : null,
      moved: false,
      pinchDistance: 0,
      pinchCenter: p,
    };
    if (e.touches.length >= 2) startPinch(gesture, e.touches[0], e.touches[1]);
    tipPlace.set(null); // a press hides the tooltip until the pointer moves again
    return true; // keep scroll views around from taking the drag
  };

  const onMove = (e: GestureResponderEvent) => {
    const g = gesture;
    if (!g) return;
    if (e.touches.length >= 2) {
      const a = g.mode === "pinch" ? findTouch(e.touches, g.pinchIds[0]) : undefined;
      const b = g.mode === "pinch" ? findTouch(e.touches, g.pinchIds[1]) : undefined;
      if (!a || !b || a.identifier === b.identifier) {
        startPinch(g, e.touches[0], e.touches[1]);
        invalidate();
        return;
      }
      const pa = local(g, a);
      const pb = local(g, b);
      const distance = Math.max(1, Math.hypot(pb.x - pa.x, pb.y - pa.y));
      const center = { x: (pa.x + pb.x) / 2, y: (pa.y + pb.y) / 2 };
      engine.holdLayout();
      engine.panBy(center.x - g.pinchCenter.x, center.y - g.pinchCenter.y);
      engine.zoomAt(distance / g.pinchDistance, center.x, center.y);
      g.pinchDistance = distance;
      g.pinchCenter = center;
      invalidate();
      return;
    }
    const activeTouch = e.touches.length === 1 ? e.touches[0] : e;
    const p = local(g, activeTouch);
    if (g.mode === "pinch") {
      // One finger left of a pinch: re-anchor to this finger before panning on later moves.
      g.mode = "pan";
      g.touchId = activeTouch.identifier ?? g.touchId;
      g.last = p;
      return;
    }
    if (activeTouch.identifier !== undefined && activeTouch.identifier !== g.touchId) {
      g.touchId = activeTouch.identifier;
      g.last = p;
      return;
    }
    if (!g.moved && Math.hypot(p.x - g.start.x, p.y - g.start.y) > TAP_SLOP) {
      g.moved = true;
      if (g.mode === "pending-drag") {
        const index = g.nodeId === null ? -1 : engine.drawnIndex(g.nodeId);
        if (index >= 0) {
          g.mode = "drag";
          g.node = index;
          engine.dragStart(index);
          engine.hoverAt(null);
        } else {
          g.mode = "pan"; // the node went away under the finger
        }
      } else if (g.mode === "pending-pan") {
        g.mode = "pan";
      } else if (g.mode === "pending-box") {
        g.mode = "box";
        engine.hoverAt(null);
        engine.marqueeStart(g.start.x, g.start.y, true);
      }
    }
    if (g.mode === "drag") {
      engine.dragMove(p.x, p.y);
      invalidate();
    } else if (g.mode === "box") {
      engine.marqueeMove(p.x, p.y);
      invalidate();
    } else if (g.mode === "pan") {
      engine.holdLayout();
      engine.panBy(p.x - g.last.x, p.y - g.last.y);
      invalidate();
    }
    g.last = p;
  };

  const onRelease = (e: GestureResponderEvent) => {
    const g = gesture;
    gesture = null;
    if (!g) return;
    if (g.pointerType === "touch") lastTouchEnd = Date.now();
    if (g.mode === "drag") {
      engine.dragEnd();
      invalidate();
      return;
    }
    if (g.mode === "box") {
      engine.marqueeEnd();
      invalidate();
      return;
    }
    if (g.moved || Date.now() - g.startTime > 600) return;
    if (g.extend) extendTap(local(g, e), g.pointerType);
    else tap(local(g, e), g.pointerType);
  };

  const onTerminate = () => {
    if (gesture?.pointerType === "touch") lastTouchEnd = Date.now();
    if (gesture?.mode === "drag") engine.dragEnd();
    if (gesture?.mode === "box") engine.marqueeEnd();
    gesture = null;
    invalidate();
  };

  /** A tap with Shift, Ctrl or ⌘ held: a node joins the selection or leaves it; the background keeps it. */
  const extendTap = (p: Point, pt: PointerType) => {
    lastTap = null;
    engine.extendSelectAt(p.x, p.y, slopFor(pt));
    invalidate();
  };

  const tap = (p: Point, pt: PointerType) => {
    const target = engine.selectAt(p.x, p.y, slopFor(pt));
    const id = target.kind === "node" ? target.node.id : target.kind === "group" ? engine.superId(target.group.id) : null;
    const time = Date.now();
    const double =
      lastTap !== null &&
      time - lastTap.time < DOUBLE_TAP_MS &&
      Math.hypot(p.x - lastTap.x, p.y - lastTap.y) < doubleTapDistFor(pt) &&
      lastTap.node === id;
    lastTap = double ? null : { time, x: p.x, y: p.y, node: id };
    if (double && target.kind === "node") props.onNodeActivate?.(target.node as GraphNode<N>);
    else if (double && target.kind === "group") engine.setGroupsCollapsed([target.group.id], false);
    invalidate();
  };

  const onWheel = (e: WheelEvent) => {
    const m = e.modifiers;
    engine.holdLayout();
    if (e.deltaMode === "lines") {
      if (e.delta.y !== 0) {
        const lines = Math.max(-3, Math.min(3, e.delta.y));
        engine.zoomAt(Math.exp(-lines * 0.08), e.position.x, e.position.y);
      } else if (e.delta.x !== 0) {
        const lines = Math.max(-3, Math.min(3, e.delta.x));
        engine.panBy(-lines * 24, 0);
      }
    } else if (m.control || m.platform) {
      // A touchpad pinch on Windows and most browsers, or Ctrl/⌘ + scroll.
      engine.zoomAt(Math.exp(-e.delta.y * 0.01), e.position.x, e.position.y);
    } else {
      engine.panBy(-e.delta.x, -e.delta.y);
    }
    hoverAtRest(e.position);
    invalidate();
  };

  const onPinch = (e: PinchEvent) => {
    if (e.delta === 0) return;
    engine.holdLayout();
    engine.zoomAt(Math.max(0.1, 1 + e.delta), e.position.x, e.position.y);
    hoverAtRest(e.position);
    invalidate();
  };

  let hoverTimer: ReturnType<typeof setTimeout> | undefined;
  const cancelHoverAtRest = () => {
    if (hoverTimer !== undefined) clearTimeout(hoverTimer);
    hoverTimer = undefined;
  };
  /**
   * The graph moves under the pointer at p: hover (and the tooltip) follow what is under it once it rests. Doing so
   * at every event would search the whole graph each time, and light up whatever passes by.
   */
  const hoverAtRest = (p: Point) => {
    cancelHoverAtRest();
    if (gesture) return;
    tipPlace.set(null);
    hoverTimer = setTimeout(() => {
      hoverTimer = undefined;
      if (alive && !gesture && hoverAt(p)) invalidate();
    }, HOVER_REST_MS);
  };

  /**
   * Hovers what is under the pointer at p (view coordinates), and puts the tooltip beside it. Returns
   * whether the hover changed (only then does the canvas need drawing again).
   */
  const hoverAt = (p: Point): boolean => {
    const changed = engine.hoverAt(p.x, p.y);
    if (engine.hovered === null) {
      tipPlace.set(null);
      return changed;
    }
    const w = engine.width;
    const h = engine.height;
    const margin = 8;
    const spaceRight = w - p.x - TIP_OFFSET - margin;
    const spaceLeft = p.x - TIP_OFFSET - margin;
    const placeLeft = spaceRight < 220 && spaceLeft > spaceRight;
    const roomX = Math.max(120, placeLeft ? spaceLeft : spaceRight);
    // On the side with more room, constrained to fit narrow mobile/split viewports.
    tipPlace.set({
      ...(placeLeft ? { right: Math.max(margin, w - p.x + TIP_OFFSET) } : { left: Math.max(margin, p.x + TIP_OFFSET) }),
      ...(p.y > h * 0.7 && p.y > 100 ? { bottom: Math.max(margin, h - p.y + TIP_OFFSET) } : { top: Math.max(margin, p.y + TIP_OFFSET) }),
      maxWidth: Math.min(280, roomX),
    });
    return changed;
  };

  const onMouseMove = (e: MouseEvent) => {
    if (e.pointerType === "touch") return;
    if (platform.os === "web" && Date.now() - lastTouchEnd < 350) return;
    if (gesture) {
      // Recover if a mouse/pen button was released outside the window (no onResponderRelease reported).
      if (gesture.pointerType !== "touch" && e.pressedButton === null) onTerminate();
      else return;
    }
    if (e.pressedButton !== null) return;
    cancelHoverAtRest();
    if (hoverAt(e.position)) invalidate();
  };

  const onMouseLeave = () => {
    cancelHoverAtRest();
    tipPlace.set(null);
    if (engine.hoverAt(null)) invalidate();
  };

  const onContextMenu = (e: ContextMenuEvent) => {
    if (gesture) {
      if (gesture.mode === "drag") engine.dragEnd();
      if (gesture.mode === "box") engine.marqueeEnd();
      gesture = null;
    }
    tipPlace.set(null); // the menu takes over
    if (e.pointerType === null) {
      // Keyboard (Shift+F10, Menu key) or assistive technology: e.position is the view's bottom-start corner,
      // not a pointer location. Target the current selection (if any) and anchor at its screen position.
      const sel = engine.selection();
      const target: HitTarget = sel
        ? sel.kind === "node"
          ? { kind: "node", node: sel.node }
          : sel
        : { kind: "background" };
      let pos = e.position;
      if (sel) {
        let gp: Point | undefined;
        if (sel.kind === "node") gp = engine.position(sel.node.id);
        else if (sel.kind === "group") gp = engine.position(engine.superId(sel.group.id));
        else {
          const edge = sel.kind === "edge" ? sel.edge : sel.edges[0];
          const a = edge ? engine.position(edge.from) : undefined;
          const b = edge ? engine.position(edge.to) : undefined;
          if (a && b) gp = { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 };
        }
        if (gp) {
          const sp = engine.graphToScreen(gp.x, gp.y);
          pos = {
            x: Math.max(0, Math.min(engine.width, sp.x)),
            y: Math.max(0, Math.min(engine.height, sp.y)),
          };
        }
      } else if (engine.width > 0 && engine.height > 0) {
        pos = { x: engine.width / 2, y: engine.height / 2 };
      }
      const pagePos = {
        x: e.pagePosition.x + (pos.x - e.position.x),
        y: e.pagePosition.y + (pos.y - e.position.y),
      };
      invalidate();
      props.onContextMenu?.(target as HitTarget<N, E>, { position: pos, pagePosition: pagePos });
      return;
    }
    const target = engine.selectForContextMenu(e.position.x, e.position.y, slopFor(e.pointerType));
    invalidate();
    props.onContextMenu?.(target as HitTarget<N, E>, { position: e.position, pagePosition: e.pagePosition });
  };

  // ---- Keyboard

  /** Selects a node from the keyboard; with `extend` (Shift) it joins the selection. */
  const selectNode = (node: GraphNode | null, extend = false) => {
    if (!node) return;
    const group = engine.groupOfSuper(node.id);
    if (group !== null) engine.setSelected({ kind: "group", id: group });
    else if (extend && multi()) engine.selectNodes([node.id], "add");
    else engine.setSelected({ kind: "node", id: node.id });
    const p = engine.position(node.id)!;
    const s = engine.graphToScreen(p.x, p.y);
    const margin = 48;
    if (s.x < margin || s.y < margin || s.x > engine.width - margin || s.y > engine.height - margin) {
      engine.autoFit = false;
      engine.centerOn(p.x, p.y);
    }
    invalidate();
  };

  const onKeyDown = (e: KeyEvent) => {
    const m = e.modifiers;
    const shift = !!m?.shift;
    const alt = !!(m?.alt || m?.altGraph);
    if (!alt && isMod(m) && (e.key === "a" || e.key === "A" || e.code === "KeyA")) {
      if (multi()) engine.selectNodes(engine.nodeIds());
      return invalidate();
    }
    // Leave Ctrl/⌘/Alt/AltGr chords (e.g. Print, browser zoom, back/forward, AltGr characters) to the host.
    if (m?.control || m?.platform || alt) return;
    switch (e.key) {
      case "ArrowLeft": return selectNode(engine.nearestInDirection(-1, 0), shift);
      case "ArrowRight": return selectNode(engine.nearestInDirection(1, 0), shift);
      case "ArrowUp": return selectNode(engine.nearestInDirection(0, -1), shift);
      case "ArrowDown": return selectNode(engine.nearestInDirection(0, 1), shift);
      case "Enter": {
        const sel = engine.selection();
        if (sel?.kind === "node") props.onNodeActivate?.(sel.node as GraphNode<N>);
        else if (sel?.kind === "group") {
          engine.setGroupsCollapsed([sel.group.id], false);
          invalidate();
        }
        return;
      }
      case "Escape":
        engine.setSelected(null);
        return invalidate();
      case "=":
      case "+":
        engine.zoomBy(1.3);
        return invalidate();
      case "-":
      case "_":
        engine.zoomBy(1 / 1.3);
        return invalidate();
      case "0":
        engine.fit(true);
        return invalidate();
    }
    if (e.key === "p" || e.key === "P" || e.code === "KeyP") {
      // Every selected node follows the primary one: pinned if it was not, else released.
      const sel = engine.selection();
      if (sel?.kind === "node") {
        const pin = !engine.isPinned(sel.node.id);
        for (const n of sel.nodes) engine.setPinned(n.id, pin);
      } else if (sel?.kind === "group") {
        const id = engine.superId(sel.group.id);
        engine.setPinned(id, !engine.isPinned(id));
      }
      invalidate();
    }
  };

  // ---- Accessibility

  const label = () => {
    const base = props.accessibilityLabel ?? "Graph";
    dataVersion();
    const sel = selection();
    const what =
      sel?.kind === "node" && sel.nodes.length > 1
        ? `, ${sel.nodes.length} nodes selected`
        : sel?.kind === "node"
        ? `, selected ${sel.node.caption ?? sel.node.id}`
        : sel?.kind === "edge"
          ? `, selected ${sel.edge.caption ?? "edge"}`
        : sel?.kind === "group"
          ? `, selected group ${sel.group.label} of ${sel.group.nodes.length} nodes, collapsed`
        : sel?.kind === "bundle"
          ? `, selected ${sel.edges.length} edges`
          : "";
    const collapsed = engine.supersShown;
    const groups = collapsed > 0 ? `, ${collapsed} ${collapsed === 1 ? "group" : "groups"} collapsed` : "";
    return `${base}: ${engine.nodeCount} nodes, ${engine.edgeCount} edges${groups}${what}`;
  };

  // ---- Tooltip

  /** What the tooltip shows: the hovered target while the pointer is still over the graph and not pressing. */
  const tip = () => {
    if (!(props.tooltips ?? true)) return null;
    const target = tipTarget();
    return target !== null && tipPlace() !== null ? target : null;
  };
  const tipContent = (target: TooltipTarget) => {
    if (props.tooltip) return props.tooltip(target as TooltipTarget<N, E>);
    const t = theme();
    return <GraphTooltip {...tooltipInfo(engine, target, t.palette, t.other)} />;
  };

  return (
    <View style={[{ flex: 1 }, props.style]} class={props.class}>
      <View style={{ flex: 1, position: "relative", overflow: "hidden" }}>
        {canvas()}
        <If when={tip()}>
          {(target) => (
            <View
              style={{ position: "absolute", pointerEvents: "none", ...tipPlace() }}
              accessibilityElementsHidden
              importantForAccessibility="no-hide-descendants"
            >
              {tipContent(target())}
            </View>
          )}
        </If>
      </View>
    </View>
  );

  function canvas() {
    return (
      <Canvas
        ref={(el) => {
          canvasRef = el;
        }}
        style={{ flex: 1 }}
        focusVisibleStyle={{ outlineWidth: 2, outlineColor: token("ring"), outlineOffset: -2 }}
        testID={props.testID}
        role="image"
        accessibilityLabel={label()}
        accessibilityHint={keyboardHint(multi())}
        focusable
        captureKeys={KEYS}
        onKeyDown={onKeyDown}
        onStartShouldSetResponder={() => true}
        onMoveShouldSetResponder={() => true}
        onResponderTerminationRequest={() => false}
        onResponderGrant={onGrant}
        onResponderMove={onMove}
        onResponderRelease={onRelease}
        onResponderTerminate={onTerminate}
        onWheel={onWheel}
        onPinch={onPinch}
        onMouseMove={onMouseMove}
        onMouseLeave={onMouseLeave}
        onContextMenu={onContextMenu}
        draw={(cx, size) => {
          frame();
          const t = theme();
          engine.setSize(size.width, size.height);
          if (engine.loading && engine.nodes.length === 0) {
            if (t.background) {
              cx.fillStyle = t.background;
              cx.fillRect(0, 0, size.width, size.height);
            }
            cx.fillStyle = t.text;
            cx.font = `13px ${t.fontFamily}`;
            cx.textAlign = "center";
            cx.textBaseline = "middle";
            cx.fillText("Loading…", size.width / 2, size.height / 2);
            engine.dirty = false;
            return;
          }
          const drawStart = performance.now();
          renderGraph(cx, engine, t, size.width, size.height, PATHS);
          engine.lastDrawMs = performance.now() - drawStart;
          engine.dirty = false;
          // The first draw (or a resize) may have fitted the view or started an animation: keep the loop in step.
          if (engine.animating || engine.k !== lastZoom || engine.animating !== lastSettling) {
            untracked(() => {
              report();
              if (engine.animating) wake();
            });
          }
        }}
      />
    );
  }
}
