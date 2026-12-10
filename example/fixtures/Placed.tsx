// Putting a saved layout back with the controller: straight after the data that brings the nodes, on a small
// graph and on one big enough to load a slice at a time.
import { mount, signal, Text, View } from "nsh";
import { GraphView, createGraphController, type GraphData } from "nsh-graph";

function chain(n: number): GraphData {
  return {
    nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}` })),
    edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
  };
}

function Button(props: { id: string; label: string; onPress: () => void }) {
  return (
    <View role="button" testID={props.id} onPress={props.onPress}>
      <Text>{props.label}</Text>
    </View>
  );
}

function Placed() {
  const graph = createGraphController();
  const data = signal(chain(2));
  const read = signal("");
  /** Shows `n` nodes and puts n0 (already there), n1 and the last one (new) in their places. */
  const open = (n: number) => {
    data.set(chain(n));
    graph.setPositions([
      { id: "n0", x: 500, y: -250 },
      { id: "n1", x: -40, y: 80, pinned: true },
      { id: `n${n - 1}`, x: 320, y: 640, pinned: true },
    ]);
  };
  const report = (n: number) => {
    const at = (id: string) => {
      const p = graph.position(id);
      return p ? `${Math.round(p.x)},${Math.round(p.y)}${graph.isPinned(id) ? " pinned" : ""}` : "none";
    };
    read.set(`n1 ${at("n1")}; last ${at(`n${n - 1}`)}`);
  };
  return (
    <View style={{ flex: 1 }}>
      <Text testID="read">{read()}</Text>
      <Button id="open-small" label="Open small" onPress={() => open(5)} />
      <Button id="open-big" label="Open big" onPress={() => open(6000)} />
      <Button id="read-small" label="Read small" onPress={() => report(5)} />
      <Button id="read-big" label="Read big" onPress={() => report(6000)} />
      <GraphView testID="graph" controller={graph} data={data()} style={{ flex: 1 }} />
    </View>
  );
}

mount(Placed);
