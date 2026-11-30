import { describe, expect, test } from "nsh/test";
import { GraphEngine } from "../src/engine";
import type { GraphData } from "../src/types";
import { lattice } from "./vivagraph";

function engine() {
  const e = new GraphEngine({ layout: "force", reduceMotion: true });
  e.setSize(800, 600);
  return e;
}

/** What a load leaves behind, to compare two loads. */
function snapshot(e: GraphEngine) {
  return {
    nodes: e.nodes.map((n) => [n.id, n.index, n.degree, n.r, Math.round(n.x * 1000), Math.round(n.y * 1000)]),
    edges: e.edges.map((ed) => [ed.id, ed.source, ed.target, ed.bend, ed.loopIndex, ed.self]),
    custom: e.customEdges,
    count: [e.nodeCount, e.edgeCount],
  };
}

/** Parallel edges, loops, a custom edge and a duplicate id, so every step of a load has work. */
function awkward(): GraphData {
  const d = lattice(70); // 4,900 nodes, 9,660 edges: several slices
  d.edges.push({ from: "0,0", to: "1,0" }, { from: "1,0", to: "0,0" }, { from: "2,2", to: "2,2" });
  d.edges.push({ from: "3,3", to: "4,3", color: "red" }, { id: "dup", from: "5,5", to: "6,5" }, { id: "dup", from: "6,5", to: "7,5" });
  d.nodes.push({ id: "0,0" }); // a duplicate node: the first one wins
  return d;
}

describe("setDataAsync", () => {
  test("shows exactly what setData shows", async () => {
    const a = engine();
    a.setData(awkward());
    const b = engine();
    const loading = b.setDataAsync(awkward(), 5);
    expect(b.loading).toBe(true);
    await loading;
    expect(b.loading).toBe(false);
    expect(snapshot(b)).toEqual(snapshot(a));
  });

  test("works in slices, giving the event loop turns in between", async () => {
    const e = engine();
    let turns = 0;
    const timer = setInterval(() => turns++, 0);
    const t0 = Date.now();
    await e.setDataAsync(lattice(120), 20); // 14,400 nodes, 28,560 edges
    clearInterval(timer);
    expect(e.nodeCount).toBe(14_400);
    expect(turns).toBeGreaterThan(3);
    console.log(`loaded in ${Date.now() - t0} ms, ${turns} turns`);
  }, 60_000);

  test("data given while one loads waits, and only the latest is loaded", async () => {
    const e = engine();
    const first = e.setDataAsync(lattice(60), 5);
    e.setDataAsync(lattice(10), 5);
    const last = e.setDataAsync(lattice(20), 5);
    expect(first).toBe(last); // one run, resolved once the latest is shown
    await last;
    expect(e.nodeCount).toBe(400);
    expect(e.edgeCount).toBe(2 * 20 * 19);
  });

  test("setData during a load finishes it first, and wins", async () => {
    const e = engine();
    const loading = e.setDataAsync(lattice(60), 5);
    e.setDataAsync(lattice(30), 5); // waiting: dropped by the setData below
    e.setData(lattice(5));
    expect(e.loading).toBe(false);
    expect(e.nodeCount).toBe(25);
    await loading;
    expect(e.nodeCount).toBe(25);
  });

  test("collapsing a group during a load finishes the load first", async () => {
    const e = engine();
    const d = lattice(60);
    d.nodes.forEach((n, i) => (n.group = i < 100 ? "a" : "b"));
    const loading = e.setDataAsync(d, 5);
    e.setGroupsCollapsed(["a"], true);
    expect(e.loading).toBe(false);
    expect(e.nodes.length).toBe(3600 - 100 + 1);
    await loading;
    expect(e.isCollapsed("a")).toBe(true);
  });

  test("whenLoaded runs at once when idle, and after the load otherwise", async () => {
    const e = engine();
    const seen: number[] = [];
    e.whenLoaded(() => seen.push(e.nodeCount));
    const loading = e.setDataAsync(lattice(40), 5);
    e.whenLoaded(() => seen.push(e.nodeCount));
    expect(seen).toEqual([0]);
    await loading;
    expect(seen).toEqual([0, 1600]);
  });
});
