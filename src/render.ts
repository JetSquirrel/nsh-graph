/**
 * Draws a `GraphEngine` with a Canvas 2D context: community hulls, edges (batched by state) with arrows,
 * nodes with selection and hover rings, and captions. Captions and edge labels are drawn in screen space
 * so they stay the same size at every zoom.
 */
import type { GraphEngine, NodeColors } from "./engine";
import { roundedHullPath, convexHull, hullTop, type EdgeShape } from "./geometry";
import { inkOn, withAlpha } from "./palette";

/** The part of `CanvasRenderingContext2D` the renderer uses (NSH's `<Canvas>` and `OffscreenCanvas` give it). */
export interface Ctx2D {
  save(): void;
  restore(): void;
  translate(x: number, y: number): void;
  scale(x: number, y: number): void;
  rotate(a: number): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  quadraticCurveTo(cpx: number, cpy: number, x: number, y: number): void;
  bezierCurveTo(c1x: number, c1y: number, c2x: number, c2y: number, x: number, y: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number, ccw?: boolean): void;
  closePath(): void;
  /** `path`: a `Path2D` (only passed when `renderGraph` is given `paths`). */
  fill(path?: any): void;
  stroke(path?: any): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number, maxWidth?: number): void;
  strokeText(text: string, x: number, y: number, maxWidth?: number): void;
  measureText(text: string): { width: number };
  fillStyle: unknown;
  strokeStyle: unknown;
  lineWidth: unknown;
  lineCap: "butt" | "round" | "square";
  lineJoin: "miter" | "round" | "bevel";
  globalAlpha: unknown;
  font: string;
  textAlign: "start" | "end" | "left" | "right" | "center";
  textBaseline: "alphabetic" | "top" | "hanging" | "middle" | "ideographic" | "bottom";
}

/** The resolved colors and font the renderer draws with. */
export interface RenderTheme {
  background: string | null;
  text: string;
  surface: string;
  edge: string;
  edgeHighlight: string;
  edgeText: string;
  selection: string;
  palette: readonly string[];
  other: string;
  fontFamily: string;
  /**
   * Edges take their source node's color, faint (fainter the more edges there are), instead of `edge`.
   * Highlighted and custom-colored edges keep their own.
   */
  edgeTint?: boolean;
}

/** Past this many node colors, edges are not tinted: one batch per color would cost more than it shows. */
const MAX_TINTS = 16;

/** The opacity of tinted edges: about 0.5 with few edges, down to 0.14 in a dense graph. */
export function tintAlpha(edgeCount: number): number {
  return Math.min(0.5, Math.max(0.14, 0.5 * Math.sqrt(800 / Math.max(800, edgeCount))));
}

const DIM = 0.18;
/** Edges that are not highlighted are captioned from this zoom on. */
const MIN_EDGE_TEXT_ZOOM = 0.55;
/** An edge caption whose middle is further than this outside the view (in points) does not reach into it. */
const EDGE_TEXT_REACH = 100;
/** Nodes are drawn at least this big (radius, in screen points), so a graph seen whole still shows its colors. */
const MIN_NODE_PX = 1.75;
/** A super node's inner ring: how far inside its edge, and how wide, in graph units (it zooms with the node). */
const SUPER_RING_INSET = 5;
const SUPER_RING_WIDTH = 2;
/**
 * Text widths by font and text, one cache per `measureText`: NSH hands `<Canvas>` a new context every draw,
 * but they share one `measureText`, so widths carry from frame to frame; a context that measures differently
 * (a test's fake) has a function of its own and so a cache of its own.
 */
const widthCaches = new WeakMap<object, Map<string, number>>();
/** Scratch space for `renderGraph`: the straight edges' arrow tips (x, y and angle per edge). */
let tipBuffer = new Float64Array(0);

function measure(cx: Ctx2D, font: string, text: string): number {
  const by = cx.measureText;
  let cache = widthCaches.get(by);
  if (!cache) widthCaches.set(by, (cache = new Map()));
  const key = font + String.fromCharCode(0xe000) + text;
  let w = cache.get(key);
  if (w === undefined) {
    if (cache.size > 4000) cache.clear();
    w = cx.measureText(text).width;
    if (Number.isFinite(w) && w >= 0) cache.set(key, w);
    else w = 0;
  }
  return w;
}

/** `truncate`'s results by `max`, then text: captions are truncated again every frame. */
const truncated = new Map<number, Map<string, string>>();

/** One line of at most `max` characters: control characters become spaces, and it never cuts a character in half. */
export function truncate(text: string, max = 28): string {
  let cache = truncated.get(max);
  if (!cache) truncated.set(max, (cache = new Map()));
  let line = cache.get(text);
  if (line === undefined) {
    if (cache.size > 4000) cache.clear();
    line = truncateLine(text, max);
    cache.set(text, line);
  }
  return line;
}

function truncateLine(text: string, max: number): string {
  const line = text.replace(/\p{Cc}+/gu, " ").trim();
  if (line.length <= max) return line;
  const chars = Array.from(line);
  if (chars.length <= max) return line;
  let cut = chars.slice(0, max - 1);
  // Do not end on a zero-width joiner or a variation selector (a half-built emoji).
  while (cut.length && /[\u200D\uFE0F]/.test(cut[cut.length - 1])) cut = cut.slice(0, -1);
  return cut.join("").trimEnd() + "…";
}

/** An edge's stroke width: its own when it is a positive number, else the default. */
export function strokeWidth(width: number | undefined): number {
  return width !== undefined && Number.isFinite(width) && width > 0 ? width : 1.5;
}

/**
 * What the Rust painter traced for an engine's last frame, as paths, with everything it was traced from. While only
 * the view moves (the user pans, or zooms a little), the next frame draws the same paths again instead of having
 * every edge and node traced, passed to JS and parsed anew.
 */
interface TracedPaths {
  painter: unknown;
  edges: unknown;
  nodes: unknown;
  colors: NodeColors;
  geometryVersion: number;
  tint: boolean;
  arrows: boolean;
  arrowLength: number;
  minR: number;
  decimals: number;
  states: Uint8Array;
  /** The focused nodes (the others are dimmed), or null. */
  focusNodes: ReadonlySet<number> | null;
  /** The part of the graph traced, in graph units: the view, or more once the view moves. */
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** By pass: the lines and arrow heads of the edges with the default look, each in several paths (`EDGES_PER_PATH`). */
  lines: unknown[][];
  heads: unknown[][];
  /** By color: those of pass 1 when tinted. */
  tintedLines: unknown[][];
  tintedHeads: unknown[][];
  /** By node batch: the circles, in several paths too, and the largest radius among them. */
  circles: unknown[][];
  largest: Float64Array;
}
const tracedPaths = new WeakMap<object, TracedPaths>();
/**
 * How much goes into one path. Stroking lines that cross each other costs Core Graphics more than their number
 * squared when they are one path: 10,000 edges in 7 paths took a minute on the CPU, in paths of up to 64 edges a
 * third of a second. NSH's macOS host paints a canvas on the CPU, on its main thread, until it has painted ten times
 * in a second, so a graph that takes longer than that to paint froze whenever a drag began after a pause.
 */
const EDGES_PER_PATH = 48;
/** The same in characters of path data (about 22 an edge, 50 a node: circles hardly cross, so more go together). */
const EDGE_PATH_CHARS = 1_000;
const NODE_PATH_CHARS = 8_000;

/** Cuts SVG path data into pieces of about `chars`, each starting at a subpath (`M`; the painter's are absolute). */
export function splitPath(d: string, chars: number): string[] {
  const out: string[] = [];
  let from = 0;
  while (from < d.length) {
    const next = d.length - from <= chars ? -1 : d.indexOf("M", from + chars);
    const to = next < 0 ? d.length : next;
    out.push(d.slice(from, to));
    from = to;
  }
  return out;
}
/** How far past the view paths are traced once it moves, as a share of its size: further is traced less often, but paints more. */
const TRACE_AHEAD = 0.2;
/** Paths traced for this many times the view's area or less are drawn again; more would paint mostly what is off screen. */
const MAX_TRACED_AREA = 6;

function sameSet(a: ReadonlySet<number> | null, b: ReadonlySet<number> | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.size !== b.size) return false;
  for (const x of a) if (!b.has(x)) return false;
  return true;
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** How `renderGraph` builds a path from SVG path data: `(d) => new Path2D(d)` with NSH's `Path2D`. */
export interface RenderPaths {
  path: (d: string) => unknown;
}

/**
 * Draws the graph. With `paths` and an engine that has the Rust painter (`setNativeBackend`), edges and
 * nodes are traced in Rust and drawn as a few paths; without, they are traced here, call by call.
 */
export function renderGraph(cx: Ctx2D, engine: GraphEngine, theme: RenderTheme, width: number, height: number, paths?: RenderPaths) {
  const { nodes, k, tx, ty, options } = engine;
  const edges = engine.drawnEdges;
  const eSource = edges.source;
  const eTarget = edges.target;
  const eBend = edges.bend;
  const native = engine.painter && paths ? { painter: engine.painter, path: paths.path } : null;
  if (theme.background) {
    cx.fillStyle = theme.background;
    cx.fillRect(0, 0, width, height);
  }
  if (nodes.length === 0) return;

  const colors = engine.nodeColors(theme.palette, theme.other);
  const { fills, distinct, rank } = colors;
  const focus = engine.focus();
  const selectedId = engine.selected;
  const selNode =
    selectedId?.kind === "node" ? engine.drawnIndex(selectedId.id)
    : selectedId?.kind === "group" ? engine.drawnIndex(engine.superId(selectedId.id))
    : -1;
  // Every selected node (the primary one among them); a selected member of a collapsed group rings its super node.
  const selNodes = new Set<number>();
  for (const id of engine.selectedNodes) {
    const i = engine.drawnIndex(id);
    if (i >= 0) selNodes.add(i);
  }
  if (selectedId?.kind === "group" && selNode >= 0) selNodes.add(selNode);
  const hoverNode = engine.hovered?.kind === "node" ? engine.hovered.index : -1;
  const hoverEdge = engine.hovered?.kind === "edge" ? engine.hovered.index : -1;
  // The selected edge or bundle (a map lookup: this runs every frame).
  const selEdge = engine.selectedEdgeIndex();

  // The part of the graph on screen, with room for the biggest node and loops.
  let maxR = 0;
  for (const n of nodes) if (n.r > maxR) maxR = n.r;
  const margin = maxR * 4 + 40;
  const vx0 = -tx / k - margin;
  const vy0 = -ty / k - margin;
  const vx1 = (width - tx) / k + margin;
  const vy1 = (height - ty) / k + margin;
  // Which nodes are in view. An edge with an end in view is too (`edgeMayTouch` says so for it), so only
  // edges with both ends out need the closer test.
  const inView = new Uint8Array(nodes.length);
  for (let i = 0; i < nodes.length; i++) {
    const x = nodes[i].x;
    const y = nodes[i].y;
    if (x >= vx0 && x <= vx1 && y >= vy0 && y <= vy1) inView[i] = 1;
  }
  const edgeVisible = (i: number) =>
    inView[eSource[i]] === 1 || inView[eTarget[i]] === 1 || engine.edgeMayTouch(i, vx0, vy0, vx1, vy1);
  const shape = (i: number) => engine.edgeShape(i);

  cx.save();
  cx.translate(tx, ty);
  cx.scale(k, k);
  cx.lineCap = "round";
  cx.lineJoin = "round";
  const px = 1 / k; // one screen point, in graph units
  // Rounded up to steps of about 19%, so it changes only now and then as the view zooms: when it changes, the
  // painter needs every radius again, instead of reusing the layout's positions as they are.
  const minR = Math.pow(2, Math.ceil(Math.log2(MIN_NODE_PX * px) * 4) / 4);
  // The decimals the Rust painter writes coordinates with: fewer when zoomed out, where they cannot be
  // seen (rounding moves a point 0.05 screen points at most, up to 10× zoom), for shorter paths to parse.
  const decimals = k <= 0.1 ? 0 : k <= 1 ? 1 : 2;

  // ---- Community hulls
  if (options.groupHulls) {
    const groups = new Map<string, number[]>();
    nodes.forEach((n, i) => {
      if (n.group === null) return;
      const g = groups.get(n.group);
      if (g) g.push(i);
      else groups.set(n.group, [i]);
    });
    for (const [, members] of groups) {
      if (members.length < 2) continue;
      const hull = convexHull(members.map((i) => nodes[i]));
      let pad = 0;
      for (const i of members) pad = Math.max(pad, nodes[i].r);
      pad += 12;
      const color = options.colorBy === "group" ? fills[members[0]] : theme.text;
      cx.beginPath();
      roundedHullPath(cx, hull, pad);
      cx.fillStyle = withAlpha(color, 0.08);
      cx.fill();
      cx.strokeStyle = withAlpha(color, 0.35);
      cx.lineWidth = 1.5 * px;
      cx.stroke();
    }
  }

  // ---- Edges, in three passes: dimmed, normal, highlighted. Each edge's state, worked out once.
  const states = new Uint8Array(edges.length);
  if (!focus) states.fill(1);
  else for (const i of focus.edges) states[i] = 2;
  if (hoverEdge >= 0) states[hoverEdge] = 2;
  if (selEdge >= 0) states[selEdge] = 2;
  const arrowLen = (w: number) => Math.max(7, w * 3.2);
  const edgeWidth = (i: number) => Math.max(strokeWidth(edges.look(i).width), 0.75 * px);

  const tracePath = (s: EdgeShape, i: number) => {
    let bx = s.b.x;
    let by = s.b.y;
    if (arrows && !s.c && !s.c1) {
      // Stop the line under the arrow head, so its butt does not poke through the tip.
      const back = arrowLen(edgeWidth(i)) * 0.7;
      bx -= Math.cos(s.endAngle) * back;
      by -= Math.sin(s.endAngle) * back;
    }
    cx.moveTo(s.a.x, s.a.y);
    if (s.c1 && s.c2) cx.bezierCurveTo(s.c1.x, s.c1.y, s.c2.x, s.c2.y, bx, by);
    else if (s.c) cx.quadraticCurveTo(s.c.x, s.c.y, bx, by);
    else cx.lineTo(bx, by);
  };
  /** An arrow head with its tip at (x, y), pointing along angle `a`. */
  const arrowAt = (x: number, y: number, a: number, len: number) => {
    const spread = 0.42;
    cx.moveTo(x, y);
    cx.lineTo(x - Math.cos(a - spread) * len, y - Math.sin(a - spread) * len);
    cx.lineTo(x - Math.cos(a + spread) * len, y - Math.sin(a + spread) * len);
    cx.closePath();
  };
  const traceArrow = (s: EdgeShape, i: number) => arrowAt(s.b.x, s.b.y, s.endAngle, arrowLen(edgeWidth(i)));

  const arrows = options.arrows && arrowLen(1.5) * k >= 3.5;
  if (arrows && tipBuffer.length < edges.length * 3) tipBuffer = new Float64Array(edges.length * 3);
  const tips = tipBuffer;
  /**
   * Traces edge i's line, stopped `back` short of its tip under an arrow. A straight edge (most are) is
   * traced as `edgeShape` and `tracePath` would, without building its shape: on QuickJS that is most of
   * what drawing an edge costs. Its tip and angle go to `tips`, for `traceHead`.
   */
  const traceLine = (i: number, back: number) => {
    const s = nodes[eSource[i]];
    const t = nodes[eTarget[i]];
    if (s === t || eBend[i] !== 0) return tracePath(shape(i), i);
    const dx = t.x - s.x;
    const dy = t.y - s.y;
    const len = Math.hypot(dx, dy) || 1e-6;
    const ux = dx / len;
    const uy = dy / len;
    let bx = t.x - ux * t.r;
    let by = t.y - uy * t.r;
    if (arrows) {
      const a = Math.atan2(dy, dx);
      tips[i * 3] = bx;
      tips[i * 3 + 1] = by;
      tips[i * 3 + 2] = a;
      bx -= Math.cos(a) * back;
      by -= Math.sin(a) * back;
    }
    cx.moveTo(s.x + ux * s.r, s.y + uy * s.r);
    cx.lineTo(bx, by);
  };
  /** Traces edge i's arrow head, `len` long, after `traceLine` traced its line. */
  const traceHead = (i: number, len: number) => {
    if (eSource[i] === eTarget[i] || eBend[i] !== 0) traceArrow(shape(i), i);
    else arrowAt(tips[i * 3], tips[i * 3 + 1], tips[i * 3 + 2], len);
  };
  // The batched edges all have the default width, so the same arrow.
  const batchArrow = arrowLen(Math.max(1.5, 0.75 * px));
  const batchBack = batchArrow * 0.7;
  /** Draws a batch's lines, then their arrow heads, `EDGES_PER_PATH` to a path. */
  const drawBatch = (batch: number[], color: string) => {
    cx.strokeStyle = color;
    for (let from = 0; from < batch.length; from += EDGES_PER_PATH) {
      const to = Math.min(batch.length, from + EDGES_PER_PATH);
      cx.beginPath();
      for (let j = from; j < to; j++) traceLine(batch[j], batchBack);
      cx.stroke();
    }
    if (!arrows) return;
    cx.fillStyle = color;
    for (let from = 0; from < batch.length; from += EDGES_PER_PATH) {
      const to = Math.min(batch.length, from + EDGES_PER_PATH);
      cx.beginPath();
      for (let j = from; j < to; j++) traceHead(batch[j], batchArrow);
      cx.fill();
    }
  };

  // Edges with a color or width of their own are drawn one by one; the others share a path per pass.
  const customs = engine.customEdges;
  const batches: number[][] = [[], [], []];
  const tint = theme.edgeTint === true && distinct.length <= MAX_TINTS;
  // With `tint`, pass 1 is drawn one batch per source color: tinted[r] (or the painter's path of that color).
  const tinted: number[][] = tint ? Array.from({ length: distinct.length }, () => []) : [];
  const tintColor = (r: number) => withAlpha(distinct[r], tintAlpha(edges.length));
  // Node batch b holds the dimmed nodes of color `distinct[b]` for b < nc, the others of `distinct[b - nc]` after them.
  const nc = distinct.length;
  const nb = nc * 2;
  /** Has the Rust painter trace the edges and nodes in a part of the graph, as paths. */
  const trace = (painter: NonNullable<typeof native>["painter"], x0: number, y0: number, x1: number, y1: number): TracedPaths => {
    const pieces = (d: string | undefined, chars: number) => (d ? splitPath(d, chars).map(native!.path) : []);
    engine.paintPositions(painter, minR);
    let sent = states;
    if (customs.length > 0) {
      sent = states.slice();
      for (const i of customs) sent[i] = 255;
    }
    const view = [x0, y0, x1, y1, arrows ? 1 : 0, batchArrow, decimals];
    // Two strings a pass: the lines and the arrow heads of its default-look edges.
    let passes: string[];
    let perColor: string[][] = [];
    if (tint && painter.traceEdgeBatches) {
      // One pass over the edges in Rust: batch 0 dimmed, 1 highlighted, 2 + r the normal edges of color r.
      const keys = new Uint8Array(edges.length);
      for (let i = 0; i < edges.length; i++) {
        const st = sent[i];
        keys[i] = st === 255 ? 255 : st === 0 ? 0 : st === 2 ? 1 : 2 + rank[eSource[i]];
      }
      const out = painter.traceEdgeBatches(keys, 2 + nc, view);
      passes = [out[0], out[1], "", "", out[2], out[3]];
      perColor = distinct.map((_, r) => [out[4 + 2 * r], out[5 + 2 * r]]);
    } else if (tint) {
      // An older painter: passes 0 and 2 as usual, and pass 1 once per color.
      const masks = distinct.map(() => new Uint8Array(edges.length).fill(255));
      const rest = sent === states ? states.slice() : sent;
      for (let i = 0; i < edges.length; i++) {
        if (rest[i] !== 1) continue;
        masks[rank[eSource[i]]][i] = 1;
        rest[i] = 255;
      }
      perColor = masks.map((m) => painter.traceEdges(m, view).slice(2, 4));
      passes = painter.traceEdges(rest, view);
    } else {
      passes = painter.traceEdges(sent, view);
    }
    const keys = new Uint32Array(nodes.length);
    const largest = new Float64Array(nb);
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      if (n.x < x0 || n.x > x1 || n.y < y0 || n.y > y1) {
        keys[i] = 0xffffffff;
        continue;
      }
      const b = (focus !== null && !focus.nodes.has(i) ? 0 : nc) + rank[i];
      keys[i] = b;
      if (n.r > largest[b]) largest[b] = n.r;
    }
    const circles = painter.traceNodes(new Uint8Array(keys.buffer), nb, [x0, y0, x1, y1, decimals]);
    return {
      painter, edges, nodes, colors, geometryVersion: engine.geometryVersion, tint, arrows, arrowLength: batchArrow, minR, decimals,
      states, focusNodes: focus && focus.nodes, x0, y0, x1, y1,
      lines: [0, 2, 4].map((i) => pieces(passes[i], EDGE_PATH_CHARS)),
      heads: [1, 3, 5].map((i) => pieces(passes[i], EDGE_PATH_CHARS)),
      tintedLines: perColor.map((c) => pieces(c[0], EDGE_PATH_CHARS)),
      tintedHeads: perColor.map((c) => pieces(c[1], EDGE_PATH_CHARS)),
      circles: Array.from({ length: nb }, (_, b) => pieces(circles[b], NODE_PATH_CHARS)),
      largest,
    };
  };
  let traced: TracedPaths | null = null;
  if (native) {
    const last = tracedPaths.get(engine);
    const same =
      last !== undefined && last.painter === native.painter && last.edges === edges && last.nodes === nodes && last.colors === colors &&
      last.geometryVersion === engine.geometryVersion && last.tint === tint && last.arrows === arrows && last.arrowLength === batchArrow &&
      last.minR === minR && last.decimals === decimals && sameSet(last.focusNodes, focus && focus.nodes) && sameBytes(last.states, states);
    const covers = same && last.x0 <= vx0 && last.y0 <= vy0 && last.x1 >= vx1 && last.y1 >= vy1;
    if (covers && (last.x1 - last.x0) * (last.y1 - last.y0) <= MAX_TRACED_AREA * (vx1 - vx0) * (vy1 - vy0)) {
      traced = last;
    } else {
      // Only the view moved since the last frame: it will likely go on moving, so trace some way around it.
      const ax = same ? (vx1 - vx0) * TRACE_AHEAD : 0;
      const ay = same ? (vy1 - vy0) * TRACE_AHEAD : 0;
      traced = trace(native.painter, vx0 - ax, vy0 - ay, vx1 + ax, vy1 + ay);
      tracedPaths.set(engine, traced);
    }
  } else {
    const isCustom = new Uint8Array(edges.length);
    for (const i of customs) isCustom[i] = 1;
    for (let i = 0; i < edges.length; i++) {
      if (isCustom[i] !== 0 || !edgeVisible(i)) continue;
      if (tint && states[i] === 1) tinted[rank[eSource[i]]].push(i);
      else batches[states[i]].push(i);
    }
  }
  for (const pass of [0, 1, 2] as const) {
    const color = pass === 2 ? theme.edgeHighlight : theme.edge;
    cx.globalAlpha = pass === 0 ? DIM : 1;
    for (const i of customs) {
      if (states[i] !== pass || !edgeVisible(i)) continue;
      const e = edges.look(i);
      const len = arrowLen(edgeWidth(i));
      cx.beginPath();
      traceLine(i, len * 0.7);
      cx.strokeStyle = pass === 2 && !e.color ? color : (e.color ?? color);
      cx.lineWidth = edgeWidth(i) * (pass === 2 ? 1.4 : 1);
      cx.stroke();
      if (arrows) {
        cx.beginPath();
        traceHead(i, len);
        cx.fillStyle = cx.strokeStyle;
        cx.fill();
      }
    }
    if (pass === 1 && tint) {
      cx.lineWidth = Math.max(1.5, 0.75 * px);
      for (let r = 0; r < distinct.length; r++) {
        const color = tintColor(r);
        if (traced) {
          cx.strokeStyle = color;
          for (const lines of traced.tintedLines[r]) cx.stroke(lines);
          cx.fillStyle = color;
          for (const heads of traced.tintedHeads[r]) cx.fill(heads);
          continue;
        }
        const batch = tinted[r];
        if (!batch || batch.length === 0) continue;
        drawBatch(batch, color);
      }
    }
    if (traced) {
      cx.strokeStyle = color;
      cx.lineWidth = Math.max(1.5, 0.75 * px) * (pass === 2 ? 1.4 : 1);
      for (const lines of traced.lines[pass]) cx.stroke(lines);
      cx.fillStyle = color;
      for (const heads of traced.heads[pass]) cx.fill(heads);
      continue;
    }
    const batch = batches[pass];
    if (batch.length === 0) continue;
    cx.lineWidth = Math.max(1.5, 0.75 * px) * (pass === 2 ? 1.4 : 1);
    drawBatch(batch, color);
  }
  cx.globalAlpha = 1;

  // ---- Nodes: one path per color (dimmed ones first, beneath), not a fill and a stroke per node.
  const members: number[][] = traced ? [] : Array.from({ length: nb }, () => []);
  if (!traced) {
    for (let i = 0; i < nodes.length; i++) {
      if (inView[i] === 1) members[(focus !== null && !focus.nodes.has(i) ? 0 : nc) + rank[i]].push(i);
    }
  }
  for (let b = 0; b < nb; b++) {
    if ((traced ? traced.circles[b] : members[b]).length === 0) continue;
    cx.globalAlpha = b < nc ? DIM + 0.1 : 1;
    cx.fillStyle = distinct[b % nc];
    // The largest node of the batch: whether any is big enough on screen for a ring.
    let largest = 0;
    if (traced) {
      largest = traced.largest[b];
      for (const circles of traced.circles[b]) cx.fill(circles);
    } else {
      cx.beginPath();
      for (const i of members[b]) {
        const n = nodes[i];
        const r = n.r < minR ? minR : n.r;
        if (n.r > largest) largest = n.r;
        cx.moveTo(n.x + r, n.y);
        cx.arc(n.x, n.y, r, 0, Math.PI * 2);
      }
      cx.fill();
    }
    // A thin ring of the surface color keeps touching nodes apart (not worth drawing on specks).
    if (largest * k >= 5) {
      cx.strokeStyle = theme.surface;
      cx.lineWidth = 1.5 * px;
      if (traced) for (const circles of traced.circles[b]) cx.stroke(circles);
      else cx.stroke();
    }
  }
  // Super nodes (collapsed groups) are drawn as a double ring: a ring of the surface color inside the fill.
  const supers: number[] = [];
  if (engine.supersShown > 0) {
    for (let i = 0; i < nodes.length; i++) if (nodes[i].superOf !== null && inView[i] === 1) supers.push(i);
  }
  for (const i of supers) {
    const n = nodes[i];
    cx.globalAlpha = focus !== null && !focus.nodes.has(i) ? DIM + 0.1 : 1;
    cx.beginPath();
    cx.arc(n.x, n.y, Math.max(1, n.r - SUPER_RING_INSET), 0, Math.PI * 2);
    cx.strokeStyle = theme.surface;
    cx.lineWidth = SUPER_RING_WIDTH;
    cx.stroke();
  }
  cx.globalAlpha = 1;
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i];
    // Most nodes have no pin: ask the engine (a dragged node is not pinned) only about those that do.
    const pinned = (n.fx !== null || n.fy !== null) && engine.isPinnedIndex(i);
    if (!pinned && i !== hoverNode && (selNodes.size === 0 || !selNodes.has(i))) continue;
    if (inView[i] === 0) continue;
    if (selNodes.has(i)) {
      cx.beginPath();
      cx.arc(n.x, n.y, n.r + 3.5 * px, 0, Math.PI * 2);
      cx.strokeStyle = theme.selection;
      cx.lineWidth = 2.5 * px;
      cx.stroke();
    } else if (i === hoverNode) {
      cx.beginPath();
      cx.arc(n.x, n.y, n.r + 3 * px, 0, Math.PI * 2);
      cx.strokeStyle = withAlpha(theme.selection, 0.55);
      cx.lineWidth = 2 * px;
      cx.stroke();
    }
    if (pinned) {
      // Pinned: a small badge at the top right.
      const bx = n.x + n.r * 0.72;
      const by = n.y - n.r * 0.72;
      cx.beginPath();
      cx.arc(bx, by, 3.5 * px, 0, Math.PI * 2);
      cx.fillStyle = theme.text;
      cx.fill();
      cx.strokeStyle = theme.surface;
      cx.lineWidth = 1.5 * px;
      cx.stroke();
    }
  }
  cx.globalAlpha = 1;
  cx.restore();

  // ---- Hull labels, edge labels and captions, in screen space.
  cx.lineJoin = "round";
  if (options.groupHulls && options.colorBy === "group") {
    const font = `600 11px ${theme.fontFamily}`;
    cx.font = font;
    cx.textAlign = "center";
    cx.textBaseline = "bottom";
    const groups = new Map<string, number[]>();
    nodes.forEach((n, i) => n.group !== null && (groups.get(n.group) ?? groups.set(n.group, []).get(n.group)!).push(i));
    for (const [group, members] of groups) {
      if (members.length < 2) continue;
      let pad = 0;
      for (const i of members) pad = Math.max(pad, nodes[i].r);
      const top = hullTop(convexHull(members.map((i) => nodes[i])), pad + 12);
      const p = engine.graphToScreen(top.x, top.y);
      haloText(cx, truncate(engine.groupLabel(group), 32), p.x, p.y - 3, theme.text, theme.surface);
    }
  }

  // In "auto", a caption or edge label that would cover a node or another label is left out. Node captions
  // go first (emphasized nodes, then the bigger, busier ones), edge labels after them.
  const auto = options.labelMode === "auto";
  const emphasized = (i: number) => selNodes.has(i) || i === hoverNode || (focus !== null && focus.nodes.has(i));
  const onScreen: number[] = [];
  // The captions by priority, highest first, in node order within one. Nodes are grouped by priority and only
  // the priorities are sorted: there are few (a node's radius comes from its degree), and on QuickJS a sort of
  // every node with a comparator took longer than the rest of the frame.
  const byPriority = new Map<number, number[]>();
  const emphasizedAny = selNode >= 0 || hoverNode >= 0 || focus !== null;
  // Hubs (`engine.hubDegree`): in "auto", the busiest nodes are captioned even when small on screen, beside the
  // node, in bigger type the busier they are, so a graph seen whole still says what it is. Captions that would
  // collide with another are left out, as always.
  const hubCut = engine.hubDegree;
  const hasHubs = auto && hubCut !== Infinity;
  const hub = (i: number) => hasHubs && focus === null && nodes[i].superOf === null && nodes[i].degree >= hubCut;
  const anyCaption = options.labelMode !== "never" && (!auto || emphasizedAny || maxR * k >= 9 || hasHubs);
  // Edge bundles are captioned with their count even without edgeLabels.
  // Zoomed out, only the highlighted edges have room for a caption: with none, there is no edge text to place.
  const highlighted = (focus !== null && focus.edges.size > 0) || hoverEdge >= 0 || selEdge >= 0;
  const allEdgeText = k >= MIN_EDGE_TEXT_ZOOM;
  const edgeText = (options.edgeLabels || engine.bundleCount > 0) && (allEdgeText || highlighted);
  // Seen whole, with nothing emphasized and no edge text, the only captions are hubs: look at those alone, not at
  // every node (11 ms a frame at 13,000 nodes on QuickJS).
  const hubsOnly = auto && anyCaption && !edgeText && !emphasizedAny && maxR * k < 9;
  if (hubsOnly) {
    for (const i of engine.hubIndices) {
      if (inView[i] === 0) continue;
      const priority = nodes[i].r;
      const group = byPriority.get(priority);
      if (group) group.push(i);
      else byPriority.set(priority, [i]);
    }
  } else if (anyCaption || edgeText) {
    for (let i = 0; i < nodes.length; i++) {
      if (inView[i] === 0) continue;
      onScreen.push(i);
      if (!anyCaption) continue;
      const strong = emphasized(i);
      if (auto && (focus !== null ? !strong : nodes[i].r * k < 9 && !strong && !hub(i))) continue;
      const priority = (strong ? 1e6 : 0) + nodes[i].r;
      const group = byPriority.get(priority);
      if (group) group.push(i);
      else byPriority.set(priority, [i]);
    }
  }
  const order: number[] = [];
  for (const priority of [...byPriority.keys()].sort((a, b) => b - a)) for (const i of byPriority.get(priority)!) order.push(i);
  // More captions than this cannot be read anyway; the busiest nodes keep theirs.
  if (auto && order.length > 300) order.length = 300;
  const occupied = new RectGrid(48);
  // Nodes are obstacles only to captions that must not cover them: edge labels, and node captions other than
  // hubs seen from afar (those may sit over small nodes). On a big graph seen whole there are none, which saves
  // adding every node on screen to the grid each frame (60 ms a frame at 13,000 nodes on QuickJS).
  let blocked = edgeText;
  for (const i of order) {
    if (blocked) break;
    if (nodes[i].r * k >= 9 || emphasized(i)) blocked = true;
  }
  if (auto && blocked) {
    // A little smaller than drawn, so captions may graze them; specks are left out. Clipped to the visible
    // viewport so an oversized node or extreme zoom never fills thousands of off-screen grid cells.
    const pad = 48;
    for (const i of onScreen) {
      const r = nodes[i].r * k * 0.85;
      if (r < 1.5) continue;
      const x = nodes[i].x * k + tx;
      const y = nodes[i].y * k + ty;
      const x0 = Math.max(-pad, x - r);
      const y0 = Math.max(-pad, y - r);
      const x1 = Math.min(width + pad, x + r);
      const y1 = Math.min(height + pad, y + r);
      if (x0 < x1 && y0 < y1) occupied.add({ x0, y0, x1, y1, owner: i, node: true });
    }
  }

  // A super node shows how many nodes it holds, inside it (its caption goes under it).
  for (const i of supers) {
    const n = nodes[i];
    const sr = n.r * k;
    if (sr < 7) continue;
    const size = Math.max(9, Math.min(18, sr * 0.55));
    cx.font = `700 ${size.toFixed(1)}px ${theme.fontFamily}`;
    cx.textAlign = "center";
    cx.textBaseline = "middle";
    cx.globalAlpha = focus !== null && !focus.nodes.has(i) ? DIM + 0.3 : 1;
    cx.fillStyle = inkOn(fills[i]);
    cx.fillText(String(n.members), n.x * k + tx, n.y * k + ty, sr * 1.4);
  }
  cx.globalAlpha = 1;

  if (anyCaption) {
    for (const i of order) {
      const n = nodes[i];
      const sr = n.r * k;
      const strong = emphasized(i);
      if (auto && focus !== null && !strong) continue;
      if (auto && sr < 9 && !strong && !hub(i)) continue;
      const caption = truncate(n.node.caption ?? n.id);
      const p = { x: n.x * k + tx, y: n.y * k + ty };
      if (auto && sr < 9 && !strong) {
        // A hub seen from afar: beside it, 11 to 18 points by how busy it is.
        const t = Math.sqrt(Math.max(0, n.degree - hubCut) / Math.max(1, engine.maxDegree - hubCut));
        const size = 11 + 7 * t;
        const font = `${size >= 14 ? "600 " : ""}${size.toFixed(1)}px ${theme.fontFamily}`;
        cx.font = font;
        const w = measure(cx, font, caption);
        const x = p.x + sr + 3;
        const rect = { x0: x - 1, y0: p.y - size * 0.6, x1: x + w + 2, y1: p.y + size * 0.6, owner: i };
        if (occupied.hits(rect, true)) continue; // over small nodes is fine (the halo keeps it legible)
        occupied.add(rect);
        cx.textAlign = "left";
        cx.textBaseline = "middle";
        haloText(cx, caption, x, p.y, theme.text, theme.surface);
        continue;
      }
      // Inside the node when it is big enough to hold the caption, under it otherwise.
      if (sr >= 16 && n.superOf === null) {
        const size = Math.max(10, Math.min(14, sr * 0.36));
        const font = `600 ${size.toFixed(1)}px ${theme.fontFamily}`;
        cx.font = font;
        if (measure(cx, font, caption) <= sr * 1.7) {
          cx.textAlign = "center";
          cx.textBaseline = "middle";
          cx.fillStyle = inkOn(fills[i]);
          cx.fillText(caption, p.x, p.y);
          continue;
        }
      }
      const font = `${strong ? "600 " : ""}11px ${theme.fontFamily}`;
      cx.font = font;
      const w = measure(cx, font, caption);
      const y = p.y + sr + 4;
      const rect = { x0: p.x - w / 2 - 2, y0: y - 1, x1: p.x + w / 2 + 2, y1: y + 14, owner: i };
      if (auto && !strong && occupied.hits(rect)) continue;
      occupied.add(rect);
      cx.textAlign = "center";
      cx.textBaseline = "top";
      haloText(cx, caption, p.x, y, theme.text, theme.surface);
    }
  }

  if (edgeText) {
    const font = `10px ${theme.fontFamily}`;
    cx.font = font;
    cx.textAlign = "center";
    cx.textBaseline = "middle";
    // Highlighted edges first, so theirs win the space. A caption sits on the middle of its edge: for a straight
    // edge that is known without its shape, which leaves out most of a big graph's edges at once.
    const tx0 = (-EDGE_TEXT_REACH - tx) / k - maxR;
    const ty0 = (-EDGE_TEXT_REACH - ty) / k - maxR;
    const tx1 = (width + EDGE_TEXT_REACH - tx) / k + maxR;
    const ty1 = (height + EDGE_TEXT_REACH - ty) / k + maxR;
    const strongEdges: number[] = [];
    const otherEdges: number[] = [];
    for (let i = 0; i < edges.length; i++) {
      const st = states[i];
      if (st === 0 || (st === 1 && !allEdgeText)) continue;
      const a = nodes[eSource[i]];
      const b = nodes[eTarget[i]];
      if (eBend[i] === 0 && a !== b) {
        const mx = (a.x + b.x) / 2;
        const my = (a.y + b.y) / 2;
        if (mx < tx0 || mx > tx1 || my < ty0 || my > ty1) continue;
      } else if (!edgeVisible(i)) continue;
      if (!options.edgeLabels && !edges.isBundle(i)) continue;
      if (!edges.look(i).caption) continue;
      (st === 2 ? strongEdges : otherEdges).push(i);
    }
    for (const i of strongEdges.concat(otherEdges)) {
      const st = states[i];
      const s = shape(i);
      const p = engine.graphToScreen(s.mid.x, s.mid.y);
      const text = truncate(edges.look(i).caption!, 24);
      const w = measure(cx, font, text) + 4;
      // Only when the edge is long enough on screen to carry it.
      const span = Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) * k;
      if (span < w + 12 && st !== 2) continue;
      let a = s.angle;
      if (a > Math.PI / 2) a -= Math.PI;
      if (a < -Math.PI / 2) a += Math.PI;
      // The rotated label's bounding box.
      const hx = (Math.abs(Math.cos(a)) * w + Math.abs(Math.sin(a)) * 12) / 2;
      const hy = (Math.abs(Math.sin(a)) * w + Math.abs(Math.cos(a)) * 12) / 2;
      const rect = { x0: p.x - hx, y0: p.y - hy, x1: p.x + hx, y1: p.y + hy, owner: -2 - i };
      if (auto && occupied.hits(rect)) continue;
      occupied.add(rect);
      cx.save();
      cx.translate(p.x, p.y);
      cx.rotate(a);
      haloText(cx, text, 0, 0, st === 2 ? theme.text : theme.edgeText, theme.surface);
      cx.restore();
    }
  }

  // ---- The selection box being dragged, over everything.
  const m = engine.marquee;
  if (m) {
    const x = Math.min(m.x0, m.x1);
    const y = Math.min(m.y0, m.y1);
    const w = Math.abs(m.x1 - m.x0);
    const h = Math.abs(m.y1 - m.y0);
    cx.fillStyle = withAlpha(theme.selection, 0.1);
    cx.fillRect(x, y, w, h);
    cx.strokeStyle = withAlpha(theme.selection, 0.8);
    cx.lineWidth = 1;
    cx.beginPath();
    cx.moveTo(x + 0.5, y + 0.5);
    cx.lineTo(x + w + 0.5, y + 0.5);
    cx.lineTo(x + w + 0.5, y + h + 0.5);
    cx.lineTo(x + 0.5, y + h + 0.5);
    cx.closePath();
    cx.stroke();
  }
}

interface Rect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** The node the rect belongs to: a caption does not collide with its own node. */
  owner: number;
  /** A node rather than a label. */
  node?: boolean;
}

/** Rectangles bucketed by cell, for quick overlap tests. */
class RectGrid {
  private cells = new Map<number, Rect[]>();
  constructor(private size: number) {}

  // Every rect is added and tested once per frame, so these loop inline rather than through callbacks.
  add(r: Rect) {
    const s = this.size;
    const cx1 = Math.floor(r.x1 / s);
    const cy0 = Math.floor(r.y0 / s);
    const cy1 = Math.floor(r.y1 / s);
    for (let cx = Math.floor(r.x0 / s); cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const key = ((cx & 0xffff) << 16) | (cy & 0xffff);
        const cell = this.cells.get(key);
        if (cell) cell.push(r);
        else this.cells.set(key, [r]);
      }
    }
  }

  /** Whether `r` overlaps another rect (`labelsOnly`: another label, not a node). */
  hits(r: Rect, labelsOnly = false): boolean {
    const s = this.size;
    const cx1 = Math.floor(r.x1 / s);
    const cy0 = Math.floor(r.y0 / s);
    const cy1 = Math.floor(r.y1 / s);
    for (let cx = Math.floor(r.x0 / s); cx <= cx1; cx++) {
      for (let cy = cy0; cy <= cy1; cy++) {
        const cell = this.cells.get(((cx & 0xffff) << 16) | (cy & 0xffff));
        if (!cell) continue;
        for (const o of cell) if (o.owner !== r.owner && !(labelsOnly && o.node) && o.x0 < r.x1 && o.x1 > r.x0 && o.y0 < r.y1 && o.y1 > r.y0) return true;
      }
    }
    return false;
  }
}

function haloText(cx: Ctx2D, text: string, x: number, y: number, ink: string, halo: string) {
  cx.strokeStyle = halo;
  cx.lineWidth = 3;
  cx.strokeText(text, x, y);
  cx.fillStyle = ink;
  cx.fillText(text, x, y);
}
