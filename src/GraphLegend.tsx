/**
 * `<GraphLegend>`: the categories (or groups) a `GraphView` shows, with their colors and counts, so node
 * color never carries meaning alone.
 */
import { computed, effect, signal, Text, View, type StyleProp, type ViewStyle } from "nsh";
import type { GraphController } from "./controller";

export interface GraphLegendProps {
  /** The controller of the `GraphView` to describe. */
  controller: GraphController;
  /** What nodes without a category are called. Default "Other". */
  emptyLabel?: string;
  /** Show node counts. Default true. */
  counts?: boolean;
  /** Lay the entries out in a row (wrapping) or a column. Default "row". */
  direction?: "row" | "column";
  /** Show at most this many entries before collapsing the rest behind a "+N more" toggle. Omit or 0 to show all. */
  maxItems?: number;
  style?: StyleProp<ViewStyle>;
  class?: string;
}

export function GraphLegend(props: GraphLegendProps) {
  const expanded = signal(false);
  let lastKeys = "";
  effect(() => {
    const keys = props.controller.legend().map((e) => e.key).join("\0");
    if (keys !== lastKeys) {
      lastKeys = keys;
      expanded.set(false);
    }
  });

  const limit = computed(() => Math.max(0, props.maxItems ?? 0));
  const hiddenCount = computed(() => {
    const cap = limit();
    const total = props.controller.legend().length;
    return cap > 0 && total > cap ? total - cap : 0;
  });
  const visible = computed(() => {
    const entries = props.controller.legend();
    return hiddenCount() > 0 && !expanded() ? entries.slice(0, limit()) : entries;
  });

  return (
    <View
      role="list"
      accessibilityLabel="Legend"
      style={[
        {
          flexDirection: (props.direction ?? "row") === "row" ? "row" : "column",
          flexWrap: "wrap",
          alignItems: (props.direction ?? "row") === "row" ? "center" : "flex-start",
          gap: 8,
          columnGap: 14,
        },
        props.style,
      ]}
      class={props.class}
    >
      <Each
        of={visible()}
        key={(e, i) => {
          const list = visible();
          return list.findIndex((x) => x.key === e.key) === i ? e.key : `${e.key}\0${i}`;
        }}
      >
        {(entry) => (
          <View
            style={{ flexDirection: "row", alignItems: "center", gap: 6 }}
            accessibilityLabel={`${entry().key || (props.emptyLabel ?? "Other")}: ${entry().count}`}
          >
            <View style={{ width: 10, height: 10, borderRadius: 5, backgroundColor: entry().color }} />
            <Text class="text-sm text-foreground">{entry().key || (props.emptyLabel ?? "Other")}</Text>
            {(props.counts ?? true) ? <Text class="text-sm text-muted-foreground">{entry().count}</Text> : null}
          </View>
        )}
      </Each>
      <If when={hiddenCount() > 0}>
        <View
          role="button"
          testID="legend-toggle"
          accessibilityState={{ expanded: expanded() }}
          onPress={() => expanded.update((v) => !v)}
          class="rounded-md bg-secondary hover:bg-accent active:bg-accent px-2 py-0.5"
        >
          <Text class="text-xs text-muted-foreground">
            {expanded() ? "Show less" : `+${hiddenCount()} more`}
          </Text>
        </View>
      </If>
    </View>
  );
}
