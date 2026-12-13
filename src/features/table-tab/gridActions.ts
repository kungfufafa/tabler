import { bytesHex } from "@/features/datagrid/cellText";
import { loadExportOptions } from "@/features/export/options";
import { openExport } from "@/features/export/store";
import type { GridColumn } from "@/features/datagrid/types";
import { focusTabSurface } from "@/features/palette/focus";
import { isMock, type ColumnMeta, type FilterGroup, type TableRef, type Value } from "@/lib/ipc";
import { valueText } from "@/lib/values";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore, type FilterRowSpec } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { filterMemoryKey, rememberFilterState } from "./filterMemory";
import { recallColumnLayout } from "./tableViewMemory";

/**
 * Set Value ▸ Add a File…: the native open panel. The browser mock has no file dialog, so it asks
 * for a path (see the mock's `read_binary_file`).
 */
export async function pickBinaryFile(): Promise<string | null> {
  if (isMock) {
    const path = window.prompt("Add a file — path", "/Users/me/Pictures/avatar.png");
    return path?.trim() || null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({ title: "Add a File", multiple: false, directory: false });
  return typeof picked === "string" ? picked : null;
}

/**
 * Cell menu ▸ Export Current Page…: a fixed-page dialog on the tab's table (unless an export is
 * already running: the dialog then shows its progress).
 */
export function openExportCurrentPage(connectionId: string, table: TableRef, tabId: string): void {
  const options = loadExportOptions();
  openExport(
    { connectionId, source: { kind: "table", table, tabId }, intent: "currentPage" },
    {
      options,
      scope: "page",
      visibleOnly: true,
      tableName: "",
      batchText: String(options.sql.batchSize),
      allRows: false,
    },
  );
}

/** The `=` filter Quick Look's foreign-key viewer browses the referenced table with. */
export function referencedFilter(column: GridColumn, value: Value): FilterGroup | null {
  const fk = column.fk;
  if (!fk || value.t === "null" || value.t === "default") return null;
  return {
    conjunction: "and",
    items: [{ kind: "condition", column: fk.column, op: "eq", values: [value] }],
  };
}

/**
 * What a foreign-key jump puts in the referenced table's filter bar for `value`: its text, a blob
 * as plain hex (`deadbeef`, what the filter bar reads for binary columns). Null when the jump
 * cannot filter by it: NULL / DEFAULT, or a blob that is only a preview (its hex is cut off).
 */
export function fkFilterText(value: Value): string | null {
  if (value.t === "null" || value.t === "default") return null;
  if (value.t === "bytes") return value.v.truncated ? null : bytesHex(value.v.base64);
  return valueText(value) ?? "";
}

/** Opens the foreign-key target on its first filtered page with its own column layout. */
export function openReferencedTable(
  connectionId: string,
  table: TableRef,
  filters: FilterRowSpec[],
): void {
  const tabs = useTabsStore.getState();
  const id = tabs.navigateTable(connectionId, table, "table", {
    changesFilters: true,
  });
  if (id === null) return;
  const info = useConnectionsStore.getState().byId[connectionId]?.info;
  const key = info ? filterMemoryKey(info.profileId, info.currentDatabase, table) : null;
  const columnState = recallColumnLayout(key);
  const { ensure, update } = useTableTabsStore.getState();
  ensure(id, columnState ? { columnState } : undefined);
  update(id, { filters, conjunction: "and", filtersVisible: true, offset: 0 });
  const slice = useTableTabsStore.getState().slices[id];
  if (key && slice?.filters === filters) rememberFilterState(key, slice);
  if (id !== tabs.activeId && info && useUiStore.getState().view === "workspace") {
    // The outgoing grid may unmount before the referenced grid has loaded.
    focusTabSurface(() => {
      const connections = useConnectionsStore.getState();
      const current = connections.byId[connectionId];
      return (
        useUiStore.getState().view === "workspace" &&
        useTabsStore.getState().activeId === id &&
        connections.activeId === connectionId &&
        current?.info.currentDatabase === info.currentDatabase &&
        !current.switchingDatabase
      );
    });
  }
}

/** `schema.name` (or the name alone) for labels. */
export function qualifiedName(table: TableRef): string {
  return table.schema ? `${table.schema}.${table.name}` : table.name;
}

/** Column labels for a referenced row. */
export function referencedColumns(
  columns: ColumnMeta[],
): Array<{ name: string; dataType: string }> {
  return columns.map((c) => ({ name: c.name, dataType: c.dataType }));
}
