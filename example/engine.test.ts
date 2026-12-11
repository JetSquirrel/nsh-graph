import { describe, expect, test } from "nsh/test";
import { GraphEngine, mergeGraphData } from "../src/engine";
import { convexHull, edgeShape, roundedHullPath } from "../src/geometry";
import { hierarchicalLayout, circularLayout, gridLayout } from "../src/layouts";
import { OTHER, PALETTE_LIGHT, inkOn } from "../src/palette";
import { ForceSimulation } from "../src/simulation";
import type { GraphData } from "../src/types";

function chain(n: number): GraphData {
  return {
    nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}`, category: i % 2 ? "B" : "A" })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
  };
}

function settle(engine: GraphEngine) {
  let t = 0;
  for (let i = 0; i < 2000 && engine.step((t += 16)); i++);
}

function sized(options = {}) {
  const engine = new GraphEngine({ reduceMotion: true, ...options });
  engine.setSize(800, 600);
  return engine;
}

describe("simulation", () => {
  test("cools down and stops", () => {
    const sim = new ForceSimulation();
    const nodes = Array.from({ length: 30 }, (_, i) => ({ x: i, y: i % 5, vx: 0, vy: 0, fx: null, fy: null, r: 10, group: null }));
    sim.setGraph(nodes, nodes.slice(1).map((_, i) => ({ source: i, target: i + 1 })));
    let ticks = 0;
    while (sim.running && ticks < 1000) {
      sim.tick();
      ticks++;
    }
    expect(sim.running).toBe(false);
    expect(ticks).toBeLessThan(400);
  });

  test("links given as their ends lay out as link objects do; links to no node are left out", () => {
    const make = () => Array.from({ length: 30 }, (_, i) => ({ x: i, y: i % 5, vx: 0, vy: 0, fx: null, fy: null, r: 10, group: null }));
    const objects = make();
    const packed = make();
    const a = new ForceSimulation();
    const b = new ForceSimulation();
    const links = objects.slice(1).map((_, i) => ({ source: i, target: i + 1 }));
    a.setGraph(objects, [...links, { source: 3, target: 99 }, { source: -1, target: 2 }, { source: NaN, target: 4 }]);
    const ends = new Uint32Array(links.length * 2 + 2);
    links.forEach((l, i) => { ends[2 * i] = l.source; ends[2 * i + 1] = l.target; });
    ends[ends.length - 2] = 5;
    ends[ends.length - 1] = 30; // no node 30
    b.setGraph(packed, ends);
    for (let t = 0; t < 50; t++) { a.tick(); b.tick(); }
    expect(packed.map((n) => [n.x, n.y])).toEqual(objects.map((n) => [n.x, n.y]));
    expect(b.links.slice(0, 2)).toEqual([{ source: 0, target: 1 }, { source: 1, target: 2 }]);
    expect(b.links.length).toBe(links.length + 1);
  });

  test("keeps nodes apart and linked nodes closer than unlinked ones", () => {
    const engine = sized();
    engine.setData(chain(25));
    settle(engine);
    const nodes = engine.nodes;
    let minGap = Infinity;
    for (let i = 0; i < nodes.length; i++)
      for (let j = i + 1; j < nodes.length; j++) {
        const d = Math.hypot(nodes[i].x - nodes[j].x, nodes[i].y - nodes[j].y);
        minGap = Math.min(minGap, d - nodes[i].r - nodes[j].r);
      }
    expect(minGap).toBeGreaterThan(0);
    const linked = engine.edges.map((e) => Math.hypot(nodes[e.source].x - nodes[e.target].x, nodes[e.source].y - nodes[e.target].y));
    const meanLinked = linked.reduce((a, b) => a + b, 0) / linked.length;
    const far = Math.hypot(nodes[0].x - nodes[24].x, nodes[0].y - nodes[24].y);
    expect(meanLinked).toBeLessThan(far);
  });

  test("pinned nodes do not move", () => {
    const engine = sized();
    const data = chain(6);
    data.nodes[2] = { ...data.nodes[2], pinned: true, x: 300, y: -200 };
    engine.setData(data);
    settle(engine);
    expect(engine.position("n2")).toEqual({ x: 300, y: -200 });
    expect(engine.isPinned("n2")).toBe(true);
  });

  test("setPositions moves nodes already in the graph and stops the layout when it places them all", () => {
    const engine = sized();
    engine.setData(chain(4));
    settle(engine);
    const saved = engine.nodeIds().map((id, i) => ({ id, x: i * 50, y: -i * 20, pinned: i === 3 }));
    engine.setPositions([...saved, { id: "missing", x: 1, y: 1 }, { id: "n0", x: NaN, y: 0 }]);
    settle(engine);
    for (const p of saved) expect(engine.position(p.id)).toEqual({ x: p.x, y: p.y });
    expect(engine.isPinned("n3")).toBe(true);
    expect(engine.isPinned("n0")).toBe(false);
  });

  test("setPositions keeps a pin at the new place, releases one when asked, and lets the rest make room", () => {
    const engine = sized();
    const data = chain(5);
    data.nodes[1] = { ...data.nodes[1], pinned: true, x: 0, y: 0 };
    engine.setData(data);
    settle(engine);
    const before = engine.position("n4")!;
    engine.setPositions([{ id: "n1", x: 400, y: 300 }]);
    settle(engine);
    expect(engine.position("n1")).toEqual({ x: 400, y: 300 });
    expect(engine.isPinned("n1")).toBe(true);
    expect(engine.position("n4")).not.toEqual(before);
    engine.setPositions([{ id: "n1", x: 10, y: 10, pinned: false }]);
    expect(engine.isPinned("n1")).toBe(false);
  });

  test("setPositions holds under the other layouts only for pinned nodes", () => {
    const engine = sized({ layout: "grid" });
    engine.setData({ nodes: ["a", "b", "c", "d"].map((id) => ({ id })), edges: [] });
    const grid = engine.position("a")!;
    engine.setPositions([
      { id: "a", x: 900, y: 900 },
      { id: "b", x: -900, y: -900, pinned: true },
    ]);
    expect(engine.position("a")).toEqual({ x: 900, y: 900 });
    engine.relayout();
    settle(engine);
    expect(engine.position("a")).toEqual(grid);
    expect(engine.position("b")).toEqual({ x: -900, y: -900 });
  });
});

describe("hidden nodes", () => {
  const hide = (data: GraphData, ids: string[]): GraphData => ({
    nodes: data.nodes.map((n) => (ids.includes(n.id) ? { ...n, hidden: true } : n)),
    edges: data.edges,
  });

  test("are not drawn, nor their edges, and come back where they were, pinned", () => {
    const engine = sized();
    const data = chain(5);
    engine.setData(data);
    settle(engine);
    engine.setPositions([{ id: "n2", x: 333, y: -111, pinned: true }]);
    settle(engine);

    engine.setData(hide(data, ["n2"]));
    expect(engine.nodes.map((n) => n.id)).toEqual(["n0", "n1", "n3", "n4"]);
    expect(engine.edges.length).toBe(2); // n0-n1 and n3-n4: the two to and from n2 are not drawn
    expect(engine.nodeCount).toBe(5);
    expect(engine.position("n2")).toEqual({ x: 333, y: -111 });
    expect(engine.isPinned("n2")).toBe(true);
    expect(engine.hitTest(...Object.values(engine.graphToScreen(333, -111)) as [number, number])).toEqual({ kind: "background" });
    settle(engine);

    engine.setData(data);
    expect(engine.nodes.length).toBe(5);
    expect(engine.edges.length).toBe(4);
    settle(engine);
    expect(engine.position("n2")).toEqual({ x: 333, y: -111 });
    expect(engine.isPinned("n2")).toBe(true);
  });

  test("an unpinned node comes back near where it was, and the layout only makes room", () => {
    const engine = sized();
    const data = chain(8);
    engine.setData(data);
    settle(engine);
    const before = engine.position("n7")!;
    engine.setData(hide(data, ["n7"]));
    settle(engine);
    engine.setData(data);
    expect(engine.position("n7")).toEqual(before); // where it was, not placed next to a neighbor
    expect(engine.sim.alpha).toBeLessThanOrEqual(0.3);
  });

  test("can be placed and pinned while hidden, and are let go from the selection", () => {
    const engine = sized();
    const data = chain(4);
    engine.setData(data);
    settle(engine);
    engine.selectNodes(["n1", "n3"]);
    engine.setData(hide(data, ["n3"]));
    expect(engine.isSelected("n1")).toBe(true);
    expect(engine.isSelected("n3")).toBe(false);
    engine.selectNodes(["n3"], "add");
    expect(engine.isSelected("n3")).toBe(false);

    engine.setPositions([{ id: "n3", x: -50, y: 70, pinned: true }]);
    expect(engine.position("n3")).toEqual({ x: -50, y: 70 });
    engine.setData(data);
    settle(engine);
    expect(engine.position("n3")).toEqual({ x: -50, y: 70 });
  });

  test("a node hidden from the start is placed when it is first shown, and cannot be pinned before", () => {
    const engine = sized();
    const data = chain(3);
    engine.setData(hide(data, ["n2"]));
    expect(engine.position("n2")).toBeUndefined();
    engine.setPinned("n2", true);
    expect(engine.isPinned("n2")).toBe(false);
    engine.setData(data);
    const p = engine.position("n2")!;
    expect(Number.isFinite(p.x) && Number.isFinite(p.y)).toBe(true);
  });

  test("keep their category's color but are not counted in the legend", () => {
    const engine = sized({ colorBy: "category" });
    const data: GraphData = {
      nodes: [{ id: "a", category: "A" }, { id: "b", category: "B" }, { id: "c", category: "B" }, { id: "d", category: "C" }],
      edges: [],
    };
    engine.setData(data);
    const colors = new Map(engine.legend(PALETTE_LIGHT).map((e) => [e.key, e.color]));
    engine.setData(hide(data, ["b", "c"]));
    const legend = engine.legend(PALETTE_LIGHT);
    expect(legend.map((e) => e.key).sort()).toEqual(["A", "C"]);
    for (const e of legend) expect(e.color).toBe(colors.get(e.key));
  });

  test("are not part of a collapsed group's super node", () => {
    const engine = sized();
    const data: GraphData = {
      nodes: [{ id: "a", group: "g" }, { id: "b", group: "g" }, { id: "c", group: "g" }, { id: "x" }],
      edges: [{ from: "a", to: "x" }, { from: "c", to: "x" }],
    };
    engine.setData(hide(data, ["c"]));
    engine.setGroupsCollapsed(["g"], true);
    const superNode = engine.nodes.find((n) => n.superOf === "g")!;
    expect(superNode.members).toBe(2);
    expect(engine.edges.length).toBe(1); // a-x only: c-x is not drawn
  });
});

describe("data", () => {
  test("keeps positions by id and places new nodes next to a neighbor", () => {
    const engine = sized();
    engine.setData(chain(5));
    settle(engine);
    const before = engine.position("n4")!;
    engine.setData(mergeGraphData(chain(5), { nodes: [{ id: "x" }], edges: [{ from: "n4", to: "x" }] }));
    expect(engine.position("n4")).toEqual(before);
    const x = engine.position("x")!;
    expect(Math.hypot(x.x - before.x, x.y - before.y)).toBeLessThan(200);
  });

  test("drops edges whose ends are missing and numbers parallel edges", () => {
    const engine = sized();
    engine.setData({
      nodes: [{ id: "a" }, { id: "b" }],
      edges: [
        { from: "a", to: "b" },
        { from: "a", to: "b" },
        { from: "b", to: "a" },
        { from: "a", to: "a" },
        { from: "a", to: "ghost" },
      ],
    });
    expect(engine.edges.length).toBe(4);
    const bends = engine.edges.filter((e) => !e.self).map((e) => e.bend);
    // Three parallel edges spread symmetrically: offsets -s, 0, +s (the reversed one flipped back).
    expect(bends.map((b) => Math.abs(b)).sort((x, y) => x - y)).toEqual([0, 22, 22]);
    expect(new Set(engine.edges.map((e) => e.id)).size).toBe(4);
    expect(engine.edges.filter((e) => e.self).length).toBe(1);
    expect(engine.degree("a")).toBe(4);
  });

  test("keeps the selection while its node exists and clears it after", () => {
    const engine = sized();
    const events: string[] = [];
    engine.onEvent = (e) => e.type === "selection" && events.push(e.selection?.kind ?? "none");
    engine.setData(chain(3));
    engine.setSelected({ kind: "node", id: "n1" });
    engine.setData(chain(3));
    expect(engine.selection()?.kind).toBe("node");
    engine.setData({ nodes: [{ id: "n0" }], edges: [] });
    expect(engine.selection()).toBeNull();
    expect(events).toEqual(["node", "none"]);
  });

  test("selects several nodes: add, toggle, remove, and the primary one is the last added", () => {
    const engine = sized();
    const events: number[] = [];
    engine.onEvent = (e) => e.type === "selection" && events.push(e.selection?.kind === "node" ? e.selection.nodes.length : 0);
    engine.setData(chain(4));
    engine.selectNodes(["n0", "n2", "missing"]);
    let sel = engine.selection();
    expect(sel?.kind === "node" && sel.nodes.map((n) => n.id)).toEqual(["n0", "n2"]);
    expect(sel?.kind === "node" && sel.node.id).toBe("n2");
    engine.selectNodes(["n3"], "add");
    engine.selectNodes(["n0"], "toggle");
    sel = engine.selection();
    expect(sel?.kind === "node" && sel.nodes.map((n) => n.id)).toEqual(["n2", "n3"]);
    engine.selectNodes(["n3"], "remove");
    expect(engine.selected).toEqual({ kind: "node", id: "n2" });
    engine.selectNodes(["n2"], "add"); // no change, no event
    expect(events).toEqual([2, 3, 2, 1]);
    // Selecting an edge lets the nodes go.
    engine.setSelected({ kind: "edge", id: engine.edges[0].id });
    expect(engine.selectedNodes.size).toBe(0);
    engine.selectNodes(["n1"], "add");
    expect(engine.selection()?.kind).toBe("node");
  });

  test("a data change keeps the selected nodes that are still there", () => {
    const engine = sized();
    engine.setData(chain(4));
    engine.selectNodes(["n1", "n3"]);
    engine.setData(chain(3));
    const sel = engine.selection();
    expect(sel?.kind === "node" && sel.nodes.map((n) => n.id)).toEqual(["n1"]);
    expect(engine.selected).toEqual({ kind: "node", id: "n1" });
  });

  test("a selection box selects the nodes inside it, adding to what was selected", () => {
    const engine = sized({ layout: "grid" });
    engine.setData({ nodes: ["a", "b", "c", "d"].map((id) => ({ id })), edges: [] });
    engine.fit(false);
    const at = (id: string) => {
      const p = engine.position(id)!;
      return engine.graphToScreen(p.x, p.y);
    };
    const [a, b, c, d] = ["a", "b", "c", "d"].map(at);
    engine.setSelected({ kind: "node", id: "a" });
    engine.marqueeStart(Math.min(b.x, d.x) - 5, Math.min(b.y, d.y) - 5, true);
    engine.marqueeMove(Math.max(b.x, d.x) + 5, Math.max(b.y, d.y) + 5);
    expect([...engine.selectedNodes].sort()).toEqual(["a", "b", "d"]);
    // Shrinking the box lets go of what left it, but never of what was selected before.
    engine.marqueeMove(b.x + 5, b.y + 5);
    expect([...engine.selectedNodes].sort()).toEqual(["a", "b"]);
    engine.marqueeEnd();
    expect(engine.marquee).toBeNull();
    expect(engine.nodesInRect(c.x + 5, c.y + 5, c.x - 5, c.y - 5)).toEqual(["c"]);
  });

  test("dragging one of the selected nodes moves them all, and only the dragged one with stickyDrag off", () => {
    const engine = sized({ layout: "grid" });
    engine.setData({ nodes: ["a", "b", "c"].map((id) => ({ id })), edges: [] });
    engine.fit(false);
    engine.selectNodes(["a", "b"]);
    const before = ["a", "b", "c"].map((id) => ({ ...engine.position(id)! }));
    const a = engine.engineNode("a")!;
    const s = engine.graphToScreen(a.x, a.y);
    engine.dragStart(a.index);
    engine.dragMove(s.x + 40, s.y + 30);
    const dx = engine.position("a")!.x - before[0].x;
    const dy = engine.position("a")!.y - before[0].y;
    expect(dx).toBeGreaterThan(0);
    expect(Math.abs(engine.position("b")!.x - before[1].x - dx)).toBeLessThan(1e-6);
    expect(Math.abs(engine.position("b")!.y - before[1].y - dy)).toBeLessThan(1e-6);
    expect(engine.position("c")).toEqual(before[2]);
    engine.dragEnd();
    expect(engine.isPinned("a")).toBe(false);
    expect(engine.isPinned("b")).toBe(false);
    // A node outside the selection drags alone.
    const c = engine.engineNode("c")!;
    const sc = engine.graphToScreen(c.x, c.y);
    const bBefore = { ...engine.position("b")! };
    engine.dragStart(c.index);
    engine.dragMove(sc.x + 20, sc.y);
    expect(engine.position("b")).toEqual(bBefore);
    engine.dragEnd();
  });

  test("with several nodes selected, the focus is all of them and their neighbors", () => {
    const engine = sized();
    engine.setData(chain(6));
    engine.selectNodes(["n0", "n4"]);
    const f = engine.focus()!;
    const ids = [...f.nodes].map((i) => engine.nodes[i].id).sort();
    expect(ids).toEqual(["n0", "n1", "n3", "n4", "n5"]);
    expect(f.edges.size).toBe(3);
  });

  test("fitNodes fits only the nodes given", () => {
    const engine = sized({ layout: "grid" });
    engine.setData({ nodes: Array.from({ length: 400 }, (_, i) => ({ id: `n${i}` })), edges: [] });
    engine.fit(false);
    const k = engine.k;
    engine.fitNodes(["n0", "n1"], false);
    expect(engine.k).toBeGreaterThan(k);
    expect(engine.autoFit).toBe(false);
    for (const id of ["n0", "n1"]) {
      const p = engine.position(id)!;
      const s = engine.graphToScreen(p.x, p.y);
      expect(s.x > 0 && s.x < 800 && s.y > 0 && s.y < 600).toBe(true);
    }
  });

  test("mergeGraphData merges by id", () => {
    const merged = mergeGraphData(
      { nodes: [{ id: "a", caption: "A" }], edges: [{ id: "e", from: "a", to: "a" }] },
      { nodes: [{ id: "a", category: "X" }, { id: "b" }], edges: [{ id: "e", from: "a", to: "b" }] },
    );
    expect(merged.nodes).toEqual([{ id: "a", caption: "A", category: "X" }, { id: "b" }]);
    expect(merged.edges).toEqual([{ id: "e", from: "a", to: "b" }]);
  });
});

describe("viewport and hits", () => {
  test("zoomAt keeps the point under the pointer still", () => {
    const engine = sized();
    engine.setData(chain(4));
    const before = engine.screenToGraph(123, 456);
    engine.zoomAt(1.7, 123, 456);
    const after = engine.screenToGraph(123, 456);
    expect(Math.abs(after.x - before.x)).toBeLessThan(1e-9);
    expect(Math.abs(after.y - before.y)).toBeLessThan(1e-9);
    expect(engine.autoFit).toBe(false);
  });

  test("fit puts every node on screen", () => {
    const engine = sized();
    engine.setData(chain(30));
    settle(engine);
    engine.panBy(5000, 5000);
    engine.fit(false);
    for (const n of engine.nodes) {
      const p = engine.graphToScreen(n.x, n.y);
      expect(p.x).toBeGreaterThanOrEqual(0);
      expect(p.y).toBeGreaterThanOrEqual(0);
      expect(p.x).toBeLessThanOrEqual(800);
      expect(p.y).toBeLessThanOrEqual(600);
    }
  });

  test("hit tests nodes, edges and the background", () => {
    const engine = sized({ layout: "grid" });
    engine.setData({ nodes: [{ id: "a", size: 10, x: 0, y: 0 }, { id: "b", size: 10 }], edges: [{ from: "a", to: "b", caption: "R" }] });
    const a = engine.position("a")!;
    const b = engine.position("b")!;
    const sa = engine.graphToScreen(a.x, a.y);
    const mid = engine.graphToScreen((a.x + b.x) / 2, (a.y + b.y) / 2);
    expect(engine.hitTest(sa.x, sa.y)).toMatchObject({ kind: "node", node: { id: "a" } });
    expect(engine.hitTest(mid.x, mid.y)).toMatchObject({ kind: "edge", edge: { caption: "R" } });
    expect(engine.hitTest(mid.x, mid.y + 200)).toEqual({ kind: "background" });
  });

  test("dragging pins only with stickyDrag", () => {
    const engine = sized();
    engine.setData(chain(3));
    engine.dragStart(1);
    engine.dragMove(10, 10);
    engine.dragEnd();
    expect(engine.isPinned("n1")).toBe(false);
    engine.setOptions({ stickyDrag: true });
    engine.dragStart(1);
    engine.dragMove(20, 20);
    engine.dragEnd();
    expect(engine.isPinned("n1")).toBe(true);
    expect(engine.position("n1")).toEqual(engine.screenToGraph(20, 20));
  });

  test("arrow keys walk to the nearest node in that direction", () => {
    const engine = sized({ layout: "grid" });
    engine.setData({ nodes: ["a", "b", "c", "d"].map((id) => ({ id })), edges: [] });
    // Grid of 2x2: a b / c d
    engine.setSelected({ kind: "node", id: "a" });
    expect(engine.nearestInDirection(1, 0)?.id).toBe("b");
    expect(engine.nearestInDirection(0, 1)?.id).toBe("c");
    expect(engine.nearestInDirection(-1, 0)).toBeNull();
  });
});

describe("layouts", () => {
  const nodes = (n: number) => Array.from({ length: n }, () => ({ r: 10, category: "", group: null, degree: 1 }));

  test("hierarchical puts every edge of a DAG pointing down", () => {
    const edges = [
      { source: 0, target: 1 }, { source: 0, target: 2 }, { source: 1, target: 3 },
      { source: 2, target: 3 }, { source: 3, target: 4 }, { source: 5, target: 4 },
    ];
    const p = hierarchicalLayout(nodes(6), edges);
    for (const e of edges) expect(p[e.target].y).toBeGreaterThan(p[e.source].y);
  });

  test("hierarchical survives cycles and directions", () => {
    const edges = [{ source: 0, target: 1 }, { source: 1, target: 2 }, { source: 2, target: 0 }];
    const p = hierarchicalLayout(nodes(3), edges, { direction: "right" });
    expect(p.every((q) => Number.isFinite(q.x) && Number.isFinite(q.y))).toBe(true);
    expect(new Set(p.map((q) => q.x)).size).toBe(3);
  });

  test("circular and grid place nodes apart", () => {
    for (const p of [circularLayout(nodes(12)), gridLayout(nodes(12))]) {
      for (let i = 0; i < p.length; i++)
        for (let j = i + 1; j < p.length; j++) expect(Math.hypot(p[i].x - p[j].x, p[i].y - p[j].y)).toBeGreaterThan(20);
    }
  });
});

describe("colors and geometry", () => {
  test("categories keep their colors; the ninth shares the neutral one", () => {
    const engine = sized();
    const data = (cats: string[]) => ({ nodes: cats.map((c, i) => ({ id: `${i}`, category: c })), edges: [] });
    engine.setData(data(["A", "B", "C"]));
    const before = engine.legend(PALETTE_LIGHT);
    engine.setData(data(["C"]));
    expect(engine.legend(PALETTE_LIGHT)[0]).toMatchObject({ key: "C", color: before[2].color });
    engine.setData(data(["A", "B", "C", "D", "E", "F", "G", "H", "I"]));
    const legend = engine.legend(PALETTE_LIGHT);
    expect(legend.find((e) => e.key === "I")?.color).toBe(OTHER);
    expect(new Set(legend.slice(0, 8).map((e) => e.color)).size).toBe(8);
  });

  test("nodes without a category or group share the neutral color", () => {
    const engine = sized({ colorBy: "group" });
    engine.setData({ nodes: [{ id: "a", group: "g1" }, { id: "b" }, { id: "c", group: "g2" }], edges: [] });
    const legend = engine.legend(PALETTE_LIGHT);
    expect(legend.map((e) => [e.key, e.color])).toEqual([["g1", PALETTE_LIGHT[0]], ["g2", PALETTE_LIGHT[1]], ["", OTHER]]);
  });

  test("the colors a frame draws with follow the data, colorBy and the palette", () => {
    const engine = sized();
    const fills = (palette: readonly string[] = PALETTE_LIGHT) => {
      const c = engine.nodeColors(palette, OTHER);
      // What the cache gives is what colorOf says, and ranks index the sorted distinct fills.
      expect(c.fills).toEqual(engine.nodes.map((n) => engine.colorOf(n, palette, OTHER)));
      expect(c.distinct).toEqual([...new Set(c.fills)].sort());
      c.fills.forEach((f, i) => expect(c.distinct[c.rank[i]]).toBe(f));
      return c.fills;
    };
    engine.setData({ nodes: [{ id: "a", category: "A", group: "g" }, { id: "b", category: "B", group: "g" }], edges: [] });
    const first = fills();
    expect(engine.nodeColors(PALETTE_LIGHT, OTHER).fills).toBe(first); // kept between frames
    engine.setData({ nodes: [{ id: "a", category: "A", group: "g" }, { id: "b", category: "B", group: "g", color: "#123456" }], edges: [] });
    expect(fills()[1]).toBe("#123456");
    engine.setOptions({ colorBy: "group" });
    const byGroup = fills();
    expect(byGroup[0]).toBe(PALETTE_LIGHT[0]);
    expect(fills(PALETTE_LIGHT.slice(0, 1))).toEqual([PALETTE_LIGHT[0], "#123456"]);
  });

  test("edges with their own color or width are listed to be drawn on their own", () => {
    const engine = sized();
    engine.setData({
      nodes: [{ id: "a" }, { id: "b" }],
      edges: [{ from: "a", to: "b" }, { from: "a", to: "b", color: "#f00" }, { from: "b", to: "a", width: 3 }, { from: "b", to: "a", width: 1.5 }],
    });
    expect(engine.customEdges).toEqual([1, 2]);
    engine.setData({ nodes: [{ id: "a" }, { id: "b" }], edges: [{ from: "a", to: "b" }] });
    expect(engine.customEdges).toEqual([]);
  });

  test("captions inside nodes are white except on yellow", () => {
    expect(PALETTE_LIGHT.map(inkOn)).toEqual(PALETTE_LIGHT.map((c) => (c === "#eda100" ? "#0b0b0b" : "#ffffff")));
  });

  test("edge shapes end on the node circles", () => {
    const s = edgeShape({ x: 0, y: 0 }, 10, { x: 100, y: 0 }, 20, 0, false);
    expect(s.a).toEqual({ x: 10, y: 0 });
    expect(s.b).toEqual({ x: 80, y: 0 });
    const curved = edgeShape({ x: 0, y: 0 }, 10, { x: 100, y: 0 }, 10, 20, false);
    expect(Math.abs(curved.mid.y)).toBeGreaterThan(15);
  });

  test("hulls are convex and their outline closes", () => {
    const hull = convexHull([{ x: 0, y: 0 }, { x: 10, y: 0 }, { x: 5, y: 5 }, { x: 10, y: 10 }, { x: 0, y: 10 }]);
    expect(hull.length).toBe(4);
    const calls: string[] = [];
    roundedHullPath({ moveTo: () => calls.push("m"), arc: () => calls.push("a"), closePath: () => calls.push("z") }, hull, 8);
    expect(calls).toEqual(["m", "a", "a", "a", "a", "z"]);
  });
});
