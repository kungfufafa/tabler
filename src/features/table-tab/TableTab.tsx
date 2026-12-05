import { QuietLoading } from "@/components/QuietLoading";
import { Square } from "lucide-react";
import { useQueryClient } from "@tanstack/react-query";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { Button } from "@/components/ui/button";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DataGrid,
  type FocusedCell,
  type GridAction,
  type QuickFilter,
} from "@/features/datagrid/DataGrid";
import type { ReferencedRows } from "@/features/datagrid/quicklook/QuickLook";
import { openQuickLookWindow } from "@/features/datagrid/quicklook/QuickLookWindowHost";
import { mysqlLongLat } from "@/features/datagrid/clipboard";
import { nowValue } from "@/features/datagrid/setValue";
import {
  acceptsEmpty,
  buildGridColumns,
  layoutColumns,
  fkPairs,
  fksOf,
  type CellPos,
  type ColumnState,
  type FkRef,
  type GridColumn,
  type ViewRow,
} from "@/features/datagrid/types";
import { MISSING } from "@/features/documents/formats";
import { driverLabel } from "@/features/drivers/catalog";
import { useDriverUi } from "@/features/drivers/registry";
import { openSqlInNewQueryTab } from "@/features/editor/openSql";
import { useUiText } from "@/lib/i18n/messages";
import { FindBar } from "@/features/editor/search/FindBar";
import type { ReplaceEdit } from "@/features/editor/search/model";
import { closeFind, openFind, useFind } from "@/features/editor/search/store";
import { openExportForActiveTab } from "@/features/export/store";
import { openImport } from "@/features/import/store";
import { setRowContext } from "@/features/commit/rowContext";
import { openWorkspaceSheet, useCommitGeneration } from "@/features/commit/store";
import { actions, useAction } from "@/features/palette/actions";
import { exprOf } from "@/features/staging/expr";
import { defaultsFor, mergeRows } from "@/features/staging/merge";
import {
  canRedo,
  deleteRows,
  discardAll,
  insertRow,
  insertRows,
  pendingCount,
  redo,
  revertRow,
  setCell,
  setCells,
  undo,
} from "@/features/staging/model";
import type { CellEdit } from "@/features/staging/types";
import { rowKeyFor } from "@/features/staging/toPayload";
import { ViewSwitch } from "@/features/tabs/ViewSwitch";
import {
  ipc,
  isCancelled,
  type BrowsePage,
  type Conjunction,
  type RowKey,
  type SortSpec,
  type TableKind,
  type Value,
} from "@/lib/ipc";
import { capsOf, featureLabel, has, sessionDialect } from "@/lib/caps";
import { notAvailableFor, sessionKind } from "@/features/drivers/catalog";
import { errorWithHint } from "@/lib/errorText";
import { valueText } from "@/lib/values";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { getPrefs, usePrefs } from "@/stores/prefs";
import { useTabsStore, type Tab } from "@/stores/tabs";
import {
  newFilterRow,
  useTableTab,
  useTableTabsStore,
  type FilterRowSpec,
  type TableTabState,
} from "@/stores/tableTabs";
import { BottomBarFrame } from "./BarParts";
import { TableBottomBar } from "./BottomBar";
import { FilterBar } from "./FilterBar";
import { JumpBar } from "./JumpBar";
import { focusFilterRow } from "./filterFocus";
import { filterMemoryKey, initialFilterState, rememberFilters } from "./filterMemory";
import { joinSql } from "./joinSql";
import {
  defaultFilterRow,
  filtersOffered,
  isFilterOp,
  joinList,
  lastAppliedRowId,
  toFilterGroup,
  type FilterSession,
} from "./filters";
import {
  fkFilterText,
  openExportCurrentPage,
  pickBinaryFile,
  qualifiedName,
  referencedColumns,
  referencedFilter,
} from "./gridActions";
import {
  defaultOrderSort,
  recallColumnLayout,
  rememberColumnLayout,
  useDefaultOrder,
} from "./tableViewMemory";
import { rowKeys, useLoadStop, useRowCount, useTableMeta, useTableRows } from "./useTableRows";

const NULL: Value = { t: "null" };

/** `valuesEqual` with a fast path for scalars (bulk edit compares whole columns). */
function sameValue(a: Value, b: Value): boolean {
  if (a.t !== b.t) return false;
  if (a.t === "null" || a.t === "default") return true;
  const av = (a as { v: unknown }).v;
  const bv = (b as { v: unknown }).v;
  if (typeof av !== "object" || av === null) return av === bv;
  return JSON.stringify(av) === JSON.stringify(bv);
}

function rowKeyString(page: BrowsePage, index: number): string {
  const key = rowKeyFor(page, index);
  if (key.kind === "rowid") return `rid:${key.value}`;
  const vals = Object.values(key.value).map((v) => valueText(v) ?? "NULL");
  return `${key.kind === "pk" ? "pk" : "all"}:${vals.join("|")}`;
}

/**
 * A page read by cursor without the rows whose key came earlier in it: a server that pages by
 * cursor may return a row twice (Redis SCAN), and the grid keys rows by their key. Only keyed
 * pages: rows matched by all their columns may be equal and still be rows of their own.
 */
function uniqueRows(page: BrowsePage): BrowsePage {
  if (page.identity !== "pk") return page;
  const seen = new Set<string>();
  const keep = page.rows.map((_, i) => {
    const key = rowKeyString(page, i);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (keep.every(Boolean)) return page;
  return { ...page, rows: page.rows.filter((_, i) => keep[i]) };
}

const NO_CURSOR_PAGES: NonNullable<TableTabState["cursorPages"]>["stack"] = [];

const KIND_NOUN: Partial<Record<TableKind, string>> = {
  view: "a view",
  materializedView: "a materialized view",
  foreignTable: "a foreign table",
  systemView: "a system view",
  partitioned: "a partitioned table",
};

/**
 * Why a table tab's rows cannot be edited, in the user's words: the first reason that applies,
 * so the user knows whether another object, the connection or the session is the cause.
 */
function readOnlyWhy(p: {
  kind: TableKind | undefined;
  connectionReadOnly: boolean;
  canEdit: boolean;
  noKey: boolean;
  /** "Editing rows is not available for … connections". */
  notAvailable: string;
}): string {
  if (p.kind && p.kind !== "table")
    return `Read-only: this is ${KIND_NOUN[p.kind] ?? "not a table"}, so its rows cannot be edited here`;
  if (p.connectionReadOnly) return "Read-only: the connection is read-only";
  if (!p.canEdit) return `Read-only: ${p.notAvailable}`;
  if (p.noKey)
    return "Read-only: the table has no primary key, and this connection cannot edit rows without one";
  return "This table is read-only";
}

export function TableTab({ tab }: { tab: Extract<Tab, { kind: "table" }> }) {
  const t = useUiText();
  const { connectionId, table } = tab;
  const qc = useQueryClient();
  const connection = useConnectionsStore((s) => s.byId[connectionId]);
  const driver = connection?.info.driver ?? "postgres";
  // What the session offers (the core sessions: everything, as before).
  const caps = capsOf(connection?.info ?? { driver, capabilities: null });
  // What a refusal calls the session (Redshift, not its driver's PostgreSQL).
  const kind = sessionKind(connection?.info ?? { driver, capabilities: null });
  // Null for a session that does not speak a core dialect: no Generate JOIN or SQL completion in
  // the filter bar (their SQL is the core dialects'), and no table context for the copy formats.
  const dialect = sessionDialect(caps);
  const filterSession = useMemo<FilterSession>(
    () => ({
      ops: caps.data.filterOps,
      raw: caps.data.rawFilter,
      anyColumn: caps.dialect !== null,
    }),
    [caps.data.filterOps, caps.data.rawFilter, caps.dialect],
  );
  const filterable = filtersOffered(filterSession);
  const byCursor = caps.data.paging === "cursor";
  // A store whose new rows lack the fields not typed in (a document store), rather than taking
  // their defaults.
  const nativeStore = caps.dialect === null;
  // The lane's own inspector for the row, where it has one.
  const driverUi = useDriverUi(driver);
  const hasInspectorSlot = !!driverUi?.Inspector;
  const isActive = useTabsStore((s) => s.activeId === tab.id);
  const openTable = useTabsStore((s) => s.openTable);
  const setView = useTabsStore((s) => s.setView);
  const pin = useTabsStore((s) => s.pin);
  const ensure = useTableTabsStore((s) => s.ensure);
  const update = useTableTabsStore((s) => s.update);
  // Filters are remembered per table (profile + database + table), restored per the filter bar's
  // "Default filter state" setting.
  const profileId = connection?.info.profileId ?? null;
  const database = connection?.info.currentDatabase ?? null;
  const memoryKey = useMemo(
    () => (profileId ? filterMemoryKey(profileId, database, table) : null),
    [profileId, database, table],
  );
  useEffect(() => {
    // grid3: the table's remembered column layout (positions, widths, hidden) too.
    const columnState = recallColumnLayout(memoryKey);
    ensure(tab.id, {
      ...initialFilterState(memoryKey, getPrefs().filterDefaultState, isFilterOp),
      ...(columnState ? { columnState } : {}),
    });
  }, [tab.id, ensure, memoryKey]);
  const state = useTableTab(tab.id);
  // grid3: column layout remembered per table (every tab of it, and the next session).
  useEffect(() => {
    if (!memoryKey) return;
    const slice = useTableTabsStore.getState().slices[tab.id];
    if (slice) rememberColumnLayout(memoryKey, slice.columnState);
  }, [memoryKey, tab.id, state.columnState]);
  // grid3: the table's "Default content order" (⚙ in the bottom bar), used while nothing is sorted.
  const [defaultOrder, setDefaultOrder] = useDefaultOrder(memoryKey);
  useEffect(() => {
    if (!memoryKey) return;
    // The slice itself (not the placeholder shown before it exists).
    const slice = useTableTabsStore.getState().slices[tab.id];
    if (!slice) return;
    rememberFilters(memoryKey, {
      filters: slice.filters,
      conjunction: slice.conjunction,
      visible: slice.filtersVisible,
    });
  }, [memoryKey, tab.id, state.filters, state.conjunction, state.filtersVisible]);
  const staging = state.staging;
  const pending = pendingCount(staging);
  const find = useFind(tab.id);
  const setInspector = useInspectorStore((s) => s.set);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusGrid = () =>
    rootRef.current
      ?.querySelector<HTMLElement>('[data-scope="grid"]')
      ?.focus({ preventScroll: true });
  /** ⌘↑ on the grid's first row: the filter bar's last row, its value ready to type. */
  const focusFilters = () => focusFilterRow(rootRef.current, "last");

  // A preview tab (italic, replaced by the next single click in the sidebar) is kept once it holds
  // work: staged edits or an applied filter.
  const filtered = state.filters.length > 0;
  useEffect(() => {
    if (tab.preview && (pending > 0 || filtered)) pin(tab.id);
  }, [tab.preview, tab.id, pending, filtered, pin]);

  const meta = useTableMeta(connectionId, table);
  // The table's rows can be edited at all (see `editable`, which also asks the page's key).
  const tableEditable =
    !!meta.data &&
    meta.data.kind === "table" &&
    !(connection?.info.readOnly ?? false) &&
    has(caps, "editRows");

  const [draft, setDraft] = useState<{
    rows: FilterRowSpec[];
    conjunction: TableTabState["conjunction"];
  }>({ rows: state.filters, conjunction: state.conjunction });
  useEffect(
    () => setDraft({ rows: state.filters, conjunction: state.conjunction }),
    [state.filters, state.conjunction],
  );
  const draftDirty = draft.rows !== state.filters || draft.conjunction !== state.conjunction;
  // The empty bar's starter row keeps its id across renders (a new id would remount its input).
  const defaultColumn = usePrefs((p) => p.filterDefaultColumn);
  const defaultOperator = usePrefs((p) => p.filterDefaultOperator);
  const metaColumns = meta.data?.columns;
  const starterRow = useMemo(
    () =>
      defaultFilterRow(
        metaColumns ?? [],
        { column: defaultColumn, operator: defaultOperator },
        filterSession,
      ),
    [metaColumns, defaultColumn, defaultOperator, filterSession],
  );

  const filterGroup = useMemo(
    () => (meta.data ? toFilterGroup(state.filters, meta.data.columns, state.conjunction) : null),
    [meta.data, state.filters, state.conjunction],
  );
  // A session that cannot sort reads in its own order.
  const sort = useMemo(
    () =>
      !caps.data.sort
        ? []
        : state.sort.length > 0
          ? state.sort
          : defaultOrderSort(defaultOrder, meta.data?.primaryKey ?? []),
    [caps.data.sort, state.sort, defaultOrder, meta.data?.primaryKey],
  );
  // Paging by cursor: the pages that led here hold for this filter, sort and page size only.
  const cursorScope = useMemo(
    () => JSON.stringify([filterGroup, sort, state.limit]),
    [filterGroup, sort, state.limit],
  );
  const cursorStack =
    byCursor && state.cursorPages?.scope === cursorScope
      ? state.cursorPages.stack
      : NO_CURSOR_PAGES;
  const cursorAt = cursorStack.at(-1) ?? null;
  const request = useMemo(
    () =>
      meta.data
        ? {
            columns: null,
            filter: filterGroup,
            sort,
            limit: state.limit,
            offset: byCursor ? 0 : state.offset,
            ...(byCursor ? { cursor: cursorAt?.cursor ?? null } : {}),
          }
        : null,
    [meta.data, filterGroup, sort, state.limit, state.offset, byCursor, cursorAt],
  );
  // grid3: a new page (or another sort / filter) starts at the grid's top.
  const pageKey = useMemo(
    () => ({
      offset: state.offset,
      limit: state.limit,
      cursor: cursorAt,
      sort: state.sort,
      filters: state.filters,
    }),
    [state.offset, state.limit, cursorAt, state.sort, state.filters],
  );
  const loadStop = useLoadStop();
  const rows = useTableRows(
    connectionId,
    table,
    request,
    state.refreshToken,
    pending > 0,
    loadStop,
  );
  // A slow page, sort or filter: the old rows stay (no dimming) and a thin bar under the header
  // says new ones are coming. Fast loads show nothing.
  const refreshing = useDelayedFlag(rows.isFetching && !rows.isPending, 400);
  const rowNumbers = usePrefs((p) => p.gridRowNumbers);
  const estimateCount = usePrefs((p) => p.gridEstimateCount);
  const estimateAbove = usePrefs((p) => p.gridEstimateThreshold);
  const estimate = useMemo(
    () => ({ above: estimateCount ? estimateAbove : null }),
    [estimateCount, estimateAbove],
  );
  // Counted with every load where that is cheap; where it scans (and may bill) the table, only
  // when asked; never where the session cannot count.
  const countable = caps.data.count !== "none";
  const countAuto = caps.data.count === "exact" || caps.data.count === "estimate";
  const count = useRowCount(
    connectionId,
    table,
    filterGroup,
    state.refreshToken,
    meta.data !== undefined && countAuto,
    estimate,
    loadStop,
  );
  // A load that takes a while (a big table, a slow server) can be stopped; the page and the count
  // are stopped together. A stopped page shows "Load cancelled", not an error.
  const [exactCounting, setExactCounting] = useState(false);
  const stoppable = useDelayedFlag(rows.isFetching || count.isFetching || exactCounting, 1000);
  const loadCancelled = rows.isError && isCancelled(rows.error);

  useEffect(() => {
    if (rows.data)
      update(tab.id, {
        page: { rows: rows.data.rows.length, durationMs: rows.data.durationMs, sql: rows.data.sql },
      });
  }, [rows.data, tab.id, update]);
  useEffect(() => {
    if (count.data) update(tab.id, { count: count.data });
  }, [count.data, tab.id, update]);

  const page = useMemo(
    () => (rows.data && byCursor ? uniqueRows(rows.data) : rows.data),
    [rows.data, byCursor],
  );
  // The page's key decides what an edit may do: without one, rows are matched by all their
  // columns, which a session must offer.
  const editable = tableEditable && (page?.identity !== "none" || has(caps, "editWithoutKey"));
  /** Why the rows cannot be edited (the grid's notice and the bottom bar's "Read-only" tip). */
  const readOnlyReason = editable
    ? undefined
    : readOnlyWhy({
        kind: meta.data?.kind,
        connectionReadOnly: connection?.info.readOnly ?? false,
        canEdit: has(caps, "editRows"),
        noKey: page?.identity === "none",
        notAvailable: notAvailableFor(kind, featureLabel("editRows")),
      });
  const canInsert = editable && has(caps, "insertRows");
  const canDelete = editable && has(caps, "deleteRows");
  // Grid columns follow the PAGE's columns (row cells are in that order); the metadata may be newer
  // or older for a moment around a refresh.
  const pageColumns = page?.columns;
  const columnSignature = useMemo(
    () => (pageColumns ? pageColumns.map((c) => c.name).join("\u0000") : null),
    [pageColumns],
  );
  // Remember which columns the pending edits were made against (see `stagedOn`).
  const stagedOn = state.stagedOn;
  useEffect(() => {
    if (pending === 0) {
      if (stagedOn !== null) update(tab.id, { stagedOn: null });
    } else if (stagedOn === null && columnSignature !== null) {
      update(tab.id, { stagedOn: columnSignature });
    }
  }, [pending, stagedOn, columnSignature, tab.id, update]);
  const columns = useMemo(
    () =>
      meta.data
        ? buildGridColumns(pageColumns ?? meta.data.columns, meta.data.foreignKeys, editable)
        : [],
    [meta.data, pageColumns, editable],
  );
  const keys = useMemo(() => (page ? page.rows.map((_, i) => rowKeyString(page, i)) : []), [page]);
  const backendKeys = useMemo(() => {
    const m = new Map<string, RowKey>();
    if (page) page.rows.forEach((_, i) => m.set(keys[i]!, rowKeyFor(page, i)));
    return m;
  }, [page, keys]);
  const viewRows = useMemo(
    () => (page ? mergeRows(page, keys, staging) : []),
    [page, keys, staging],
  );
  const getRow = useCallback((i: number) => viewRows[i], [viewRows]);
  const setStaging = useCallback(
    (fn: (s: TableTabState["staging"]) => TableTabState["staging"]) =>
      update(tab.id, (s) => ({ staging: fn(s.staging) })),
    [tab.id, update],
  );

  // ---- guard: anything that replaces the page asks about pending edits ----
  const [guard, setGuard] = useState<null | { run: () => void }>(null);
  const guarded = useCallback(
    (run: () => void) => {
      if (pending > 0) setGuard({ run });
      else run();
    },
    [pending],
  );

  /** A row's Apply (TablePlus): that filter alone; the other rows stay in the bar, unchecked. */
  const applyFilterRow = useCallback(
    (id: string) =>
      guarded(() =>
        update(tab.id, {
          filters: draft.rows.map((r) => ({ ...r, enabled: r.id === id })),
          conjunction: draft.conjunction,
          offset: 0,
        }),
      ),
    [draft, tab.id, update, guarded],
  );
  /** Applies the bar's checked rows, joined with `conjunction` (Apply All ▾ AND / OR). */
  const applyFilters = useCallback(
    (conjunction?: Conjunction) =>
      guarded(() =>
        update(tab.id, {
          filters: draft.rows,
          conjunction: conjunction ?? draft.conjunction,
          offset: 0,
        }),
      ),
    [draft, tab.id, update, guarded],
  );
  /** ⌘R: drops the backend's cached metadata too, so schema changes (ALTER TABLE…) show up. */
  const refresh = useCallback(
    () =>
      guarded(async () => {
        try {
          await ipc.schema.invalidate(connectionId, table);
        } catch {
          // The reload below still refetches rows; stale metadata is the worst case.
        }
        void qc.invalidateQueries({ queryKey: rowKeys.meta(connectionId, table) });
        update(tab.id, (s) => ({ refreshToken: s.refreshToken + 1, staging: discardAll() }));
      }),
    [tab.id, update, qc, connectionId, table, guarded],
  );

  // ---- editing -------------------------------------------------------------
  const originalOf = (r: number): Value[] | undefined => page?.rows[r];
  const onEditCommit = (r: number, c: number, value: Value) => {
    const key = viewRows[r]?.key;
    if (!key) return;
    setStaging((s) => setCell(s, key, c, value, originalOf(r)));
  };
  /** Find & Replace stages the loaded page as one undo step, just like query-result replacement. */
  const stageFindReplacements = useCallback(
    (values: readonly ReplaceEdit[]) => {
      if (!editable || !page) return false;
      const edits: CellEdit[] = [];
      for (const { r, c, value } of values) {
        const row = viewRows[r];
        if (!row || !columns[c]?.editable || row.status === "deleted") continue;
        edits.push({ rowKey: row.key, col: c, value, original: page.rows[r] });
      }
      if (edits.length === 0) return false;
      setStaging((s) => setCells(s, edits));
      return true;
    },
    [editable, page, viewRows, columns, setStaging],
  );

  // ---- the right sidebar's row details ----------------------------------------
  /** The latest rows, for callbacks handed out earlier (the inspector's `edit`). */
  const live = useRef({ viewRows, page, editable, columns });
  live.current = { viewRows, page, editable, columns };
  // An UPDATE may set a column to DEFAULT (SQLite: only an INSERT may).
  const updateDefault = caps.data.defaultKeyword;
  /** DEFAULT and NOW() go to the server as expressions, which the session must take. */
  const serverExprsOk = useCallback(
    (value: Value): boolean => {
      if (value.t !== "default" && !exprOf(value)) return true;
      if (has(caps, "serverExpressions")) return true;
      toast.message(notAvailableFor(kind, featureLabel("serverExpressions")));
      return false;
    },
    [caps, kind],
  );
  /**
   * Stages `value` into source column `col` of the rows `keys` (one undo step), like an inline
   * edit in the grid; the sidebar's Details (one row, or every selected row in a bulk edit).
   */
  const editRows = useCallback(
    (keys: readonly string[], col: number, value: Value) => {
      const { viewRows, page, editable, columns } = live.current;
      if (!editable || !page) return;
      const column = columns[col];
      if (!column?.editable) return;
      // The grid's Set Value guards.
      if (value.t === "null" && !column.nullable) return;
      if (value.t === "default" && !column.hasDefault) return;
      if (value.t === "text" && value.v === "" && !acceptsEmpty(column)) {
        toast.message("EMPTY applies to text columns only");
        return;
      }
      if (!serverExprsOk(value)) return;
      const edits: CellEdit[] = [];
      let sqliteDefaults = 0;
      for (const key of keys) {
        const r = viewRows.findIndex((v) => v.key === key);
        const row = viewRows[r];
        if (!row || row.status === "deleted") continue;
        // SQLite has no `SET col = DEFAULT`; DEFAULT only works when inserting.
        if (value.t === "default" && !updateDefault && row.status !== "inserted") {
          sqliteDefaults++;
          continue;
        }
        edits.push({ rowKey: key, col, value, original: page.rows[r] });
      }
      if (sqliteDefaults > 0)
        toast.message(`${driverLabel(driver)} cannot set an existing value to DEFAULT`, {
          description: "DEFAULT works on new rows only.",
        });
      if (edits.length > 0) setStaging((s) => setCells(s, edits));
    },
    [setStaging, driver, updateDefault, serverExprsOk],
  );
  /**
   * Stages new values for fields of the row `key` by column name, as one undo step: what a lane's
   * inspector saves (a document editor's changed fields). Columns the grid cannot edit are left.
   */
  const stageFields = useCallback(
    (key: string, changes: Record<string, Value>) => {
      const { viewRows, page, editable, columns } = live.current;
      if (!editable || !page) return;
      const r = viewRows.findIndex((v) => v.key === key);
      const row = viewRows[r];
      if (!row || row.status === "deleted") return;
      const edits: CellEdit[] = [];
      for (const [name, value] of Object.entries(changes)) {
        const col = columns.findIndex((c) => c.name === name);
        if (col < 0 || !columns[col]!.editable || !serverExprsOk(value)) continue;
        edits.push({ rowKey: key, col, value, original: page.rows[r] });
      }
      if (edits.length > 0) setStaging((s) => setCells(s, edits));
    },
    [setStaging, serverExprsOk],
  );
  /** Rows selected in the grid (indexes into `viewRows`): several make the sidebar a bulk edit. */
  const [selectedIdx, setSelectedIdx] = useState<number[]>([]);
  const hiddenColumns = state.columnState.hidden;
  const visibleSearchColumns = useMemo(
    () => layoutColumns(columns, state.columnState).src,
    [columns, state.columnState],
  );
  const [columnsOpen, setColumnsOpen] = useState(false);
  const [jumpColumnOpen, setJumpColumnOpen] = useState(false);
  const [jumpColumn, setJumpColumn] = useState<{ id: string; request: number } | null>(null);
  const [revealCell, setRevealCell] = useState<CellPos | null>(null);
  const jumpColumnSequence = useRef(0);
  const [pendingJumpPage, setPendingJumpPage] = useState<{
    offset: number;
    localRow: number;
  } | null>(null);

  const openJump = useCallback(() => {
    closeFind(tab.id);
    update(tab.id, { filtersVisible: false });
    setJumpColumnOpen(true);
  }, [tab.id, update]);
  useAction("grid.columns", isActive ? () => setColumnsOpen((open) => !open) : null);
  useAction("grid.jump-column", isActive && metaColumns?.length ? openJump : null);

  useEffect(() => {
    if (!pendingJumpPage) return;
    // The page was turned (or sorted) away before the jump landed: it is over.
    if (state.offset !== pendingJumpPage.offset) {
      setPendingJumpPage(null);
      return;
    }
    if (rows.isFetching) return;
    setPendingJumpPage(null);
    if (rows.isError) return;
    if (pendingJumpPage.localRow >= viewRows.length) {
      toast.message(`Row ${pendingJumpPage.offset + pendingJumpPage.localRow + 1} does not exist`);
      if (viewRows.length > 0)
        setRevealCell({ r: viewRows.length - 1, c: visibleSearchColumns[0] ?? 0 });
      return;
    }
    setRevealCell({ r: pendingJumpPage.localRow, c: visibleSearchColumns[0] ?? 0 });
  }, [
    pendingJumpPage,
    state.offset,
    rows.isFetching,
    rows.isError,
    viewRows.length,
    visibleSearchColumns,
  ]);
  /**
   * The selected rows as one bulk edit, when there are several and `r` is one of them: the first
   * row's values, the columns that differ, and every changed column.
   */
  const bulkFor = useCallback(
    (r: number) => {
      if (selectedIdx.length < 2 || !selectedIdx.includes(r)) return null;
      const rows = selectedIdx.flatMap((i) => (viewRows[i] ? [viewRows[i]] : []));
      const first = rows[0];
      if (!first || rows.length < 2) return null;
      const mixed = new Set<number>();
      const changed = new Set<number>();
      for (let c = 0; c < columns.length; c++) {
        const v0 = first.cells[c] ?? NULL;
        if (rows.some((row) => !sameValue(row.cells[c] ?? NULL, v0))) mixed.add(c);
      }
      for (const row of rows) row.changed?.forEach((c) => changed.add(c));
      const open = rows.filter((row) => row.status !== "deleted");
      return {
        first,
        keys: open.map((row) => row.key),
        changed,
        deleted: open.length === 0,
        bulk: { count: rows.length, mixed, id: rows.map((row) => row.key).join("\u0000") },
      };
    },
    [selectedIdx, viewRows, columns],
  );
  /** Shows row `r` (focused on source column `sourceIndex`) in the right sidebar. */
  const inspectRow = useCallback(
    (r: number, row: ViewRow, sourceIndex: number) => {
      const column = columns[sourceIndex];
      if (!column) return;
      const key = row.status === "inserted" ? undefined : backendKeys.get(row.key);
      const many = bulkFor(r);
      if (many) {
        const canEdit = editable && !!page && !many.deleted;
        setInspector({
          column,
          value: many.first.cells[sourceIndex] ?? NULL,
          rowIndex: r,
          source: table.name,
          row: {
            columns,
            cells: many.first.cells,
            focused: sourceIndex,
            hidden: hiddenColumns,
            changed: many.changed,
            status: many.deleted ? "deleted" : undefined,
            bulk: many.bulk,
            ...(canEdit
              ? { edit: (col: number, value: Value) => editRows(many.keys, col, value) }
              : {}),
          },
          fetch: null,
        });
        return;
      }
      const canEdit = editable && !!page && row.status !== "deleted";
      setInspector({
        column,
        value: row.cells[sourceIndex] ?? NULL,
        rowIndex: r,
        source: table.name,
        row: {
          columns,
          cells: row.cells,
          focused: sourceIndex,
          hidden: hiddenColumns,
          changed: row.changed,
          status: row.status,
          ...(canEdit
            ? { edit: (col: number, value: Value) => editRows([row.key], col, value) }
            : {}),
        },
        fetch: key ? { connectionId, table, key, column: column.name } : null,
        ...(hasInspectorSlot
          ? {
              slot: {
                connectionId,
                table,
                columns: page?.columns ?? [],
                cells:
                  row.status === "deleted"
                    ? null
                    : Object.fromEntries(columns.map((c, i) => [c.name, row.cells[i] ?? NULL])),
                ...(canEdit
                  ? { stage: (changes: Record<string, Value>) => stageFields(row.key, changes) }
                  : {}),
              },
            }
          : {}),
      });
    },
    [
      columns,
      backendKeys,
      editable,
      page,
      setInspector,
      table,
      hiddenColumns,
      editRows,
      connectionId,
      bulkFor,
      hasInspectorSlot,
      stageFields,
    ],
  );
  /** The grid's focused cell (its row by key: staging and reloads replace the row objects). */
  const focusedRow = useRef<{ key: string; sourceIndex: number } | null>(null);
  /**
   * The column the sidebar is on for row `r`: the one it shows when it already shows that row (its
   * Details can move to another field than the grid's), else `fallback`.
   */
  const sidebarColumn = useCallback(
    (r: number, fallback: number) => {
      const shown = useInspectorStore.getState().cell;
      return shown?.row && shown.source === table.name && shown.rowIndex === r
        ? shown.row.focused
        : fallback;
    },
    [table.name],
  );
  const onFocusCell = (cell: FocusedCell | null) => {
    if (!cell) {
      focusedRow.current = null;
      return setInspector(null);
    }
    const prev = focusedRow.current;
    focusedRow.current = { key: cell.row.key, sourceIndex: cell.sourceIndex };
    // The grid reports its focus again whenever its rows change; that is no reason to move the
    // sidebar off the field it shows.
    const again = prev?.key === cell.row.key && prev.sourceIndex === cell.sourceIndex;
    inspectRow(
      cell.pos.r,
      cell.row,
      again ? sidebarColumn(cell.pos.r, cell.sourceIndex) : cell.sourceIndex,
    );
  };
  // Staged edits (in the grid or from the sidebar itself), undo and reloads replace the focused
  // row: the sidebar follows, so its Details show the staged values.
  useEffect(() => {
    const f = focusedRow.current;
    if (!f || !isActive) return;
    const r = viewRows.findIndex((v) => v.key === f.key);
    const row = viewRows[r];
    if (!row) return;
    const shown = useInspectorStore.getState().cell?.row;
    const many = bulkFor(r);
    if (
      !many &&
      !shown?.bulk &&
      shown?.cells === row.cells &&
      shown.columns === columns &&
      shown.hidden === hiddenColumns &&
      shown.status === row.status &&
      !!shown.edit === (editable && !!page && row.status !== "deleted")
    )
      return;
    inspectRow(r, row, sidebarColumn(r, f.sourceIndex));
  }, [
    viewRows,
    columns,
    hiddenColumns,
    isActive,
    editable,
    page,
    inspectRow,
    sidebarColumn,
    bulkFor,
  ]);
  /** A new row's cells: a document store's lack every field until one is typed in. */
  const newRowCells = (cols: BrowsePage["columns"]): Value[] =>
    nativeStore ? cols.map(() => MISSING) : defaultsFor(cols);
  const refuse = (feature: "insertRows" | "deleteRows") =>
    toast.message(notAvailableFor(kind, featureLabel(feature)));
  /** `GridAction` column indexes are SOURCE indexes: positions in `columns` / `page.columns`. */
  const onAction = (a: GridAction) => {
    if (!page) return;
    switch (a.type) {
      case "setNull":
      case "setEmpty":
      case "setDefault": {
        if (a.type === "setDefault" && !serverExprsOk({ t: "default" })) return;
        const edits: CellEdit[] = [];
        let sqliteDefaults = 0;
        let notText = 0;
        for (const { r, c } of a.cells) {
          const row = viewRows[r];
          const col = columns[c];
          if (!row || !col || !col.editable || row.status === "deleted") continue;
          if (a.type === "setNull" && !col.nullable) continue;
          if (a.type === "setDefault" && !col.hasDefault) continue;
          if (a.type === "setEmpty" && !acceptsEmpty(col)) {
            notText++;
            continue;
          }
          // SQLite has no `SET col = DEFAULT`; DEFAULT only works when inserting.
          if (a.type === "setDefault" && !updateDefault && row.status !== "inserted") {
            sqliteDefaults++;
            continue;
          }
          edits.push({
            rowKey: row.key,
            col: c,
            value:
              a.type === "setNull"
                ? { t: "null" }
                : a.type === "setEmpty"
                  ? { t: "text", v: "" }
                  : { t: "default" },
            original: originalOf(r),
          });
        }
        if (sqliteDefaults > 0)
          toast.message(`${driverLabel(driver)} cannot set an existing value to DEFAULT`, {
            description: "DEFAULT works on new rows only.",
          });
        if (notText > 0 && edits.length === 0) toast.message("EMPTY applies to text columns only");
        if (edits.length > 0) setStaging((s) => setCells(s, edits));
        return;
      }
      case "setNow": {
        // The server's NOW(): staged as the expression, sent unquoted (never a client-side time).
        if (!serverExprsOk({ t: "default" })) return;
        const edits: CellEdit[] = [];
        for (const { r, c } of a.cells) {
          const row = viewRows[r];
          const col = columns[c];
          const value = col ? nowValue(col.kind) : null;
          if (!row || !col || !value || !col.editable || row.status === "deleted") continue;
          edits.push({ rowKey: row.key, col: c, value, original: originalOf(r) });
        }
        if (edits.length > 0) setStaging((s) => setCells(s, edits));
        return;
      }
      case "setFile": {
        const targets = a.cells.flatMap(({ r, c }) => {
          const row = viewRows[r];
          const col = columns[c];
          return row && col?.editable && col.kind === "bytes" && row.status !== "deleted"
            ? [{ rowKey: row.key, col: c, original: originalOf(r) }]
            : [];
        });
        if (targets.length === 0) return;
        void (async () => {
          try {
            const path = await pickBinaryFile();
            if (!path) return;
            const value = await ipc.files.readBinary(path);
            setStaging((s) =>
              setCells(
                s,
                targets.map((t) => ({ ...t, value })),
              ),
            );
          } catch (e) {
            toast.error("Could not add the file", { description: (e as Error).message });
          }
        })();
        return;
      }
      case "setValues": {
        const edits: CellEdit[] = [];
        for (const { r, c, value } of a.edits) {
          const row = viewRows[r];
          const col = columns[c];
          if (!row || !col || !col.editable || row.status === "deleted") continue;
          if (!serverExprsOk(value)) return;
          edits.push({ rowKey: row.key, col: c, value, original: originalOf(r) });
        }
        if (edits.length > 0) setStaging((s) => setCells(s, edits));
        return;
      }
      case "revertRows":
        setStaging((s) =>
          a.rows.reduce((acc, r) => (viewRows[r] ? revertRow(acc, viewRows[r]!.key) : acc), s),
        );
        return;
      case "deleteRows":
        if (!canDelete) return void refuse("deleteRows");
        setStaging((s) =>
          deleteRows(
            s,
            a.rows.flatMap((r) =>
              viewRows[r] ? [{ rowKey: viewRows[r]!.key, original: originalOf(r) }] : [],
            ),
          ),
        );
        return;
      case "duplicateRows": {
        if (!canInsert) return void refuse("insertRows");
        // One undo step for the whole selection; auto-increment columns get a fresh value.
        const copies = a.rows.flatMap((r) => {
          const row = viewRows[r];
          if (!row) return [];
          const values = row.cells.map((v, i) =>
            page.columns[i]?.isAutoIncrement ? { t: "default" as const } : v,
          );
          return [{ rowKey: `new:${crypto.randomUUID()}`, values }];
        });
        setStaging((s) => insertRows(s, copies));
        return;
      }
      case "newRow":
        if (!canInsert) return void refuse("insertRows");
        setStaging((s) => insertRow(s, `new:${crypto.randomUUID()}`, newRowCells(page.columns)));
        return;
      case "insertRows": {
        if (!canInsert) return void refuse("insertRows");
        // Pasted rows: each column's default, overwritten by the pasted values.
        const defaults = newRowCells(page.columns);
        const pasted = a.rows.map((cells) => {
          const values = [...defaults];
          for (const { c, value } of cells) if (c < values.length) values[c] = value;
          return { rowKey: `new:${crypto.randomUUID()}`, values };
        });
        // The whole paste is one undo step.
        setStaging((s) => insertRows(s, pasted));
        return;
      }
      case "undo":
        setStaging((s) => undo(s));
        return;
    }
  };

  // ---- commit / discard ----------------------------------------------------
  // ⌘S / ⇧⌘P / ⇧⌘⌫ commit, preview and discard every pending change of the workspace, this
  // tab's rows with the other tabs' (`features/commit/workspace.ts`); the host answers them. The
  // workspace commit builds this tab's request from what its rows were staged against, which
  // is recorded whenever its page changes (it may be another tab that is shown at commit time).
  useEffect(() => {
    if (!page || columnSignature === null) return;
    setRowContext(
      tab.id,
      {
        table,
        columns: page.columns,
        signature: columnSignature,
        identity: page.identity,
        keys: backendKeys,
      },
      new Set(staging.changes.keys()),
    );
  }, [tab.id, table, page, columnSignature, backendKeys, staging]);
  // A commit of this tab's rows clears the selection of the edited rows (TablePlus #2979).
  const committedGeneration = useCommitGeneration(tab.id);

  useAction("view.refresh", isActive ? refresh : null);
  // ⌘F (View ▸ Filters): opens the bar, or keeps it open, on the last applied filter's value
  // (TablePlus b190); Esc in the bar closes it.
  const [filterFocus, setFilterFocus] = useState(0);
  const lastApplied = useMemo(
    () => (meta.data ? lastAppliedRowId(state.filters, meta.data.columns) : null),
    [meta.data, state.filters],
  );
  useAction(
    "grid.filter",
    isActive
      ? () => {
          update(tab.id, { filtersVisible: true });
          setFilterFocus((n) => n + 1);
        }
      : null,
  );
  useAction("grid.redo", isActive && canRedo(staging) ? () => setStaging((s) => redo(s)) : null);
  useAction("view.structure", isActive ? () => setView(tab.id, "structure") : null);
  /** Rows selected in the grid (the bottom bar's "N of M rows selected"). */
  const [selectedRows, setSelectedRows] = useState(0);
  // ⌘J (the foreign key of the focused cell) is the grid's own: with several keys it asks which.
  /** ⌘← / ⌘→ in the grid: the previous / next page (like the bottom bar's ‹ ›). */
  const turnPage = (dir: -1 | 1) => {
    if (byCursor) return turnCursorPage(dir);
    const { offset, limit } = state;
    const total = count.data?.count ?? null;
    const hasNext = total !== null ? offset + limit < total : (page?.rows.length ?? 0) === limit;
    if (dir < 0 ? offset === 0 : !hasNext) return;
    guarded(() => update(tab.id, { offset: Math.max(0, offset + dir * limit) }));
  };
  /**
   * Previous / Next of a table read by cursor: the next page starts at the cursor the page shown
   * ended with (an empty page may still have one: the server found nothing in that stretch);
   * the previous one is the cursor before it.
   */
  const turnCursorPage = (dir: -1 | 1) => {
    if (dir < 0 && cursorStack.length === 0) return;
    const next = page?.nextCursor ?? null;
    if (dir > 0 && (!page || next === null)) return;
    const stack =
      dir < 0
        ? cursorStack.slice(0, -1)
        : [...cursorStack, { cursor: next!, before: (cursorAt?.before ?? 0) + page!.rows.length }];
    guarded(() =>
      update(tab.id, { cursorPages: stack.length > 0 ? { scope: cursorScope, stack } : null }),
    );
  };
  const cursorPaging = byCursor
    ? {
        page: cursorStack.length + 1,
        hasNext: (page?.nextCursor ?? null) !== null,
        onTurn: turnCursorPage,
      }
    : null;
  useAction("grid.prev-page", isActive ? () => turnPage(-1) : null);
  useAction("grid.next-page", isActive ? () => turnPage(1) : null);
  /** Quick Look's foreign-key viewer: the referenced row(s), by an `=` filter. */
  const loadReferenced = async (column: GridColumn, value: Value): Promise<ReferencedRows> => {
    const fk = column.fk;
    const filter = referencedFilter(column, value);
    if (!fk || !filter) return { table: fk?.table ?? "", columns: [], rows: [] };
    const target = { schema: fk.schema ?? table.schema, name: fk.table };
    const found = await ipc.browse.rows(connectionId, {
      table: target,
      columns: null,
      filter,
      sort: [],
      limit: 5,
      offset: 0,
    });
    return {
      table: qualifiedName(target),
      columns: referencedColumns(found.columns),
      rows: found.rows,
    };
  };
  /** Quick Look on a blob cut to its preview: the whole stored value. */
  const loadFullValue = async (r: number, c: number, signal?: AbortSignal): Promise<Value> => {
    const row = viewRows[r];
    const key = row && row.status !== "inserted" ? backendKeys.get(row.key) : undefined;
    const column = columns[c];
    if (!key || !column) throw new Error("This value is not stored yet");
    return ipc.browse.cell(connectionId, table, key, column.name, { signal });
  };

  /**
   * FK cell menu ▸ Generate JOIN: `SELECT * FROM this JOIN referenced ON …` in a new SQL tab, over
   * the key the grid picked (`chosen`; the column's own single-column key, `column.fk`, otherwise).
   */
  const generateJoin = (column: GridColumn, chosen?: FkRef) => {
    const fk = chosen ?? column.fk ?? fksOf(column)[0];
    if (!fk || !dialect) return;
    const pairs = fkPairs(fk, column.name);
    const sql = joinSql(dialect, {
      table,
      column: pairs[0]?.local ?? column.name,
      references: {
        schema: fk.schema ?? table.schema,
        name: fk.table,
        column: pairs[0]?.ref ?? fk.column,
      },
      pairs:
        pairs.length > 1 ? pairs.map((p) => ({ column: p.local, reference: p.ref })) : undefined,
    });
    openSqlInNewQueryTab(connectionId, sql, dialect, `${table.name} JOIN ${fk.table}`);
  };

  /**
   * An FK arrow, ⌘J, the cell menu's Open or Quick Look's Open: the referenced table in a tab of
   * its own, filtered to the key (`=` on each of its columns, AND-ed: a composite key reads its
   * other columns from the row, `rowCells` in SOURCE order, else the grid's focused row). Without
   * a `chosen` key it is the column's own `fk` (what Quick Look shows), never a composite one that
   * merely sorts first. A blob key is typed as hex.
   */
  const openFk = (
    column: GridColumn,
    value: Value,
    chosen?: FkRef,
    rowCells?: readonly Value[],
  ) => {
    const fk = chosen ?? column.fk ?? fksOf(column)[0];
    if (!fk) return;
    const { viewRows, columns } = live.current;
    const focusedKey = focusedRow.current?.key;
    const cells = rowCells ?? viewRows.find((v) => v.key === focusedKey)?.cells;
    const filters: FilterRowSpec[] = [];
    for (const { local, ref } of fkPairs(fk, column.name)) {
      const part =
        local === column.name ? value : cells?.[columns.findIndex((c) => c.name === local)];
      // A NULL part matches nothing: the other parts still find the rows it would sit among.
      if (!part || part.t === "null" || part.t === "default") continue;
      const text = fkFilterText(part);
      if (text === null) {
        toast.message("Only a preview of this value is loaded", {
          description: "Open it in Quick Look to load it in full.",
        });
        return;
      }
      filters.push(newFilterRow(ref, "eq", text));
    }
    if (filters.length === 0) return;
    const target = { schema: fk.schema ?? table.schema, name: fk.table };
    const id = openTable(connectionId, target, "table");
    useTableTabsStore.getState().ensure(id);
    useTableTabsStore.getState().update(id, {
      filters,
      conjunction: "and",
      filtersVisible: true,
      offset: 0,
    });
  };

  /** Cell menu ▸ Quick Filter: the condition replaces the tab's filters and applies at once. */
  const onQuickFilter = ({ column, op, values }: QuickFilter) => {
    const texts = values.flatMap((v) => valueText(v) ?? []);
    // A blank = / ≠ value reads as "not filled in yet"; a quoted one-item list keeps it.
    const blank = (op === "eq" || op === "ne") && (texts[0] ?? "").trim() === "";
    const filterOp = blank ? (op === "eq" ? "in" : "notIn") : op;
    const value = filterOp === "in" || filterOp === "notIn" ? joinList(texts) : (texts[0] ?? "");
    const filters = [newFilterRow(column.name, filterOp, value)];
    guarded(() => update(tab.id, { filters, conjunction: "and", filtersVisible: true, offset: 0 }));
  };
  /** Header menu ▸ Filter with Column: a new condition on that column, its value field focused. */
  const onFilterColumn = (column: GridColumn) => {
    setDraft((d) => ({ ...d, rows: [...d.rows, newFilterRow(column.name)] }));
    update(tab.id, { filtersVisible: true });
  };

  /**
   * Replaces the (estimated) row count with an exact one (`count.data`, then the tab's slice): it
   * goes under the key the shown count was fetched with, estimate setting included.
   */
  // The exact count the user asked for can scan the whole table: it is stoppable like the loads
  // (and cancelled with the tab).
  const exactCount = useRef<AbortController | null>(null);
  useEffect(() => () => exactCount.current?.abort(), []);
  const countExactly = () => {
    const ctl = new AbortController();
    const linked = loadStop.link(ctl.signal);
    exactCount.current = ctl;
    setExactCounting(true);
    ipc.browse
      .count(connectionId, table, filterGroup, true, null, { signal: linked.signal })
      .then((c) =>
        qc.setQueryData(
          rowKeys.count(connectionId, table, filterGroup, state.refreshToken, estimate),
          c,
        ),
      )
      .catch((e: unknown) => {
        if (!isCancelled(e))
          toast.error("Could not count the rows", { description: errorWithHint(e) });
      })
      .finally(() => {
        linked.release();
        if (exactCount.current === ctl) {
          exactCount.current = null;
          setExactCounting(false);
        }
      });
  };
  /** `[+ Row]`: the grid's own "new row" (it focuses the row once it shows up). */
  const addRow = () => {
    focusGrid();
    if (actions.has("grid.new-row")) void actions.run("grid.new-row");
    else onAction({ type: "newRow" });
  };
  const toggleFilters = () => {
    if (!state.filtersVisible) setFilterFocus((n) => n + 1);
    update(tab.id, (s) => ({ filtersVisible: !s.filtersVisible }));
  };
  const onApplyColumns = (visible: string[]) =>
    update(tab.id, (s) => {
      const all = meta.data?.columns ?? [];
      if (visible.length === 0) return {};
      const visibleSet = new Set(visible);
      const hidden = all
        .filter((column) => !visibleSet.has(column.name))
        .map((column) => column.name);
      return { columnState: { ...s.columnState, hidden } };
    });

  const onSortChange = (sort: SortSpec[]) => guarded(() => update(tab.id, { sort, offset: 0 }));
  const onColumnStateChange = (columnState: ColumnState) => update(tab.id, { columnState });
  const selectJumpColumn = (columnId: string) => {
    const column = meta.data?.columns.find((c) => c.name === columnId);
    update(tab.id, (s) => ({
      columnState: {
        ...s.columnState,
        hidden: s.columnState.hidden.filter((id) => id !== columnId && id !== column?.name),
      },
    }));
    setJumpColumn({ id: columnId, request: ++jumpColumnSequence.current });
    setJumpColumnOpen(false);
  };
  const jumpToRow = (rowNumber: number, scope: "page" | "table") => {
    const firstColumn = visibleSearchColumns[0] ?? 0;
    if (scope === "page" || byCursor) {
      setRevealCell({ r: rowNumber - 1, c: firstColumn });
      return;
    }
    const { limit, offset } = state;
    const target = Math.floor((rowNumber - 1) / limit) * limit;
    const localRow = rowNumber - 1 - target;
    if (target === offset) {
      setRevealCell({ r: localRow, c: firstColumn });
      return;
    }
    guarded(() => {
      setPendingJumpPage({ offset: target, localRow });
      update(tab.id, { offset: target });
    });
  };

  // The view switch stays reachable while the metadata loads or failed to.
  if (meta.isPending || meta.isError) {
    return (
      <div className="flex h-full min-h-0 flex-col">
        <div className="min-h-0 flex-1">
          {meta.isPending ? (
            <QuietLoading header />
          ) : (
            <EmptyState
              title={t("Could not load the table")}
              description={errorWithHint(meta.error)}
            />
          )}
        </div>
        <BottomBarFrame aria-label={t("Table data")}>
          <ViewSwitch tabId={tab.id} view="table" />
        </BottomBarFrame>
      </div>
    );
  }
  const noKey = page?.identity === "none";
  /** Conditions the applied filter actually holds (blank and unchecked rows do nothing). */
  const appliedFilters = filterGroup?.items.length ?? 0;
  /** The filter bar's Clear, also offered where a filter left nothing to show. */
  const clearFilters = () => {
    setDraft({ rows: [], conjunction: "and" });
    guarded(() => update(tab.id, { filters: [], offset: 0 }));
  };
  const clearFiltersButton = filtered ? (
    <Button variant="outline" size="sm" onClick={clearFilters}>
      {t("Clear Filters")}
    </Button>
  ) : null;

  return (
    <div ref={rootRef} className="flex h-full min-h-0 flex-col">
      {state.filtersVisible && filterable && (
        <FilterBar
          columns={meta.data.columns}
          rows={draft.rows.length > 0 ? draft.rows : [starterRow]}
          conjunction={draft.conjunction}
          dirty={draftDirty}
          dialect={dialect}
          session={filterSession}
          sql={page?.sql ?? null}
          onChange={(r, c) => setDraft({ rows: r, conjunction: c })}
          onApply={applyFilters}
          onApplyRow={applyFilterRow}
          appliedRows={state.filters}
          table={table.name}
          onClear={clearFilters}
          onClose={() => {
            update(tab.id, { filtersVisible: false });
            focusGrid();
          }}
          onExport={() => void openExportForActiveTab()}
          focusRequest={filterFocus}
          focusRowId={lastApplied}
          onFocusData={focusGrid}
        />
      )}
      <JumpBar
        open={jumpColumnOpen}
        onOpenChange={setJumpColumnOpen}
        columns={columns}
        hidden={hiddenColumns}
        rowCount={viewRows.length}
        getRow={getRow}
        visibleColumns={visibleSearchColumns}
        rowOffset={byCursor ? 0 : state.offset}
        totalRows={count.data?.count ?? null}
        canJumpWholeTable={!byCursor && countable}
        onSelectColumn={selectJumpColumn}
        onJumpCell={setRevealCell}
        onJumpRow={jumpToRow}
        onClose={focusGrid}
      />
      {find.open && (
        <FindBar
          tabId={tab.id}
          targetLabel="table"
          rowCount={viewRows.length}
          getRow={getRow}
          columns={columns}
          visibleColumns={visibleSearchColumns}
          readOnlyReason={readOnlyReason ?? null}
          onReveal={setRevealCell}
          onReplace={stageFindReplacements}
          onClose={focusGrid}
        />
      )}
      {noKey && editable && (
        <div className="border-warning/40 bg-warning/10 text-warning min-h-6 shrink-0 border-b px-3 py-1 text-xs">
          {t(
            "This table has no primary key: edits match every column of the original row and affect at most one row.",
          )}
        </div>
      )}
      <div className="relative min-h-0 flex-1">
        {stoppable && (
          <Button
            variant="outline"
            size="xs"
            className="bg-surface absolute top-8 right-3 z-10 shadow-sm"
            aria-label={t("Stop loading")}
            onClick={loadStop.stop}
          >
            <Square className="fill-current" aria-hidden />
            {t("Stop")}
          </Button>
        )}
        {rows.isError ? (
          <EmptyState
            title={t(loadCancelled ? "Load cancelled" : "Could not load the rows")}
            description={loadCancelled ? t("The load was stopped.") : errorWithHint(rows.error)}
          >
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                void rows.refetch();
                if (count.isError) void count.refetch();
              }}
            >
              {t("Try Again")}
            </Button>
            {clearFiltersButton}
          </EmptyState>
        ) : (
          <DataGrid
            columns={columns}
            rowCount={viewRows.length}
            getRow={getRow}
            loading={rows.isPending}
            refreshing={refreshing}
            emptyAction={clearFiltersButton}
            emptyText={
              state.filters.length > 0
                ? "No rows match the filter"
                : cursorStack.length > 0 || (page?.nextCursor ?? null) !== null
                  ? "No rows on this page"
                  : "No rows"
            }
            sort={caps.data.sort ? state.sort : []}
            onSortChange={caps.data.sort ? onSortChange : undefined}
            columnState={state.columnState}
            onColumnStateChange={onColumnStateChange}
            onFocusCell={onFocusCell}
            onSelectionChange={setSelectedRows}
            onOpenFk={openFk}
            onFocusFilters={state.filtersVisible ? focusFilters : undefined}
            copyContext={
              dialect
                ? {
                    dialect,
                    schema: meta.data.table.schema,
                    table: meta.data.table.name,
                    mysqlLongLat: mysqlLongLat(dialect, connection?.info.serverVersion ?? ""),
                  }
                : undefined
            }
            editable={editable && !!page}
            readOnlyNotice={readOnlyReason}
            active={isActive}
            onEditCommit={onEditCommit}
            onAction={onAction}
            onQuickFilter={filterable ? onQuickFilter : undefined}
            onFilterColumn={filterable ? onFilterColumn : undefined}
            onSelectedRowsChange={setSelectedIdx}
            rowNumbers={rowNumbers}
            onRefresh={refresh}
            onGenerateJoin={dialect ? generateJoin : undefined}
            onImport={canInsert ? (kind) => openImport({ connectionId, kind, table }) : undefined}
            onExportPage={() => openExportCurrentPage(connectionId, table, tab.id)}
            quickLookKey
            onLoadReferenced={loadReferenced}
            onOpenQuickLookWindow={(row, column, value, rowIndex, columnIndex) =>
              openQuickLookWindow({
                tabId: tab.id,
                connectionId,
                table,
                rowKey: row.key,
                backendKey: row.status === "inserted" ? null : (backendKeys.get(row.key) ?? null),
                columnIndex,
                rowNumber: rowIndex + 1,
                columns,
                column,
                value,
                rowCells: row.cells,
                original: page?.rows[rowIndex] ?? null,
                editable: editable && column.editable && row.status !== "deleted",
              })
            }
            onLoadFullValue={loadFullValue}
            scrollResetKey={pageKey}
            viewport={state.viewport}
            deselectKey={committedGeneration}
            jumpColumn={jumpColumn}
            revealCell={revealCell}
          />
        )}
      </div>
      <TableBottomBar
        leading={<ViewSwitch tabId={tab.id} view="table" />}
        canAddRow={canInsert && !!page}
        onAddRow={addRow}
        // Not while the table's metadata is still on its way: `editable` is false until it is in,
        // which would flash "Read-only" on every table as it opens.
        readOnlyReason={page && meta.data ? readOnlyReason : undefined}
        offset={byCursor ? (cursorAt?.before ?? 0) : state.offset}
        limit={state.limit}
        pageRows={page?.rows.length ?? 0}
        selectedRows={rows.isError ? 0 : selectedRows}
        shownRows={viewRows.length}
        count={count.data ?? null}
        countPending={countAuto && count.isPending}
        durationMs={page?.durationMs ?? null}
        sql={page?.sql ?? null}
        loading={rows.isFetching}
        onPageChange={(next) => guarded(() => update(tab.id, next))}
        onCountExact={countExactly}
        filtersVisible={state.filtersVisible}
        activeFilters={appliedFilters}
        onToggleFilters={toggleFilters}
        columns={meta.data.columns}
        hidden={hiddenColumns}
        columnsOpen={columnsOpen}
        onColumnsOpenChange={setColumnsOpen}
        onApplyColumns={onApplyColumns}
        onJumpToColumn={openJump}
        onSearchReplace={() => openFind(tab.id, { replace: true })}
        onExport={() => void openExportForActiveTab()}
        defaultOrder={defaultOrder}
        onDefaultOrderChange={memoryKey ? setDefaultOrder : undefined}
        hasPrimaryKey={meta.data.primaryKey.length > 0}
        cursor={cursorPaging}
        countable={countable}
        filterable={filterable}
      />
      <NativePromptGate
        requestId={guard ? `reload:${tab.id}:${pending}` : null}
        spec={
          guard
            ? {
                title: `${pending} pending change${pending === 1 ? "" : "s"}`,
                message:
                  "Reloading the rows will drop your unsaved edits. Commit them first, or discard them.",
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: t("Keep Editing"), variant: "outline" },
                  { id: "discard", label: "Discard and Continue", variant: "outline" },
                  { id: "commit", label: "Commit…" },
                ],
              }
            : null
        }
        onResult={(result) => {
          if (result?.buttonId === "discard") {
            const run = guard?.run;
            setGuard(null);
            setStaging(() => discardAll());
            run?.();
          } else if (result?.buttonId === "commit") {
            const run = guard?.run ?? null;
            setGuard(null);
            openWorkspaceSheet(connectionId, run);
          } else setGuard(null);
        }}
      >
        <AlertDialog open={guard !== null} onOpenChange={(open) => !open && setGuard(null)}>
          <AlertDialogContent className="data-[size=default]:sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">
                {pending} pending change{pending === 1 ? "" : "s"}
              </AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                Reloading the rows will drop your unsaved edits. Commit them first, or discard them.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">{t("Keep Editing")}</AlertDialogCancel>
              <AlertDialogAction
                size="sm"
                variant="outline"
                onClick={() => {
                  const run = guard?.run;
                  setGuard(null);
                  setStaging(() => discardAll());
                  run?.();
                }}
              >
                Discard and Continue
              </AlertDialogAction>
              <AlertDialogAction
                size="sm"
                onClick={() => {
                  // The Preview SQL sheet of the workspace commit; the interrupted change runs
                  // once it went through (and is dropped when the sheet is dismissed).
                  const run = guard?.run ?? null;
                  setGuard(null);
                  openWorkspaceSheet(connectionId, run);
                }}
              >
                Commit…
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </div>
  );
}
