import { useCallback, useEffect } from "react";
import { useAction } from "@/features/palette/actions";
import { NativeFeatureGate } from "@/features/dialogs/NativeFeatureGate";
import type { NativeFeatureWindowSpec } from "@/features/dialogs/nativeFeatureWindow";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore, type TableView } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { DiagramDialog } from "./DiagramDialog";
import { closeDiagram, openDiagram, useDiagramStore } from "./store";

/**
 * App-wide host of Generate Diagram…: the dialog `openDiagram` asks for, and the palette's
 * "Generate Diagram…" (`diagram.open`, the active connection's current schema).
 */
export function DiagramHost() {
  const request = useDiagramStore((s) => s.request);
  const seq = useDiagramStore((s) => s.seq);
  const activeId = useConnectionsStore((s) => s.activeId);
  const connected = useConnectionsStore((s) =>
    request ? s.byId[request.connectionId] !== undefined : false,
  );
  const connection = useConnectionsStore((s) =>
    request ? (s.byId[request.connectionId] ?? null) : null,
  );

  const openForActive = useCallback(() => {
    const { activeId: id, byId } = useConnectionsStore.getState();
    if (!id) return;
    openDiagram({ connectionId: id, schema: byId[id]?.currentSchema ?? null, tables: null });
  }, []);
  useAction("diagram.open", activeId ? openForActive : null);

  // The connection went away (disconnect, closed workspace): nothing left to draw.
  useEffect(() => {
    if (request && !connected) closeDiagram();
  }, [request, connected]);

  if (!request || !connected) return null;
  const nativeSpec: NativeFeatureWindowSpec | null = connection
    ? {
        feature: "diagram",
        title: `Diagram — ${request.schema ?? connection.currentSchema ?? "Schema"}`,
        payload: {
          request: { ...request, schema: request.schema ?? connection.currentSchema },
          connection,
        },
        width: 1280,
        height: 860,
        minWidth: 960,
        minHeight: 620,
        resizable: true,
        maximizable: true,
      }
    : null;
  return (
    <NativeFeatureGate
      requestId={request ? `diagram:${seq}` : null}
      spec={nativeSpec}
      onResult={(result) => {
        if (
          result &&
          typeof result === "object" &&
          "kind" in result &&
          result.kind === "open-table"
        ) {
          const action = result as { schema?: unknown; name?: unknown; view?: unknown };
          if (
            typeof action.schema === "string" &&
            typeof action.name === "string" &&
            (action.view === "table" || action.view === "structure")
          ) {
            useTabsStore
              .getState()
              .openTable(
                request.connectionId,
                { schema: action.schema, name: action.name },
                action.view as TableView,
              );
            useUiStore.getState().setView("workspace");
          }
        }
        closeDiagram();
      }}
    >
      <DiagramDialog key={seq} request={request} onClose={closeDiagram} />
    </NativeFeatureGate>
  );
}
