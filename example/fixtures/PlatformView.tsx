import { mount, signal, Text, View } from "nsh";
import {
  GraphLegend,
  GraphView,
  createGraphController,
  setNativeBackend,
  type GraphData,
  type NativeBackend,
} from "nsh-graph";

let layoutDisposed = 0;
let painterDisposed = 0;
const disposedCounts = signal("0,0");

const mockNative: NativeBackend = {
  ForceLayout: class {
    setConfig() {}
    setGraph() {}
    load() {}
    update() {}
    patch() {}
    run(n: number, alpha: number) {
      return new Float64Array(n * 2 + 2).fill(alpha * 0);
    }
    velocities() {
      return new Float64Array(0);
    }
    tick() {
      return new Float64Array([0]);
    }
    dispose() {
      layoutDisposed++;
      disposedCounts.set(`${layoutDisposed},${painterDisposed}`);
    }
  } as unknown as NativeBackend["ForceLayout"],
  GraphPainter: class {
    setEdges() {}
    setNodes() {}
    traceEdges() {
      return ["", ""];
    }
    traceNodes() {
      return [];
    }
    dispose() {
      painterDisposed++;
      disposedCounts.set(`${layoutDisposed},${painterDisposed}`);
    }
  },
};

function bigGrid(side: number): GraphData {
  const nodes = [];
  const edges = [];
  for (let y = 0; y < side; y++) {
    for (let x = 0; x < side; x++) {
      const id = `${x},${y}`;
      nodes.push({ id, group: x % 3 === 0 ? "g1" : x % 3 === 1 ? "g2" : "g3" });
      if (x > 0) edges.push({ from: `${x - 1},${y}`, to: id });
      if (y > 0) edges.push({ from: `${x},${y - 1}`, to: id });
    }
  }
  return { nodes, edges };
}

const smallData: GraphData = {
  nodes: [
    { id: "a", caption: "Alpha", group: "g1", x: -80, y: 0, pinned: true },
    { id: "b", caption: "Beta", group: "g2", x: 80, y: 0, pinned: true },
    { id: "c", caption: "Gamma", group: "g3", x: 0, y: 80, pinned: true },
  ],
  edges: [{ from: "a", to: "b", caption: "LINKS" }],
};

setNativeBackend(mockNative);

function PlatformView() {
  const graph = createGraphController();
  const shown = signal(true);
  const data = signal<GraphData>(smallData);
  const ctxLog = signal("ctx:none");
  const imgState = signal("img:idle");

  const startBigExportAndUnmount = () => {
    data.set(bigGrid(70)); // 4,900 nodes + 9,660 edges > 8,000 -> setDataAsync
    setTimeout(() => {
      graph.toImage().then(
        () => imgState.set("img:resolved"),
        (err) => imgState.set(`img:rejected:${err instanceof Error ? err.message : String(err)}`),
      );
      shown.set(false);
    }, 0);
  };

  const duplicateGroupLabels = () => {
    graph.setGroupLabel("g1", "Shared");
    graph.setGroupLabel("g2", "Shared");
    graph.collapseGroup("g1");
    graph.selectGroup("g1");
    graph.setGroupLabel("g1", "Renamed");
  };

  return (
    <View style={{ flex: 1 }}>
      <Text testID="disposed">{`disposed:${disposedCounts()}`}</Text>
      <Text testID="ctx-log">{ctxLog()}</Text>
      <Text testID="img-state">{imgState()}</Text>
      <Text testID="sel-label">
        {(() => {
          const s = graph.selection();
          return s?.kind === "group" ? `sel-group:${s.group.label}` : `sel:${s?.kind ?? "none"}`;
        })()}
      </Text>
      <Text testID="legend-labels">{`legend:${graph.legend().map((l) => l.key).join("|")}`}</Text>
      <View role="button" testID="unmount" onPress={() => shown.set(false)}>
        <Text>Unmount</Text>
      </View>
      <View role="button" testID="dup-groups" onPress={duplicateGroupLabels}>
        <Text>DupGroups</Text>
      </View>
      <View role="button" testID="cancel-export" onPress={startBigExportAndUnmount}>
        <Text>CancelExport</Text>
      </View>
      <GraphLegend controller={graph} maxItems={2} style={[{ padding: 2 }]} />
      {shown() ? (
        <GraphView
          testID="graph"
          controller={graph}
          data={data()}
          colorBy="group"
          layout="grid"
          onContextMenu={(t, e) => ctxLog.set(`ctx:${t.kind}@${Math.round(e.position.x)},${Math.round(e.position.y)}`)}
          style={[{ flex: 1 }, { padding: 4 }]}
        />
      ) : (
        <Text testID="unmounted">unmounted</Text>
      )}
    </View>
  );
}

mount(PlatformView);
