import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { filterMemoryKey } from "@/features/table-tab/filterMemory";
import { toFilterGroup } from "@/features/table-tab/filters";
import {
  recallDefaultOrder,
  sortForColumns,
  tableContentSort,
  useDefaultOrder,
  type DefaultOrder,
} from "@/features/table-tab/tableViewMemory";
import { rowKeys } from "@/features/table-tab/useTableRows";
import { capsOf, connectionCaps } from "@/lib/caps";
import { useUiText } from "@/lib/i18n/messages";
import {
  ipc,
  type RowCount,
  type SessionCaps,
  type SortSpec,
  type TableMeta,
  type TableRef,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs } from "@/stores/prefs";
import { useTableTabsStore, type TableTabState } from "@/stores/tableTabs";
import { isTableTab, sameTable, useTabsStore, type Tab } from "@/stores/tabs";
import {
  columnChanges,
  currentPageSql,
  formatCount,
  visibleColumnNames,
  type ExportInput,
  type RowScope,
} from "./options";
import type { OpenExportArgs } from "./store";

export interface ResolvedExportSource {
  /** Null when the source is unavailable or its metadata is pending. */
  input: ExportInput | null;
  /** `schema.table`, "Query result", or a shown result's label ("Result 2"). */
  title: string;
  /** Short facts about the rows: filters, sort. */
  details: string[];
  /** The tab's filter narrows the rows. */
  filtered: boolean;
  /** File name stem: the table name, the held result label, or `query`. */
  fileBase: string;
  /**
   * INSERT target used when the "Table name" field is left empty (null for SQL sources and for
   * results without a known source table).
   */
  defaultTableName: string | null;
  /** True when the export comes from a table tab (filter / sort / page apply). */
  fromTab: boolean;
  count: RowCount | null;
  /**
   * The current page: its first row (1-based), the rows it holds (null while it is not loaded) and
   * its size. Null outside a table tab.
   */
  page: { first: number; rows: number | null; limit: number } | null;
  /** "Only current page" is possible: the export starts at the page's offset, loaded or not. */
  pageExportable: boolean;
  /**
   * The grid's columns: how many are visible of the total, and what the grid changed (hidden
   * columns, columns dragged into another order).
   */
  columns: { visible: number; total: number; hidden: boolean; reordered: boolean };
  /** Every field the source has, for "Fields" (null for a query, or while the table loads). */
  fieldNames: string[] | null;
  /** Whether the exact source tab and its view are still available at submission time. */
  isSourceAvailable?: () => boolean;
  /** Recheck the visible source before using a destination returned by the system picker. */
  isTableViewCurrent?: (usesGridColumns: boolean) => boolean;
  /** Re-read table metadata after a failed lookup without reopening the form. */
  retryDetails?: () => Promise<unknown>;
  loading: boolean;
  error: string | null;
}

/** Why a shown result is incomplete (see `ExportSourceSpec`'s `stopped`). */
const STOPPED_LABEL = { cancelled: "canceled", error: "failed partway" } as const;
const SOURCE_UNAVAILABLE =
  "The source table view is unavailable. Cancel and start the export from the table tab again.";

function hasSourceTab(
  tabs: readonly Tab[],
  tabId: string | null,
  connectionId: string,
  table: TableRef | null,
): boolean {
  if (tabId === null || table === null) return false;
  const tab = tabs.find((tab) => tab.id === tabId);
  return isTableTab(tab) && tab.connectionId === connectionId && sameTable(tab.table, table);
}

function sortText(sort: SortSpec[], text: ReturnType<typeof useUiText>): string | null {
  if (sort.length === 0) return null;
  return text("sorted by {columns}", {
    columns: sort.map((s) => `${s.column} ${s.dir === "asc" ? "↑" : "↓"}`).join(", "),
  });
}

function tableViewOf(
  slice: TableTabState | undefined,
  meta: TableMeta | undefined,
  scope: RowScope,
  defaultOrder: DefaultOrder,
  caps: SessionCaps | null,
) {
  const userSort = sortForColumns(
    slice?.sort ?? [],
    caps?.dialect === null ? undefined : meta?.columns,
  );
  return {
    filter: slice && meta ? toFilterGroup(slice.filters, meta.columns, slice.conjunction) : null,
    sort: slice
      ? tableContentSort(userSort, defaultOrder, meta?.primaryKey ?? [], caps?.data.sort ?? true)
      : [],
    visible: slice && meta ? visibleColumnNames(meta.columns, slice.columnState) : null,
    scope: slice ? scope : ("all" as const),
    page: { limit: slice?.limit ?? getPrefs().pageSize, offset: slice?.offset ?? 0 },
  };
}

function tableViewKey(view: ReturnType<typeof tableViewOf>, usesGridColumns: boolean): string {
  return JSON.stringify([
    view.filter,
    view.sort,
    usesGridColumns ? view.visible : null,
    view.scope === "page" ? view.page : null,
  ]);
}

/** Resolves what the export dialog will export, from its source and the table tab's state. */
export function useExportSource(
  target: OpenExportArgs,
  scope: RowScope,
  visibleOnly: boolean,
): ResolvedExportSource {
  const text = useUiText();
  const { connectionId } = target;
  const table = target.source.kind === "table" ? target.source.table : null;
  const tabId = target.source.kind === "table" ? (target.source.tabId ?? null) : null;
  const requiresTab = tabId !== null || target.intent === "currentPage";
  const [sourceLost, setSourceLost] = useState(false);
  const sourceLostRef = useRef(false);
  const hasTab = useTabsStore((s) => hasSourceTab(s.tabs, tabId, connectionId, table));
  const slice = useTableTabsStore((s) =>
    !sourceLost && hasTab && tabId !== null ? s.slices[tabId] : undefined,
  );
  const sourceUnavailable = requiresTab && slice === undefined;
  const readCurrentSlice = useCallback(
    () =>
      tabId !== null && hasSourceTab(useTabsStore.getState().tabs, tabId, connectionId, table)
        ? useTableTabsStore.getState().slices[tabId]
        : undefined,
    [tabId, connectionId, table],
  );
  useLayoutEffect(() => {
    if (!requiresTab) return;
    // Undo Close can reuse the tab id with a new view, even before React rerenders.
    const checkSource = () => {
      if (sourceLostRef.current || readCurrentSlice() !== undefined) return;
      sourceLostRef.current = true;
      setSourceLost(true);
    };
    const stopWatchingTabs = useTabsStore.subscribe(checkSource);
    const stopWatchingViews = useTableTabsStore.subscribe(checkSource);
    checkSource();
    return () => {
      stopWatchingTabs();
      stopWatchingViews();
    };
  }, [requiresTab, readCurrentSlice]);
  const info = useConnectionsStore((s) => s.byId[connectionId]?.info);
  const memoryKey =
    tabId && table && info ? filterMemoryKey(info.profileId, info.currentDatabase, table) : null;
  const [defaultOrder] = useDefaultOrder(memoryKey);
  const caps = info ? capsOf(info) : null;
  const qc = useQueryClient();
  const metaKey = useMemo(
    () => (table ? rowKeys.meta(connectionId, table) : ["export", "no-table"]),
    [connectionId, table],
  );
  const meta = useQuery({
    queryKey: metaKey,
    queryFn: () => ipc.schema.table(connectionId, table!),
    enabled: table !== null && !sourceUnavailable,
    staleTime: 5 * 60_000,
  });
  const { refetch: refetchMetadata } = meta;
  const sql = target.source.kind === "sql" ? target.source.sql : null;
  const held = target.source.kind === "rows" ? target.source : null;

  return useMemo<ResolvedExportSource>(() => {
    if (held) {
      const n = held.columns.length;
      return {
        input: { kind: "rows", columns: held.columns, rows: held.rows, table: held.table },
        title: held.label,
        details: [
          // A result cut at the row limit, or whose statement stopped early, holds only the first
          // rows of the statement.
          text(
            held.truncated || held.stopped
              ? held.rows.length === 1
                ? "{count} row shown"
                : "{count} rows shown"
              : held.rows.length === 1
                ? "{count} row"
                : "{count} rows",
            { count: formatCount(held.rows.length) },
          ),
          text(n === 1 ? "{count} column" : "{count} columns", { count: String(n) }),
          ...(held.stopped ? [text(STOPPED_LABEL[held.stopped])] : []),
        ],
        filtered: false,
        fileBase: held.label.replace(/^Result\s+(\d+)$/i, "result_$1"),
        defaultTableName: held.table,
        fromTab: false,
        count: { count: held.rows.length, exact: true },
        page: null,
        pageExportable: false,
        columns: { visible: n, total: n, hidden: false, reordered: false },
        fieldNames: held.columns.map((c) => c.name),
        loading: false,
        error: null,
      };
    }
    if (sql !== null || !table) {
      return {
        input: { kind: "sql", sql: sql ?? "" },
        title: text("Query result"),
        details: [],
        filtered: false,
        fileBase: "query",
        defaultTableName: null,
        fromTab: false,
        count: null,
        page: null,
        pageExportable: false,
        columns: { visible: 0, total: 0, hidden: false, reordered: false },
        fieldNames: null,
        loading: false,
        error: null,
      };
    }
    const title = table.schema ? `${table.schema}.${table.name}` : table.name;
    const columns = meta.data?.columns ?? [];
    const view = tableViewOf(slice, meta.data, scope, defaultOrder, caps);
    const { filter, sort, visible, page } = view;
    const { limit, offset } = page;
    // `slice.page` still describes the previous page while the next one loads (or if it failed):
    // its row count is only the current page's when its statement is.
    const pageSql = currentPageSql({ limit, offset, sql: slice?.page?.sql ?? null });
    const loadedPage = pageSql !== null ? slice?.page : undefined;
    const changes = slice && meta.data ? columnChanges(columns, slice.columnState) : null;
    const details: string[] = [];
    const n = filter?.items.length ?? 0;
    if (n > 0)
      details.push(text(n === 1 ? "{count} filter" : "{count} filters", { count: String(n) }));
    const sorted = sortText(sort, text);
    if (sorted) details.push(sorted);
    const fieldNames = meta.data ? columns.map((c) => c.name) : null;
    return {
      input:
        meta.data && !sourceUnavailable
          ? {
              kind: "table",
              table: meta.data.table,
              filter,
              sort,
              columns: visibleOnly ? visible : null,
              generated: columns.filter((c) => c.isGenerated).map((c) => c.name),
              scope: view.scope,
              page,
            }
          : null,
      title,
      details,
      filtered: n > 0,
      fileBase: table.name,
      defaultTableName: table.name,
      fromTab: slice !== undefined,
      count: slice?.count ?? null,
      page: slice ? { first: offset + 1, rows: loadedPage?.rows ?? null, limit } : null,
      pageExportable: slice !== undefined,
      columns: {
        visible: visible?.length ?? columns.length,
        total: columns.length,
        hidden: changes?.hidden ?? false,
        reordered: changes?.reordered ?? false,
      },
      fieldNames,
      isSourceAvailable: () =>
        !requiresTab || (!sourceLostRef.current && readCurrentSlice() !== undefined),
      isTableViewCurrent: (usesGridColumns) => {
        const currentView = tableViewOf(
          readCurrentSlice(),
          qc.getQueryData<TableMeta>(metaKey),
          scope,
          recallDefaultOrder(memoryKey),
          connectionCaps(connectionId),
        );
        return tableViewKey(currentView, usesGridColumns) === tableViewKey(view, usesGridColumns);
      },
      retryDetails:
        !sourceUnavailable && meta.isError
          ? () => refetchMetadata({ cancelRefetch: false })
          : undefined,
      loading: !sourceUnavailable && meta.isPending,
      error: sourceUnavailable
        ? text(SOURCE_UNAVAILABLE)
        : meta.isError
          ? meta.error.message
          : null,
    };
  }, [
    held,
    sql,
    table,
    requiresTab,
    readCurrentSlice,
    sourceUnavailable,
    slice,
    meta.data,
    meta.isPending,
    meta.isError,
    meta.error,
    refetchMetadata,
    scope,
    visibleOnly,
    defaultOrder,
    caps,
    qc,
    metaKey,
    memoryKey,
    connectionId,
    text,
  ]);
}
