// Every dataset in ./datasets, to try the view against real and awkward data, VivaGraphJS's examples redone with
// nsh-graph, and the real graphs of its examples, fetched from GitHub when picked: `nsh run example/Gallery.tsx`.
import { colorScheme, effect, mount, setColorScheme, signal, Text, View } from "nsh";
import { GraphLegend, GraphView, createGraphController, mergeGraphData, type ColorBy, type GraphData, type LayoutKind, type Selection } from "nsh-graph";
import { datasets, type Dataset } from "./datasets";
import { hello, lattice, preferential, seedling, sprout, teams } from "./vivagraph";
import { fromVivaGraph, loadVivaGraph, vivaGraphs } from "./vivagraph-data";

type Entry = Dataset & { grow?: boolean };

/** VivaGraphJS's examples (hello, groups, big, 3d, dynamic); light.html is the "dark" chip. */
const vivaExamples: Entry[] = [
  { id: "viva-hello", name: "Hello (4)", data: hello },
  { id: "viva-groups", name: "Teams (6 × 240)", data: () => teams() },
  { id: "viva-big", name: "Big (5000)", data: () => preferential(5000) },
  { id: "viva-lattice", name: "Lattice (30 × 30)", data: () => lattice(30) },
  { id: "viva-dynamic", name: "Dynamic (tap to grow)", data: seedling, grow: true },
];
const all: Entry[] = [...datasets, ...vivaExamples];

function Chip(props: { label: string; active: boolean; onPress: () => void; testID: string }) {
  return (
    <View
      role="button"
      testID={props.testID}
      onPress={props.onPress}
      class={`rounded-md px-2.5 py-1 ${props.active ? "bg-primary" : "bg-secondary hover:bg-accent"}`}
    >
      <Text class={`text-xs ${props.active ? "text-primary-foreground" : "text-secondary-foreground"}`}>{props.label}</Text>
    </View>
  );
}

function Gallery() {
  const graph = createGraphController();
  const current = signal<Entry>(datasets[0]);
  const data = signal<GraphData>(datasets[0].data());
  // A graph of VivaGraphJS's being fetched (or failed), and the credit of the one shown: its source and license.
  const remote = signal<{ id: string; state: "loading" | "failed"; message?: string } | null>(null);
  const credit = signal<string | null>(null);
  const layout = signal<LayoutKind>("force");
  const colorBy = signal<ColorBy>("category");
  const hulls = signal(false);
  const edgeLabels = signal(false);
  const arrows = signal(true);
  // How long the layout took to settle after a dataset was picked, like big.html's "settled" stat.
  let started = Date.now();
  const settledIn = signal<number | null>(null);
  effect(() => {
    if (graph.settling()) settledIn.set(null);
    else if (settledIn() === null) settledIn.set(Date.now() - started);
  });

  const pick = (id: string) => {
    const ds = all.find((d) => d.id === id)!;
    remote.set(null);
    credit.set(null);
    current.set(ds);
    started = Date.now();
    data.set(ds.data());
    colorBy.set(ds.id === "miserables" ? "group" : "category");
    // The karate club, Les Misérables and VivaGraph's examples are undirected.
    arrows.set(ds.id !== "karate" && ds.id !== "miserables" && !ds.id.startsWith("viva-"));
  };

  /** One of VivaGraphJS's real graphs: fetched (once), then shown with its credit. A later pick wins. */
  const pickRemote = async (id: string) => {
    const entry = vivaGraphs.find((g) => g.id === id)!;
    const key = `data-${id}`;
    current.set({ id: key, name: entry.name, data: () => data() });
    remote.set({ id, state: "loading" });
    try {
      const file = await loadVivaGraph(id);
      if (current().id !== key) return;
      started = Date.now();
      data.set(fromVivaGraph(file) as GraphData);
      colorBy.set("category");
      arrows.set(false);
      remote.set(null);
      credit.set([file.title, file.source, file.license].filter(Boolean).join(" · "));
    } catch (err) {
      if (current().id !== key) return;
      remote.set({ id, state: "failed", message: err instanceof Error ? err.message : String(err) });
    }
  };

  // dynamic.html: tapping a node adds three linked to it. The selection is then cleared, so the same node
  // can be tapped again.
  const grow = (sel: Selection) => {
    if (!current().grow || sel?.kind !== "node") return;
    const from = sel.node.id;
    started = Date.now();
    data.update((d) => mergeGraphData(d, sprout(from, d.nodes.length)));
    graph.clearSelection();
  };

  return (
    <View class="flex-1 bg-background">
      <View class="gap-2 border-b border-border p-3">
        <View class="flex-row flex-wrap gap-1">
          <Each of={datasets}>
            {(ds) => <Chip label={ds().name} active={current().id === ds().id} onPress={() => pick(ds().id)} testID={`ds-${ds().id}`} />}
          </Each>
        </View>
        <View class="flex-row flex-wrap items-center gap-1">
          <Text class="text-xs text-muted-foreground">VivaGraphJS examples:</Text>
          <Each of={vivaExamples}>
            {(ds) => <Chip label={ds().name} active={current().id === ds().id} onPress={() => pick(ds().id)} testID={`ds-${ds().id}`} />}
          </Each>
          <Chip
            label="dark"
            active={colorScheme() === "dark"}
            onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
            testID="dark"
          />
        </View>
        <View class="flex-row flex-wrap items-center gap-1">
          <Text class="text-xs text-muted-foreground">VivaGraphJS data (from GitHub):</Text>
          <Each of={[...vivaGraphs]}>
            {(g) => (
              <Chip
                label={`${g().name} (${g().nodes.toLocaleString("en-US")})`}
                active={current().id === `data-${g().id}`}
                onPress={() => pickRemote(g().id)}
                testID={`data-${g().id}`}
              />
            )}
          </Each>
        </View>
        {remote() !== null ? (
          <Text class="text-xs text-muted-foreground" testID="remote-status">
            {remote()!.state === "loading" ? `Loading ${remote()!.id} from GitHub…` : `Could not load ${remote()!.id}: ${remote()!.message}`}
          </Text>
        ) : credit() !== null ? (
          <Text class="text-xs text-muted-foreground" testID="credit">{`Data: ${credit()}`}</Text>
        ) : null}
        <View class="flex-row flex-wrap items-center gap-1">
          <Each of={["force", "hierarchical", "circular", "grid"] as LayoutKind[]}>
            {(l) => <Chip label={l()} active={layout() === l()} onPress={() => layout.set(l())} testID={`layout-${l()}`} />}
          </Each>
          <Chip label="by group" active={colorBy() === "group"} onPress={() => colorBy.set(colorBy() === "group" ? "category" : "group")} testID="by-group" />
          <Chip label="hulls" active={hulls()} onPress={() => hulls.update((v) => !v)} testID="hulls" />
          <Chip label="edge labels" active={edgeLabels()} onPress={() => edgeLabels.update((v) => !v)} testID="edge-labels" />
          <Chip label="arrows" active={arrows()} onPress={() => arrows.update((v) => !v)} testID="arrows" />
          <Chip label="fit" active={false} onPress={() => graph.fit()} testID="fit" />
          <Text class="text-xs text-muted-foreground" testID="stats">
            {`${data().nodes.length} nodes · ${data().edges.length} edges · ${Math.round(graph.zoom() * 100)}%` +
              (graph.settling() ? " · settling" : settledIn() !== null ? ` · settled in ${(settledIn()! / 1000).toFixed(1)} s` : "")}
          </Text>
        </View>
        <GraphLegend controller={graph} />
      </View>
      <View style={{ flex: 1 }}>
        <GraphView
          testID="graph"
          data={data()}
          controller={graph}
          layout={layout()}
          colorBy={colorBy()}
          groupHulls={hulls()}
          edgeLabels={edgeLabels()}
          arrows={arrows()}
          onSelectionChange={grow}
          style={{ flex: 1 }}
        />
        {/* Always in reach on the canvas, as in the demo: one wheel turn or drag can leave the graph off screen. */}
        <View style={{ position: "absolute", top: 12, right: 12 }}>
          <Chip label="Reset view" active={false} onPress={() => graph.fit()} testID="reset-view" />
        </View>
      </View>
    </View>
  );
}

mount(Gallery);
