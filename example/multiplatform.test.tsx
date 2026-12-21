import { describe, expect, open, test } from "nsh/test";
import * as core from "nsh-graph/core";
import { imageFrame } from "../src/controller";
import type { Ctx2D, RenderTheme } from "../src/core";

const THEME: RenderTheme = {
  background: "#ffffff",
  text: "#111111",
  surface: "#ffffff",
  edge: "rgba(100, 100, 100, 0.5)",
  edgeHighlight: "#111111",
  edgeText: "#666666",
  selection: "#2563eb",
  palette: core.PALETTE_LIGHT,
  other: core.OTHER,
  fontFamily: "system-ui",
};

describe("nsh-graph/core headless entrypoint", () => {
  test("exports layout, simulation, engine, palette, renderer and Neptune helpers without view imports", () => {
    expect(typeof core.GraphEngine).toBe("function");
    expect(typeof core.ForceSimulation).toBe("function");
    expect(typeof core.renderGraph).toBe("function");
    expect(typeof core.hierarchicalLayout).toBe("function");
    expect(typeof core.circularLayout).toBe("function");
    expect(typeof core.gridLayout).toBe("function");
    expect(typeof core.pivotLayout).toBe("function");
    expect(typeof core.fromOpenCypher).toBe("function");
    expect(typeof core.fromGremlin).toBe("function");
    expect(typeof core.signRequest).toBe("function");
    // UI components belong only to "nsh-graph", not "nsh-graph/core".
    expect("GraphView" in core).toBe(false);
    expect("GraphLegend" in core).toBe(false);
  });
});

describe("CSS Color 4 and named color support across platforms", () => {
  test("parses oklch(), oklab(), transparent, and standard CSS named colors", () => {
    expect(core.parseColor("transparent")).toEqual([0, 0, 0, 0]);
    expect(core.parseColor("navy")).toEqual([0, 0, 128, 1]);
    expect(core.parseColor("rebeccapurple")).toEqual([102, 51, 153, 1]);
    expect(core.parseColor("yellow")).toEqual([255, 255, 0, 1]);

    const white = core.parseColor("oklch(1 0 0)")!;
    expect(white).not.toBeNull();
    expect(white[0]).toBeGreaterThanOrEqual(254);
    expect(white[1]).toBeGreaterThanOrEqual(254);
    expect(white[2]).toBeGreaterThanOrEqual(254);
    expect(white[3]).toBe(1);

    const semi = core.parseColor("oklch(62% 0.18 250deg / 50%)")!;
    expect(semi).not.toBeNull();
    expect(semi[2]).toBeGreaterThan(semi[0]); // blue hue
    expect(Math.abs(semi[3] - 0.5) < 0.01).toBe(true);

    const lab = core.parseColor("oklab(0.5 0.1 -0.1 / 0.25)")!;
    expect(lab).not.toBeNull();
    expect(Math.abs(lab[3] - 0.25) < 0.01).toBe(true);
  });

  test("withAlpha and inkOn handle dark/light named and oklch colors accurately", () => {
    expect(core.withAlpha("navy", 0.3)).toBe("rgba(0, 0, 128, 0.300)");
    expect(core.withAlpha("oklch(0.6 0.18 250)", 0.25)).toMatch(/^rgba\(\d+, \d+, \d+, 0\.250\)$/);
    expect(core.withAlpha("transparent", 0.8)).toBe("rgba(0, 0, 0, 0.000)");

    // Dark colors receive white contrast ink; light colors receive dark ink.
    expect(core.inkOn("navy")).toBe("#ffffff");
    expect(core.inkOn("midnightblue")).toBe("#ffffff");
    expect(core.inkOn("oklch(0.22 0.04 260)")).toBe("#ffffff");
    expect(core.inkOn("yellow")).toBe("#0b0b0b");
    expect(core.inkOn("oklch(0.93 0.1 95)")).toBe("#0b0b0b");
  });
});

describe("renderer pin badges, oversized node clipping, and per-context text measurement", () => {
  function recordingCtx(charWidth: number, expectedBadgeRadius = 3.5) {
    let arcs = 0;
    const f = () => {};
    const ctx = {
      save: f, restore: f, translate: f, scale: f, rotate: f,
      beginPath: f, moveTo: f, lineTo: f, quadraticCurveTo: f, bezierCurveTo: f, closePath: f,
      fill: f, stroke: f, fillRect: f, strokeText: f, fillText: f,
      arc: (_x: number, _y: number, r: number) => {
        // Pin badge outer circle has radius 3.5 / k; nodes here have radius 20.
        if (Math.abs(r - expectedBadgeRadius) < 0.01) arcs++;
      },
      measureText: (t: string) => ({ width: t.length * charWidth }),
      fillStyle: "", strokeStyle: "", lineWidth: 1, lineCap: "butt", lineJoin: "miter",
      globalAlpha: 1, font: "", textAlign: "start", textBaseline: "alphabetic",
    } as unknown as Ctx2D;
    return { ctx, badgeCount: () => arcs };
  }

  test("co-dragged unpinned nodes show no pin badge, while a dragged pinned node keeps its badge", () => {
    const e = new core.GraphEngine({ layout: "grid", reduceMotion: true, nodeSizing: { kind: "fixed", radius: 20 } });
    e.setSize(800, 600);
    e.setData({
      nodes: [
        { id: "a", x: -50, y: 0, pinned: true },
        { id: "b", x: 50, y: 0 },
        { id: "c", x: 0, y: 80 },
      ],
      edges: [],
    });
    e.k = 1;
    e.tx = 400;
    e.ty = 300;

    // Select unpinned b and c, then drag b: neither b nor c is user-pinned, so 1 badge (only "a").
    e.selectNodes(["b", "c"]);
    e.dragStart(e.drawnIndex("b"));
    e.dragMove(405, 305);
    expect(e.isPinned("b")).toBe(false);
    expect(e.isPinned("c")).toBe(false);
    const duringUnpinnedDrag = recordingCtx(6);
    core.renderGraph(duringUnpinnedDrag.ctx, e, THEME, 800, 600);
    expect(duringUnpinnedDrag.badgeCount()).toBe(1);
    e.dragEnd();

    // Dragging pinned node "a" keeps its pin badge (still 1 badge).
    e.setSelected({ kind: "node", id: "a" });
    e.dragStart(e.drawnIndex("a"));
    const duringPinnedDrag = recordingCtx(6);
    core.renderGraph(duringPinnedDrag.ctx, e, THEME, 800, 600);
    expect(duringPinnedDrag.badgeCount()).toBe(1);
    e.dragEnd();
  });

  test("oversized zoomed-in nodes clip label obstacles cleanly and measureText caches per context", () => {
    const e = new core.GraphEngine({ layout: "grid", reduceMotion: true, labelMode: "always", nodeSizing: { kind: "fixed", radius: 1000 } });
    e.setSize(400, 300);
    e.setData({
      nodes: [{ id: "huge", caption: "WideLabel", x: 0, y: 0, pinned: true }],
      edges: [],
    });
    e.k = 6; // sr = 6000pt on a 400x300 canvas
    let narrowMeasured = 0;
    let wideMeasured = 0;
    const c1 = recordingCtx(5);
    const c2 = recordingCtx(14);
    c1.ctx.measureText = (t: string) => { narrowMeasured++; return { width: t.length * 5 }; };
    c2.ctx.measureText = (t: string) => { wideMeasured++; return { width: t.length * 14 }; };

    const t0 = Date.now();
    core.renderGraph(c1.ctx, e, THEME, 400, 300);
    core.renderGraph(c2.ctx, e, THEME, 400, 300);
    expect(Date.now() - t0).toBeLessThan(200);
    expect(narrowMeasured).toBeGreaterThan(0);
    expect(wideMeasured).toBeGreaterThan(0);
  });

  test("a new context every draw still reuses the widths its measureText gave", () => {
    // NSH's <Canvas> passes a new context to each draw, all with the same measureText.
    const e = new core.GraphEngine({ layout: "grid", reduceMotion: true, labelMode: "always", nodeSizing: { kind: "fixed", radius: 20 } });
    e.setSize(400, 300);
    e.setData({
      nodes: [
        { id: "a", caption: "Frame-to-frame A", x: -60, y: 0, pinned: true },
        { id: "b", caption: "Frame-to-frame B", x: 60, y: 0, pinned: true },
      ],
      edges: [],
    });
    e.k = 1;
    e.tx = 200;
    e.ty = 150;
    let measured = 0;
    const measureText = (t: string) => {
      measured++;
      return { width: t.length * 6 };
    };
    const frame1 = recordingCtx(6);
    frame1.ctx.measureText = measureText;
    core.renderGraph(frame1.ctx, e, THEME, 400, 300);
    expect(measured).toBeGreaterThan(0);

    const first = measured;
    const frame2 = recordingCtx(6);
    frame2.ctx.measureText = measureText;
    core.renderGraph(frame2.ctx, e, THEME, 400, 300);
    expect(measured).toBe(first);
  });
});

describe("imageFrame multi-platform OffscreenCanvas quotas", () => {
  test("never overshoots maxSize or maxPixels and handles invalid scale/padding safely", () => {
    // Previously Math.ceil pushed 4096*2 -> 4097*2 = 8194 > 8192 (or 16386 > 16384 quota error).
    const f = imageFrame({ x0: -50_000, y0: -50_000, x1: 50_000, y1: 50_000 }, { maxSize: 8192, scale: 2, maxPixels: 64 * 1024 * 1024 });
    expect(f.width * 2).toBeLessThanOrEqual(8192);
    expect(f.height * 2).toBeLessThanOrEqual(8192);
    expect(f.width * 2 * f.height * 2).toBeLessThanOrEqual(64 * 1024 * 1024);

    // Hard cap at NSH's 16384px per side even if maxSize is larger.
    const huge = imageFrame({ x0: -50_000, y0: -50_000, x1: 50_000, y1: 50_000 }, { maxSize: 32_768, scale: 2 });
    expect(huge.width * 2).toBeLessThanOrEqual(16_384);
    expect(huge.height * 2).toBeLessThanOrEqual(16_384);

    // Mobile Safari 16MP canvas cap: 16,777,216 device pixels -> max square at scale 2 is 2048x2048 points (4096x4096 px).
    const mobileWeb = imageFrame({ x0: -10_000, y0: -10_000, x1: 10_000, y1: 10_000 }, { maxSize: 8192, scale: 2, maxPixels: 16 * 1024 * 1024 });
    expect(mobileWeb.width * 2 * mobileWeb.height * 2).toBeLessThanOrEqual(16 * 1024 * 1024);

    // Non-positive or NaN scale/padding fall back safely to finite positive dimensions.
    for (const bad of [0, -1, NaN, Infinity]) {
      const safe = imageFrame({ x0: 0, y0: 0, x1: 100, y1: 100 }, { scale: bad, padding: bad });
      expect(Number.isFinite(safe.width) && safe.width >= 1).toBe(true);
      expect(Number.isFinite(safe.height) && safe.height >= 1).toBe(true);
      expect(Number.isFinite(safe.k) && safe.k > 0).toBe(true);
    }
  });
});

describe("GraphView & GraphLegend lifecycle, disposal, group labels, and responsive mobile UI", () => {
  test("unmounting GraphView disposes native backend, and background/active lifecycle transitions cleanly", async () => {
    const app = await open("./fixtures/PlatformView.tsx", { width: 800, height: 600, platform: "windows" });
    await app.waitFor("id:graph");
    expect(app.shows("text:disposed:0,0")).toBe(true);

    // Duplicate group labels render without key collision, and renaming a selected group updates legend & selection.
    expect(app.accessibility("id:legend-toggle")?.expanded).toBe(false);
    await app.press("id:dup-groups");
    await app.waitFor("text:sel-group:Renamed");
    expect(app.texts().some((t) => t.includes("legend:") && t.includes("Renamed") && t.includes("Shared"))).toBe(true);

    // Right-click triggers context menu cleanly with mouse hit-slop.
    await app.rightClick("id:graph");
    await app.waitUntil(() => !app.shows("text:ctx:none"));

    // Backgrounding and foregrounding the app pauses and resumes without errors.
    await app.setLifecycle("background");
    await app.wait(50);
    await app.setLifecycle("active");
    await app.wait(50);

    // Unmounting calls engine.dispose() -> frees both native ForceLayout and GraphPainter.
    await app.press("id:unmount");
    await app.waitFor("id:unmounted");
    expect(app.shows("text:disposed:1,1")).toBe(true);
  });

  test("unmounting while setDataAsync loads rejects pending controller.toImage() instead of hanging", async () => {
    const app = await open("./fixtures/PlatformView.tsx", { width: 800, height: 600 });
    await app.waitFor("id:graph");
    await app.press("id:cancel-export");
    await app.waitFor("id:unmounted");
    await app.waitUntil(() => app.texts().some((t) => t.startsWith("img:rejected:")));
  });

  test("Gallery picker fits narrow mobile viewports with safe-area insets", async () => {
    const app = await open("./Gallery.tsx", {
      width: 320,
      height: 568,
      platform: "ios",
      safeArea: { top: 47, bottom: 34, left: 0, right: 0 },
    });
    await app.waitFor("id:graph");
    await app.press("id:ds-picker");
    await app.waitFor("id:ds-popover");
    const box = app.layout("id:ds-popover");
    expect(box).not.toBeNull();
    expect(box!.width).toBeLessThanOrEqual(320 - 24);
  });
});
