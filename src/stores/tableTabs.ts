import { create } from "zustand";
import type { GridViewport } from "@/features/datagrid/DataGrid";
import type { ColumnState } from "@/features/datagrid/types";
import { emptyStaging } from "@/features/staging/model";
import type { StagingState } from "@/features/staging/types";
import type { Conjunction, FilterOp, RowCount, SortSpec } from "@/lib/ipc";
import { getPrefs } from "./prefs";
import { useTabsStore } from "./tabs";

export interface FilterRowSpec {
  id: string;
  column: string;
  op: FilterOp;
  value: string;
  value2: string;
  enabled: boolean;
}

/** A page of a table read by cursor: where it starts, and how many rows came before it. */
export interface CursorPage {
  cursor: string;
  before: number;
}

export interface PageInfo {
  rows: number;
  durationMs: number;
  sql: string;
  /** Successful browse that supplied this page, even when its previews are unchanged. */
  browseRevision?: string;
  /** Zero-based position of the first loaded row, including pages reached by cursor. */
  offset?: number;
}

export interface TableTabState {
  sort: SortSpec[];
  filters: FilterRowSpec[];
  conjunction: Conjunction;
  /** The unapplied filter bar input for this open tab. */
  filterDraft: { rows: FilterRowSpec[]; conjunction: Conjunction } | null;
  filtersVisible: boolean;
  limit: number;
  offset: number;
  /**
   * A table read by cursor (`Paging::Cursor`): the pages after the first that led to the one
   * shown, for Previous; `scope` is the request they were read for (its filter, sort and page
   * size), so another one starts again at the first page. Null on the first page.
   */
  cursorPages: { scope: string; stack: CursorPage[] } | null;
  columnState: ColumnState;
  viewport: GridViewport;
  /** Set after a page loads (its rows, query time and SELECT show in the bottom bar). */
  page: PageInfo | null;
  count: RowCount | null;
  /** Bumped by "Refresh" to refetch without changing the request. */
  refreshToken: number;
  staging: StagingState;
  /**
   * The page's column names (in order) before the first edit in staging or its undo/redo history.
   * Staged edits address columns by position, so changes to the layout can invalidate them.
   */
  stagedOn: string | null;
  /** The types and row identity when the first pending row edit was staged. */
  stagedShape?: string | null;
}

export function newFilterRow(column: string, op: FilterOp = "eq", value = ""): FilterRowSpec {
  return { id: crypto.randomUUID(), column, op, value, value2: "", enabled: true };
}

function initial(init?: Partial<TableTabState>): TableTabState {
  return {
    sort: [],
    filters: [],
    conjunction: "and",
    filterDraft: null,
    filtersVisible: false,
    limit: getPrefs().pageSize,
    offset: 0,
    cursorPages: null,
    columnState: { widths: {}, order: [], hidden: [] },
    viewport: {},
    page: null,
    count: null,
    refreshToken: 0,
    staging: emptyStaging(),
    stagedOn: null,
    ...init,
  };
}

interface TableTabsStore {
  slices: Record<string, TableTabState>;
  ensure: (tabId: string, init?: Partial<TableTabState>) => TableTabState;
  update: (
    tabId: string,
    patch: Partial<TableTabState> | ((s: TableTabState) => Partial<TableTabState>),
  ) => void;
  remove: (tabId: string) => void;
}

export const useTableTabsStore = create<TableTabsStore>()((set, get) => ({
  slices: {},
  ensure: (tabId, init) => {
    const existing = get().slices[tabId];
    if (existing) return existing;
    const s = initial(init);
    set((st) => ({ slices: { ...st.slices, [tabId]: s } }));
    return s;
  },
  update: (tabId, patch) =>
    set((st) => {
      if (useTabsStore.getState().transferring?.tab.id === tabId) return st;
      const cur = st.slices[tabId] ?? initial();
      const next = typeof patch === "function" ? patch(cur) : patch;
      const updated = { ...cur, ...next };
      // Apply, Clear, quick filters, and filter-restoring actions replace what the bar edits.
      const filtersChanged =
        updated.filters !== cur.filters || updated.conjunction !== cur.conjunction;
      if (filtersChanged && next.filterDraft === undefined) updated.filterDraft = null;
      // An explicit first-page request can leave the filters and page size unchanged.
      if (
        filtersChanged ||
        updated.sort !== cur.sort ||
        updated.limit !== cur.limit ||
        next.offset === 0
      )
        updated.cursorPages = null;
      return { slices: { ...st.slices, [tabId]: updated } };
    }),
  remove: (tabId) =>
    set((st) => {
      const slices = { ...st.slices };
      delete slices[tabId];
      return { slices };
    }),
}));

/** Stable placeholder per page size (selectors must not return a fresh object every render). */
const fallbacks = new Map<number, TableTabState>();
function fallback(): TableTabState {
  const limit = getPrefs().pageSize;
  let s = fallbacks.get(limit);
  if (!s) {
    s = initial({ limit });
    fallbacks.set(limit, s);
  }
  return s;
}

export function useTableTab(tabId: string): TableTabState {
  return useTableTabsStore((s) => s.slices[tabId] ?? fallback());
}
