// How a graph looks seen whole: edges tinted by their nodes' colors, and the busiest nodes captioned.
import { describe, expect, test } from "nsh/test";
import { GraphEngine } from "../src/engine";
import { OTHER, PALETTE_LIGHT, withAlpha } from "../src/palette";
import { renderGraph, tintAlpha, type Ctx2D, type RenderTheme } from "../src/render";
import type { GraphData } from "../src/types";
import { datasets } from "./datasets";
import { lattice } from "./vivagraph";

const THEME: RenderTheme = {
  background: null, text: "#111111", surface: "#ffffff", edge: "#999999", edgeHighlight: "#111111",
  edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui",
};

/** A context that records the colors edges are stroked with and the texts drawn. */
function recorder() {
  const strokes = new Set<string>();
  const texts: { text: string; font: string }[] = [];
  const state: Record<string, unknown> = {};
  const ctx = new Proxy({} as Ctx2D, {
    get(_, key: string) {
      if (key === "measureText") return (t: string) => ({ width: t.length * 6 });
      if (key === "stroke") return () => strokes.add(String(state.strokeStyle));
      if (key === "fillText") return (t: string) => texts.push({ text: t, font: String(state.font) });
      if (key in state) return state[key];
      return () => {};
    },
    set(_, key: string, value) {
      state[key] = value;
      return true;
    },
  });
  return { ctx, strokes, texts };
}

/** Lays `data` out to the end, a few ticks per turn (NSH stops a call into JS past 2 s). */
async function settled(data: GraphData, size = 900) {
  const e = new GraphEngine({ layout: "force", reduceMotion: true });
  e.setSize(size, size * 0.7);
  e.setData(data);
  for (let i = 0; i < 400 && e.sim.running; i++) {
    e.sim.tick();
    if (i % 20 === 19) await new Promise((r) => setTimeout(r, 0));
  }
  e.fit(false);
  return e;
}

describe("edge tint", () => {
  const two: GraphData = {
    nodes: [{ id: "a", category: "x" }, { id: "b", category: "y" }, { id: "c", category: "x" }],
    edges: [{ from: "a", to: "b" }, { from: "b", to: "c" }, { from: "a", to: "c", color: "#ff0000" }],
  };

  test("edges take their source node's color, faint; custom colors stay", async () => {
    const e = await settled(two);
    const r = recorder();
    renderGraph(r.ctx, e, { ...THEME, edgeTint: true }, 900, 630);
    const fill = (id: string) => e.nodeColors(PALETTE_LIGHT, OTHER).fills[e.drawnIndex(id)];
    const a = tintAlpha(e.edges.length);
    expect(r.strokes.has(withAlpha(fill("a"), a))).toBe(true); // a → b
    expect(r.strokes.has(withAlpha(fill("b"), a))).toBe(true); // b → c
    expect(r.strokes.has("#ff0000")).toBe(true);
    expect(r.strokes.has(THEME.edge)).toBe(false);
  });

  test("without edgeTint, edges are the theme's color", async () => {
    const e = await settled(two);
    const r = recorder();
    renderGraph(r.ctx, e, THEME, 900, 630);
    expect(r.strokes.has(THEME.edge)).toBe(true);
  });

  test("the tint fades as edges multiply", () => {
    expect(tintAlpha(100)).toBe(0.5);
    expect(Math.abs(tintAlpha(3200) - 0.25)).toBeLessThan(1e-9);
    expect(tintAlpha(1e6)).toBe(0.14);
  });
});

describe("hub captions", () => {
  test("seen whole, the busiest nodes are captioned, in bigger type the busier", async () => {
    const e = await settled(datasets.find((d) => d.id === "flare-tree")!.data());
    expect(e.k).toBeLessThan(0.5); // seen whole: every node is a speck
    const r = recorder();
    renderGraph(r.ctx, e, THEME, 900, 630);
    expect(r.texts.length).toBeGreaterThan(2);
    expect(r.texts.length).toBeLessThan(40);
    // The busiest node of all gets the biggest type.
    const busiest = [...e.nodes].sort((x, y) => y.degree - x.degree)[0];
    const sizeOf = (t: { font: string }) => parseFloat(/([\d.]+)px/.exec(t.font)![1]);
    const top = r.texts.find((t) => t.text === (busiest.node.caption ?? busiest.id));
    expect(top).toBeDefined();
    expect(sizeOf(top!)).toBe(Math.max(...r.texts.map(sizeOf)));
  });

  test("a graph whose nodes are all alike has no hubs to caption", () => {
    const e = new GraphEngine({ layout: "grid", reduceMotion: true });
    e.setSize(900, 630);
    e.setData(lattice(30));
    e.fit(false);
    const r = recorder();
    renderGraph(r.ctx, e, THEME, 900, 630);
    expect(r.texts.length).toBe(0);
  });

  test("labelMode never draws none", async () => {
    const e = await settled(datasets.find((d) => d.id === "flare-tree")!.data());
    e.setOptions({ labelMode: "never" });
    const r = recorder();
    renderGraph(r.ctx, e, THEME, 900, 630);
    expect(r.texts.length).toBe(0);
  });
});
