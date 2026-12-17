// The view around the engine: loads under way while the view changes, bundles drawn selected, image sizes.
import { describe, expect, open, test } from "nsh/test";
import { imageFrame } from "../src/controller";
import { GraphEngine } from "../src/engine";
import { gridLayout } from "../src/layouts";
import { OTHER, PALETTE_LIGHT, naturalCompare } from "../src/palette";
import { renderGraph, type Ctx2D, type RenderTheme } from "../src/render";

const THEME: RenderTheme = {
  background: null, text: "#111111", surface: "#ffffff", edge: "#999999", edgeHighlight: "#ff00ff",
  edgeText: "#666666", selection: "#2563eb", palette: PALETTE_LIGHT, other: OTHER, fontFamily: "system-ui",
};

describe("loading a large graph in the view", () => {
  test("unmounting while it loads leaves nothing running", async () => {
    const app = await open("./fixtures/BigLoad.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:unmount"); // straight away: the load is still under way
    await app.waitFor("id:gone");
    await app.wait(3000); // long enough for the load to have finished; nothing may throw or wake a frame
    expect(app.shows("id:graph")).toBe(false);
  }, 60_000);

  test("options changed while it loads apply once it is shown", async () => {
    const app = await open("./fixtures/BigLoad.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:by-group");
    // By group: two groups (west, east), where by category there are eight regions.
    await app.waitFor("text:legend: 2", { timeout: 20_000 });
  }, 60_000);

  test("small data given while a large graph loads replaces it", async () => {
    const app = await open("./fixtures/BigLoad.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:small");
    await app.waitFor("text:legend: 8", { timeout: 20_000 });
    await app.wait(3000); // the large load, superseded, must not come back
    expect(app.shows("text:legend: 8")).toBe(true);
  }, 60_000);
});

describe("putting a layout back with the controller", () => {
  test("setPositions straight after the data places nodes the data brings", async () => {
    const app = await open("./fixtures/Placed.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:open-small");
    await app.wait(500);
    await app.press("id:read-small");
    await app.waitFor("text:n1 -40,80 pinned; last 320,640 pinned");
  });

  test("on a graph that loads in slices it waits until the graph is shown", async () => {
    const app = await open("./fixtures/Placed.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:open-big"); // 6,000 nodes + 5,999 edges: past 8,000, so the load is under way
    await app.wait(4000);
    await app.press("id:read-big");
    await app.waitFor("text:n1 -40,80 pinned; last 320,640 pinned", { timeout: 20_000 });
  }, 60_000);
});

describe("the controller in the handler that changes the props", () => {
  test("sees the data just given", async () => {
    const app = await open("./fixtures/SameHandler.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:grow");
    await app.waitFor("text:n3 there, degree of n1 2, selected n3 1x");
  });

  test("may be called after the data that keeps the view mounted is gone", async () => {
    const app = await open("./fixtures/SameHandler.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:close");
    await app.waitFor("text:closed");
  });
});

/** A context that records the colors strokes are drawn with. */
function strokes() {
  const seen = new Set<string>();
  const state: Record<string, unknown> = {};
  const ctx = new Proxy({} as Ctx2D, {
    get(_, key: string) {
      if (key === "measureText") return (t: string) => ({ width: t.length * 6 });
      if (key === "stroke") return () => seen.add(String(state.strokeStyle));
      if (key in state) return state[key];
      return () => {};
    },
    set(_, key: string, value) {
      state[key] = value;
      return true;
    },
  });
  return { ctx, seen };
}

test("a selected edge bundle is drawn highlighted", () => {
  const e = new GraphEngine({ layout: "grid", reduceMotion: true });
  e.setSize(800, 600);
  e.setData({
    nodes: [{ id: "a", group: "g" }, { id: "b", group: "g" }, { id: "x" }],
    edges: [{ from: "a", to: "x" }, { from: "b", to: "x" }],
  });
  e.setGroupsCollapsed(["g"], true);
  const bundle = e.edges.find((ed) => ed.bundle !== null && ed.bundle.length > 1)!;
  expect(bundle).toBeDefined();
  const before = strokes();
  renderGraph(before.ctx, e, THEME, 800, 600);
  expect(before.seen.has(THEME.edgeHighlight)).toBe(false);
  e.setSelected({ kind: "bundle", id: bundle.id });
  const after = strokes();
  renderGraph(after.ctx, e, THEME, 800, 600);
  expect(after.seen.has(THEME.edgeHighlight)).toBe(true);
});

describe("imageFrame", () => {
  test("a graph that fits is drawn at zoom 1, with padding and room for captions", () => {
    const f = imageFrame({ x0: 0, y0: 0, x1: 500, y1: 300 }, { padding: 40 });
    expect(f.k).toBe(1);
    expect(f.width).toBe(580);
    expect(f.height).toBe(300 + 24 + 80);
  });

  test("a graph too big for maxSize is drawn smaller, within it at the scale given", () => {
    const f = imageFrame({ x0: -50_000, y0: 0, x1: 50_000, y1: 1000 }, { maxSize: 4096, scale: 2 });
    expect(f.k).toBeLessThan(1);
    expect(f.width * 2).toBeLessThanOrEqual(4096 + 2);
    expect(f.height * 2).toBeLessThanOrEqual(4096 + 2);
    // The graph's left edge lands at the padding.
    expect(Math.round(-50_000 * f.k + f.tx)).toBe(40);
  });

  test("no nodes: a small blank image", () => {
    const f = imageFrame(null);
    expect(f.k).toBe(1);
    expect(f.width).toBe(80);
  });
});

test("the grid layout orders by group, category (natural order) and degree, and stays fast on big graphs", () => {
  const nodes = Array.from({ length: 40 }, (_, i) => ({
    r: 10,
    group: i % 3 === 0 ? null : `g${(i * 7) % 11}`,
    category: `c${(i * 5) % 12}`,
    degree: (i * 13) % 9,
  }));
  // The order the comparator used to give, by names node against node.
  const expected = nodes
    .map((_, i) => i)
    .sort((a, b) =>
      naturalCompare(nodes[a].group ?? "", nodes[b].group ?? "") ||
      naturalCompare(nodes[a].category, nodes[b].category) ||
      nodes[b].degree - nodes[a].degree ||
      a - b);
  const pos = gridLayout(nodes);
  const byPosition = nodes.map((_, i) => i).sort((a, b) => pos[a].y - pos[b].y || pos[a].x - pos[b].x);
  expect(byPosition).toEqual(expected);

  const big = Array.from({ length: 10_000 }, (_, i) => ({ r: 10, group: `team ${i % 40}`, category: `kind ${i % 25}`, degree: i % 7 }));
  const t0 = Date.now();
  gridLayout(big);
  expect(Date.now() - t0).toBeLessThan(1000);
});
