import { useDatabaseSwitchStore, useSwitchingDatabase } from "@/features/sidebar/switchDatabase";
import { has } from "@/lib/caps";
import { isConnectionTransitioning, useConnectionsStore } from "@/stores/connections";

function offersExport(
  connectionId: string,
  { byId, disconnecting }: ReturnType<typeof useConnectionsStore.getState>,
): boolean {
  const connection = byId[connectionId];
  return (
    connection?.status === "connected" &&
    !isConnectionTransitioning(connection, disconnecting.includes(connectionId)) &&
    has(connection.info, "exportTables")
  );
}

/** Export reads the session, so read-only connections can offer it too. */
export function getExportAvailable(connectionId: string | null): boolean {
  return (
    connectionId !== null &&
    useDatabaseSwitchStore.getState().pending[connectionId] === undefined &&
    offersExport(connectionId, useConnectionsStore.getState())
  );
}

export function useExportAvailable(connectionId: string | null): boolean {
  const offered = useConnectionsStore(
    (s) => connectionId !== null && offersExport(connectionId, s),
  );
  const switching = useSwitchingDatabase(connectionId);
  return offered && switching === null;
}
