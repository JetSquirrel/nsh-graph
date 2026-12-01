import { expect, open, test } from "nsh/test";
import type { GraphData } from "nsh-graph";
import { hello, lattice, preferential, seedling, sprout, teams } from "./vivagraph";

/** Every edge joins two nodes that exist, and ids are unique. */
function wellFormed(d: GraphData) {
  const ids = new Set(d.nodes.map((n) => n.id));
  expect(ids.size).toBe(d.nodes.length);
  for (const e of d.edges) {
    expect(ids.has(e.from)).toBe(true);
    expect(ids.has(e.to)).toBe(true);
  }
}

test("the generated graphs are well formed and the sizes VivaGraph's examples use", () => {
  for (const d of [hello(), teams(), preferential(5000), lattice(30), seedling()]) wellFormed(d);
  wellFormed({ nodes: [...seedling().nodes, ...sprout("g0", 1).nodes], edges: sprout("g0", 1).edges });
  expect(hello().nodes.length).toBe(4);
  const t = teams();
  expect(t.nodes.length).toBe(6 * 240);
  expect(new Set(t.nodes.map((n) => n.group)).size).toBe(6);
  const big = preferential(5000);
  expect(big.edges.length).toBe(4999);
  expect(preferential(5000)).toEqual(big); // seeded
  const l = lattice(30);
  expect(l.nodes.length).toBe(900);
  expect(l.edges.length).toBe(2 * 30 * 29);
  // Colored by structure: eight branches, eight regions of about the same size.
  expect(new Set(big.nodes.map((n) => n.category)).size).toBe(8);
  const regions = new Map<string, number>();
  for (const n of l.nodes) regions.set(n.category!, (regions.get(n.category!) ?? 0) + 1);
  expect(regions.size).toBe(8);
  for (const c of regions.values()) expect(c).toBeGreaterThan(90);
});

test("the gallery shows each VivaGraph example, switches to dark, and grows the dynamic graph on a tap", async () => {
  const app = await open("./Gallery.tsx", { width: 1200, height: 800 });
  await app.waitFor("id:graph");
  const pick = async (testID: string) => {
    await app.press("id:ds-picker");
    await app.waitFor("id:ds-popover");
    await app.press("id:filter-viva-examples");
    await app.waitFor(`id:${testID}`);
    await app.press(`id:${testID}`);
  };
  const stats = () => app.texts().find((t) => / nodes · /.test(t)) ?? "";
  for (const id of ["viva-hello", "viva-groups", "viva-lattice"]) {
    await pick(`ds-${id}`);
    await app.wait(300);
    expect(app.shows("id:graph")).toBe(true);
  }
  await pick("ds-viva-groups");
  await app.wait(200);
  expect(stats()).toMatch(/^1440 nodes/);
  expect(app.texts()).toContain("Design");

  await app.press("id:dark");
  await app.wait(100);
  expect(app.shows("id:graph")).toBe(true);
  await app.press("id:dark");

  await pick("ds-viva-dynamic");
  await app.wait(300);
  expect(stats()).toMatch(/^1 nodes/);
  // The only node sits at the middle of the view: tap it.
  await app.drag("id:graph", {}); // a tap on the middle
  await app.wait(300);
  expect(stats()).toMatch(/^4 nodes · 3 edges/);
}, 60_000);

test("the gallery picker searches, steps with prev/next, and collapses long legends", async () => {
  const app = await open("./Gallery.tsx", { width: 1200, height: 800 });
  await app.waitFor("id:graph");
  const stats = () => app.texts().find((t) => / nodes · /.test(t)) ?? "";

  // Next button moves from Karate club (34) to Les Misérables (77), which has 11 groups (> 8) so the legend collapses.
  await app.press("id:ds-next");
  await app.wait(300);
  expect(stats()).toMatch(/^77 nodes/);
  expect(app.shows("id:legend-toggle")).toBe(true);
  expect(app.texts().some((t) => /^\+\d+ more$/.test(t))).toBe(true);
  await app.press("id:legend-toggle");
  await app.wait(100);
  expect(app.texts()).toContain("Show less");
  await app.press("id:legend-toggle");
  await app.wait(100);
  expect(app.texts().some((t) => /^\+\d+ more$/.test(t))).toBe(true);

  // Prev button returns to Karate club (34).
  await app.press("id:ds-prev");
  await app.wait(300);
  expect(stats()).toMatch(/^34 nodes/);

  // Searching inside the picker narrows the list and picks the matching graph.
  await app.press("id:ds-picker");
  await app.waitFor("id:ds-search");
  await app.type("id:ds-search", "lattice");
  await app.wait(100);
  expect(app.shows("id:ds-viva-lattice")).toBe(true);
  expect(app.shows("id:ds-karate")).toBe(false);
  await app.press("id:ds-viva-lattice");
  await app.wait(300);
  expect(app.shows("id:ds-popover")).toBe(false);
  expect(stats()).toMatch(/^900 nodes/);
}, 60_000);
