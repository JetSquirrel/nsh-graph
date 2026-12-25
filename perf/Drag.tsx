// A graph view set up as an app that embeds it does (edge captions, a controller, the Rust backend), with a probe
// of the display frames it gets while something drags it. `perf/drag-host.test.ts` drives it on a real host.
import { mount, signal, Text, View } from "nsh";
import { GraphView, createGraphController, setNativeBackend, type NativeBackend } from "nsh-graph";
import * as native from "nsh-graph/native";
import { scaleFree } from "./graphs";

setNativeBackend(native as unknown as NativeBackend);

function Button(props: { id: string; onPress: () => void }) {
  return (
    <View role="button" testID={props.id} onPress={props.onPress} class="rounded-md bg-secondary px-2 py-1">
      <Text class="text-xs text-secondary-foreground">{props.id}</Text>
    </View>
  );
}

function App() {
  const graph = createGraphController();
  const size = signal(300);
  const captions = signal(true);
  const report = signal("idle");
  const data = signal(make(300));
  function make(n: number) {
    const d = scaleFree(n, 2);
    for (const e of d.edges) e.caption = "RELATES_TO";
    return d;
  }
  let probing = false;
  let gaps: number[] = [];
  const start = () => {
    probing = true;
    gaps = [];
    let last = performance.now();
    const loop = () => {
      if (!probing) return;
      const t = performance.now();
      gaps.push(t - last);
      last = t;
      requestAnimationFrame(loop);
    };
    requestAnimationFrame(loop);
    report.set("probing");
  };
  const stop = () => {
    probing = false;
    const xs = gaps.slice(1).sort((a, b) => a - b);
    const at = (p: number) => (xs[Math.min(xs.length - 1, Math.floor(xs.length * p))] ?? 0).toFixed(1);
    const late = xs.filter((x) => x > 25).length;
    report.set(`report: ${xs.length} frames · gap p50 ${at(0.5)} p95 ${at(0.95)} max ${at(1)} ms · over 25 ms ${late}`);
  };
  return (
    <View class="flex-1 bg-background">
      <View class="flex-row flex-wrap items-center gap-1 p-1">
        <Each of={[300, 1500, 5000]}>
          {(n) => <Button id={`n${n()}`} onPress={() => { size.set(n()); data.set(make(n())); }} />}
        </Each>
        <Button id="captions" onPress={() => captions.update((c) => !c)} />
        <Button id="hub" onPress={() => { graph.setZoom(0.8); graph.centerOn("v0"); }} />
        <Button id="fit" onPress={() => graph.fit()} />
        <Button id="start" onPress={start} />
        <Button id="stop" onPress={stop} />
        <Text class="text-xs" testID="state">{graph.settling() ? "laying out" : `settled ${size()} ${captions() ? "captions" : "plain"}`}</Text>
        <Text class="text-xs" testID="report">{report()}</Text>
      </View>
      <GraphView testID="graph" controller={graph} data={data()} edgeLabels={captions()} style={{ flex: 1 }} />
    </View>
  );
}

mount(App);
