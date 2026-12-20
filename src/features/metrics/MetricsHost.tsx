import { useCallback, useEffect } from "react";
import { useAction } from "@/features/palette/actions";
import { showMetricsWorkspace } from "@/features/tabs/workspaces";
import { allowFeature } from "@/lib/caps";
import { useConnectionsStore } from "@/stores/connections";
import { clearConnectionRuntime } from "./store";

/**
 * App-wide host of the Metrics Board: the `metrics.open` action (toolbar Metrics Board,
 * Tools ▸ Metrics Board, ⌘P "Metrics Board") opens the active connection's metrics workspace.
 */
export function MetricsHost() {
  const activeId = useConnectionsStore((s) => s.activeId);
  const open = useCallback(() => {
    const id = useConnectionsStore.getState().activeId;
    if (id && allowFeature(id, "metrics")) showMetricsWorkspace();
  }, []);
  useAction("metrics.open", activeId ? open : null);
  useEffect(
    () =>
      useConnectionsStore.subscribe((next, previous) => {
        const replacement =
          next.verifiedReplacement !== previous.verifiedReplacement
            ? next.verifiedReplacement
            : null;
        for (const id of previous.order) {
          if (!next.byId[id])
            clearConnectionRuntime(
              id,
              replacement?.previousId === id ? replacement.connectionId : undefined,
            );
        }
      }),
    [],
  );
  return null;
}
