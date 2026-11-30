// How fast a real 13,000-node graph comes together: VivaGraphJS 1.0's own showcase, "Languages of the world"
// (Glottolog, CC BY 4.0), fetched from GitHub. Times the download, the conversion, the load, and the layout
// until it settles, with the frame rate meanwhile: with the Rust backend, animated and with reduced motion (on its
// own), and with the TypeScript layout (its button; it takes minutes):
//   nsh run perf/Languages.tsx
import { mount, signal, Text, View } from "nsh";
import { GraphView, createGraphController, setNativeBackend, type GraphData, type NativeBackend } from "nsh-graph";
import * as native from "nsh-graph/native";
import { fromVivaGraph, loadVivaGraph } from "../example/vivagraph-data";

function Choice(props: { label: string; onPress: () => void; testID: string }) {
  return (
    <View role="button" testID={props.testID} onPress={props.onPress} class="rounded-md bg-secondary px-3 py-1.5">
      <Text class="text-sm text-secondary-foreground">{props.label}</Text>
    </View>
  );
}

type Setup = { rust: boolean; reduceMotion: boolean };

function Run(props: Setup & { data: GraphData; started: number; report: (s: string) => void }) {
  setNativeBackend(props.rust ? (native as unknown as NativeBackend) : null);
  const graph = createGraphController();
  const view = <GraphView testID="graph" controller={graph} data={props.data} reduceMotion={props.reduceMotion} style={{ flex: 1 }} />;
  setNativeBackend(null);

  // Frames while it lays out: how many, and the longest gap between two (what a user feels as a stall).
  let frames = 0;
  let longest = 0;
  let last = 0;
  let laidOutFrom = 0;
  let done = false;
  const tick = (t: number) => {
    if (done) return;
    if (last > 0) longest = Math.max(longest, t - last);
    last = t;
    if (graph.settling()) {
      if (laidOutFrom === 0) laidOutFrom = Date.now();
      frames++;
    } else if (laidOutFrom > 0) {
      done = true;
      const settle = Date.now() - laidOutFrom;
      props.report(
        `${props.rust ? "Rust" : "TS"}${props.reduceMotion ? ", reduced motion" : ", animated"} · load ${laidOutFrom - props.started} ms · settled in ${(settle / 1000).toFixed(1)} s · ` +
          `${frames} frames (${((frames * 1000) / settle).toFixed(0)} fps) · longest frame ${Math.round(longest)} ms`,
      );
      return;
    }
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  return view;
}

function App() {
  const status = signal("starting…");
  const run = signal<(Setup & { data: GraphData; started: number }) | null>(null);
  const start = async (setup: Setup) => {
    status.set("fetching…");
    const t0 = Date.now();
    const file = await loadVivaGraph("languages");
    const t1 = Date.now();
    const data = fromVivaGraph(file) as GraphData;
    const t2 = Date.now();
    status.set(`fetch ${t1 - t0} ms · convert ${t2 - t1} ms · ${data.nodes.length} nodes, ${data.edges.length} links · laying out…`);
    const prefix = status();
    run.set({ ...setup, data, started: Date.now() });
    report.prefix = prefix.replace(" · laying out…", "");
  };
  // Started on its own: Rust animated, then with reduced motion, each result logged too (`nsh run` prints it).
  // The buttons run one again.
  let queue: Setup[] = [{ rust: true, reduceMotion: false }, { rust: true, reduceMotion: true }];
  const report = (s: string) => {
    status.set(`${report.prefix} · ${s}`);
    console.log(`LANGUAGES ${status()}`);
    const next = queue.shift();
    if (next !== undefined) setTimeout(() => start(next), 500);
  };
  report.prefix = "";
  setTimeout(() => start(queue.shift()!), 0);
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap items-center gap-2 p-3">
        <Choice label="Rust" onPress={() => ((queue = []), start({ rust: true, reduceMotion: false }))} testID="rust" />
        <Choice label="Rust, reduced motion" onPress={() => ((queue = []), start({ rust: true, reduceMotion: true }))} testID="rust-reduced" />
        <Choice label="TypeScript" onPress={() => ((queue = []), start({ rust: false, reduceMotion: false }))} testID="ts" />
        <Text class="text-xs text-muted-foreground" testID="status">{status()}</Text>
      </View>
      {/* Keyed by the run, so each one gets a fresh view and engine (the backend is read when it mounts). */}
      <Each of={run() ? [run()!] : []} key={(r) => String(r.started)}>
        {(r) => <Run rust={r().rust} reduceMotion={r().reduceMotion} data={r().data} started={r().started} report={report} />}
      </Each>
    </View>
  );
}

mount(App);
