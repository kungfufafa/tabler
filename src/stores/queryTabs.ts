import { create } from "zustand";
import type { RunState } from "@/features/editor/runModel";
import type { ErrorPayload, ExplainMode, ExplainResult } from "@/lib/ipc";

/** The plan shown in a query tab's "Plan" pane (from the `explain` command). */
export interface PlanState {
  /** queryId passed to `explain` (lets Stop cancel it). */
  id: string;
  mode: ExplainMode;
  sql: string;
  /** UTF-16 offset of `sql` in the document. */
  baseOffset: number;
  status: "running" | "done" | "error" | "cancelled";
  cancelling: boolean;
  result: ExplainResult | null;
  error: ErrorPayload | null;
  startedAt: number;
  finishedAt: number | null;
}

/** Results pane selection: a result buffer id, the messages list or the plan. */
export type ResultPane = "messages" | "plan" | (string & {});

export interface QueryTabState {
  run: RunState | null;
  plan: PlanState | null;
  pane: ResultPane;
  /** The user selected or interacted with a pane during this run. */
  paneSelectedByUser: boolean;
  /** File the buffer was opened from / saved to; the tab is titled after it. */
  filePath: string | null;
  /** Revision of the associated file observed by the last complete read or write. */
  fileRevision?: string | null;
  /** Original file protected from replacement by a preview copy. */
  headOf?: string | null;
  /**
   * Set when the buffer holds the head of a big file: the tab is then not linked to the file
   * (`filePath` null) and the editor shows this notice.
   */
  headNotice: string | null;
  historyOpen: boolean;
  /**
   * Editor / results split (panel id → percentage), remembered across tab switches. The last
   * split with the results showing: collapsing the pane does not overwrite it.
   */
  layout: Record<string, number> | null;
  /** The result pane is collapsed (⌃`); a new run or explain shows it again. */
  resultsCollapsed: boolean;
  /** Rows read per statement (the editor bar's limit select); null = no limit. */
  rowLimit: number | null;
}

/**
 * Row limit of a new query tab: "No limit" (TablePlus' default). The run still sends the
 * backend's highest cap (`NO_LIMIT_MAX_ROWS`), so a runaway SELECT cannot fill the memory.
 */
export const DEFAULT_ROW_LIMIT: number | null = null;

export const EMPTY_QUERY_TAB: Readonly<QueryTabState> = Object.freeze({
  run: null,
  plan: null,
  pane: "messages",
  paneSelectedByUser: false,
  filePath: null,
  headNotice: null,
  historyOpen: false,
  layout: null,
  resultsCollapsed: false,
  rowLimit: DEFAULT_ROW_LIMIT,
});

type Patch = Partial<QueryTabState> | ((s: QueryTabState) => Partial<QueryTabState>);

interface QueryTabsStore {
  slices: Record<string, QueryTabState>;
  update: (tabId: string, patch: Patch) => void;
  remove: (tabId: string) => void;
}

export const useQueryTabsStore = create<QueryTabsStore>()((set) => ({
  slices: {},
  update: (tabId, patch) =>
    set((st) => {
      const cur = st.slices[tabId] ?? EMPTY_QUERY_TAB;
      const next = typeof patch === "function" ? patch(cur) : patch;
      return { slices: { ...st.slices, [tabId]: { ...cur, ...next } } };
    }),
  remove: (tabId) =>
    set((st) => {
      if (!(tabId in st.slices)) return st;
      const slices = { ...st.slices };
      delete slices[tabId];
      return { slices };
    }),
}));

/** Current state of a query tab outside React. */
export function getQueryTab(tabId: string): Readonly<QueryTabState> {
  return useQueryTabsStore.getState().slices[tabId] ?? EMPTY_QUERY_TAB;
}

export function updateQueryTab(tabId: string, patch: Patch): void {
  useQueryTabsStore.getState().update(tabId, patch);
}

/** Subscribes to one field of a query tab (returns the stored reference, never a fresh object). */
export function useQueryTabField<K extends keyof QueryTabState>(
  tabId: string,
  key: K,
): QueryTabState[K] {
  return useQueryTabsStore((s) => (s.slices[tabId] ?? EMPTY_QUERY_TAB)[key]);
}

/** True while a statement or an explain is executing in the tab. */
export function isBusy(s: Readonly<QueryTabState>): boolean {
  return s.run?.status === "running" || s.plan?.status === "running";
}

export function useQueryTabBusy(tabId: string): boolean {
  return useQueryTabsStore((s) => isBusy(s.slices[tabId] ?? EMPTY_QUERY_TAB));
}
