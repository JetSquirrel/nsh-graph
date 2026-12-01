import { describe, expect, open, test } from "nsh/test";
import { DATA_URL, fromVivaGraph, vivaGraphs, type VivaGraphFile } from "./vivagraph-data";

describe("fromVivaGraph", () => {
  test("rows become nodes: id, caption, category, size from importance, the rest as data", () => {
    const file: VivaGraphFile = {
      fields: ["id", "label", "kind", "people influenced", "_hidden"],
      nodes: [
        ["a", "Ada", "Science", 12, 1],
        ["b", "Bach", "Music", 3, 2],
        ["c", null, null, 0, 3],
      ],
      links: [0, 1, 1, 2, 2, 9], // the last link points past the rows: left out
      colorBy: "kind",
      importance: "people influenced",
    };
    const d = fromVivaGraph(file);
    expect(d.nodes.map((n) => n.id)).toEqual(["a", "b", "c"]);
    expect(d.nodes[0].caption).toBe("Ada");
    expect(d.nodes[2].caption).toBeUndefined();
    expect(d.nodes.map((n) => n.category)).toEqual(["Science", "Music", undefined]);
    expect(d.nodes[0].size!).toBeGreaterThan(d.nodes[1].size!);
    expect(d.nodes[0].data).toEqual({ kind: "Science", "people influenced": 12 }); // no id, label or _hidden
    expect(d.edges).toEqual([{ from: "a", to: "b" }, { from: "b", to: "c" }]);
  });

  test("without an id field a node is its row index", () => {
    const d = fromVivaGraph({ fields: ["label"], nodes: [["x"], ["y"]], links: [1, 0] });
    expect(d.nodes.map((n) => n.id)).toEqual(["0", "1"]);
    expect(d.edges).toEqual([{ from: "1", to: "0" }]);
  });

  test("numbers to color by fall into ranges; colors are the nodes' own, white aside", () => {
    const nums = fromVivaGraph({
      fields: ["label", "population"],
      nodes: Array.from({ length: 50 }, (_, i) => [`p${i}`, i * 1000]),
      links: [],
      colorBy: "population",
    });
    const ranges = new Set(nums.nodes.map((n) => n.category));
    expect(ranges.size).toBe(5);
    expect(nums.nodes[0].category).toBe("0–10,000");

    const colors = fromVivaGraph({
      fields: ["label", "_colour"],
      nodes: [["a", "#ff0000"], ["b", "red"], ["c", "#ffffff"]],
      links: [],
      colorBy: "_colour",
    });
    expect(colors.nodes.map((n) => n.color)).toEqual(["#ff0000", "red", undefined]);
    expect(colors.nodes.every((n) => n.category === undefined)).toBe(true);
  });

  test("a palette colors categories; link data colors links and captions them", () => {
    const d = fromVivaGraph({
      fields: ["id", "label", "line"],
      nodes: [["s1", "One", "Red line"], ["s2", "Two", "Red line"], ["s3", "Three", "Blue line"]],
      links: [0, 1, 1, 2],
      colorBy: "line",
      palette: { "Red line": "#e42313", "Blue line": "#094fa3" },
      linkData: ["Red line", "Blue line"],
      linkColors: { "Red line": "#e42313", "Blue line": "#094fa3" },
    });
    expect(d.nodes.map((n) => n.color)).toEqual(["#e42313", "#e42313", "#094fa3"]);
    expect(d.edges[0]).toEqual({ from: "s1", to: "s2", color: "#e42313", caption: "Red line" });
    expect(d.edges[1].color).toBe("#094fa3");
  });

  test("the catalog is pinned to one commit and offers each graph once, smallest first", () => {
    expect(DATA_URL).toMatch(/^https:\/\/raw\.githubusercontent\.com\/anvaka\/VivaGraphJS\/[0-9a-f]{40}\/examples\/data\/$/);
    expect(new Set(vivaGraphs.map((g) => g.id)).size).toBe(vivaGraphs.length);
    const sizes = vivaGraphs.map((g) => g.nodes);
    expect(sizes).toEqual([...sizes].sort((a, b) => a - b));
  });
});

test("the gallery offers VivaGraphJS's graphs and says so when one cannot be fetched", async () => {
  // Tests run with no network: the fetch fails, and the gallery must say so and keep working.
  const app = await open("./Gallery.tsx", { width: 1300, height: 800 });
  await app.waitFor("id:graph");
  await app.press("id:ds-picker");
  await app.waitFor("id:ds-search");
  await app.type("id:ds-search", "influenced");
  await app.waitFor("id:data-influence");
  expect(app.shows("id:data-influence")).toBe(true);
  await app.press("id:data-influence");
  await app.waitUntil(() => app.texts().some((t) => t.startsWith("Could not load influence")), { timeout: 10_000 });
  // Another dataset still works.
  await app.press("id:ds-picker");
  await app.waitFor("id:ds-karate");
  await app.press("id:ds-karate");
  await app.wait(200);
  expect(app.texts().some((t) => t.startsWith("Could not load"))).toBe(false);
  expect(app.texts().some((t) => /^34 nodes/.test(t))).toBe(true);
}, 60_000);
