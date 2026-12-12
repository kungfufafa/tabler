import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import type { ColumnState } from "@/features/datagrid/types";
import { pendingCount } from "@/features/staging/model";
import { filterMemoryKey, recallFilters, rememberFilters } from "@/features/table-tab/filterMemory";
import { isAnyColumnRow, isRawSqlRow } from "@/features/table-tab/filters";
import {
  recallColumnLayout,
  recallDefaultOrder,
  rememberColumnLayout,
  rememberDefaultOrder,
} from "@/features/table-tab/tableViewMemory";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import type { DdlOp, TableRef } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs } from "@/stores/prefs";
import { useTableTabsStore, type FilterRowSpec } from "@/stores/tableTabs";
import { isTableTab, useTabsStore } from "@/stores/tabs";
import { invalidateSchema } from "./invalidate";
import { sameRef } from "./model";
import { useStructureStore } from "./store";

/** Tabs (data and structure) showing `table` on `connectionId`. */
export function tabsOf(connectionId: string, table: TableRef): string[] {
  return useTabsStore
    .getState()
    .tabs.filter((t) => isTableTab(t) && t.connectionId === connectionId && sameRef(t.table, table))
    .map((t) => t.id);
}

function retargetTableView(
  connectionId: string,
  from: TableRef,
  to: TableRef,
  mapFilters = (rows: FilterRowSpec[]) => rows,
  mapLayout = (layout: ColumnState) => layout,
): void {
  const info = useConnectionsStore.getState().byId[connectionId]?.info;
  if (!info) return;
  const oldKey = filterMemoryKey(info.profileId, info.currentDatabase, from);
  const newKey = filterMemoryKey(info.profileId, info.currentDatabase, to);
  const filters = recallFilters(oldKey);
  if (filters) {
    rememberFilters(newKey, {
      ...filters,
      filters: mapFilters(filters.filters),
      ...(filters.draft && { draft: { ...filters.draft, rows: mapFilters(filters.draft.rows) } }),
    });
  }
  const layout = recallColumnLayout(oldKey);
  if (layout) rememberColumnLayout(newKey, mapLayout(layout));
  if (oldKey !== newKey) rememberDefaultOrder(newKey, recallDefaultOrder(oldKey));
}

/** Moves named grid settings with column changes that the Structure commit actually applied. */
export function followColumnChanges(
  connectionId: string,
  from: TableRef,
  to: TableRef,
  ops: readonly DdlOp[],
): void {
  const changes = ops.filter(
    (op): op is Extract<DdlOp, { op: "renameColumn" | "dropColumn" }> =>
      (op.op === "renameColumn" || op.op === "dropColumn") && sameRef(op.table, from),
  );
  if (changes.length === 0) return;

  const resolve = (column: string): string | null => {
    for (const change of changes) {
      if (change.name !== column) continue;
      if (change.op === "dropColumn") return null;
      column = change.newName;
    }
    return column;
  };
  const changedLayout = ({ order, hidden, widths }: ColumnState): ColumnState => {
    const names = (columns: string[]) => columns.map(resolve).filter((name) => name !== null);
    return {
      order: names(order),
      hidden: names(hidden),
      widths: Object.fromEntries(
        Object.entries(widths).flatMap(([name, width]) => {
          const next = resolve(name);
          return next === null ? [] : [[next, width]];
        }),
      ),
    };
  };
  let filtersRemoved = false;
  const changedFilters = (filters: FilterRowSpec[]): FilterRowSpec[] => {
    const next = filters.flatMap((row) => {
      if (isRawSqlRow(row) || isAnyColumnRow(row)) return [row];
      const column = resolve(row.column);
      if (column === null) {
        filtersRemoved ||= row.enabled;
        return [];
      }
      return [column === row.column ? row : { ...row, column }];
    });
    return next.length === filters.length && next.every((row, i) => row === filters[i])
      ? filters
      : next;
  };

  retargetTableView(connectionId, from, to, changedFilters, changedLayout);

  const store = useTableTabsStore.getState();
  for (const id of tabsOf(connectionId, to)) {
    const slice = store.slices[id];
    if (!slice || pendingCount(slice.staging) > 0) continue;
    store.update(id, {
      sort: slice.sort.flatMap((term) => {
        const column = resolve(term.column);
        return column === null ? [] : [{ ...term, column }];
      }),
      filters: changedFilters(slice.filters),
      filterDraft: slice.filterDraft && {
        ...slice.filterDraft,
        rows: changedFilters(slice.filterDraft.rows),
      },
      columnState: changedLayout(slice.columnState),
      offset: 0,
      cursorPages: null,
      viewport: {},
      page: null,
      count: null,
      refreshToken: slice.refreshToken + 1,
    });
  }
  if (filtersRemoved) {
    const locale = resolveUiLocale(getPrefs().uiLanguage);
    toast.message(uiText("Filters on deleted columns were removed", locale));
  }
}

/**
 * After `from` was renamed to `newName`: its open tabs follow it (and so do their staged
 * structure edits), its cached metadata goes, and everything listing tables refetches. Returns
 * the new reference.
 */
export function followRename(
  qc: QueryClient,
  connectionId: string,
  from: TableRef,
  newName: string,
): TableRef {
  const ids = tabsOf(connectionId, from);
  const renamed: TableRef = { schema: from.schema, name: newName };
  retargetTableView(connectionId, from, renamed);
  useStructureStore.getState().retarget(ids, from, renamed);
  useTabsStore.setState((s) => ({
    tabs: s.tabs.map((t) =>
      ids.includes(t.id) && isTableTab(t) ? { ...t, table: renamed, title: newName } : t,
    ),
  }));
  qc.removeQueries({ queryKey: ["table", connectionId, from.schema ?? "", from.name] });
  qc.removeQueries({ queryKey: ["tableDdl", connectionId, from.schema ?? "", from.name] });
  invalidateSchema(qc, connectionId, renamed);
  return renamed;
}
