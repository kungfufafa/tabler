import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { notAvailableFor, sessionKind } from "@/features/drivers/catalog";
import { insertSql, runQuery } from "@/features/editor/controller";
import { editorOf } from "@/features/editor/language";
import { HISTORY_KEY } from "@/features/editor/historyGroups";
import { openSqlInNewQueryTab } from "@/features/editor/openSql";
import { invalidateConnectionSchema, reportHeldTables } from "@/features/structure/invalidate";
import { writeClipboard } from "@/features/datagrid/clipboard";
import { importDatabase, openImport, useImportStore } from "@/features/import/store";
import { useLockStore } from "@/features/lock/store";
import { ipc, toIpcError, type SavedQuery } from "@/lib/ipc";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { prepareNewQueryTab, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";

let savedImportAttempt = 0;

function hooks(qc: QueryClient, connectionId: string) {
  return {
    onHistoryChanged: () => void qc.invalidateQueries({ queryKey: HISTORY_KEY }),
    onSchemaChanged: () => reportHeldTables(invalidateConnectionSchema(qc, connectionId)),
  };
}

/**
 * "Open in New Tab": a new query tab of the connection, titled after the query; null when the
 * connection has no SQL editor or the current tab has a draft that needs attention.
 */
export function openSavedQuery(connection: OpenConnection, query: SavedQuery): string | null {
  const { connectionId } = connection.info;
  const editor = editorOf(connection.info);
  if (!editor) {
    toast.error(notAvailableFor(sessionKind(connection.info), "The SQL editor"));
    return null;
  }
  if (!prepareNewQueryTab(connectionId)) return null;
  const tabId = openSqlInNewQueryTab(connectionId, query.sql, editor.dialect, query.name);
  useUiStore.getState().setView("workspace");
  return tabId;
}

/** "Run": opens the query in a new tab and runs all of it there. */
export function runSavedQuery(
  qc: QueryClient,
  connection: OpenConnection,
  query: SavedQuery,
): boolean {
  const tabId = openSavedQuery(connection, query);
  if (tabId === null) return false;
  void runQuery(tabId, "auto", hooks(qc, connection.info.connectionId));
  return true;
}

/**
 * "Insert to SQL Editor": at the cursor of the connection's active query tab, or into a new query
 * tab when the active tab is something else.
 */
export function insertSavedQuery(connection: OpenConnection, query: SavedQuery): void {
  const tabs = useTabsStore.getState();
  const active = tabs.tabs.find((t) => t.id === tabs.activeId);
  if (active?.kind === "query" && active.connectionId === connection.info.connectionId) {
    useUiStore.getState().setView("workspace");
    void insertSql(active.id, query.sql);
    return;
  }
  openSavedQuery(connection, query);
}

/** "Copy" (⌘C): the query's SQL. */
export function copySavedQuery(query: SavedQuery): void {
  void writeClipboard(query.sql).then(
    () => toast.success("Copied SQL"),
    () => toast.error("Could not copy"),
  );
}

/**
 * "Import…": runs the query's `.sql` file through the SQL import wizard on the connection (the
 * wizard asks to confirm, streams the file and reports errors), instead of opening it in the
 * editor. Queries live as `.sql` files in the queries folder, so the file is what the wizard
 * reads: it is never copied or sent through the editor.
 */
export async function importSavedQuery(
  connection: OpenConnection,
  query: SavedQuery,
): Promise<void> {
  const { connectionId, profileId, driver, currentDatabase } = connection.info;
  const attempt = ++savedImportAttempt;
  const session = useImportStore.getState().session;
  const lockCount = useLockStore.getState().lockCount;
  const targetStillAvailable = () => {
    const lock = useLockStore.getState();
    if (
      attempt !== savedImportAttempt ||
      useImportStore.getState().session !== session ||
      lock.lockCount !== lockCount ||
      lock.status !== "unlocked" ||
      useUiStore.getState().view !== "workspace"
    )
      return false;
    const { byId, activeId } = useConnectionsStore.getState();
    const live = byId[connectionId];
    if (
      activeId === connectionId &&
      live?.info.profileId === profileId &&
      live.info.driver === driver &&
      !live.switchingDatabase &&
      importDatabase(connectionId) === currentDatabase
    )
      return true;
    toast.error("The import target changed", {
      description: "Choose the workspace and database you want, then open Import again.",
    });
    return false;
  };

  if (!targetStillAvailable()) return;
  try {
    const path = await ipc.savedQueries.path(query.id);
    if (targetStillAvailable()) openImport({ connectionId, kind: "sql", table: null }, path);
  } catch (e) {
    if (targetStillAvailable()) {
      toast.error("Could not import the query", { description: toIpcError(e).message });
    }
  }
}
