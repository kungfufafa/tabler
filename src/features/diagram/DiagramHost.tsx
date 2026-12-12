import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect } from "react";
import { useAction } from "@/features/palette/actions";
import { NativeFeatureGate } from "@/features/dialogs/NativeFeatureGate";
import {
  isDiagramOpenTableRequest,
  type NativeFeatureWindowSpec,
} from "@/features/dialogs/nativeFeatureWindow";
import { reconnectPinnedConnection } from "@/hooks/useConnectionEvents";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { DiagramDialog } from "./DiagramDialog";
import { closeDiagram, openDiagram, useDiagramStore } from "./store";

/**
 * App-wide host of Generate Diagram…: the dialog `openDiagram` asks for, and the palette's
 * "Generate Diagram…" (`diagram.open`, the active connection's current schema).
 */
export function DiagramHost() {
  const qc = useQueryClient();
  const request = useDiagramStore((s) => s.request);
  const seq = useDiagramStore((s) => s.seq);
  const connection = useDiagramStore((s) => s.openingConnection);
  const activeId = useConnectionsStore((s) => s.activeId);
  const connected = useConnectionsStore((s) =>
    request ? s.byId[request.connectionId] !== undefined : false,
  );

  const openForActive = useCallback(() => {
    const { activeId: id, byId } = useConnectionsStore.getState();
    if (!id) return;
    openDiagram({ connectionId: id, schema: byId[id]?.currentSchema ?? null, tables: null });
  }, []);
  useAction("diagram.open", activeId ? openForActive : null);

  // The connection went away (disconnect, closed workspace): nothing left to draw.
  useEffect(() => {
    if (request && !connected && useDiagramStore.getState().request === request) closeDiagram();
  }, [request, connected]);

  if (!request || !connection) return null;
  const reconnect = (target: OpenConnection, checkOnly: boolean) => {
    const current = useDiagramStore.getState();
    return current.seq === seq && current.request
      ? reconnectPinnedConnection(target, qc, checkOnly)
      : Promise.resolve(false);
  };
  const nativeSpec: NativeFeatureWindowSpec = {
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
  };
  return (
    <NativeFeatureGate
      requestId={`diagram:${seq}`}
      spec={nativeSpec}
      checkConnection={(target) => reconnect(target, target.info.tunnel !== null)}
      handleOwnerRequest={async (message) => {
        const opening = useDiagramStore.getState();
        if (
          !isDiagramOpenTableRequest(message) ||
          opening.seq !== seq ||
          opening.request?.connectionId !== message.connectionId
        )
          return false;
        const current = useConnectionsStore.getState().byId[message.connectionId];
        if (
          !opening.openingConnection ||
          current?.status !== "connected" ||
          current.switchingDatabase ||
          current.info.currentDatabase !== message.database ||
          !sameConnectionTarget(opening.openingConnection, current)
        )
          return false;
        const tab = useTabsStore
          .getState()
          .navigateTable(
            message.connectionId,
            { schema: message.schema, name: message.name },
            message.view,
          );
        if (!tab) return false;
        useUiStore.getState().setView("workspace");
        return true;
      }}
      onResult={() => {
        const current = useDiagramStore.getState();
        if (current.seq === seq && current.request) closeDiagram();
      }}
    >
      <DiagramDialog
        key={seq}
        request={request}
        openingConnection={connection}
        onClose={closeDiagram}
        checkConnection={() => reconnect(connection, false)}
      />
    </NativeFeatureGate>
  );
}
