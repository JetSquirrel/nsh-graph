// Every dataset in ./datasets, to try the view against real and awkward data, VivaGraphJS's examples redone with
// nsh-graph, and the real graphs of its examples, fetched from GitHub when picked: `nsh run example/Gallery.tsx`.
import {
  colorScheme,
  computed,
  effect,
  mount,
  Overlay,
  platform,
  Scroll,
  setColorScheme,
  signal,
  Text,
  token,
  View,
  windowSize,
  type ViewRef,
} from "nsh";
import { Input } from "nsh/base";
import {
  GraphLegend,
  GraphView,
  createGraphController,
  mergeGraphData,
  type ColorBy,
  type GraphData,
  type LayoutKind,
  type Selection,
} from "nsh-graph";
import { datasets, type Dataset } from "./datasets";
import { hello, lattice, preferential, seedling, sprout, teams } from "./vivagraph";
import { fromVivaGraph, loadVivaGraph, vivaGraphs } from "./vivagraph-data";

type GroupId = "datasets" | "synthetic" | "viva-examples" | "viva-data";
type FilterId = "all" | GroupId;

interface CatalogEntry {
  /** Unique test/selection key (`ds-<id>` for local entries, `data-<id>` for GitHub datasets). */
  key: string;
  id: string;
  /** Primary display title shown in the picker list. */
  title: string;
  /** Short secondary detail (node count, dimensions, or hint) shown on the right of each row. */
  meta?: string;
  /** Compact label shown in the toolbar trigger button. */
  label: string;
  group: GroupId;
  /** Local data factory; absent for remote GitHub graphs. */
  data?: () => GraphData;
  grow?: boolean;
}

const GROUPS: readonly { id: GroupId; title: string; short: string }[] = [
  { id: "datasets", title: "Built-in datasets", short: "Datasets" },
  { id: "synthetic", title: "Synthetic & edge cases", short: "Edge cases" },
  { id: "viva-examples", title: "VivaGraphJS examples", short: "Examples" },
  { id: "viva-data", title: "VivaGraphJS data (GitHub)", short: "GitHub" },
];

const BUILTIN_IDS = new Set(["karate", "miserables", "flare-tree", "flare-deps"]);

/** Splits a trailing parenthetical like "Karate club (34)" into a title and a muted meta tag. */
function splitLabel(name: string): { title: string; meta?: string } {
  const m = name.match(/^(.+?)\s+\(([^)]+)\)$/);
  return m ? { title: m[1], meta: m[2] } : { title: name };
}

/** VivaGraphJS's examples (hello, groups, big, 3d, dynamic); light.html is the "dark" toggle. */
const vivaExamples: (Dataset & { grow?: boolean })[] = [
  { id: "viva-hello", name: "Hello (4)", data: hello },
  { id: "viva-groups", name: "Teams (6 × 240)", data: () => teams() },
  { id: "viva-big", name: "Big (5000)", data: () => preferential(5000) },
  { id: "viva-lattice", name: "Lattice (30 × 30)", data: () => lattice(30) },
  { id: "viva-dynamic", name: "Dynamic (tap to grow)", data: seedling, grow: true },
];

const catalog: CatalogEntry[] = [
  ...datasets.map((ds): CatalogEntry => {
    const { title, meta } = splitLabel(ds.name);
    return {
      key: `ds-${ds.id}`,
      id: ds.id,
      title,
      meta,
      label: ds.name,
      group: BUILTIN_IDS.has(ds.id) ? "datasets" : "synthetic",
      data: ds.data,
    };
  }),
  ...vivaExamples.map((ds): CatalogEntry => {
    const { title, meta } = splitLabel(ds.name);
    return {
      key: `ds-${ds.id}`,
      id: ds.id,
      title,
      meta,
      label: ds.name,
      group: "viva-examples",
      data: ds.data,
      grow: ds.grow,
    };
  }),
  ...vivaGraphs.map((g): CatalogEntry => {
    const count = g.nodes.toLocaleString("en-US");
    return {
      key: `data-${g.id}`,
      id: g.id,
      title: g.name,
      meta: count,
      label: `${g.name} (${count})`,
      group: "viva-data",
    };
  }),
];

function Chip(props: { label: string; active: boolean; onPress: () => void; testID: string }) {
  return (
    <View
      role="button"
      testID={props.testID}
      accessibilityState={{ selected: props.active }}
      onPress={props.onPress}
      class={`rounded-md px-2 py-1 ${props.active ? "bg-primary" : "bg-secondary hover:bg-accent"}`}
    >
      <Text class={`text-xs ${props.active ? "text-primary-foreground" : "text-secondary-foreground"}`}>{props.label}</Text>
    </View>
  );
}

function Divider() {
  return <View style={{ width: 1, height: 18, backgroundColor: token("border") }} />;
}

function DatasetPicker(props: {
  current: () => CatalogEntry;
  loading: () => boolean;
  onSelect: (entry: CatalogEntry) => void;
}) {
  const open = signal(false);
  const query = signal("");
  const filter = signal<FilterId>("all");
  const triggerRef = signal<ViewRef | null>(null);

  const close = () => {
    open.set(false);
    query.set("");
    filter.set("all");
  };

  const toggle = () => {
    if (open()) close();
    else open.set(true);
  };

  const choose = (entry: CatalogEntry) => {
    close();
    props.onSelect(entry);
  };

  const step = (delta: number) => {
    const idx = catalog.findIndex((e) => e.key === props.current().key);
    const next = catalog[(idx + delta + catalog.length) % catalog.length];
    if (next) props.onSelect(next);
  };

  const sections = computed(() => {
    const q = query().trim().toLowerCase();
    const activeFilter = filter();
    return GROUPS.filter((g) => activeFilter === "all" || g.id === activeFilter)
      .map((g) => ({
        ...g,
        items: catalog.filter(
          (item) =>
            item.group === g.id &&
            (q === "" ||
              item.title.toLowerCase().includes(q) ||
              (item.meta?.toLowerCase().includes(q) ?? false) ||
              g.title.toLowerCase().includes(q)),
        ),
      }))
      .filter((s) => s.items.length > 0);
  });

  const firstMatch = computed(() => sections()[0]?.items[0]);
  const filterTabs: readonly { id: FilterId; label: string }[] = [
    { id: "all", label: "All" },
    ...GROUPS.map((g) => ({ id: g.id as FilterId, label: g.short })),
  ];

  return (
    <View class="flex-row items-center gap-1">
      <View
        role="button"
        testID="ds-prev"
        accessibilityLabel="Previous graph"
        onPress={() => step(-1)}
        class="rounded-md border border-border bg-card hover:bg-accent px-2 py-1"
      >
        <Text class="text-xs text-foreground">‹</Text>
      </View>
      <View
        ref={(el) => triggerRef.set(el)}
        role="combobox"
        testID="ds-picker"
        accessibilityLabel={`Graph: ${props.current().label}`}
        accessibilityState={{ expanded: open() }}
        onPress={toggle}
        class="flex-row items-center justify-between gap-2 rounded-md border border-border bg-card hover:bg-accent px-2.5 py-1"
        style={{ minWidth: 160, maxWidth: 280, flexShrink: 1 }}
      >
        <Text class="text-xs font-medium text-foreground line-clamp-1" style={{ flexShrink: 1 }}>
          {props.loading() ? `${props.current().title}…` : props.current().label}
        </Text>
        <Text class="text-xs text-muted-foreground">{open() ? "▴" : "▾"}</Text>
      </View>
      <View
        role="button"
        testID="ds-next"
        accessibilityLabel="Next graph"
        onPress={() => step(1)}
        class="rounded-md border border-border bg-card hover:bg-accent px-2 py-1"
      >
        <Text class="text-xs text-foreground">›</Text>
      </View>

      <If when={open()}>
        <Overlay
          anchor={triggerRef()}
          placement="bottom"
          align="start"
          offset={6}
          margin={12}
          onPressOutside={close}
          onCancel={close}
          testID="ds-popover"
          style={{
            width: Math.min(340, Math.max(240, windowSize().width - 24)),
            maxHeight: 460,
            borderRadius: 10,
            borderWidth: 1,
            borderColor: token("border"),
            backgroundColor: token("popover"),
            boxShadow: "0 10px 28px rgba(0, 0, 0, 0.18)",
            overflow: "hidden",
          }}
        >
          <View class="gap-2 border-b border-border p-2">
            <View class="flex-row items-center gap-1.5 rounded-md border border-border bg-background px-2 py-1">
              <Input
                testID="ds-search"
                value={query()}
                placeholder={`Search ${catalog.length} graphs…`}
                autoFocus={platform.desktop}
                onChange={(e) => query.set(e.value)}
                onSubmit={() => {
                  const first = firstMatch();
                  if (first) choose(first);
                }}
                class="flex-1 text-xs text-foreground placeholder:text-muted-foreground"
                style={{ minHeight: 20 }}
              />
              <If when={query().length > 0}>
                <View
                  role="button"
                  testID="ds-search-clear"
                  accessibilityLabel="Clear search"
                  onPress={() => query.set("")}
                  class="rounded px-1 hover:bg-accent"
                >
                  <Text class="text-xs text-muted-foreground">×</Text>
                </View>
              </If>
            </View>
            <View class="flex-row flex-wrap gap-1">
              <Each of={filterTabs} key={(t) => t.id}>
                {(tab) => (
                  <View
                    role="button"
                    testID={`filter-${tab().id}`}
                    accessibilityState={{ selected: filter() === tab().id }}
                    onPress={() => filter.set(tab().id)}
                    class={`rounded px-2 py-0.5 ${filter() === tab().id ? "bg-primary" : "bg-secondary hover:bg-accent"}`}
                  >
                    <Text class={`text-xs ${filter() === tab().id ? "text-primary-foreground" : "text-secondary-foreground"}`}>
                      {tab().label}
                    </Text>
                  </View>
                )}
              </Each>
            </View>
          </View>

          <Scroll style={{ maxHeight: 356 }} contentStyle={{ padding: 6, gap: 6 }}>
            <If
              when={sections().length > 0}
              else={
                <View class="items-center py-6">
                  <Text class="text-xs text-muted-foreground">No matching graphs</Text>
                </View>
              }
            >
              <Each of={sections()} key={(s) => s.id}>
                {(section) => (
                  <View class="gap-0.5">
                    <View class="flex-row items-center justify-between px-2 py-1">
                      <Text class="text-xs font-medium text-muted-foreground">{section().title}</Text>
                      <Text class="text-xs text-muted-foreground">{section().items.length}</Text>
                    </View>
                    <Each of={section().items} key={(item) => item.key}>
                      {(item) => {
                        const selected = () => props.current().key === item().key;
                        return (
                          <View
                            role="button"
                            testID={item().key}
                            accessibilityState={{ selected: selected() }}
                            onPress={() => choose(item())}
                            class={`flex-row items-center justify-between gap-2 rounded-md px-2 py-1.5 ${
                              selected() ? "bg-accent" : "hover:bg-accent"
                            }`}
                          >
                            <View class="flex-row items-center gap-1.5" style={{ flex: 1 }}>
                              <Text
                                class="text-xs"
                                style={{ width: 12, color: selected() ? token("primary") : "transparent" }}
                              >
                                ✓
                              </Text>
                              <Text
                                class={`text-xs line-clamp-1 ${selected() ? "font-medium text-accent-foreground" : "text-popover-foreground"}`}
                                style={{ flex: 1 }}
                              >
                                {item().title}
                              </Text>
                            </View>
                            {item().meta ? <Text class="text-xs text-muted-foreground">{item().meta}</Text> : null}
                          </View>
                        );
                      }}
                    </Each>
                  </View>
                )}
              </Each>
            </If>
          </Scroll>
        </Overlay>
      </If>
    </View>
  );
}

function Gallery() {
  const graph = createGraphController();
  const current = signal<CatalogEntry>(catalog[0]);
  const data = signal<GraphData>(catalog[0].data!());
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

  const select = async (entry: CatalogEntry) => {
    if (entry.data) {
      remote.set(null);
      credit.set(null);
      current.set(entry);
      started = Date.now();
      data.set(entry.data());
      colorBy.set(entry.id === "miserables" ? "group" : "category");
      // The karate club, Les Misérables and VivaGraph's examples are undirected.
      arrows.set(entry.id !== "karate" && entry.id !== "miserables" && !entry.id.startsWith("viva-"));
      return;
    }

    // One of VivaGraphJS's real graphs: fetched (once), then shown with its credit. A later pick wins.
    current.set(entry);
    remote.set({ id: entry.id, state: "loading" });
    try {
      const file = await loadVivaGraph(entry.id);
      if (current().key !== entry.key) return;
      started = Date.now();
      data.set(fromVivaGraph(file) as GraphData);
      colorBy.set("category");
      arrows.set(false);
      remote.set(null);
      credit.set([file.title, file.source, file.license].filter(Boolean).join(" · "));
    } catch (err) {
      if (current().key !== entry.key) return;
      remote.set({ id: entry.id, state: "failed", message: err instanceof Error ? err.message : String(err) });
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
    <View class="flex-1 bg-background pt-[env(safe-area-inset-top)] pb-[env(safe-area-inset-bottom)] pl-[env(safe-area-inset-left)] pr-[env(safe-area-inset-right)]">
      <View class="gap-1.5 border-b border-border px-3 py-2">
        <View class="flex-row flex-wrap items-center gap-1.5">
          <DatasetPicker
            current={current}
            loading={() => remote()?.state === "loading"}
            onSelect={select}
          />
          <Divider />
          <View class="flex-row items-center gap-0.5 rounded-md bg-secondary p-0.5">
            <Each of={["force", "hierarchical", "circular", "grid"] as LayoutKind[]}>
              {(l) => (
                <View
                  role="button"
                  testID={`layout-${l()}`}
                  accessibilityState={{ selected: layout() === l() }}
                  onPress={() => layout.set(l())}
                  class={`rounded px-2 py-0.5 ${layout() === l() ? "bg-primary" : "hover:bg-accent"}`}
                >
                  <Text class={`text-xs ${layout() === l() ? "text-primary-foreground" : "text-secondary-foreground"}`}>
                    {l()}
                  </Text>
                </View>
              )}
            </Each>
          </View>
          <Divider />
          <View class="flex-row flex-wrap items-center gap-1">
            <Chip
              label="by group"
              active={colorBy() === "group"}
              onPress={() => colorBy.set(colorBy() === "group" ? "category" : "group")}
              testID="by-group"
            />
            <Chip label="hulls" active={hulls()} onPress={() => hulls.update((v) => !v)} testID="hulls" />
            <Chip label="edge labels" active={edgeLabels()} onPress={() => edgeLabels.update((v) => !v)} testID="edge-labels" />
            <Chip label="arrows" active={arrows()} onPress={() => arrows.update((v) => !v)} testID="arrows" />
            <Chip label="fit" active={false} onPress={() => graph.fit()} testID="fit" />
            <Chip
              label="dark"
              active={colorScheme() === "dark"}
              onPress={() => setColorScheme(colorScheme() === "dark" ? "light" : "dark")}
              testID="dark"
            />
          </View>
          <Text class="text-xs text-muted-foreground" testID="stats" style={{ marginLeft: "auto" }}>
            {`${data().nodes.length} nodes · ${data().edges.length} edges · ${Math.round(graph.zoom() * 100)}%` +
              (graph.settling() ? " · settling" : settledIn() !== null ? ` · settled in ${(settledIn()! / 1000).toFixed(1)} s` : "")}
          </Text>
        </View>
        {remote() !== null ? (
          <Text class="text-xs text-muted-foreground" testID="remote-status">
            {remote()!.state === "loading" ? `Loading ${remote()!.id} from GitHub…` : `Could not load ${remote()!.id}: ${remote()!.message}`}
          </Text>
        ) : credit() !== null ? (
          <Text class="text-xs text-muted-foreground line-clamp-1" testID="credit">{`Data: ${credit()}`}</Text>
        ) : null}
        <If when={graph.legend().length > 0}>
          <GraphLegend controller={graph} maxItems={8} />
        </If>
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
