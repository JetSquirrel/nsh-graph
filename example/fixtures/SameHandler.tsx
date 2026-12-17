// Calling the controller in the event handler that changes the view's props, before NSH runs their effects.
import { mount, signal, Text, View } from "nsh";
import { GraphView, createGraphController, type GraphData, type LayoutKind } from "nsh-graph";

const chain = (n: number): GraphData => ({
  nodes: Array.from({ length: n }, (_, i) => ({ id: `n${i}` })),
  edges: Array.from({ length: n - 1 }, (_, i) => ({ from: `n${i}`, to: `n${i + 1}` })),
});

function Button(props: { id: string; onPress: () => void }) {
  return (
    <View role="button" testID={props.id} onPress={props.onPress}>
      <Text>{props.id}</Text>
    </View>
  );
}

function SameHandler() {
  const graph = createGraphController();
  const data = signal<GraphData | null>(chain(2));
  const layout = signal<LayoutKind>("force");
  const read = signal("");
  let selections = 0;
  return (
    <View style={{ flex: 1 }}>
      <Text testID="read">{read()}</Text>
      <Button
        id="grow"
        onPress={() => {
          data.set(chain(4));
          layout.set("grid");
          graph.select("n3");
          read.set(`n3 ${graph.node("n3") ? "there" : "missing"}, degree of n1 ${graph.degree("n1")}, selected ${graph.selectedIds().join()} ${selections}x`);
        }}
      />
      <Button
        id="close"
        onPress={() => {
          data.set(null);
          graph.clearSelection();
          read.set("closed");
        }}
      />
      {data() ? (
        <GraphView
          testID="graph"
          controller={graph}
          data={{ nodes: data()!.nodes, edges: data()!.edges }}
          layout={layout()}
          onSelectionChange={() => selections++}
          style={{ flex: 1 }}
        />
      ) : null}
    </View>
  );
}

mount(SameHandler);
