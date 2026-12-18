import { QuietLoading } from "@/components/QuietLoading";
import { Square } from "lucide-react";
import { hashKey, useQueryClient } from "@tanstack/react-query";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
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
import {
  openQuickLookWindow,
  trackQuickLookRows,
} from "@/features/datagrid/quicklook/QuickLookWindowHost";
import { quickLookContexts } from "@/features/datagrid/quicklook/windowContext";
import { mysqlLongLat } from "@/features/datagrid/clipboard";
import { nowValue } from "@/features/datagrid/setValue";
import { hasCellDraft, keepCellEditorFocused } from "@/features/datagrid/useDraftWork";
import {
  acceptsEmpty,
  buildGridColumns,
  canEditViewCell,
  canEditViewRow,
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
import {
  driverLabel,
  notAvailableFor,
  rowsCanLackFields,
  sessionKind,
  usesNamedDocumentKeys,
  usesSqliteCellReads,
} from "@/features/drivers/catalog";
import { useDriverUi } from "@/features/drivers/registry";
import { openSqlInNewQueryTab } from "@/features/editor/openSql";
import { useUiText } from "@/lib/i18n/messages";
import { FindBar } from "@/features/editor/search/FindBar";
import type { ReplaceEdit } from "@/features/editor/search/model";
import { closeFind, openFind, useFind } from "@/features/editor/search/store";
import { openExportForActiveTab } from "@/features/export/store";
import { useExportAvailable } from "@/features/export/availability";
import { openImport, useAvailableImportKinds } from "@/features/import/store";
import { rowShape, setRowContext } from "@/features/commit/rowContext";
import {
  blockWhileCommitting,
  openWorkspaceSheet,
  RESTORE_BUSY_REASON,
  useCommitGeneration,
  useWorkspaceBusyReason,
} from "@/features/commit/store";
import { actions, useAction } from "@/features/palette/actions";
import { reloadWorkspaceTables } from "@/features/palette/defaultActions";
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
  stagedColumnValue,
  stagingUsesColumnPositions,
  undo,
} from "@/features/staging/model";
import type { CellEdit } from "@/features/staging/types";
import {
  rowKeyFor,
  rowKeyHasTruncatedBytes,
  valueHasTruncatedBytes,
} from "@/features/staging/toPayload";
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
import { capsOf, featureLabel, has, isCoreSession, sessionDialect } from "@/lib/caps";
import { errorWithHint } from "@/lib/errorText";
import { valueText } from "@/lib/values";
import { useConnectionsStore } from "@/stores/connections";
import { currentInspectedCell, useInspectorStore, type CellFetch } from "@/stores/inspector";
import { getPrefs, usePrefs } from "@/stores/prefs";
import {
  sameTable,
  stageInspectorDrafts,
  stageTabDrafts,
  subscribeWindowWork,
  useTabsStore,
  type Tab,
} from "@/stores/tabs";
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
import { filterMemoryKey, initialFilterState, rememberFilterState } from "./filterMemory";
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
  openReferencedTable,
  pickBinaryFile,
  qualifiedName,
  referencedColumns,
  referencedFilter,
} from "./gridActions";
import {
  recallColumnLayout,
  rememberColumnLayout,
  sortForColumns,
  tableContentSort,
  useDefaultOrder,
} from "./tableViewMemory";
import {
  hasNextOffsetPage,
  rowKeys,
  useLoadStop,
  useRowCount,
  useTableMeta,
  useTableRows,
} from "./useTableRows";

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

/** Keep the type tag and exact payload, including for records nested in a wire value. */
function rowIdentityValue(value: Value): unknown[] {
  switch (value.t) {
    case "null":
    case "default":
      return [value.t];
    case "array":
      return [value.t, value.v.map(rowIdentityValue)];
    case "bytes":
      return [value.t, value.v.base64, value.v.len, value.v.truncated];
    case "other":
      return [value.t, value.v.ty, value.v.text];
    default:
      return [value.t, value.v];
  }
}

function rowKeyString(key: RowKey): string {
  if (key.kind === "rowid") return `rid:${key.value}`;
  const values = Object.keys(key.value)
    .sort()
    .map((column) => [column, rowIdentityValue(key.value[column]!)]);
  return `${key.kind === "pk" ? "pk" : "all"}:${JSON.stringify(values)}`;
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
    const identity = rowKeyFor(page, i);
    if (rowKeyHasTruncatedBytes(identity)) return true;
    const key = rowKeyString(identity);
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
  const setView = useTabsStore((s) => s.setView);
  const pin = useTabsStore((s) => s.pin);
  const ensure = useTableTabsStore((s) => s.ensure);
  const updateSlice = useTableTabsStore((s) => s.update);
  // Filters are remembered per table (profile + database + table), restored per the filter bar's
  // "Default filter state" setting.
  const profileId = connection?.info.profileId ?? null;
  const database = connection?.info.currentDatabase ?? null;
  const memoryKey = useMemo(
    () => (profileId ? filterMemoryKey(profileId, database, table) : null),
    [profileId, database, table],
  );
  // Persist each view change when it is made, independently of which tab mounts.
  const update = useCallback<typeof updateSlice>(
    (id, patch) => {
      const before = useTableTabsStore.getState().slices[id];
      updateSlice(id, patch);
      const after = useTableTabsStore.getState().slices[id];
      if (!memoryKey || !before || !after || before === after) return;
      if (before.columnState !== after.columnState)
        rememberColumnLayout(memoryKey, after.columnState);
      if (
        before.filters !== after.filters ||
        before.conjunction !== after.conjunction ||
        before.filtersVisible !== after.filtersVisible ||
        before.filterDraft !== after.filterDraft
      )
        rememberFilterState(memoryKey, after);
    },
    [memoryKey, updateSlice],
  );
  useEffect(() => {
    // grid3: the table's remembered column layout (positions, widths, hidden) too.
    const columnState = recallColumnLayout(memoryKey);
    ensure(tab.id, {
      ...initialFilterState(memoryKey, getPrefs().filterDefaultState, isFilterOp),
      ...(columnState ? { columnState } : {}),
    });
  }, [tab.id, ensure, memoryKey]);
  const initialized = useTableTabsStore((s) => s.slices[tab.id] !== undefined);
  const state = useTableTab(tab.id);
  // grid3: the table's "Default content order" (⚙ in the bottom bar), used while nothing is sorted.
  const [defaultOrder, setDefaultOrder] = useDefaultOrder(memoryKey);
  const staging = state.staging;
  const pending = pendingCount(staging);
  const find = useFind(tab.id);
  const setInspector = useInspectorStore((s) => s.set);
  const rootRef = useRef<HTMLDivElement>(null);
  const focusGrid = useCallback(() => {
    rootRef.current
      ?.querySelector<HTMLElement>('[data-scope="grid"]')
      ?.focus({ preventScroll: true });
  }, []);
  const clearFiltersOpener = useRef<HTMLButtonElement>(null);
  useLayoutEffect(() => {
    const opener = clearFiltersOpener.current;
    clearFiltersOpener.current = null;
    if (!opener || opener.isConnected || !isActive) return;
    const doc = opener.ownerDocument;
    if (doc.activeElement === doc.body) focusGrid();
  }, [state.filters, isActive, focusGrid]);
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

  const draft = useMemo(
    () => state.filterDraft ?? { rows: state.filters, conjunction: state.conjunction },
    [state.filterDraft, state.filters, state.conjunction],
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
  // SQL columns may have changed since the user set the sort. Document fields can be dynamic.
  const userSort = useMemo(
    () => sortForColumns(state.sort, caps.dialect === null ? undefined : metaColumns),
    [state.sort, caps.dialect, metaColumns],
  );
  const sort = useMemo(
    () => tableContentSort(userSort, defaultOrder, meta.data?.primaryKey ?? [], caps.data.sort),
    [caps.data.sort, userSort, defaultOrder, meta.data?.primaryKey],
  );
  // An opaque cursor belongs to this connection and table request.
  const cursorScope = useMemo(
    () =>
      JSON.stringify([
        connectionId,
        database,
        table.schema,
        table.name,
        filterGroup,
        sort,
        state.limit,
      ]),
    [connectionId, database, table.schema, table.name, filterGroup, sort, state.limit],
  );
  const cursorPages = state.cursorPages;
  const cursorStack =
    byCursor && cursorPages?.scope === cursorScope ? cursorPages.stack : NO_CURSOR_PAGES;
  useLayoutEffect(() => {
    if (!byCursor || !meta.data || !cursorPages || cursorPages.scope === cursorScope) return;
    // Reconnects, metadata and a shared default order can change the cursor scope.
    if (useTableTabsStore.getState().slices[tab.id]?.cursorPages === cursorPages)
      update(tab.id, { cursorPages: null });
  }, [byCursor, cursorPages, cursorScope, meta.data, tab.id, update]);
  const cursorAt = cursorStack.at(-1) ?? null;
  const pageOffset = byCursor ? (cursorAt?.before ?? 0) : state.offset;
  // Cached metadata can arrive before a new tab restores its remembered filters.
  const request = useMemo(
    () =>
      initialized && meta.data
        ? {
            columns: null,
            filter: filterGroup,
            sort,
            limit: state.limit,
            offset: byCursor ? 0 : state.offset,
            ...(byCursor ? { cursor: cursorAt?.cursor ?? null } : {}),
          }
        : null,
    [initialized, meta.data, filterGroup, sort, state.limit, state.offset, byCursor, cursorAt],
  );
  // grid3: a new page (or another sort / filter) starts at the grid's top.
  const pageKey = useMemo(
    () => ({
      offset: state.offset,
      limit: state.limit,
      cursor: cursorAt,
      sort,
      filter: filterGroup,
    }),
    [state.offset, state.limit, cursorAt, sort, filterGroup],
  );
  const loadStop = useLoadStop();
  // The refresh counter is local to a tab. A reopened tab must read fresh data even when its
  // counter matches a different tab's cached page from before a write.
  const readToken = useMemo(
    () => [tab.id, state.refreshToken] as const,
    [tab.id, state.refreshToken],
  );
  const rawDraft = useSyncExternalStore(subscribeWindowWork, () => hasCellDraft(tab.id));
  const holdPage = pending > 0 || (hasInspectorSlot && rawDraft);
  const rows = useTableRows(connectionId, table, request, readToken, holdPage, loadStop);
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
    readToken,
    request !== null && countAuto,
    estimate,
    loadStop,
  );
  // Counts carried over from a different request cannot guide paging or describe this result.
  const currentCount = request === null || count.isPlaceholderData ? null : (count.data ?? null);
  // A load that takes a while (a big table, a slow server) can be stopped; the page and the count
  // are stopped together. A stopped page shows "Load cancelled", not an error.
  const exactCountKey = rowKeys.count(connectionId, table, filterGroup, readToken, estimate);
  const exactCountScope = hashKey([database, exactCountKey]);
  const exactCount = useRef<{ scope: string; controller: AbortController } | null>(null);
  const [countingScope, setCountingScope] = useState<string | null>(null);
  const exactCounting = countingScope === exactCountScope;
  useEffect(
    () => () => {
      const job = exactCount.current;
      if (job?.scope === exactCountScope) job.controller.abort();
    },
    [exactCountScope],
  );
  const stoppable = useDelayedFlag(rows.isFetching || count.isFetching || exactCounting, 1000);
  const loadCancelled = rows.isError && isCancelled(rows.error);
  // A background refresh may have started before the editor became dirty. Keep its cached grid
  // mounted on failure so the draft can survive Retry or Escape.
  const draftLoadError = rawDraft && meta.data && rows.data ? (meta.error ?? rows.error) : null;
  const rowLoadFailed = rows.isError && !draftLoadError;

  useEffect(() => {
    if (initialized && rows.data && !rows.isPlaceholderData)
      update(tab.id, {
        page: {
          rows: rows.data.rows.length,
          durationMs: rows.data.durationMs,
          sql: rows.data.sql,
          browseRevision: rows.data.browseRevision,
          offset: pageOffset,
        },
      });
  }, [initialized, rows.data, rows.isPlaceholderData, pageOffset, tab.id, update]);
  useEffect(() => {
    if (initialized) update(tab.id, { count: currentCount });
  }, [initialized, currentCount, tab.id, update]);

  const page = useMemo(
    () => (rows.data && byCursor ? uniqueRows(rows.data) : rows.data),
    [rows.data, byCursor],
  );
  // Grid columns follow the page's cells. Metadata may refresh independently.
  const pageColumns = page?.columns;
  const columnSignature = useMemo(
    () => (pageColumns ? pageColumns.map((c) => c.name).join("\u0000") : null),
    [pageColumns],
  );
  const pageShape = useMemo(() => (page ? rowShape(page) : null), [page]);
  const stagedOn = state.stagedOn;
  const stagedShape = state.stagedShape ?? null;
  const namedDocumentKeys = usesNamedDocumentKeys(driver, page);
  // A placeholder may show the prior session's page while the replacement loads.
  const changingPage = rows.isPlaceholderData;
  const historyShapeMismatch =
    !changingPage &&
    pageShape !== null &&
    (!namedDocumentKeys || stagingUsesColumnPositions(staging)) &&
    ((stagedOn !== null && stagedOn !== columnSignature) ||
      (stagedShape !== null && stagedShape !== pageShape));
  const shapeMismatch = pending > 0 && historyShapeMismatch;
  const hasEditHistory = staging.undo.length > 0 || canRedo(staging);
  // The page's key decides what an edit may do: without one, rows are matched by all their
  // columns, which a session must offer.
  const busyReason = useWorkspaceBusyReason(connectionId);
  const committing = busyReason !== null;
  const canEditTableRowsWhenReady =
    !shapeMismatch &&
    !draftLoadError &&
    tableEditable &&
    (page?.identity !== "none" || has(caps, "editWithoutKey"));
  const canEditTableRows = !committing && canEditTableRowsWhenReady;
  const editable = canEditTableRows && !changingPage;
  /** Why the rows cannot be edited (the grid's notice and the bottom bar's "Read-only" tip). */
  const readOnlyReason = canEditTableRows
    ? undefined
    : busyReason
      ? t(busyReason)
      : draftLoadError
        ? t("Could not load the table")
        : shapeMismatch
          ? t("The table's columns changed since these edits were made")
          : readOnlyWhy({
              kind: meta.data?.kind,
              connectionReadOnly: connection?.info.readOnly ?? false,
              canEdit: has(caps, "editRows"),
              noKey: page?.identity === "none",
              notAvailable: notAvailableFor(kind, featureLabel("editRows")),
            });
  const editUnavailableReason =
    readOnlyReason ??
    (changingPage ? t("Wait for the new rows to load before editing.") : undefined);
  const canInsert = editable && has(caps, "insertRows");
  const importKinds = useAvailableImportKinds(canInsert ? connectionId : null);
  const canDelete = editable && has(caps, "deleteRows");
  const canExport = useExportAvailable(connectionId);
  const exportTable = canExport ? () => void openExportForActiveTab() : undefined;
  useEffect(() => {
    if (pending === 0 && !hasEditHistory) {
      if (stagedOn !== null || stagedShape !== null)
        update(tab.id, { stagedOn: null, stagedShape: null });
    } else if (stagedOn === null && !changingPage && columnSignature !== null) {
      // Legacy staging lacks a shape stamp. Keep its names-only column guard.
      update(tab.id, { stagedOn: columnSignature });
    }
  }, [
    pending,
    hasEditHistory,
    stagedOn,
    stagedShape,
    changingPage,
    columnSignature,
    tab.id,
    update,
  ]);
  const columns = useMemo(
    () =>
      meta.data
        ? buildGridColumns(pageColumns ?? meta.data.columns, meta.data.foreignKeys, editable)
        : [],
    [meta.data, pageColumns, editable],
  );
  const { keys, backendKeys, previewKeys } = useMemo(() => {
    const backendKeys = new Map<string, RowKey>();
    const previewKeys = new Map<string, RowKey>();
    const occurrences = new Map<string, number>();
    // A refresh cannot prove that two equal previews still represent the same rows.
    const displayPrefix = `display:${rows.dataUpdatedAt}:${crypto.randomUUID()}`;
    const keys =
      page?.rows.map((_, i) => {
        const key = rowKeyFor(page, i);
        if (rowKeyHasTruncatedBytes(key)) {
          const displayKey = `${displayPrefix}:${i}`;
          previewKeys.set(displayKey, key);
          return displayKey;
        }
        const keyText = rowKeyString(key);
        const occurrence = key.kind === "allColumns" ? (occurrences.get(keyText) ?? 0) : 0;
        if (key.kind === "allColumns") occurrences.set(keyText, occurrence + 1);
        const displayKey = occurrence === 0 ? keyText : `duplicate:${keyText}:${occurrence}`;
        backendKeys.set(displayKey, key);
        return displayKey;
      }) ?? [];
    return { keys, backendKeys, previewKeys };
  }, [page, rows.dataUpdatedAt]);
  const previewKeyNotice = t(
    "This row is read-only because its identity includes a truncated binary value.",
  );
  const viewRows = useMemo(
    () =>
      page
        ? mergeRows(page, keys, shapeMismatch ? discardAll() : staging).map((row) =>
            previewKeys.has(row.key) ? { ...row, readOnlyReason: previewKeyNotice } : row,
          )
        : [],
    [page, keys, shapeMismatch, staging, previewKeys, previewKeyNotice],
  );
  const getRow = useCallback((i: number) => viewRows[i], [viewRows]);
  useLayoutEffect(() => {
    if (changingPage || pageShape === null) return;
    return trackQuickLookRows(
      { tabId: tab.id, connectionId, database, table, rowShape: pageShape },
      viewRows,
    );
  }, [changingPage, pageShape, tab.id, connectionId, database, table, viewRows]);
  const usesCoreFetch = isCoreSession(caps) || usesSqliteCellReads(driver, dialect);
  const cellReadKey = useCallback(
    (row: ViewRow, sourceIndex: number) => {
      const exact = backendKeys.get(row.key);
      const key = exact ?? previewKeys.get(row.key);
      if (!key) return undefined;
      if (!exact) {
        const column = columns[sourceIndex];
        if (key.kind !== "allColumns" || !column) return undefined;
        const value = key.value[column.name];
        if (value?.t !== "bytes" || !value.v.truncated) return undefined;
      }
      if (usesCoreFetch || key.kind !== "allColumns") return key;
      // Portable readers historically omit binary columns that may have lossy projections.
      const terms = (pageColumns ?? []).flatMap((column) =>
        column.kind === "bytes" || !Object.hasOwn(key.value, column.name)
          ? []
          : ([[column.name, key.value[column.name]!]] as const),
      );
      const readKey = { kind: "allColumns" as const, value: Object.fromEntries(terms) };
      return terms.length > 0 && !rowKeyHasTruncatedBytes(readKey) ? readKey : undefined;
    },
    [backendKeys, previewKeys, columns, pageColumns, usesCoreFetch],
  );
  const setStaging = useCallback(
    (fn: (s: TableTabState["staging"]) => TableTabState["staging"]): boolean => {
      if (blockWhileCommitting(connectionId)) return false;
      update(tab.id, (s) => {
        const firstEdit = pendingCount(s.staging) === 0;
        const input =
          firstEdit && historyShapeMismatch ? { ...s.staging, undo: [], redo: [] } : s.staging;
        const nextStaging = fn(input);
        if (nextStaging === input) return {};
        const firstIndexedEdit =
          namedDocumentKeys &&
          !stagingUsesColumnPositions(input) &&
          stagingUsesColumnPositions(nextStaging);
        if (
          !changingPage &&
          columnSignature !== null &&
          pageShape !== null &&
          (firstEdit || firstIndexedEdit)
        ) {
          return { staging: nextStaging, stagedOn: columnSignature, stagedShape: pageShape };
        }
        return { staging: nextStaging };
      });
      return true;
    },
    [
      changingPage,
      columnSignature,
      connectionId,
      historyShapeMismatch,
      namedDocumentKeys,
      pageShape,
      tab.id,
      update,
    ],
  );

  // ---- guard: anything that replaces the page asks about pending edits ----
  const [guard, setGuard] = useState<null | { run: () => void }>(null);
  const guarded = useCallback(
    (run: () => void) => {
      if (blockWhileCommitting(connectionId) || !stageTabDrafts([tab.id])) return false;
      const slice = useTableTabsStore.getState().slices[tab.id];
      if (!slice) return false;
      if (pendingCount(slice.staging) > 0) setGuard({ run });
      else run();
      return true;
    },
    [connectionId, tab.id],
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
          filterDraft: null,
          offset: 0,
        }),
      ),
    [draft, tab.id, update, guarded],
  );
  /** ⌘R: drops the backend's cached metadata too, so schema changes (ALTER TABLE…) show up. */
  const refreshRows = useCallback(async () => {
    try {
      await ipc.schema.invalidate(connectionId, table);
    } catch {
      // The reload below still refetches rows; stale metadata is the worst case.
    }
    if (blockWhileCommitting(connectionId)) return false;
    const slice = useTableTabsStore.getState().slices[tab.id];
    if (!slice) return false;
    // Editing can start while the server invalidates its metadata cache.
    if (hasCellDraft(tab.id) || pendingCount(slice.staging) > 0) {
      toast.message(t("Refresh skipped because this table has unsaved edits"));
      return false;
    }
    update(tab.id, { refreshToken: slice.refreshToken + 1, staging: discardAll() });
    void qc.invalidateQueries({ queryKey: rowKeys.meta(connectionId, table) });
    return true;
  }, [tab.id, update, qc, connectionId, table, t]);
  const { isError: metaLoadFailed, refetch: retryMeta } = meta;
  const { isError: rowsLoadFailed, refetch: retryRows } = rows;
  const refresh = useCallback(() => {
    if (draftLoadError) {
      if (blockWhileCommitting(connectionId)) return;
      if (metaLoadFailed) void retryMeta({ cancelRefetch: false });
      if (rowsLoadFailed) void retryRows({ cancelRefetch: false });
      return;
    }
    guarded(() => void refreshRows());
  }, [
    connectionId,
    draftLoadError,
    guarded,
    metaLoadFailed,
    refreshRows,
    retryMeta,
    retryRows,
    rowsLoadFailed,
  ]);
  const refreshWorkspace = useCallback(() => {
    guarded(async () => {
      if (await refreshRows()) await reloadWorkspaceTables(qc, connectionId, tab.id);
    });
  }, [guarded, refreshRows, qc, connectionId, tab.id]);

  // ---- editing -------------------------------------------------------------
  const originalOf = (r: number): Value[] | undefined => page?.rows[r];
  const onEditCommit = (r: number, c: number, value: Value) => {
    const row = viewRows[r];
    const column = columns[c];
    if (!editable || !canEditViewCell(row, c) || !column?.editable) return false;
    return setStaging((s) => setCell(s, row.key, c, value, originalOf(r), column.name));
  };
  /** Find & Replace stages the loaded page as one undo step, just like query-result replacement. */
  const stageFindReplacements = useCallback(
    (values: readonly ReplaceEdit[]) => {
      if (!editable || !page) return false;
      const edits: CellEdit[] = [];
      for (const { r, c, value } of values) {
        const row = viewRows[r];
        const column = columns[c];
        if (!canEditViewCell(row, c) || !column?.editable) continue;
        edits.push({
          rowKey: row.key,
          col: c,
          columnName: column.name,
          value,
          original: page.rows[r],
        });
      }
      if (edits.length === 0) return false;
      return setStaging((s) => setCells(s, edits));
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
    (keys: readonly string[], col: number, value: Value): boolean => {
      const { viewRows, page, editable, columns } = live.current;
      if (!editable || !page) return false;
      const column = columns[col];
      if (!column?.editable) return false;
      // The grid's Set Value guards.
      if (value.t === "null" && !column.nullable) return false;
      if (value.t === "default" && !column.hasDefault) return false;
      if (value.t === "text" && value.v === "" && !acceptsEmpty(column)) {
        toast.message("EMPTY applies to text columns only");
        return false;
      }
      if (!serverExprsOk(value)) return false;
      const edits: CellEdit[] = [];
      let sqliteDefaults = 0;
      for (const key of keys) {
        const r = viewRows.findIndex((v) => v.key === key);
        const row = viewRows[r];
        if (!canEditViewCell(row, col)) continue;
        // SQLite has no `SET col = DEFAULT`; DEFAULT only works when inserting.
        if (value.t === "default" && !updateDefault && row.status !== "inserted") {
          sqliteDefaults++;
          continue;
        }
        edits.push({ rowKey: key, col, columnName: column.name, value, original: page.rows[r] });
      }
      if (sqliteDefaults > 0)
        toast.message(`${driverLabel(driver)} cannot set an existing value to DEFAULT`, {
          description: "DEFAULT works on new rows only.",
        });
      return edits.length > 0 && setStaging((s) => setCells(s, edits));
    },
    [setStaging, driver, updateDefault, serverExprsOk],
  );
  /**
   * Stages new values for fields of the row `key` by column name, as one undo step: what a lane's
   * inspector saves. MongoDB fields outside the sampled grid are staged by name.
   */
  const stageFields = useCallback(
    (key: string, changes: Record<string, Value>): boolean => {
      const { viewRows, page, editable, columns } = live.current;
      if (!editable || !page) return false;
      const r = viewRows.findIndex((v) => v.key === key);
      const row = viewRows[r];
      if (!canEditViewRow(row)) return false;
      const edits: CellEdit[] = [];
      for (const [name, value] of Object.entries(changes)) {
        const col = columns.findIndex((c) => c.name === name);
        if (col < 0 ? !namedDocumentKeys : !columns[col]!.editable || !canEditViewCell(row, col))
          return false;
        if (!serverExprsOk(value)) return false;
        edits.push({
          rowKey: key,
          col: col < 0 ? name : col,
          columnName: name,
          value,
          original: page.rows[r],
        });
      }
      return edits.length === 0 || setStaging((s) => setCells(s, edits));
    },
    [setStaging, serverExprsOk, namedDocumentKeys],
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
    queryKey: string;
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
    // A sort or filter can change which row an offset names while the jump waits.
    if (
      !request ||
      pendingJumpPage.queryKey !==
        hashKey([database, rowKeys.page(connectionId, table, request, readToken)])
    ) {
      setPendingJumpPage(null);
      return;
    }
    if (rows.isFetching || rows.isPlaceholderData || rows.isPending) return;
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
    request,
    database,
    connectionId,
    table,
    readToken,
    rows.isFetching,
    rows.isPlaceholderData,
    rows.isPending,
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
        readOnly: open.some((row) => !!row.readOnlyReason),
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
      const owner = { tabId: tab.id, kind: "table" as const, connectionId, database };
      const many = bulkFor(r);
      if (many) {
        const canEdit = editable && !!page && !many.deleted && !many.readOnly;
        setInspector({
          column,
          value: many.first.cells[sourceIndex] ?? NULL,
          rowIndex: r,
          source: table.name,
          owner,
          row: {
            columns,
            cells: many.first.cells,
            focused: sourceIndex,
            hidden: hiddenColumns,
            changed: many.changed,
            status: many.deleted ? "deleted" : undefined,
            bulk: many.bulk,
            ...(canEdit
              ? {
                  identity: JSON.stringify([tab.id, "bulk", many.bulk.id]),
                  edit: (col: number, value: Value) => editRows(many.keys, col, value),
                }
              : {}),
          },
          fetch: null,
        });
        return;
      }
      const canEdit = editable && !!page && canEditViewRow(row);
      const fetchAt = (c: number): CellFetch | null => {
        const column = columns[c];
        if (!column) return null;
        const key = cellReadKey(row, c);
        return key
          ? { connectionId, table, key, column: column.name, databaseTarget: { database } }
          : null;
      };
      setInspector({
        column,
        value: row.cells[sourceIndex] ?? NULL,
        rowIndex: r,
        source: table.name,
        owner,
        row: {
          columns,
          cells: row.cells,
          focused: sourceIndex,
          hidden: hiddenColumns,
          changed: row.changed,
          status: row.status,
          ...(canEdit
            ? {
                identity: JSON.stringify([tab.id, row.key]),
                edit: (col: number, value: Value) => editRows([row.key], col, value),
              }
            : {}),
        },
        fetch: fetchAt(sourceIndex),
        fetchAt,
        ...(hasInspectorSlot
          ? {
              slot: {
                connectionId,
                table,
                identity: row.key,
                columns: page?.columns ?? [],
                cells:
                  row.status === "deleted"
                    ? null
                    : {
                        ...Object.fromEntries(
                          columns.map((c, i) => [c.name, row.cells[i] ?? NULL]),
                        ),
                        ...Object.fromEntries(
                          shapeMismatch
                            ? []
                            : [...(staging.changes.get(row.key)?.documentPatch ?? [])].filter(
                                ([name]) => !columns.some((column) => column.name === name),
                              ),
                        ),
                      },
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
      cellReadKey,
      editable,
      page,
      setInspector,
      table,
      tab.id,
      hiddenColumns,
      editRows,
      connectionId,
      database,
      bulkFor,
      hasInspectorSlot,
      stageFields,
      shapeMismatch,
      staging,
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
      const shown = currentInspectedCell();
      return shown?.row && shown.source === table.name && shown.rowIndex === r
        ? shown.row.focused
        : fallback;
    },
    [table.name],
  );
  const onFocusCell = (cell: FocusedCell | null) => {
    if (!cell) {
      focusedRow.current = null;
      if (isActive) setInspector(null);
      return;
    }
    const prev = focusedRow.current;
    focusedRow.current = { key: cell.row.key, sourceIndex: cell.sourceIndex };
    if (!isActive) return;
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
    if (!isActive) return;
    if (rowLoadFailed) {
      // The error view replaces the grid, so it cannot publish a cleared selection.
      focusedRow.current = null;
      if (currentInspectedCell()?.owner?.tabId === tab.id) setInspector(null);
      return;
    }
    const f = focusedRow.current;
    if (!f) return;
    const r = viewRows.findIndex((v) => v.key === f.key);
    const row = viewRows[r];
    if (!row) return;
    const shown = currentInspectedCell()?.row;
    const many = bulkFor(r);
    if (
      !many &&
      !shown?.bulk &&
      shown?.cells === row.cells &&
      shown.columns === columns &&
      shown.hidden === hiddenColumns &&
      shown.status === row.status &&
      !!shown.edit === (editable && !!page && canEditViewRow(row))
    )
      return;
    inspectRow(r, row, sidebarColumn(r, f.sourceIndex));
  }, [
    viewRows,
    columns,
    hiddenColumns,
    isActive,
    rowLoadFailed,
    setInspector,
    tab.id,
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
    if (!page || !editable) return;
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
          if (!canEditViewCell(row, c) || !col?.editable) continue;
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
            columnName: col.name,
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
          if (!canEditViewCell(row, c) || !value || !col?.editable) continue;
          edits.push({
            rowKey: row.key,
            col: c,
            columnName: col.name,
            value,
            original: originalOf(r),
          });
        }
        if (edits.length > 0) setStaging((s) => setCells(s, edits));
        return;
      }
      case "setFile": {
        const targets = a.cells.flatMap(({ r, c }) => {
          const row = viewRows[r];
          const col = columns[c];
          return canEditViewCell(row, c) && col?.editable && col.kind === "bytes"
            ? [
                {
                  rowKey: row.key,
                  col: c,
                  columnId: col.id,
                  columnName: col.name,
                  original: originalOf(r),
                  previous: stagedColumnValue(staging.changes.get(row.key), c, col.name),
                  inserted: row.status === "inserted",
                },
              ]
            : [];
        });
        const root = rootRef.current;
        if (targets.length === 0 || !root) return;
        // The picker and file read may settle after navigation or a newer edit to one of these cells.
        const canStageFile = () => {
          const tabs = useTabsStore.getState();
          const connections = useConnectionsStore.getState();
          if (
            rootRef.current !== root ||
            tabs.activeId !== tab.id ||
            connections.activeId !== connectionId
          )
            return false;
          const currentTab = tabs.tabs.find((t) => t.id === tab.id);
          const currentConnection = connections.byId[connectionId];
          const current = useTableTabsStore.getState().slices[tab.id];
          const visible = live.current;
          if (
            currentTab?.kind === "table" &&
            currentTab.connectionId === connectionId &&
            sameTable(currentTab.table, table) &&
            currentConnection &&
            !currentConnection.switchingDatabase &&
            !currentConnection.info.readOnly &&
            currentConnection.info.profileId === profileId &&
            currentConnection.info.currentDatabase === database &&
            current &&
            current.offset === state.offset &&
            current.limit === state.limit &&
            current.cursorPages === state.cursorPages &&
            current.sort === state.sort &&
            current.filters === state.filters &&
            current.conjunction === state.conjunction &&
            current.refreshToken === state.refreshToken &&
            visible.editable &&
            visible.page === page &&
            targets.every(({ rowKey, col, columnId, columnName, inserted, previous }) => {
              const column = visible.columns[col];
              const change = current.staging.changes.get(rowKey);
              const value = stagedColumnValue(change, col, columnName);
              return (
                column?.id === columnId &&
                column.editable &&
                column.kind === "bytes" &&
                change?.status !== "deleted" &&
                (!inserted || change?.status === "inserted") &&
                (value === previous || (!!value && !!previous && sameValue(value, previous)))
              );
            })
          )
            return true;
          toast.message(t("The grid changed. Choose Add a File again."));
          return false;
        };
        void (async () => {
          try {
            if (!canStageFile()) return;
            const path = await pickBinaryFile();
            if (!path || !canStageFile()) return;
            const value = await ipc.files.readBinary(path);
            if (!canStageFile()) return;
            setStaging((s) =>
              setCells(
                s,
                targets.map(({ rowKey, col, columnName, original }) => ({
                  rowKey,
                  col,
                  columnName,
                  original,
                  value,
                })),
              ),
            );
          } catch (e) {
            if (canStageFile())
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
          if (!canEditViewCell(row, c) || !col?.editable) continue;
          if (!serverExprsOk(value)) return;
          edits.push({
            rowKey: row.key,
            col: c,
            columnName: col.name,
            value,
            original: originalOf(r),
          });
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
        if (a.rows.some((r) => !!viewRows[r]?.readOnlyReason))
          return void toast.message(previewKeyNotice);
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
        let skipped = false;
        const copies = a.rows.flatMap((r) => {
          const row = viewRows[r];
          if (!row) return [];
          const values = row.cells.map((v, i) =>
            page.columns[i]?.isAutoIncrement ? { t: "default" as const } : v,
          );
          if (values.some(valueHasTruncatedBytes)) {
            skipped = true;
            return [];
          }
          return [{ rowKey: `new:${crypto.randomUUID()}`, values }];
        });
        if (skipped) toast.message(t("Rows with incomplete binary values cannot be duplicated."));
        if (copies.length > 0) setStaging((s) => insertRows(s, copies));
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
        if (!historyShapeMismatch) setStaging(undo);
        return;
    }
  };

  // ---- commit / discard ----------------------------------------------------
  // ⌘S / ⇧⌘P / ⇧⌘⌫ commit, preview and discard every pending change of the workspace, this
  // tab's rows with the other tabs' (`features/commit/workspace.ts`); the host answers them. The
  // workspace commit builds this tab's request from what its rows were staged against, which
  // is recorded whenever its page changes (it may be another tab that is shown at commit time).
  const originals = useMemo(
    () => new Map(page?.rows.map((row, index) => [keys[index]!, row] as const)),
    [keys, page],
  );
  useLayoutEffect(() => {
    if (!page || columnSignature === null || pageShape === null || changingPage) return;
    if (
      useTabsStore.getState().tabs.find((candidate) => candidate.id === tab.id)?.connectionId !==
      connectionId
    )
      return;
    const retainedRows = new Set(staging.changes.keys());
    // Undo can leave a page clean while Redo can still restore edits made on that page.
    for (const step of [...staging.undo, ...staging.redo]) {
      for (const { rowKey, before } of step.rows) {
        if (before && before.status !== "inserted") retainedRows.add(rowKey);
      }
    }
    for (const { context } of quickLookContexts.values()) {
      if (context.tabId === tab.id && context.editable) retainedRows.add(context.rowKey);
    }
    setRowContext(
      tab.id,
      {
        connectionId,
        table,
        columns: page.columns,
        signature: columnSignature,
        shape: pageShape,
        identity: page.identity,
        namedDocumentKeys,
        keys: backendKeys,
        originals,
      },
      retainedRows,
    );
  }, [
    tab.id,
    connectionId,
    table,
    page,
    columnSignature,
    pageShape,
    changingPage,
    namedDocumentKeys,
    backendKeys,
    originals,
    staging,
  ]);
  // A commit of this tab's rows clears the selection of the edited rows (TablePlus #2979).
  const committedGeneration = useCommitGeneration(tab.id);

  useAction("view.refresh", isActive ? refresh : null);
  useAction("workspace.reload", isActive ? refreshWorkspace : null);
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
  useAction(
    "grid.redo",
    isActive && editable && page && !historyShapeMismatch && canRedo(staging)
      ? () => void setStaging(redo)
      : null,
  );
  useAction("view.structure", isActive ? () => setView(tab.id, "structure") : null);
  /** Rows selected in the grid (the bottom bar's "N of M rows selected"). */
  const [selectedRows, setSelectedRows] = useState(0);
  // ⌘J (the foreign key of the focused cell) is the grid's own: with several keys it asks which.
  /** ⌘← / ⌘→ in the grid: the previous / next page (like the bottom bar's ‹ ›). */
  const turnPage = (dir: -1 | 1) => {
    if (byCursor) return turnCursorPage(dir);
    const { offset, limit } = state;
    const pageRows = changingPage ? 0 : (page?.rows.length ?? 0);
    const hasNext = hasNextOffsetPage(offset, limit, pageRows, currentCount);
    if (dir < 0 ? offset === 0 : !hasNext) return;
    guarded(() => update(tab.id, { offset: Math.max(0, offset + dir * limit) }));
  };
  // The visible placeholder's cursor leads to the page already loading.
  const nextCursor = changingPage ? null : (page?.nextCursor ?? null);
  /**
   * Previous / Next of a table read by cursor: the next page starts at the cursor the page shown
   * ended with (an empty page may still have one: the server found nothing in that stretch);
   * the previous one is the cursor before it.
   */
  const turnCursorPage = (dir: -1 | 1) => {
    if (dir < 0 && cursorStack.length === 0) return;
    if (dir > 0 && (!page || nextCursor === null)) return;
    const stack =
      dir < 0
        ? cursorStack.slice(0, -1)
        : [
            ...cursorStack,
            { cursor: nextCursor!, before: (cursorAt?.before ?? 0) + page!.rows.length },
          ];
    guarded(() =>
      update(tab.id, { cursorPages: stack.length > 0 ? { scope: cursorScope, stack } : null }),
    );
  };
  const cursorPaging = byCursor
    ? {
        page: cursorStack.length + 1,
        hasNext: nextCursor !== null,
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
    const found = await ipc.browse.rows(
      connectionId,
      { table: target, columns: null, filter, sort: [], limit: 5, offset: 0 },
      { databaseTarget: { database } },
    );
    return {
      table: qualifiedName(target),
      columns: referencedColumns(found.columns),
      rows: found.rows,
    };
  };
  /** Quick Look on a blob cut to its preview: the whole stored value. */
  const loadFullValue = async (r: number, c: number, signal?: AbortSignal): Promise<Value> => {
    const row = viewRows[r];
    const key = row ? cellReadKey(row, c) : undefined;
    const column = columns[c];
    if (!key || !column) throw new Error(row?.readOnlyReason ?? "This value is not stored yet");
    return ipc.browse.cell(connectionId, table, key, column.name, {
      signal,
      databaseTarget: { database },
    });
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
    openReferencedTable(connectionId, target, filters);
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
    update(tab.id, (s) => ({
      filterDraft: {
        rows: [...(s.filterDraft?.rows ?? s.filters), newFilterRow(column.name)],
        conjunction: s.filterDraft?.conjunction ?? s.conjunction,
      },
      filtersVisible: true,
    }));
  };

  /**
   * Replaces the (estimated) row count with an exact one (`count.data`, then the tab's slice): it
   * goes under the key the shown count was fetched with, estimate setting included.
   */
  // The exact count the user asked for can scan the whole table: it is stoppable like the loads
  // (and cancelled with the tab).
  const countExactly = () => {
    const isCurrentDatabase = () => {
      const live = useConnectionsStore.getState().byId[connectionId];
      return !!live && !live.switchingDatabase && live.info.currentDatabase === database;
    };
    if (exactCount.current?.scope === exactCountScope || !isCurrentDatabase()) return;
    exactCount.current?.controller.abort();
    const job = { scope: exactCountScope, controller: new AbortController() };
    const linked = loadStop.link(job.controller.signal);
    exactCount.current = job;
    setCountingScope(job.scope);
    const isCurrent = () =>
      exactCount.current === job && !linked.signal.aborted && isCurrentDatabase();
    ipc.browse
      .count(connectionId, table, filterGroup, true, null, { signal: linked.signal })
      .then(async (c) => {
        if (!isCurrent()) return;
        // An already running automatic estimate cannot replace the explicit exact count.
        await qc.cancelQueries({ queryKey: exactCountKey, exact: true });
        if (isCurrent()) qc.setQueryData(exactCountKey, c);
      })
      .catch((e: unknown) => {
        if (isCurrent() && !isCancelled(e))
          toast.error("Could not count the rows", { description: errorWithHint(e) });
      })
      .finally(() => {
        linked.release();
        if (exactCount.current === job) {
          exactCount.current = null;
          setCountingScope(null);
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
  // The old rows remain readable during a load, but their positions belong to the previous page.
  const jumpPageReady = !!page && !changingPage;
  const jumpToRow = (rowNumber: number, scope: "page" | "table") => {
    const firstColumn = visibleSearchColumns[0] ?? 0;
    if (scope === "page" || byCursor) {
      setRevealCell({ r: rowNumber - 1, c: firstColumn });
      return;
    }
    const { limit, offset } = state;
    const target = Math.floor((rowNumber - 1) / limit) * limit;
    const localRow = rowNumber - 1 - target;
    if (target === offset && jumpPageReady) {
      setRevealCell({ r: localRow, c: firstColumn });
      return;
    }
    if (!request) return;
    const revealWhenLoaded = () => {
      // Commit and Continue can refresh this table before the guarded action runs.
      const live = useTableTabsStore.getState().slices[tab.id];
      if (!live) return;
      const queryKey = hashKey([
        database,
        rowKeys.page(connectionId, table, { ...request, offset: target }, [
          tab.id,
          live.refreshToken,
        ]),
      ]);
      setPendingJumpPage({ queryKey, offset: target, localRow });
      if (target !== offset) update(tab.id, { offset: target });
    };
    if (target === offset) revealWhenLoaded();
    else guarded(revealWhenLoaded);
  };

  // The view switch stays reachable while the metadata loads or failed to.
  if (!meta.data || (meta.isError && !draftLoadError)) {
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
  const clearFilters = (opener?: HTMLButtonElement) =>
    guarded(() => {
      // Empty and failed results lose their Clear Filters button when the page is reset.
      if (opener && opener.ownerDocument.activeElement === opener)
        clearFiltersOpener.current = opener;
      update(tab.id, { filters: [], offset: 0 });
    });
  const clearFiltersButton = filtered ? (
    <Button variant="outline" size="sm" onClick={(event) => clearFilters(event.currentTarget)}>
      {t("Clear Filters")}
    </Button>
  ) : null;
  const laterPage = pageOffset > 0 || cursorStack.length > 0;
  const emptyPage = laterPage || nextCursor !== null;
  const emptyAction = laterPage ? (
    <Button
      variant="outline"
      size="sm"
      onClick={() =>
        guarded(() => {
          focusGrid();
          update(tab.id, { offset: 0, cursorPages: null });
        })
      }
    >
      {t("First Page")}
    </Button>
  ) : !emptyPage ? (
    clearFiltersButton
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
          onChange={(rows, conjunction) => update(tab.id, { filterDraft: { rows, conjunction } })}
          onApply={applyFilters}
          onApplyRow={applyFilterRow}
          appliedRows={state.filters}
          table={table.name}
          onClear={() => clearFilters()}
          onClose={() => {
            update(tab.id, { filtersVisible: false });
            focusGrid();
          }}
          onExport={exportTable}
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
        rowCount={jumpPageReady ? viewRows.length : 0}
        getRow={getRow}
        visibleColumns={visibleSearchColumns}
        rowOffset={byCursor ? 0 : state.offset}
        totalRows={currentCount?.exact ? currentCount.count : null}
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
          readOnlyReason={editUnavailableReason ?? null}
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
      {draftLoadError && (
        <div className="border-warning/40 bg-warning/10 text-warning flex shrink-0 items-center justify-between gap-2 border-b px-3 py-1 text-xs">
          <span role="status">{errorWithHint(draftLoadError)}</span>
          <Button
            variant="outline"
            size="sm"
            data-preserve-cell-draft
            onPointerDown={keepCellEditorFocused}
            onClick={refresh}
          >
            {t("Try Again")}
          </Button>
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
        {rowLoadFailed ? (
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
            emptyAction={emptyAction}
            emptyText={
              emptyPage ? "No rows on this page" : filtered ? "No rows match the filter" : "No rows"
            }
            sort={caps.data.sort ? userSort : []}
            allowSortWhileEditing
            onSortChange={caps.data.sort ? onSortChange : undefined}
            columnState={state.columnState}
            onColumnStateChange={onColumnStateChange}
            onFocusCell={onFocusCell}
            onBeforeLeaveInspectedRow={
              isActive && hasInspectorSlot ? stageInspectorDrafts : undefined
            }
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
            readOnlyNotice={editUnavailableReason}
            active={isActive}
            onEditCommit={onEditCommit}
            onAction={onAction}
            onQuickFilter={filterable ? onQuickFilter : undefined}
            onFilterColumn={filterable ? onFilterColumn : undefined}
            onSelectedRowsChange={setSelectedIdx}
            rowNumbers={rowNumbers}
            onRefresh={refresh}
            onGenerateJoin={dialect ? generateJoin : undefined}
            importKinds={importKinds}
            onImport={
              importKinds.length ? (kind) => openImport({ connectionId, kind, table }) : undefined
            }
            onExportPage={
              canExport ? () => openExportCurrentPage(connectionId, table, tab.id) : undefined
            }
            quickLookKey
            onLoadReferenced={loadReferenced}
            onOpenQuickLookWindow={(row, column, value, rowIndex, columnIndex, isCurrent) => {
              const waitingForRestore =
                busyReason === RESTORE_BUSY_REASON && canEditTableRowsWhenReady && !changingPage;
              const sourceColumns = waitingForRestore
                ? buildGridColumns(pageColumns ?? meta.data.columns, meta.data.foreignKeys)
                : columns;
              const sourceColumn = sourceColumns[columnIndex] ?? column;
              return openQuickLookWindow(
                {
                  tabId: tab.id,
                  connectionId,
                  database,
                  table,
                  rowShape: pageShape ?? undefined,
                  rowKey: row.key,
                  backendKey: backendKeys.get(row.key) ?? null,
                  readKey: cellReadKey(row, columnIndex) ?? null,
                  columnIndex,
                  rowNumber: rowIndex + 1,
                  columns: sourceColumns,
                  column: sourceColumn,
                  value,
                  lacksFields: rowsCanLackFields(connection?.info),
                  rowCells: row.cells,
                  original: page?.rows[rowIndex] ?? null,
                  editable:
                    (editable || waitingForRestore) &&
                    sourceColumn.editable &&
                    canEditViewCell(row, columnIndex),
                  ...(waitingForRestore ? { needsRestoreRefresh: true } : {}),
                },
                isCurrent,
              );
            }}
            onLoadFullValue={loadFullValue}
            canLoadFullValue={(row, c) => !!cellReadKey(row, c)}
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
        committing={committing && !!page}
        // Not while the table's metadata is still on its way: `editable` is false until it is in,
        // which would flash "Read-only" on every table as it opens.
        readOnlyReason={page && meta.data ? readOnlyReason : undefined}
        offset={pageOffset}
        visibleOffset={changingPage ? state.page?.offset : undefined}
        limit={state.limit}
        pageRows={page?.rows.length ?? 0}
        selectedRows={rows.isError ? 0 : selectedRows}
        shownRows={viewRows.length}
        count={currentCount}
        countPending={countAuto && (count.isPending || count.isPlaceholderData)}
        exactCounting={exactCounting}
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
        onExport={exportTable}
        defaultOrder={defaultOrder}
        onDefaultOrderChange={
          memoryKey ? (order) => guarded(() => setDefaultOrder(order)) : undefined
        }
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
            if (setStaging(() => discardAll())) run?.();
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
                  if (setStaging(() => discardAll())) run?.();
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
