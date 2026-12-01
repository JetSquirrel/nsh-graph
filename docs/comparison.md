# nsh-graph compared with other graph libraries

*November 2026. nsh-graph 0.2.0, NSH 0.7.0. Benchmarks: d3-force 3.0.0, graphology-layout-forceatlas2 0.10.1, @antv/layout 2.0.0 (AntV G6 5.1), WebCola 3.4.0.*

## Features

| | **nsh-graph** | [gpui-graph](https://github.com/JetSquirrel/gpui-graph) | [Neo4j NVL](https://neo4j.com/docs/nvl/current/) | [Cytoscape.js](https://js.cytoscape.org) | [sigma.js](https://www.sigmajs.org) + graphology | [AntV G6](https://g6.antv.antgroup.com) 5 | [vis-network](https://visjs.github.io/vis-network/) | [ECharts](https://echarts.apache.org) graph | [d3-force](https://d3js.org/d3-force) |
|---|---|---|---|---|---|---|---|---|---|
| Runs on | NSH: iOS, Android, macOS, Windows, Linux, GPUI, web | GPUI desktop (macOS, Linux) | Browser | Browser, Node (headless) | Browser | Browser, Node (SSR) | Browser | Browser | Anywhere (layout only) |
| Language | TSX, optional Rust backend | Rust | TypeScript, React wrapper | JS | TS | TS | JS | TS | JS |
| Runs inside NSH | yes | no (Rust GPUI, not NSH) | no (needs a DOM) | **no**: fails to load (assigns to frozen built-in prototypes) | no (WebGL, DOM); graphology alone runs with an `events` shim | no (DOM); its layouts (@antv/layout) **run**, and are measured below | no (DOM) | no (DOM) | **yes** (layout only, you draw) |
| Rendering | Native canvas (Core Graphics, Android Canvas, Direct2D…), replayed natively | GPU (GPUI) | Canvas (default), WebGL, SVG | Canvas; WebGL preview since 3.31 | WebGL | Canvas, SVG, WebGL | Canvas | Canvas, SVG | none |
| Force layout | Barnes–Hut, collision, gravity, group clustering | Barnes–Hut, collision, gravity, group clustering | forceDirected, d3Force | cose, fcose / cola (ext.) | ForceAtlas2 (web worker) | force, d3-force, ForceAtlas2, Fruchterman (some WASM / GPU) | Barnes–Hut, ForceAtlas2-based, repulsion | force | yes (the reference) |
| Other layouts | hierarchical, circular, grid | none | hierarchical, grid, free | breadthfirst, circle, grid, concentric; dagre, ELK (ext.) | circular, random, noverlap | dagre, circular, concentric, radial, grid, MDS, mindmap, dendrogram… | hierarchical | circular | none |
| Groups | hulls, clustering force, **collapse to super nodes** | hulls, **collapse to super nodes** | none built in | **compound nodes** | none built in | **combos** (collapsible) | clustering | categories | none |
| Selection | multi, box, keyboard | single, keyboard | single, box, lasso | multi, box | via events | multi, box, lasso | multi | single | none |
| Node look | circles, color, size, caption | circles, caption | circles, icons, captions | shapes, images, CSS-like style | circles, images (programs) | shapes, images, HTML / React nodes, 3D (ext.) | shapes, images | symbols | none |
| Graph algorithms | none (neighbors, degree) | none | none | **many** (paths, centrality, clustering) | graphology std-lib | some | none | none | none |
| Accessibility | keyboard walk, screen-reader label, reduced motion, validated palette | keyboard, focus rings, reduced motion | keyboard handlers | none built in | none built in | some keyboard | keyboard (opt-in) | ARIA description | n/a |
| Practical size, interactive | hundreds of nodes in TypeScript (QuickJS), thousands with the Rust backend; larger with static layouts | thousands (native) | ~1k canvas, 100k+ WebGL | thousands | 100k (WebGL) | thousands, more with WebGL | thousands | thousands | depends on the host |
| License | Apache-2.0 | Apache-2.0 | Neo4j license (for use with Neo4j) | MIT | MIT | MIT | Apache-2.0 / MIT | Apache-2.0 | ISC |
| Dependencies | none (nsh-core for the Rust backend) | gpui-base, GPUI | several | none | graphology | @antv/g… | none | zrender | d3-quadtree, d3-dispatch, d3-timer |

## Layout engines measured in NSH's runtime

Only layout engines that don't need a DOM can run in NSH. `bench/compare.test.ts` runs seven of them inside
NSH's QuickJS on the same datasets:

- **nsh-graph**'s force layout.
- **d3-force**, twice. "Same forces" uses exactly nsh-graph's forces and parameters, so its row checks the
  implementation itself. "Defaults" is how most d3 examples set it up (link, many-body, center).
- **ForceAtlas2** (graphology), Gephi's layout, with graphology's inferred settings and Barnes–Hut on for the
  1500-node graph.
- **AntV force** and **AntV Fruchterman**: the `force` and `fruchterman` layouts of
  [@antv/layout](https://github.com/antvis/layout) 2.0, the layout engine of AntV G6 5. G6 itself needs a DOM, but
  its layouts don't. They run with G6's defaults on a 1000 × 700 canvas, until their own stopping rule
  (`force`: 500 steps, or a step that moves the nodes less than 0.4; `fruchterman`: 1000 steps).
- **WebCola**, the constraint-based layout often paired with d3 (stress majorization over all-pairs shortest
  paths), with its defaults, until it converges.

NSH stops any single call after 2 s, so every engine runs one step at a time across turns of the event loop. The
time counts only computing. AntV's and WebCola's own loops would run to the end in one call, so the bench sets
them up with no iterations and ticks them itself, with the same stopping rules.

Each result is scored the same way after scaling it to a mean edge length of 1:

- **edge CV**: the spread of edge lengths (std / mean). Lower is more even.
- **crowded**: the share of node pairs closer than 0.3 × the mean edge length. Lower means fewer pile-ups.
- **x/edge**: edge crossings per edge. Lower is cleaner.

Compute time on a Windows Server VM, all engines in one session. Each engine had at most 120 s per dataset.

| Dataset | Engine | Time | Steps | Edge CV ↓ | Crowded ↓ | x/edge ↓ |
|---|---|---|---|---|---|---|
| Karate (34 / 78) | **nsh-graph** | **0.23 s** | 254 | 0.26 | **0.00%** | 0.95 |
| | d3-force, same forces | 0.89 s | 300 | 0.27 | 0.00% | 1.06 |
| | d3-force, defaults | 0.52 s | 300 | 0.33 | 0.71% | **0.88** |
| | ForceAtlas2 | 0.28 s | 300 | 0.47 | 0.18% | **0.88** |
| | AntV force | 1.18 s | 326 | **0.23** | 0.00% | 1.65 |
| | AntV Fruchterman | 0.73 s | 1000 | 0.35 | 0.00% | 2.10 |
| | WebCola | 0.65 s | 65 | 0.31 | 0.18% | 1.05 |
| Les Misérables (77 / 254) | **nsh-graph** | **0.60 s** | 271 | 0.53 | 0.38% | 3.71 |
| | d3-force, same forces | 2.49 s | 300 | 0.46 | 0.51% | 3.61 |
| | d3-force, defaults | 1.53 s | 300 | 0.54 | 0.68% | 3.87 |
| | ForceAtlas2 | 1.07 s | 300 | 0.63 | 1.44% | **3.28** |
| | AntV force | 5.30 s | 500 | **0.39** | 0.24% | 7.93 |
| | AntV Fruchterman | 3.21 s | 1000 | 0.46 | **0.00%** | 4.68 |
| | WebCola | 24.2 s | 496 | 0.48 | 0.03% | 3.82 |
| Flare imports (220 / 764) | **nsh-graph** | **2.1 s** | 291 | 0.51 | 0.62% | 10.68 |
| | d3-force, same forces | 10.0 s | 300 | 0.51 | 0.63% | 10.43 |
| | d3-force, defaults | 6.4 s | 300 | 0.62 | 0.73% | 9.69 |
| | ForceAtlas2 | 6.5 s | 300 | 0.65 | 0.83% | **9.28** |
| | AntV force | 19.0 s | 500 | **0.36** | 0.71% | 22.95 |
| | AntV Fruchterman | 22.2 s | 1000 | 0.44 | 0.70% | 16.26 |
| | WebCola | stopped at 120 s | 310 | 0.45 | **0.27%** | 10.32 |
| Scale-free (1500 / 2997) | **nsh-graph** | **12.1 s** | 298 | 0.49 | 1.10% | – |
| | d3-force, same forces | 98.9 s | 300 | 0.49 | 1.09% | – |
| | d3-force, defaults | 67.6 s | 300 | 0.50 | **1.07%** | – |
| | ForceAtlas2 (Barnes–Hut) | 76.0 s | 300 | 0.53 | 1.17% | – |
| | AntV force | stopped at 120 s | 338 / 500 | **0.40** | 2.10% | – |
| | AntV Fruchterman | stopped at 120 s | 121 / 1000 | 0.52 | 6.08% | – |
| | WebCola | can't run | – | – | – | – |

WebCola can't run the 1500-node graph: its setup computes all-pairs shortest paths in one call, which runs past
NSH's 2 s limit, and NSH interrupts it. Crossings aren't counted past 800 edges.

What it shows:

- **Same forces, same result, 3.9–8.2× faster than d3-force on QuickJS.** With identical forces, nsh-graph and
  d3-force land on layouts of the same quality (edge CV and crowding match to two decimals), so the simulation is
  correct. nsh-graph is 3.9–4.8× faster on graphs up to 220 nodes: its typed-array quadtree allocates nothing
  per tick, and its loops are written for an interpreter (the tree walk follows precomputed links instead of a
  stack, and the locals are `var`s, which QuickJS reads without the checks it makes on `let` and `const`). On
  the 1500-node graph it is 8.2× faster, partly because it coarsens Barnes–Hut past 300 nodes (θ ≈ 1.4 instead
  of 0.9).
- **AntV G6's layouts are 3–11× slower and cross more edges.** AntV force takes 5–9× as long as nsh-graph on
  every graph that finishes (on Karate its movement rule stops it at 326 steps), and Fruchterman 3–11×. Neither
  finishes 1500 nodes within the budget. AntV force spaces edges most evenly on every graph (edge CV 0.23–0.40),
  but its layouts cross 1.7–2.2× as many edges as nsh-graph's. That is how G6 behaves by default; a G6 app would
  tune `linkDistance` and the strengths.
- **WebCola avoids pile-ups and is the slowest.** Stress majorization gives the fewest pile-ups on Flare (0.27%)
  and nearly none on Les Misérables (0.03%, where AntV Fruchterman reaches 0.00%). But it took 24 s on 77 nodes,
  didn't finish 220 nodes in 120 s, and can't run 1500 in NSH at all.
- **ForceAtlas2 crosses the fewest edges.** Its stronger clustering gives 7–13% fewer crossings than nsh-graph.
  Its edges are the least even (edge CV 0.47–0.65). A crossing-reducing pass, or an FA2-style "LinLog" mode,
  would be a reasonable addition to nsh-graph.
- **No JS engine lays out 1500 nodes interactively in QuickJS.** nsh-graph is the fastest at 12 s, d3-force and
  ForceAtlas2 take 68–99 s, and the AntV layouts don't finish in 120 s. For graphs that size, use nsh-graph's
  Rust backend (`nsh-graph/native`, measured with `nsh test perf`: the same 1500 nodes settle in 0.52 s, 5000 in
  2.4 s), static layouts or precomputed positions.

Engines that can't run in NSH at all: **Cytoscape.js** fails to load, because it assigns to a frozen built-in
prototype. **ngraph.forcelayout** (behind VivaGraph and ngraph) generates its physics code with `new Function`,
which NSH refuses outside development builds.

## How large a graph it draws

Andrei Kashcha's [list of JavaScript graph drawing libraries](https://anvaka.github.io/graph-drawing-libraries/)
(November 2026) measures how large a graph each library's demo draws before the browser tab freezes. It uses
square grids from 20 × 20 to 400 × 400, each about 1.5× the size of the one before, with size counted as nodes +
links (1,160 to 479,200). A tab is frozen when it doesn't respond for 10 s. Chrome's CPU is throttled 4×.
`perf/sizes.test.ts` runs the same grids through nsh-graph, with the TypeScript layout and with the Rust backend.

NSH doesn't wait 10 s. It stops any single call into JS that runs past **2 s**, and it caps the JS heap at
**256 MB**. So a size counts as drawn here when it fits in that memory and each call the view makes stays under
2 s:

- **Load:** the data loads as `GraphView` loads a large graph, a slice of about 40 ms at a time
  (`GraphEngine.setDataAsync`). "Load" is the longest the app went without a turn of the event loop, and
  "total" is the whole load.
- **Step:** the worst of the first five layout steps, which are the hottest.
- **Frame:** one frame drawn at fit zoom into a 1280 × 800 canvas.

The machine is the same Windows Server VM, with no throttling. Each size was measured once, each backend in a
run of its own (`nsh test perf/sizes.test.ts --filter "Rust backend"`). These numbers are from December 2026,
after the memory work under [Memory per item](#memory-per-item). The VM ran slower that day than for the
earlier tables: grids that work didn't touch took up to twice as long to load as they had in November.

| Grid | Nodes + links | TS load (total) | TS step | TS frame | Rust load (total) | Rust step | Rust frame |
|---|---|---|---|---|---|---|---|
| 20 × 20 | 1,160 | 82 ms (191 ms) | 18 ms | 4 ms | 54 ms (105 ms) | 2 ms | 3 ms |
| 30 × 30 | 2,640 | 128 ms (270 ms) | 24 ms | 8 ms | 89 ms (178 ms) | 2 ms | 4 ms |
| 44 × 44 | 5,720 | 149 ms (363 ms) | 52 ms | 14 ms | 93 ms (271 ms) | 4 ms | 10 ms |
| 66 × 66 | 12,936 | 92 ms (556 ms) | 153 ms | 34 ms | 94 ms (569 ms) | 6 ms | 24 ms |
| 99 × 99 | 29,205 | 113 ms (1.5 s) | 340 ms | 82 ms | 145 ms (1.3 s) | 13 ms | 53 ms |
| 121 × 121 | 43,681 | 141 ms (1.6 s) | 498 ms | 126 ms | 143 ms (1.5 s) | 20 ms | 98 ms |
| 147 × 147 | 64,533 | 210 ms (2.3 s) | 800 ms | 199 ms | 166 ms (2.2 s) | 31 ms | 121 ms |
| 180 × 180 | 96,840 | 293 ms (3.6 s) | 1,289 ms | 286 ms | 236 ms (3.3 s) | 45 ms | 191 ms |
| 220 × 220 | 144,760 | 498 ms (5.7 s) | **1,855 ms** | | 354 ms (4.7 s) | 65 ms | 266 ms |
| 268 × 268 | 214,936 | | | | 585 ms (8.0 s) | 112 ms | 515 ms |
| 328 × 328 | 322,096 | | | | 673 ms (11.4 s) | 166 ms | 655 ms |
| 400 × 400 | 479,200 | | | | **out of memory** | | |

In an app, `GraphView` loads graphs of up to 20,000 nodes + links in one call, and slices only larger ones.

What it shows:

- **The Rust backend draws up to 322,096 nodes + links, and TypeScript up to 96,840.** The Rust backend stops on
  memory: 479,200 runs out of NSH's 256 MB heap. TypeScript now stops on time: at 220 × 220 a layout step takes
  1,855 ms, past the 1.8 s the bench allows itself under NSH's 2 s. Loading in slices keeps the app answering,
  but the longest pause grows with the graph, to 585–673 ms at 268 × 268 and 328 × 328 in this run (at
  268 × 268 it was 743 ms before pivot MDS and the map of nodes by id were sliced too; runs vary by about 100 ms).
  That pause is the commit, which swaps the new graph in at once: handing it to the layout, the first layout
  ticks before the first frame, and fitting the view. Before loading was sliced, both stopped at 96,840, because
  the load ran past 2 s in one call. Before the memory work, the Rust backend stopped at 144,760 and TypeScript
  at 96,840, both on memory.
- **Memory is still the limit.** Each node still costs a few JS objects (the view's node, entries in the maps
  by id). Edges cost little beyond the data: they are typed arrays, and an id made for an edge without one is
  made when asked for. See [Memory per item](#memory-per-item).
- **Drawing it isn't the same as moving it.** With TypeScript, a step plus a frame stays under 100 ms (10 frames
  a second) up to about 44 × 44 (5,720). The Rust backend does that up to about 99 × 99 (29,205) in this run;
  121 × 121 (43,681) took 95–118 ms across runs, right at the line.
- **Next to the browser libraries.** In his list, 322,096 is ahead of vis-network (140K), Alchemy
  (60K), ECharts (44K), Cytoscape.js and G6 (5.7K). It is behind the WebGL and GPU renderers (sigma.js,
  cosmos.gl, echarts-gl, VivaGraphJS: 480K+, never froze). The rules differ, though: NSH allows 2 s rather than
  10 s and caps memory, and Chrome there was throttled 4×. So treat this as the same order of magnitude, not a
  ranking.

### A real graph: Languages of the world

VivaGraphJS 1.0's showcase lays out "Languages of the world" (Glottolog: 13,090 nodes, 12,661 links) in about
5 s, drawing with WebGL in a browser. `perf/Languages.tsx` downloads the same file and times it with the Rust
backend: the load, then the layout until it settles, with the frame rate.

`perf/frame.test.ts` measures the same work headless, on a 13,090-node random tree. It reports the JS time of a
whole settle, a layout step and a draw each frame, without the time the host then spends painting:

| | Old Barnes–Hut | New Barnes–Hut |
|---|---|---|
| One Rust tick (`cargo test --release tick_time`) | 19.8 ms | 12.8 ms |
| Settle, animated | 151 ticks, 120 frames, 8.9 s | 148 ticks, 53 frames, **4.6 s** |
| Settle, reduced motion | 150 ticks, 4.4 s | 148 ticks, **3.0 s** |

Loading takes another 1.2 s, including the start from graph distances (pivot MDS).

What changed, starting from 21.0 s and 276 frames on the Windows host:

- **Half the ticks.** A layout placed from graph distances only needs polishing. It now starts at alpha 0.5
  and cools at 0.04 a tick, so it settles in about 150 ticks instead of 300. Before, the start was raised back
  to alpha 1 by mistake.
- **A third less time per tick.** The many-body force used to walk the quadtree once per node. Leaves now hold
  up to 12 points, the tree is walked once per leaf, and every point in the leaf shares the result. The
  far-body loop has no branches, so it vectorizes. Against the exact sum over every pair, the error fell from
  1.2% to 0.6%.
- **Several ticks a frame.** While the layout animates, each frame gets as much layout time as the rest of the
  frame takes (8–40 ms), and stops before a tick would overrun that time.
- **Cheaper drawing, 92 ms to 34 ms a frame.** Captions no longer test every node for collisions when only the
  hubs are labeled, and the Rust painter's fast path for positions works again.

On the Windows host, with reduced motion (Windows Server's default) and the window in front, it settled in
9.6–9.9 s. The rest of that time is the host painting 25,000 paths for each progress frame. A window that isn't
in front gets frames only every 170 ms or so, which stretched one run to 38 s. Host timings from this VM therefore
vary with the window, and the headless numbers above are the ones to compare.

### Memory per item

`perf/memory.test.ts` measures what a stage holds: it allocates 1 MB blocks until NSH stops it, so it reads in
steps of 2 to 4 MB. On the 180 × 180 grid (96,840 nodes + links), the data costs about 170 bytes per item. The
engine costs about 345, after four changes that replaced objects per node or edge with typed arrays, or made
them only when asked for:

| | Engine | Per item |
|---|---|---|
| Before | 136 MB | 1,470 bytes |
| The drawn graph's neighbors and incident edges in typed arrays (`Adjacency` in `src/groups.ts`), not a `Set` and an array per node | 104 MB | 1,130 bytes |
| The data's incident edges and degrees in typed arrays too (`Incidence`), not two maps by id, and the links the layout gets as their ends, not an object each | 72 MB | 780 bytes |
| The drawn edges as columns (`DrawnEdges` in `src/edges.ts`): typed arrays for their ends, curve and loop number, and the data's edge by index, not an object and an entry in a map by id per edge | 44 MB | 475 bytes |
| The data's edges kept as given (`ModelEdges`): an id for an edge without one (`from->to#n`), and the copy that carries it, made when asked for, not for every edge as it loads | 32 MB | 345 bytes |

`engine.edges` still gives the drawn edges as objects, made when first asked for; the engine and the renderer read
the columns, and draw from the data's edges as given. The map from edge ids is made when something first looks an
edge up by id (selecting one). A load checks made ids against each other only when a node's id has `->` in it, or
an edge's own id looks like a made one; otherwise no two can be the same, and it makes none.

A load needs more than the graph it ends with, and that peak is what has to fit under the cap. It comes while the
first layout is placed from graph distances (pivot MDS). At 180 × 180 it is now about 66 MB with the data, against
48 MB once loaded: a load still succeeds after 184 MB of other allocations, not after 188. It was about 123 MB
before this work, then about 106 MB once pivot MDS squared and centered its distances in place (one matrix
instead of two) and what reading the edges needs only while it works was gone before the layout started, then
about 82 MB with the edges as columns. Together, these changes let the Rust backend go from 144,760 nodes +
links to 322,096.

A graph that is dropped gives its memory back at once: none of this holds a reference cycle that would wait for
QuickJS's cycle collector. To load 479,200 nodes + links, the peak has to stay under about 550 bytes per item,
data included; it is about 715 now, so 479,200 would need about 330 MB. What is left is mostly objects per node:
the view's node, the staged copies of each node that a load builds before it swaps the graph in, and entries in
the maps by id.

The gallery (`nsh run example/Gallery.tsx`) also redoes VivaGraphJS's examples
([hello, groups, light, big, 3d, dynamic](https://github.com/anvaka/VivaGraphJS/tree/master/examples)) with
generated graphs. The 3D cube becomes a 2D lattice, and "big" has 5,000 nodes rather than 20,000, because the
gallery runs the TypeScript layout.

## Where nsh-graph stands

**Strengths.**
- The only one of these that runs natively on iOS, Android, desktop and the web from one codebase.
- No DOM. Its only dependency is nsh-core, for the optional Rust backend.
- Fastest force layout on NSH's runtime on every graph measured, and with the Rust backend, thousands of nodes
  stay interactive.
- One package (an nshm): `nsh add nsh-graph`.
- Follows the app's theme tokens.
- Keyboard and screen-reader support, plus a color-blind-safe palette.
- Apache-2.0. NVL's license limits it to Neo4j.

**Gaps against the browser libraries.**
- No GPU renderer, so it doesn't reach WebGL scale (sigma, NVL, G6).
- Groups collapse only into super nodes: no nested groups (G6 combos, Cytoscape compound nodes).
- No lasso selection (Shift-click and box selection are in).
- No node shapes, icons or images.
- No graph algorithms (Cytoscape, graphology).
- Fewer layouts: no radial, concentric or ELK / dagre-grade layered layout.
