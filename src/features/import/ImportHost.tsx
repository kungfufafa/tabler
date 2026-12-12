import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, type RefObject } from "react";
import { toast } from "sonner";
import { useSingleHost } from "@/features/export/singleHost";
import { useAction } from "@/features/palette/actions";
import { invalidateSchema, tablesWithPendingEdits } from "@/features/structure/invalidate";
import { reconnectPinnedConnection } from "@/hooks/useConnectionEvents";
import { tableKey, toIpcError, type TableRef } from "@/lib/ipc";
import { listenEvent } from "@/lib/ipc/events";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { CsvImportWizard } from "./CsvImportWizard";
import { NativeFeatureGate } from "@/features/dialogs/NativeFeatureGate";
import type { NativeFeatureWindowSpec } from "@/features/dialogs/nativeFeatureWindow";
import { pickImportFile } from "./pickFile";
import { SqlImportDialog } from "./SqlImportDialog";
import {
  closeImport,
  importDatabase,
  isCurrentImport,
  openImport,
  setImportPath,
  useImportStore,
  type ImportKind,
  type ImportRequest,
} from "./store";

/** Name of the single-host slot `ImportHost` registers. */
const IMPORT_HOST = "import-wizard";

/**
 * The connection File ▸ Import works on (the active one) and, for a CSV import, the table of the
 * active table tab. Null (with a message) when there is nothing to import into.
 */
function importTarget(): { connectionId: string; table: TableRef | null } | null {
  const { activeId, byId } = useConnectionsStore.getState();
  const conn = activeId ? byId[activeId] : undefined;
  if (!activeId || !conn) {
    toast.message("Nothing to import into", { description: "Connect to a database first." });
    return null;
  }
  if (conn.info.readOnly) {
    toast.error("This connection is read-only", {
      description: "Imports write to the database.",
    });
    return null;
  }
  const { tabs, activeId: tabId } = useTabsStore.getState();
  const tab = tabs.find((t) => t.id === tabId);
  const table =
    tab && (tab.kind === "table" || tab.kind === "structure") && tab.connectionId === activeId
      ? tab.table
      : null;
  return { connectionId: activeId, table };
}

function importHere(kind: ImportKind): void {
  const target = importTarget();
  if (!target) return;
  openImport({
    connectionId: target.connectionId,
    kind,
    table: kind === "sql" ? null : target.table,
  });
}

const importCsv = () => importHere("csv");
const importJson = () => importHere("json");
const importSql = () => importHere("sql");

/** Wait for the current system file panel before opening another import picker. */
let filePickerQueue = Promise.resolve();

type PickerFocus = { session: number; restore: () => void };

/** Asks for the file of the open request, then hands it to the store (or closes the request). */
function FilePicker({
  request,
  session,
  database,
  pickerFocus,
}: {
  request: ImportRequest;
  session: number;
  database: string | null | undefined;
  pickerFocus: RefObject<PickerFocus | null>;
}) {
  useEffect(() => {
    const isCurrent = () => {
      const state = useImportStore.getState();
      return state.session === session && state.request !== null && state.path === null;
    };
    const requireOriginalDatabase = () => {
      if (database !== undefined && importDatabase(request.connectionId) === database) return true;
      closeImport();
      toast.error("The import target changed", {
        description: "Open Import again in the database you want to use.",
      });
      return false;
    };
    filePickerQueue = filePickerQueue.then(async () => {
      // A newer request, or a remount of this one, may have already handled the picker.
      if (!isCurrent() || !requireOriginalDatabase()) return;
      const restoreFocus = capturePickerFocus(null);
      try {
        const path = await pickImportFile(request.kind);
        if (!isCurrent()) return;
        if (!path) {
          closeImport();
        } else if (requireOriginalDatabase()) {
          // The review can return to the same opener even if the file panel blurred it.
          if (request.kind === "sql") restoreFocus();
          else pickerFocus.current = { session, restore: restoreFocus };
          setImportPath(path);
          return;
        }
        restoreFocus();
      } catch (e) {
        if (!isCurrent()) return;
        toast.error("Could not open the file panel", { description: toIpcError(e).message });
        closeImport();
        restoreFocus();
      }
    });
  }, [request, session, database, pickerFocus]);
  return null;
}

/**
 * Mounts the import flows (CSV / JSON wizard, SQL dump) opened through `openImport`, and the
 * `import.csv` / `import.json` / `import.sql` actions of File ▸ Import. Mount once near the app
 * root.
 */
export function ImportHost() {
  const owner = useSingleHost(IMPORT_HOST);
  const qc = useQueryClient();
  const pickerFocus = useRef<PickerFocus | null>(null);
  useAction("import.csv", owner ? importCsv : null);
  useAction("import.json", owner ? importJson : null);
  useAction("import.sql", owner ? importSql : null);
  const request = useImportStore((s) => s.request);
  const path = useImportStore((s) => s.path);
  const pickerDatabase = useImportStore((s) => s.pickerDatabase);
  const connection = useImportStore((s) => s.openingConnection);
  const session = useImportStore((s) => s.session);
  useEffect(() => {
    if (!owner) return;
    let disposed = false;
    const listener = listenEvent("import:committed", ({ connectionId, database, table }) => {
      if (disposed || importDatabase(connectionId) !== database) return;
      const key = tableKey(table);
      const hasPendingEdits = tablesWithPendingEdits(connectionId).some((t) => tableKey(t) === key);
      invalidateSchema(qc, connectionId, hasPendingEdits ? undefined : table);
    });
    void listener.catch((error: unknown) => {
      if (!disposed) console.warn("[import] could not listen for committed imports", error);
    });
    return () => {
      disposed = true;
      void listener.then((unlisten) => unlisten()).catch(() => undefined);
    };
  }, [owner, qc]);
  if (!owner || !request) return null;
  if (path === null)
    return (
      <FilePicker
        key={session}
        request={request}
        session={session}
        database={pickerDatabase}
        pickerFocus={pickerFocus}
      />
    );
  const close = () => {
    if (isCurrentImport(session)) closeImport();
  };
  const restorePickerFocus = () => {
    const origin = pickerFocus.current;
    if (origin?.session !== session) return;
    pickerFocus.current = null;
    const current = useImportStore.getState();
    if (current.session === session && current.request === null) origin.restore();
  };
  const reconnect = (target: OpenConnection, checkOnly: boolean) =>
    isCurrentImport(session)
      ? reconnectPinnedConnection(target, qc, checkOnly)
      : Promise.resolve(false);
  return request.kind !== "sql" ? (
    <NativeFeatureGate
      key={session}
      requestId={connection ? `csv-import:${session}` : null}
      spec={
        connection
          ? ({
              feature: "csv-import",
              title: `${request.kind === "json" ? "Import JSON" : "Import CSV"} · ${path.split(/[\\/]/).filter(Boolean).at(-1) ?? path}`,
              payload: { request, path, connection },
              width: 1080,
              height: 840,
              minWidth: 780,
              minHeight: 600,
              resizable: true,
              maximizable: true,
            } satisfies NativeFeatureWindowSpec)
          : null
      }
      checkConnection={(target) => reconnect(target, target.info.tunnel !== null)}
      onResult={() => {
        close();
        restorePickerFocus();
      }}
    >
      <CsvImportWizard
        request={request}
        path={path}
        session={session}
        onClose={close}
        restorePickerFocus={pickerDatabase !== undefined ? restorePickerFocus : undefined}
        checkConnection={connection ? () => reconnect(connection, false) : undefined}
      />
    </NativeFeatureGate>
  ) : (
    <SqlImportDialog
      key={session}
      request={request}
      path={path}
      session={session}
      onClose={close}
    />
  );
}
