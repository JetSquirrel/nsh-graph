/** What happens when data, options or groups change while something else is under way: a layout, a drag, a load. */
import { describe, expect, test } from "nsh/test";
import { GraphEngine, mergeGraphData, type EngineOptions } from "../src/engine";
import type { NativeBackend } from "../src/native";
import { fromGremlin } from "../src/neptune";
import type { GraphData } from "../src/types";
import { lattice } from "./vivagraph";

function engine(options: Partial<EngineOptions> = {}, native: NativeBackend | null = null) {
  const e = new GraphEngine(options, native);
  e.setSize(800, 600);
  return e;
}

function chain(n: number): GraphData {
  return {
    nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}` })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
  };
}

/** Steps 16 ms frames from `from` to `to` ms. */
function run(e: GraphEngine, from: number, to: number) {
  for (let t = from; t <= to; t += 16) e.step(t);
}

const places = (e: GraphEngine) => Object.fromEntries(e.nodes.map((n) => [n.id, [Math.round(n.x), Math.round(n.y)]]));

describe("data changes while a layout animates", () => {
  /** A chain part way from its force layout to the grid. */
  function midway() {
    const e = engine();
    e.setData(chain(30));
    run(e, 0, 9000);
    e.setOptions({ layout: "grid" });
    e.step(10_000);
    e.step(10_100);
    return e;
  }
  const grid = () => {
    const e = engine({ layout: "grid" });
    e.setData(chain(30));
    return places(e);
  };

  test("new captions, in another order, do not stop it, nor start it over", () => {
    const e = midway();
    const d = chain(30);
    e.setData({ nodes: d.nodes.map((n) => ({ ...n, caption: "new" })).reverse(), edges: d.edges.slice().reverse() });
    expect(e.animating).toBe(true);
    run(e, 10_116, 10_480); // the 450 ms it began with
    expect(places(e)).toEqual(grid());
  });

  test("a node pinned on its way stays where it was pinned", () => {
    const e = midway();
    e.setPinned("n3", true);
    const at = e.position("n3")!;
    run(e, 10_116, 11_000);
    expect(e.position("n3")).toEqual(at);
    expect(e.engineNode("n3")!.fx).toBe(at.x);
  });

  test("a node dropped on its way stays where it was dropped", () => {
    const e = midway();
    e.dragStart(e.drawnIndex("n3"));
    e.dragMove(700, 500);
    const at = e.position("n3")!;
    e.dragEnd();
    run(e, 10_116, 11_000);
    expect(e.position("n3")).toEqual(at);
  });
});

describe("a change of edges alone", () => {
  const nodes = ["a", "b", "c"].map((id) => ({ id }));
  const ab = { from: "a", to: "b" };
  const bc = { from: "b", to: "c" };

  for (const layout of ["force", "hierarchical"] as const) {
    test(`runs the ${layout} layout again, and the same edges in another order do not`, () => {
      const e = engine({ layout });
      e.setData({ nodes, edges: [ab] });
      run(e, 0, 9000);
      const before = places(e);
      e.setData({ nodes, edges: [ab, bc] });
      expect(e.animating).toBe(true);
      run(e, 9000, 19_000);
      expect(places(e)).not.toEqual(before);
      expect(e.animating).toBe(false);
      e.setData({ nodes: nodes.slice().reverse(), edges: [bc, ab] });
      expect(e.animating).toBe(false);
      e.setData({ nodes, edges: [bc] }); // one gone
      expect(e.animating).toBe(true);
    });
  }

  test("an edge turned around counts", () => {
    const e = engine({ layout: "hierarchical" });
    e.setData({ nodes, edges: [ab] });
    e.setData({ nodes, edges: [{ from: "b", to: "a" }] });
    expect(e.animating).toBe(true);
  });
});

describe("data changes during a drag", () => {
  test("the drag goes on, whatever the node's new index, and lets go of its pin at the end", () => {
    const e = engine();
    e.setData(chain(5));
    e.dragStart(e.drawnIndex("n0"));
    e.dragMove(100, 100);
    const d = chain(6);
    e.setData({ nodes: d.nodes.reverse(), edges: d.edges });
    expect(e.dragging).toBe(e.drawnIndex("n0"));
    expect(e.isPinned("n0")).toBe(false);
    e.dragMove(500, 400);
    const p = e.position("n0")!;
    const s = e.graphToScreen(p.x, p.y);
    expect([Math.round(s.x), Math.round(s.y)]).toEqual([500, 400]);
    e.dragEnd();
    expect(e.engineNode("n0")!.fx).toBe(null);
    expect(e.sim.alphaTarget).toBe(0);
  });

  test("it ends when the dragged node is gone; one moving with it just drops out", () => {
    const e = engine();
    e.setData(chain(5));
    e.selectNodes(["n1", "n2", "n4"]);
    e.dragStart(e.drawnIndex("n1"));
    e.setData(chain(4)); // without n4
    expect(e.dragging).toBe(e.drawnIndex("n1"));
    const apart = e.position("n2")!.x - e.position("n1")!.x;
    e.dragMove(300, 300);
    expect(Math.abs(e.position("n2")!.x - e.position("n1")!.x - apart)).toBeLessThan(1e-6);
    const d = chain(4);
    e.setData({ nodes: d.nodes.filter((n) => n.id !== "n1"), edges: [] });
    expect(e.dragging).toBe(-1);
    expect(e.sim.alphaTarget).toBe(0);
    expect(e.engineNode("n2")!.fx).toBe(null);
  });

  test("with stickyDrag the node is pinned where it is dropped", () => {
    const e = engine({ stickyDrag: true });
    e.setData(chain(5));
    e.dragStart(0);
    e.setData(chain(6));
    e.dragMove(200, 200);
    e.dragEnd();
    expect(e.isPinned("n0")).toBe(true);
  });
});

describe("loads and events", () => {
  test("data given by a whenLoaded callback, or right after a load that took one slice, is shown", async () => {
    const e = engine();
    const loading = e.setDataAsync(lattice(60), 5);
    expect(e.loading).toBe(true);
    e.whenLoaded(() => void e.setDataAsync(chain(7)));
    await loading;
    expect([e.nodeCount, e.loading]).toEqual([7, false]);

    e.setDataAsync(chain(5), 1000);
    await e.setDataAsync(chain(8), 1000);
    expect([e.nodeCount, e.loading]).toEqual([8, false]);
  });

  test("a selection handler may change options while data loads in slices", async () => {
    const e = engine();
    e.setData(chain(50));
    e.setSelected({ kind: "node", id: "n49" });
    const seen: unknown[] = [];
    e.onEvent = (ev) => {
      if (ev.type !== "selection") return;
      seen.push(ev.selection);
      e.setOptions({ edgeLabels: true });
    };
    await e.setDataAsync(chain(20));
    expect(seen).toEqual([null]);
    expect(e.options.edgeLabels).toBe(true);
  });

  test("a selection handler that changes the data leaves the Rust painter with the edges shown", () => {
    let painterEdges = -1;
    class ForceLayout {
      setConfig() {}
      setGraph() {}
      tick(state: Uint8Array) {
        const n = state.byteLength / 56;
        const s = new Float64Array(state.slice().buffer);
        const out = new Float64Array(n * 6 + 1);
        for (let i = 0; i < n; i++) for (let j = 0; j < 6; j++) out[i * 6 + j] = s[i * 7 + j];
        return new Uint8Array(out.buffer);
      }
    }
    class GraphPainter {
      setEdges(edges: Uint8Array) { painterEdges = edges.byteLength / 40; }
      setNodes() {}
      traceEdges() { return []; }
      traceNodes() { return []; }
    }
    const e = engine({}, { ForceLayout, GraphPainter });
    e.setData(chain(50));
    e.painter;
    e.setSelected({ kind: "node", id: "n49" });
    e.onEvent = (ev) => {
      if (ev.type === "selection" && e.nodeCount === 20) e.setData(chain(10));
    };
    e.setData(chain(20));
    e.painter;
    expect([e.drawnEdges.length, painterEdges]).toEqual([9, 9]);
  });

  test("a group renamed while data loads shows its new name", async () => {
    const e = engine();
    const d = lattice(60);
    d.nodes.forEach((n, i) => (n.group = i % 2 ? "g" : "h"));
    e.setData(d);
    e.setGroupsCollapsed(["g"], true);
    const loading = e.setDataAsync({ ...d }, 1);
    let name = "";
    for (let i = 0; e.loading; i++) {
      e.setGroupLabel("g", (name = `name ${i}`));
      await new Promise((r) => setTimeout(r, 0));
    }
    await loading;
    expect(e.engineNode(e.superId("g"))!.node.caption).toBe(name);
  });
});

test("collapsing a group does not pin again a node the user released; giving the data does", () => {
  const e = engine();
  const d: GraphData = { nodes: [{ id: "a", pinned: true }, { id: "b", group: "g" }, { id: "c", group: "g", pinned: true }], edges: [] };
  e.setData(d);
  e.setPinned("a", false);
  e.setGroupsCollapsed(["g"], true);
  expect(e.isPinned("a")).toBe(false);
  e.setGroupsCollapsed(["g"], false);
  expect([e.isPinned("a"), e.isPinned("c")]).toEqual([false, true]);
  e.setData({ ...d });
  expect(e.isPinned("a")).toBe(true);
});

test("a force setting left out goes back to its default", () => {
  const e = engine();
  e.setOptions({ force: { charge: -900, gravity: 0.2 } });
  e.setOptions({ force: { gravity: 0.2 } });
  expect([e.sim.config.charge, e.sim.config.gravity]).toEqual([-320, 0.2]);
});

test("a stand-in never changes a node shown, and a node fills in a stand-in", () => {
  const mapping = { category: (n: { properties: Record<string, unknown> }) => n.properties.kind as string };
  const bank = fromGremlin([{ id: "1", label: "Thing", type: "vertex", properties: { kind: [{ id: "p", value: "Bank" }] } }], mapping);
  const owns = fromGremlin([{ id: "e", label: "OWNS", type: "edge", outV: "1", inV: "2", outVLabel: "Thing", inVLabel: "Thing" }], mapping);
  expect(mergeGraphData(bank, owns).nodes.map((n) => n.category)).toEqual(["Bank", "Thing"]);
  // Two stand-ins merged are still one.
  const twice = mergeGraphData(owns, owns);
  expect(mergeGraphData(twice, bank).nodes[0].category).toBe("Bank");
  expect(mergeGraphData(bank, twice).nodes[0].category).toBe("Bank");
});
