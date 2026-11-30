// A graph big enough to load a slice at a time (setDataAsync), with ways to unmount the view, change options and
// replace the data while it loads.
import { mount, signal, Text, View } from "nsh";
import { GraphView, createGraphController, type ColorBy, type GraphData } from "nsh-graph";

function grid(side: number): GraphData {
  const nodes = [];
  const edges = [];
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const id = `${x},${y}`;
      nodes.push({ id, category: `Region ${Math.floor((y * 2) / side) * 4 + Math.floor((x * 4) / side) + 1}`, group: x < side / 2 ? "west" : "east" });
      if (x > 0) edges.push({ from: `${x - 1},${y}`, to: id });
      if (y > 0) edges.push({ from: `${x},${y - 1}`, to: id });
    }
  return { nodes, edges };
}

function Button(props: { id: string; label: string; onPress: () => void }) {
  return (
    <View role="button" testID={props.id} onPress={props.onPress}>
      <Text>{props.label}</Text>
    </View>
  );
}

function BigLoad() {
  const graph = createGraphController();
  const shown = signal(true);
  const colorBy = signal<ColorBy>("category");
  const data = signal(grid(80)); // 6,400 nodes + 12,640 edges: past GraphView's 8,000, so it loads in slices
  return (
    <View style={{ flex: 1 }}>
      <Text testID="legend">{`legend: ${graph.legend().length}`}</Text>
      <Button id="unmount" label="Unmount" onPress={() => shown.set(false)} />
      <Button id="by-group" label="By group" onPress={() => colorBy.set("group")} />
      <Button id="small" label="Small" onPress={() => data.set(grid(10))} />
      {shown() ? (
        <GraphView testID="graph" controller={graph} data={data()} colorBy={colorBy()} layout="grid" style={{ flex: 1 }} />
      ) : (
        <Text testID="gone">gone</Text>
      )}
    </View>
  );
}

mount(BigLoad);
