// Following the user's hand: the layout gives way while they drag, pan or zoom, frames that only move the view reuse
// the paths traced before, and looking for what is under the pointer skips far edges without missing one.
import { describe, expect, test } from "nsh/test";
import { GraphEngine } from "../src/engine";
import { edgeDistance } from "../src/geometry";
import type { NativeBackend } from "../src/native";
import { OTHER, PALETTE_LIGHT } from "../src/palette";
import { renderGraph, splitPath, strokeWidth, type Ctx2D, type RenderTheme } from "../src/render";
import type { GraphData } from "../src/types";
import { lattice } from "./vivagraph";

const THEME: RenderTheme = {
  background: null, text: "#111111", surface: "#ffffff", edge: "#999999", edgeHighlight: "#111111",
  edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui",
};

/** An engine whose layout never cools and takes `cost` ms a tick, and how often it ticked. */
function ticking(cost: number) {
  const e = new GraphEngine({ layout: "force" });
  e.setSize(800, 600);
  e.setData(lattice(5));
  const count = { ticks: 0 };
  const tick = e.sim.tick.bind(e.sim);
  e.sim.tick = (...args: Parameters<typeof tick>) => {
    count.ticks++;
    const end = performance.now() + cost;
    tick(...args);
    while (performance.now() < end);
  };
  e.step(0); // learns what a tick costs
  count.ticks = 0;
  return { e, count };
}

describe("the layout while the user moves something", () => {
  test("cheap ticks run once a frame during a drag or a pan, several times otherwise", () => {
    const { e, count } = ticking(0);
    e.step(16);
    expect(count.ticks).toBeGreaterThan(1);
    e.dragStart(0);
    count.ticks = 0;
    for (let i = 0; i < 5; i++) e.step(32 + i * 16);
    expect(count.ticks).toBe(5);
    e.dragEnd();
    e.sim.reheat(0.3);
    count.ticks = 0;
    e.holdLayout(10_000);
    for (let i = 0; i < 5; i++) e.step(200 + i * 16);
    expect(count.ticks).toBe(5);
  });

  test("an expensive tick is followed by a frame without one while a node is dragged, and the layout goes on", () => {
    const { e, count } = ticking(6);
    e.dragStart(0);
    const ticked: boolean[] = [];
    for (let i = 0; i < 40; i++) {
      const before = count.ticks;
      e.dragMove(100 + i, 100);
      expect(e.step(16 + i * 16)).toBe(true);
      expect(e.consumeDirty()).toBe(true); // the dragged node moved: every frame is drawn
      ticked.push(count.ticks > before);
      const end = performance.now() + 2;
      while (performance.now() < end);
    }
    expect(ticked.filter(Boolean).length).toBeGreaterThan(4);
    expect(ticked.some((t, i) => t && ticked[i + 1])).toBe(false);
  });

  test("expensive ticks wait while the view is panned", () => {
    const { e, count } = ticking(6);
    e.holdLayout(10_000);
    for (let i = 0; i < 5; i++) expect(e.step(16 + i * 16)).toBe(true);
    expect(count.ticks).toBe(0);
  });
});

/** A backend whose painter counts what it is asked, naming each path by the area it covers. */
function countingBackend() {
  const calls = { edges: 0, nodes: 0, view: [] as number[] };
  class ForceLayout {
    setConfig() {}
    setGraph() {}
    tick(state: Uint8Array) { return state; }
  }
  class GraphPainter {
    setEdges() {}
    setNodes() {}
    traceEdges(_: Uint8Array, style: number[]) {
      calls.edges++;
      calls.view = style.slice(0, 4);
      return ["", "", "M0 0L1 1", "", "", ""];
    }
    traceNodes(_: Uint8Array, batches: number) {
      calls.nodes++;
      return Array.from({ length: batches }, () => "M0 0L1 1");
    }
  }
  return { calls, backend: { ForceLayout, GraphPainter } as unknown as NativeBackend };
}

/** A context that takes everything and keeps the texts drawn. */
function recorder() {
  const texts: string[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy({} as Ctx2D, {
    get(_, key: string) {
      if (key === "measureText") return (t: string) => ({ width: t.length * 6 });
      if (key === "fillText") return (t: string) => texts.push(t);
      if (key in state) return state[key];
      return () => {};
    },
    set(_, key: string, value) {
      state[key] = value;
      return true;
    },
  });
  return { ctx, texts };
}

describe("paths from the Rust painter", () => {
  function setup() {
    const { calls, backend } = countingBackend();
    const e = new GraphEngine({ layout: "grid", reduceMotion: true }, backend);
    e.setSize(800, 600);
    e.setData(lattice(20));
    e.fit(false);
    e.zoomAt(2 / e.k, 400, 300);
    const { ctx } = recorder();
    const draw = (theme = THEME) => {
      const before = calls.edges;
      renderGraph(ctx, e, theme, 800, 600, { path: (d) => d });
      return calls.edges - before;
    };
    return { e, calls, draw };
  }

  test("are drawn again while only the view moves, and always cover it", () => {
    const { e, calls, draw } = setup();
    expect(draw()).toBe(1);
    expect(draw()).toBe(0);
    let traces = 0;
    for (let i = 0; i < 60; i++) {
      e.panBy(9, 5);
      traces += draw();
      const [x0, y0, x1, y1] = calls.view;
      const a = e.screenToGraph(0, 0);
      const b = e.screenToGraph(800, 600);
      expect(x0 <= a.x && y0 <= a.y && x1 >= b.x && y1 >= b.y).toBe(true);
    }
    expect(traces).toBeGreaterThan(0);
    expect(traces).toBeLessThan(10);
    expect(calls.nodes).toBe(calls.edges);
  });

  test("are traced anew when anything drawn changes", () => {
    const { e, draw } = setup();
    draw();
    const n = e.nodes[0];
    const changes: [string, () => void][] = [
      ["a node moved", () => { e.dragStart(0); e.dragMove(300, 300); }],
      ["the drop", () => { e.dragEnd(); e.setPositions([{ id: n.id, x: 5, y: 5 }]); }],
      ["the selection", () => e.setSelected({ kind: "node", id: n.id })],
      ["another selection", () => e.setSelected({ kind: "node", id: e.nodes[150].id })],
      ["no selection", () => e.setSelected(null)],
      ["the arrows", () => e.setOptions({ arrows: false })],
      ["the sizes", () => e.setOptions({ nodeSizing: { kind: "fixed", size: 9 } as never })],
      ["the data", () => e.setData(lattice(19))],
    ];
    for (const [what, change] of changes) {
      change();
      expect([what, draw()]).toEqual([what, 1]);
      expect([what, draw()]).toEqual([what, 0]);
    }
    expect(draw({ ...THEME, palette: ["#123456"] })).toBe(1);
  });

  test("traced for a whole graph are not kept once zoomed far into it", () => {
    const { e, draw } = setup();
    e.fit(false);
    draw();
    e.zoomAt(6, 400, 300);
    expect(draw()).toBe(1);
  });
});

describe("big paths are cut up, which Core Graphics needs to stroke them in time", () => {
  test("splitPath cuts only where a subpath starts, and loses nothing", () => {
    const d = Array.from({ length: 500 }, (_, i) => `M${i} ${-i}L${i + 1} 2.5${i % 3 ? "" : "Z"}`).join("");
    const parts = splitPath(d, 100);
    expect(parts.join("")).toBe(d);
    expect(parts.length).toBeGreaterThan(20);
    expect(parts.every((p) => p.startsWith("M") && p.length < 130)).toBe(true);
    expect(splitPath("M0 0L1 1", 100)).toEqual(["M0 0L1 1"]);
    expect(splitPath("", 100)).toEqual([]);
  });

  test("no stroke has more than a few dozen edges without the Rust painter either, and every edge is drawn", () => {
    const e = new GraphEngine({ layout: "grid", reduceMotion: true, arrows: false, labelMode: "never" });
    e.setSize(800, 600);
    e.setData(lattice(20));
    e.fit(false);
    const strokes: number[] = [];
    let lines = 0;
    const state: Record<string, unknown> = {};
    const ctx = new Proxy({} as Ctx2D, {
      get(_, key: string) {
        if (key === "beginPath") return () => (lines = 0);
        if (key === "lineTo") return () => lines++;
        if (key === "stroke") return () => lines > 0 && strokes.push(lines);
        if (key in state) return state[key];
        return () => {};
      },
      set(_, key: string, value) {
        state[key] = value;
        return true;
      },
    });
    renderGraph(ctx, e, THEME, 800, 600);
    expect(Math.max(...strokes)).toBeLessThanOrEqual(64);
    expect(strokes.reduce((a, b) => a + b, 0)).toBe(e.drawnEdges.length);
  });
});

test("edge captions: zoomed out only highlighted edges have them, and only edges whose middle is near the view", () => {
  const e = new GraphEngine({ layout: "grid", reduceMotion: true, edgeLabels: true, labelMode: "always" });
  e.setSize(800, 600);
  e.setData({
    nodes: ["a", "b", "c", "d"].map((id) => ({ id })),
    edges: [{ id: "ab", from: "a", to: "b", caption: "near" }, { id: "cd", from: "c", to: "d", caption: "far" }],
  });
  e.setPositions([{ id: "a", x: 0, y: 0 }, { id: "b", x: 200, y: 0 }, { id: "c", x: 0, y: 5000 }, { id: "d", x: 200, y: 5000 }]);
  const texts = (k: number) => {
    e.k = k;
    e.tx = 300;
    e.ty = 300;
    const r = recorder();
    renderGraph(r.ctx, e, THEME, 800, 600);
    return r.texts.filter((t) => t === "near" || t === "far");
  };
  expect(texts(1)).toEqual(["near"]);
  expect(texts(0.5)).toEqual([]);
  e.setSelected({ kind: "edge", id: "ab" });
  expect(texts(0.5)).toEqual(["near"]);
});

test("what is under the pointer is what a search of every edge finds", () => {
  let s = 7;
  const rand = () => (s = (Math.imul(1664525, s) + 1013904223) >>> 0) / 4294967296;
  const data: GraphData = { nodes: Array.from({ length: 40 }, (_, i) => ({ id: `n${i}`, size: 6 })), edges: [] };
  for (let i = 0; i < 90; i++) {
    const from = `n${Math.floor(rand() * 40)}`;
    const to = rand() < 0.1 ? from : `n${Math.floor(rand() * 40)}`;
    data.edges.push({ from, to, ...(i % 9 === 0 ? { width: 30 } : {}) });
    if (i % 7 === 0) data.edges.push({ from, to });
  }
  const e = new GraphEngine({ layout: "grid", reduceMotion: true });
  e.setSize(800, 600);
  e.setData(data);
  e.setPositions(data.nodes.map((n) => ({ id: n.id, x: rand() * 900, y: rand() * 700 })));
  e.fit(false);
  let edges = 0;
  for (let i = 0; i < 1500; i++) {
    const sx = rand() * 800;
    const sy = rand() * 600;
    const slop = i % 2 ? 2 : 8;
    const hit = e.hitIndex(sx, sy, slop);
    if (hit?.kind === "node") continue;
    const p = e.screenToGraph(sx, sy);
    let best = -1;
    let bestD = Infinity;
    for (let k = 0; k < e.drawnEdges.length; k++) {
      const d = edgeDistance(p, e.edgeShape(k));
      if (d <= Math.max(3, strokeWidth(e.drawnEdges.look(k).width) / 2) / e.k + slop / e.k && d < bestD) {
        bestD = d;
        best = k;
      }
    }
    expect([sx, sy, hit?.index ?? -1]).toEqual([sx, sy, best]);
    if (best >= 0) edges++;
  }
  expect(edges).toBeGreaterThan(100);
});
