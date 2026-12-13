import { coreDialect } from "@/features/drivers/catalog";
import type { SqlDialect } from "@/features/editor/scanner";
import { openToolTab } from "@/features/tabs/toolTabs";
import type { Driver } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { loadViewerFile } from "./files";
import { STANDALONE, ensureDoc, newDoc, patchDoc, setStandaloneOpen } from "./store";

/** The tool tab kind of the SQL Viewer (`registerToolTab`). */
export const SQL_VIEWER_TOOL = "sqlviewer";

/** A viewer tab's params: the file it shows (null: untitled). Saved with the session. */
export interface SqlViewerParams {
  path: string | null;
  /** The source of a preview that was saved as this file. */
  headOf?: string;
}

/** Checks restored params: only viewers of a file come back (an untitled buffer is not kept). */
export function restoreViewerParams(raw: unknown): SqlViewerParams | null {
  const params = raw as { path?: unknown; headOf?: unknown } | null;
  const path = params?.path;
  if (typeof path !== "string" || !path.trim()) return null;
  const source = params?.headOf;
  return typeof source === "string" && source.trim() ? { path, headOf: source } : { path };
}

/**
 * Whether a viewer tab is saved with the session: the same test the restore makes, so a tab that
 * could not come back (an untitled viewer) is not saved to be reported as "No longer there".
 */
export function keepsViewerTab(params: SqlViewerParams | null): boolean {
  return restoreViewerParams(params) !== null;
}

/**
 * The highlighting a new viewer starts with: the active connection's, else PostgreSQL. The viewer
 * has the core dialects only, so another driver's connection starts it on PostgreSQL too (its
 * Dialect menu changes it; nothing runs from a viewer).
 */
export function defaultDialect(driver: Driver | null | undefined): SqlDialect {
  return (driver ? coreDialect(driver) : null) ?? "postgres";
}

function openViewerTabForFile(connectionId: string, path: string) {
  return useTabsStore
    .getState()
    .tabs.find(
      (tab) =>
        tab.kind === "tool" &&
        tab.connectionId === connectionId &&
        tab.tool === SQL_VIEWER_TOOL &&
        (tab.params as SqlViewerParams | null)?.path === path,
    );
}

/**
 * File ▸ New SQL Viewer (⇧⌘O), or a `.sql` file to view: a viewer tab in the active workspace
 * (the tab that shows `path` already, when there is one), or the standalone viewer when no
 * connection is open (tabs belong to a connection's workspace).
 */
export function openSqlViewer(path: string | null = null): void {
  const active = useConnectionsStore.getState().activeId;
  if (active) {
    const existing = path ? openViewerTabForFile(active, path) : null;
    if (existing) {
      useUiStore.getState().setView("workspace");
      useTabsStore.getState().activate(existing.id);
    } else openToolTab<SqlViewerParams>(active, SQL_VIEWER_TOOL, { path }, { reuse: false });
    return;
  }
  openStandaloneViewer(path);
}

/** Shows the standalone viewer, with `path` read into it (once its unsaved changes are dealt with). */
export function openStandaloneViewer(path: string | null = null): void {
  const doc = ensureDoc(STANDALONE, () => newDoc(null));
  setStandaloneOpen(true);
  if (!path || doc.path === path) return;
  if (doc.dirty) patchDoc(STANDALONE, { pendingPath: path });
  else void loadViewerFile(STANDALONE, path);
}

/**
 * A file picked with Open… in viewer tab `tabId`: the tab that shows it already comes to the
 * front; a clean viewer reads it in place; one with unsaved changes leaves them and the file
 * opens in a new viewer tab. Returns the pending read only for an in-place open.
 */
export function openPathFromViewerTab(tabId: string, path: string): Promise<boolean> | void {
  const store = useTabsStore.getState();
  const tab = store.tabs.find((t) => t.id === tabId);
  if (!tab) return;
  const other = openViewerTabForFile(tab.connectionId, path);
  if (other && other.id !== tabId) {
    store.activate(other.id);
    return;
  }
  const doc = ensureDoc(tabId, () => newDoc(null));
  if (doc.dirty) {
    openToolTab<SqlViewerParams>(tab.connectionId, SQL_VIEWER_TOOL, { path }, { reuse: false });
    return;
  }
  return loadViewerFile(tabId, path);
}
