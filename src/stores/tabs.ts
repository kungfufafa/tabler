import type { Text } from "@codemirror/state";
import { create, type StateCreator } from "zustand";
import { useShallow } from "zustand/react/shallow";
import { blockWhileCommitting, blockWhileWindowCommitting } from "@/features/commit/store";
import { getEditorState } from "@/features/editor/editorStates";
import { hasSplitDraft, splitKey } from "@/features/editor/split";
import { pendingCount } from "@/features/staging/model";
import type { StagingState } from "@/features/staging/types";
import { structurePendingCount, useStructureStore } from "@/features/structure/store";
import type { DdlOp, TableRef } from "@/lib/ipc";
import { valuesEqual } from "@/lib/values";
import {
  isConnectionTransitioning,
  useConnectionsStore,
  type ConnectionAvailability,
} from "./connections";
import { useTableTabsStore } from "./tableTabs";

/**
 * A table's tab shows its rows ("table") or its structure ("structure"); the two views share the
 * tab and switch in place (`setView`). `preview`: the replaceable tab a single click in the sidebar
 * opens (italic title, TablePlus/VS Code style); editing, filtering or a double-click pins it.
 */
export type Tab =
  | {
      id: string;
      kind: "table";
      connectionId: string;
      table: TableRef;
      title: string;
      preview?: boolean;
    }
  | {
      id: string;
      kind: "structure";
      connectionId: string;
      table: TableRef;
      title: string;
      preview?: boolean;
      /**
       * The footer's Index segment (TablePlus: Data | Structure | Index): the structure view shows
       * the indexes alone. Absent: the columns and everything else.
       */
      section?: StructureSection;
    }
  | {
      id: string;
      kind: "query";
      connectionId: string;
      title: string;
      /** Set by the SQL editor while the buffer has unsaved edits. */
      dirty?: boolean;
    }
  | {
      id: string;
      /**
       * A feature's own tab (Item Overview, metrics…): `tool` names the component registered with
       * `registerToolTab` (src/features/tabs/toolTabs.ts), `params` is that tool's input.
       */
      kind: "tool";
      connectionId: string;
      tool: string;
      title: string;
      params?: unknown;
      /** Tool tabs are never preview tabs. */
      preview?: never;
    };

export type TabKind = Tab["kind"];
export type TableView = "table" | "structure";
/** What a structure tab shows: everything (`columns`, the default) or the indexes alone. */
export type StructureSection = "columns" | "indexes";
/** A table's tab, in either view. */
export type TableTab = Extract<Tab, { kind: "table" | "structure" }>;
export type ToolTab = Extract<Tab, { kind: "tool" }>;

export function isTableTab(tab: Tab | null | undefined): tab is TableTab {
  return tab?.kind === "table" || tab?.kind === "structure";
}

/**
 * A workspace split in two tab groups (Split Right, ⇧⌘D): the tabs of `right` show in the right
 * group, the workspace's other tabs in the left one (each group in strip order). `shown`: the tab
 * each group shows (left, right); the active tab is the focused group's. The split closes by
 * itself once either group has no tab left.
 */
export interface Split {
  right: readonly string[];
  shown: readonly [string | null, string | null];
}

/** 0 = the left (or only) group, 1 = the right group. */
export type TabGroup = 0 | 1;

export interface OpenTableOptions {
  /** Reuse the connection's preview tab (single click in the sidebar). Default: a pinned tab. */
  preview?: boolean;
  /**
   * "Open in New Tab" (sidebar menu, middle-click, ⌘↩ / ⌘-click in Open Anything): always a fresh
   * pinned tab, even when the table is open already (one table can sit in several tabs, each with
   * its own filter / sort / staged edits). A preview tab is never reused for it.
   */
  newTab?: boolean;
}

/** A tab holding work that closing it would throw away. */
export interface DirtyTab {
  id: string;
  kind: TabKind;
  title: string;
  /** Staged row changes for table tabs; 1 for a dirty query tab. */
  count: number;
  /**
   * Set for work that belongs to a connection rather than to a tab (staged sidebar drops and
   * truncates): it survives closing tabs and is lost only on disconnect or quit.
   */
  connectionId?: string;
  /** The sidebar operations covered by the close request. */
  operationIds?: readonly string[];
  /** The connection a tab belongs to, so the close dialog can tell equal titles apart. */
  workspaceId?: string;
  /** The owning tab of an open editor whose draft has not been staged. */
  tabId?: string;
  /** The tab is still executing a query; it counts one of `count` and is lost on close. */
  running?: boolean;
}

/**
 * A close that is waiting for the user to confirm discarding unsaved work. Rendered by the single
 * `UnsavedChangesDialog` mounted by the app shell.
 */
export interface CloseRequest {
  /** "tabs": close `ids` on confirm. "window": the native window asked to close. */
  kind: "tabs" | "window";
  ids: string[];
  dirty: DirtyTab[];
  /** Sum of `dirty[].count`. */
  total: number;
  /** Snapshots of the staged edits covered by this prompt. */
  tableEdits: ReadonlyMap<string, StagedTableEdits>;
  /** Staged query results covered by this prompt, by tab and result. */
  resultEdits: ReadonlyMap<string, ReadonlyMap<string, StagedRows>>;
  /** Unsaved SQL covered by this prompt, by editor pane. */
  queryDrafts: ReadonlyMap<string, Text>;
  /** The user needs to confirm again because the pending work changed. */
  reconfirm?: boolean;
  /** A connection close covers all of its current tabs and staged object operations. */
  connectionId?: string;
  /** Query contents already written when the window close was requested. */
  savedQueryDrafts?: ReadonlyMap<string, SavedQueryDraft>;
  /** Tab to activate once the close went through ("Close Others" keeps and shows this one). */
  activateAfter?: string;
  /**
   * A check only: confirming closes no tab and tells no discard hook (the caller decides what
   * goes, e.g. after a database switch succeeded); `onConfirm` is the only thing that runs.
   */
  keepTabs?: boolean;
  /** Called by `confirmClose`, after the request is cleared and before the tabs go. */
  onConfirm?: () => void;
}

type StagedRows = StagingState["changes"];

interface StagedTableEdits {
  rows: StagedRows | undefined;
  operations: readonly DdlOp[] | undefined;
}

/** What `requestCloseConnection` does besides asking. */
export interface CloseConnectionOptions {
  keepTabs?: boolean;
  onConfirm?: () => void;
  /** Runs when nothing needs asking, before the clean tabs close (not for keepTabs). */
  beforeClose?: () => void;
}

interface TabsState {
  tabs: Tab[];
  /** The source tab is out of the strip during the final move IPC. Its state stays available for rollback. */
  transferring: { tab: Tab; index: number } | null;
  activeId: string | null;
  closed: Tab[];
  queryCounter: number;
  closeRequest: CloseRequest | null;
  /**
   * Tabs in the order they were activated, for the tab bar's ‹ › buttons (browser-style: a new
   * activation drops the forward entries). Closed tabs leave it; `historyIndex` is the current entry.
   */
  history: string[];
  historyIndex: number;
  /** Split workspaces, by connection id (see `Split`). */
  splits: Readonly<Record<string, Split>>;
  open: (tab: Tab) => void;
  /**
   * Shows `table` in `kind` view: activates (and switches the view of) the table's tab when it is
   * open, else replaces the connection's preview tab (`preview`) or opens a new tab. With
   * `newTab` it always opens a new pinned tab (several tabs of one table).
   */
  openTable: (
    connectionId: string,
    table: TableRef,
    kind?: TableView,
    options?: OpenTableOptions,
  ) => string;
  /** Opens an object after validating edits in the tabs it will hide or change. */
  navigateTable: (
    connectionId: string,
    table: TableRef,
    kind?: TableView,
    options?: OpenTableOptions & { changesFilters?: boolean },
  ) => string | null;
  /**
   * Switches a table tab between its rows and its structure; `section` picks what the structure
   * view shows (the indexes alone for the footer's Index segment; everything by default).
   */
  setView: (id: string, kind: TableView, section?: StructureSection) => void;
  /** Turns a preview tab into a regular one. */
  pin: (id: string) => void;
  newQuery: (connectionId: string) => string;
  /**
   * Duplicate Tab: a fresh query tab on the same connection right after `id`; for a table tab a
   * new pinned tab of the same table and view that starts with the source's filters, sort and
   * column state (never its staged edits). Tool tabs cannot be duplicated (null).
   */
  duplicate: (id: string) => string | null;
  /** Guarded close of one tab (asks first when it holds unsaved work). */
  close: (id: string) => void;
  /** Closes the other tabs of `id`'s workspace (its connection). */
  closeOthers: (id: string) => void;
  /** Closes the tabs after `id` in its workspace. */
  closeToRight: (id: string) => void;
  /** Closes every tab of a workspace (default: the active tab's), or all when there is none. */
  closeAll: (connectionId?: string | null) => void;
  /**
   * Every user-initiated close goes through here. Closes immediately and returns true when none of
   * the tabs hold unsaved work; otherwise records a `closeRequest` for the dialog and returns false.
   * `activateAfter`: a surviving tab to activate once the close went through.
   */
  requestClose: (ids: string[], activateAfter?: string) => boolean;
  /**
   * Closes every tab of a connection before it disconnects or switches database: also asks for the
   * connection's own unsaved work (see `registerConnectionWork`), even when it has no tab open.
   */
  requestCloseConnection: (connectionId: string, opts?: CloseConnectionOptions) => boolean;
  /** Checks the whole window. After saving, `drafts` contains only confirmed saved SQL buffers. */
  requestWindowClose: (drafts?: ReadonlyMap<string, SavedQueryDraft>) => boolean;
  /** Discards the pending request's work; closes its tabs (kind "tabs") and returns the request. */
  confirmClose: () => CloseRequest | null;
  /** Rechecks an approved close when the native window is about to be destroyed. */
  completeWindowClose: (approved: CloseRequest) => boolean;
  cancelClose: (opts?: { resumeOwnedDialogs?: boolean }) => void;
  /** Unguarded removal (drops staged edits). Prefer `requestClose`. */
  forceClose: (ids: string[], opts?: { keepHistory?: boolean }) => void;
  /** Removes one tab from the strip while the destination takes ownership. */
  holdForMove: (id: string) => ((moved: boolean) => void) | null;
  /** Connection went away: drops its tabs (and their history) without asking. */
  closeForConnection: (connectionId: string) => void;
  /** Points every tab of `oldId` at `newId` (after a reconnect opened a fresh connection). */
  retargetConnection: (oldId: string, newId: string) => void;
  setDirty: (id: string, dirty: boolean) => void;
  activate: (id: string) => void;
  /** Selects an open tab after staging edits in the tab it replaces. */
  navigate: (id: string) => boolean;
  /** No tab active (the active connection has none open); the workspace shows its empty state. */
  clearActive: () => void;
  /**
   * ⌘1…⌘9, ⌘] / ⌘[: move within one workspace — the tabs of `connectionId` (default: the active
   * tab's connection), like TablePlus's per-connection workspaces.
   */
  activateIndex: (index: number, connectionId?: string | null) => void;
  next: (connectionId?: string | null) => void;
  prev: (connectionId?: string | null) => void;
  move: (from: number, to: number) => void;
  reopenClosed: (connectionId?: string) => void;
  rename: (id: string, title: string) => void;
  /**
   * Split Right: a copy of the tab (default: the active one) opens in the right group, which is
   * created when the workspace is not split yet. Table tabs show the same table and view, tool
   * tabs the same tool; a query tab gets a fresh query. Returns the new tab's id.
   */
  splitRight: (id?: string | null) => string | null;
  /**
   * Moves a tab to a group of its workspace (`before`: the tab it goes in front of, default the
   * group's end) and shows it there. Moving the only tab of a workspace to the right does nothing;
   * a group left without tabs closes the split.
   */
  moveToGroup: (id: string, group: TabGroup, before?: string | null) => void;
  /** Puts every tab of a split workspace back in one group. */
  unsplit: (connectionId: string) => void;
  /** Shows the previously activated tab (‹ in the tab bar). */
  back: () => void;
  /** Undoes `back` (› in the tab bar). */
  forward: () => void;
  /**
   * Appends tabs rebuilt from the saved session (none of them active) and moves the "Query N"
   * counter past their titles. A saved split fills an empty workspace or adds to an existing split.
   */
  restoreTabs: (tabs: readonly Tab[], layout?: { connectionId: string; split: Split }) => void;
}

/**
 * Identifies query drafts kept by the session and how to save them when closing the window.
 */
export interface WindowCloseHooks {
  hasDraftsToSave: (tabs: readonly Tab[]) => boolean;
  /** Starts writing the session now (the close dialog may close the window right after). */
  save: () => void;
  /** Writes the draft before confirming the close with the window guard again. */
  closeAfterSave: () => void;
  /** True when the workspace has a current checkpoint or does not need one. */
  saveBeforeClose?: () => Promise<boolean>;
}

/** Checks that the current query buffers still match the saved session. */
export interface SavedQueryDraft {
  main?: () => boolean;
  split?: () => boolean;
}

let windowCloseHooks: WindowCloseHooks | null = null;

/** Installs the session's close hooks; returns the uninstall function. */
export function setWindowCloseHooks(hooks: WindowCloseHooks): () => void {
  windowCloseHooks = hooks;
  return () => {
    if (windowCloseHooks === hooks) windowCloseHooks = null;
  };
}

export async function saveSessionBeforeClose(): Promise<boolean> {
  return (await windowCloseHooks?.saveBeforeClose?.()) ?? true;
}

/** Highest N of the "Query N" titles in `tabs` (0 when there is none). */
export function maxQueryNumber(tabs: readonly Pick<Tab, "kind" | "title">[]): number {
  let n = 0;
  for (const t of tabs) {
    const m = t.kind === "query" ? /^Query (\d+)$/.exec(t.title) : null;
    if (m) n = Math.max(n, Number(m[1]));
  }
  return n;
}

const MAX_CLOSED = 20;
const MAX_HISTORY = 50;

const newId = () => crypto.randomUUID();

/**
 * The tabs of one workspace: a connection's tabs in strip order. A null connection means every tab
 * (nothing open yet, or a caller that does not scope).
 */
export function workspaceTabs(tabs: readonly Tab[], connectionId: string | null): Tab[] {
  return connectionId === null ? [...tabs] : tabs.filter((t) => t.connectionId === connectionId);
}

/** The workspace a tab action applies to: the given connection, else the active tab's. */
function scopeOf(
  s: { tabs: readonly Tab[]; activeId: string | null },
  connectionId: string | null | undefined,
): string | null {
  if (connectionId !== undefined) return connectionId;
  return s.tabs.find((t) => t.id === s.activeId)?.connectionId ?? null;
}

type GroupState = Pick<TabsState, "tabs" | "activeId" | "splits">;

/** The group a tab is in (0 when its workspace is not split). */
export function groupOf(
  splits: GroupState["splits"],
  tab: Pick<Tab, "id" | "connectionId">,
): TabGroup {
  return splits[tab.connectionId]?.right.includes(tab.id) ? 1 : 0;
}

/** The tabs of one group of a workspace, in strip order (all of them when it is not split). */
export function groupTabs(
  s: Pick<GroupState, "tabs" | "splits">,
  connectionId: string,
  group: TabGroup,
): Tab[] {
  const split = s.splits[connectionId];
  const own = workspaceTabs(s.tabs, connectionId);
  if (!split) return group === 0 ? own : [];
  return own.filter((t) => split.right.includes(t.id) === (group === 1));
}

/** The group the active tab is in, when it belongs to `connectionId` (else the left one). */
export function focusedGroup(s: GroupState, connectionId: string): TabGroup {
  const active = s.tabs.find((t) => t.id === s.activeId);
  return active && active.connectionId === connectionId ? groupOf(s.splits, active) : 0;
}

/**
 * What ⌘1…9, ⌘] / ⌘[ and Close Others / to the Right move within: a split workspace's focused
 * group (the group of `anchor`, default the active tab), else the whole workspace.
 */
export function scopeTabs(s: GroupState, connectionId: string | null, anchor?: Tab): Tab[] {
  if (connectionId === null) return [...s.tabs];
  if (!s.splits[connectionId]) return workspaceTabs(s.tabs, connectionId);
  const group = anchor ? groupOf(s.splits, anchor) : focusedGroup(s, connectionId);
  return groupTabs(s, connectionId, group);
}

export function sameTable(a: TableRef, b: TableRef): boolean {
  return a.name === b.name && (a.schema ?? "") === (b.schema ?? "");
}

/**
 * Pending staged row edits plus staged DDL ops of a table tab (both views keep their work while the
 * other one shows), or the unsaved buffers of a query tab.
 */
export function unsavedCount(tab: Tab): number {
  const extra = unsavedSources.reduce((n, source) => n + source.count(tab), 0);
  if (tab.kind === "query") return Number(!!tab.dirty) + Number(hasSplitDraft(tab.id)) + extra;
  if (tab.kind === "tool") return extra;
  const slice = useTableTabsStore.getState().slices[tab.id];
  return (slice ? pendingCount(slice.staging) : 0) + structurePendingCount(tab.id) + extra;
}

/** Unsaved work counted by features this store cannot import (staged edits of query results). */
type UnsavedSource = {
  count: (tab: Tab) => number;
  stagedResults?: (tab: Tab) => Iterable<readonly [string, StagedRows]>;
};
const unsavedSources: UnsavedSource[] = [];

/** Adds a counter and optional staged-result snapshots to every close and quit guard. */
export function registerUnsavedSource(
  count: UnsavedSource["count"],
  stagedResults?: UnsavedSource["stagedResults"],
): () => void {
  const source = { count, stagedResults };
  unsavedSources.push(source);
  return () => {
    const i = unsavedSources.indexOf(source);
    if (i >= 0) unsavedSources.splice(i, 1);
  };
}

/** Tabs whose work is still executing (a running query): closing them would kill it. */
const runningSources: ((tab: Tab) => boolean)[] = [];

/**
 * Counts a tab that is still running something as one unit of unsaved work, so every close /
 * disconnect / switch-database / quit guard asks first. It never marks the tab dirty in the strip
 * (that reads `tab.dirty`). Returns its removal.
 */
export function registerRunningSource(isRunning: (tab: Tab) => boolean): () => void {
  runningSources.push(isRunning);
  const removeCount = registerUnsavedSource((tab) => (isRunning(tab) ? 1 : 0));
  return () => {
    removeCount();
    const i = runningSources.indexOf(isRunning);
    if (i >= 0) runningSources.splice(i, 1);
  };
}

/** One connection's unsaved work kept outside its tabs. */
export interface ConnectionWork {
  connectionId: string;
  title: string;
  count: number;
  operationIds?: readonly string[];
}

/** Lists of connection-level unsaved work (staged sidebar operations). */
const connectionWorkSources: (() => ConnectionWork[])[] = [];

/** Adds a source of connection-level unsaved work; returns its removal. */
export function registerConnectionWork(list: () => ConnectionWork[]): () => void {
  connectionWorkSources.push(list);
  return () => {
    const i = connectionWorkSources.indexOf(list);
    if (i >= 0) connectionWorkSources.splice(i, 1);
  };
}

/** Connection-level unsaved work as close-dialog entries (all connections when `only` is null). */
export function connectionWork(only: ReadonlySet<string> | null = null): DirtyTab[] {
  const out: DirtyTab[] = [];
  for (const list of connectionWorkSources)
    for (const w of list()) {
      if (w.count <= 0 || (only !== null && !only.has(w.connectionId))) continue;
      out.push({
        id: `connection:${w.connectionId}`,
        kind: "structure",
        title: w.title,
        count: w.count,
        connectionId: w.connectionId,
        ...(w.operationIds && { operationIds: w.operationIds }),
      });
    }
  return out;
}

/** The connection and table an unstaged cell edit was opened against. */
export interface TableDraftTarget {
  connectionId: string;
  database: string | null;
  table: TableRef;
}

/** Unsaved work kept in an open editor or dialog, outside the staged changes of a tab. */
export interface WindowWork {
  /** Stable key of the work (the close dialog lists it as `window:<id>`). */
  id: string;
  title: string;
  count: number;
  /** When present, closing this tab or its connection also loses the draft. */
  tabId?: string;
  /** Base table for a draft whose tab does not identify its write target. */
  tableTarget?: TableDraftTarget;
  /** The editor can be dismissed independently of its tab. */
  surface?: "inspector";
  /** Stages the draft before navigation. Invalid input stays in its editor. */
  stage?: () => boolean;
}

const windowWorkSources: (() => WindowWork[])[] = [];
const windowWorkListeners = new Set<() => void>();
const notifyWindowWork = () => [...windowWorkListeners].forEach((fn) => fn());

/**
 * Adds a source of window-level unsaved work to every close / quit guard (`hasUnsaved`,
 * `requestWindowClose`); returns its removal. `subscribe` tells when the work changes, so the
 * guard's reporter notices (`subscribeWindowWork`).
 */
export function registerWindowWork(
  list: () => WindowWork[],
  subscribe?: (onChange: () => void) => () => void,
): () => void {
  windowWorkSources.push(list);
  const unsubscribe = subscribe?.(notifyWindowWork);
  notifyWindowWork();
  return () => {
    unsubscribe?.();
    const i = windowWorkSources.indexOf(list);
    if (i >= 0) windowWorkSources.splice(i, 1);
    notifyWindowWork();
  };
}

/** Calls `onChange` whenever window-level unsaved work may have changed. */
export function subscribeWindowWork(onChange: () => void): () => void {
  windowWorkListeners.add(onChange);
  return () => void windowWorkListeners.delete(onChange);
}

/** The known write targets of unstaged edits outside table tabs. */
export function windowTableDraftTargets(): TableDraftTarget[] {
  const targets: TableDraftTarget[] = [];
  for (const list of windowWorkSources)
    for (const work of list())
      if (work.count > 0 && work.tableTarget) targets.push(work.tableTarget);
  return targets;
}

/** Window-level unsaved work as close-dialog entries. */
export function windowWork(): DirtyTab[] {
  const out: DirtyTab[] = [];
  for (const list of windowWorkSources)
    for (const w of list()) {
      if (w.count <= 0) continue;
      out.push({
        id: `window:${w.id}`,
        kind: "query",
        title: w.title,
        count: w.count,
        ...(w.tabId !== undefined ? { tabId: w.tabId } : {}),
      });
    }
  return out;
}

/** The active tab's inspector can be hidden even when the tab stays visible in a split. */
export function stageTabDrafts(tabIds: readonly string[], inspectorTabId?: string | null): boolean {
  const ids = new Set(tabIds);
  const drafts = windowWorkSources
    .flatMap((list) => list())
    .filter(
      (work) =>
        work.count > 0 &&
        work.tabId !== undefined &&
        (ids.has(work.tabId) || (work.surface === "inspector" && work.tabId === inspectorTabId)),
    );
  return drafts.every((work) => work.stage?.() === true);
}

/** Finishes Details fields before hiding them, independently of any grid editor. */
export function stageInspectorDrafts(): boolean {
  return windowWorkSources
    .flatMap((list) => list())
    .filter((work) => work.surface === "inspector" && work.count > 0)
    .every((work) => work.stage?.() === true);
}

/** The window work already associated with an open tab is counted by `dirtyTabs`. */
function windowOnlyWork(): DirtyTab[] {
  return windowWork().filter((work) => work.tabId === undefined);
}

/** Told about every close the user confirmed (Discard), before its tabs go. */
const confirmedCloseHooks: ((request: CloseRequest) => void)[] = [];

/** Adds a hook to `confirmClose` (drops work kept outside the tabs); returns its removal. */
export function onConfirmedClose(hook: (request: CloseRequest) => void): () => void {
  confirmedCloseHooks.push(hook);
  return () => {
    const i = confirmedCloseHooks.indexOf(hook);
    if (i >= 0) confirmedCloseHooks.splice(i, 1);
  };
}

const cancelledCloseHooks = new Set<(request: CloseRequest) => void>();

/** Restores owned dialogs suspended for a close that the user explicitly cancelled. */
export function onCancelledClose(hook: (request: CloseRequest) => void): () => void {
  cancelledCloseHooks.add(hook);
  return () => {
    cancelledCloseHooks.delete(hook);
  };
}

/**
 * Duplicate Tab: the new tab starts from the source's filters, sort, paging and column layout
 * (copies, so the two tabs diverge from here on). Staged edits, the loaded page and the row
 * count are not copied.
 */
function copyTableState(fromId: string, toId: string): void {
  const from = useTableTabsStore.getState().slices[fromId];
  if (!from) return;
  useTableTabsStore.getState().update(toId, {
    sort: from.sort.map((x) => ({ ...x })),
    filters: from.filters.map((f) => ({ ...f, id: newId() })),
    conjunction: from.conjunction,
    filtersVisible: from.filtersVisible,
    limit: from.limit,
    offset: from.offset,
    columnState: {
      ...from.columnState,
      widths: { ...from.columnState.widths },
      order: [...from.columnState.order],
      hidden: [...from.columnState.hidden],
    },
  });
}

/** Drops the per-tab state (staged rows, staged DDL) of tabs that are going away. */
function dropTabState(ids: readonly string[]): void {
  if (ids.length === 0) return;
  const removeSlice = useTableTabsStore.getState().remove;
  for (const id of ids) removeSlice(id);
  useStructureStore.getState().remove(ids);
}

export function dirtyTabs(
  tabs: readonly Tab[],
  savedQueryDrafts?: ReadonlyMap<string, SavedQueryDraft>,
): DirtyTab[] {
  const out: DirtyTab[] = [];
  for (const t of tabs) {
    let count = unsavedCount(t);
    if (t.kind === "query") {
      const saved = savedQueryDrafts?.get(t.id);
      if (t.dirty && saved?.main?.()) count--;
      if (hasSplitDraft(t.id) && saved?.split?.()) count--;
    }
    if (count > 0) {
      const running = runningSources.some((isRunning) => isRunning(t));
      out.push({
        id: t.id,
        kind: t.kind,
        title: t.title,
        count,
        workspaceId: t.connectionId,
        ...(running ? { running: true } : {}),
      });
    }
  }
  for (const work of windowWork()) {
    if (work.tabId === undefined) continue;
    const owner = tabs.find((tab) => tab.id === work.tabId);
    if (owner) out.push({ ...work, workspaceId: owner.connectionId });
  }
  return out;
}

/**
 * True when any open tab, any connection or the window itself (the standalone SQL Viewer) holds
 * unsaved work (the window-close guard).
 */
export function hasUnsaved(): boolean {
  const { tabs, transferring } = useTabsStore.getState();
  return (
    transferring !== null ||
    tabs.some((t) => unsavedCount(t) > 0) ||
    connectionWork().length > 0 ||
    windowWork().length > 0
  );
}

/** Tabs whose per-tab stores must stay alive, including the one the transfer can roll back. */
export function retainedTabs(s: Pick<TabsState, "tabs" | "transferring">): readonly Tab[] {
  if (!s.transferring) return s.tabs;
  const tabs = [...s.tabs];
  tabs.splice(s.transferring.index, 0, s.transferring.tab);
  return tabs;
}

/**
 * The tab to activate after closing `closing`: the active tab if it survives, otherwise the
 * nearest surviving tab of the same connection to its right, else to its left (TablePlus
 * behaviour). Null when that connection has no tab left (or nothing was active): the workspace
 * then shows the connection's empty state instead of jumping to another connection's tab.
 */
export function pickNeighbour(
  tabs: readonly Tab[],
  activeId: string | null,
  closing: ReadonlySet<string>,
  splits: GroupState["splits"] = {},
): string | null {
  const index = tabs.findIndex((t) => t.id === activeId);
  const active = tabs[index];
  if (!active) return null;
  if (!closing.has(active.id)) return active.id;
  // In a split workspace the active tab's own group first, then the other group's shown tab.
  const group = groupOf(splits, active);
  const nearest = (ok: (t: Tab) => boolean) => {
    for (let i = index + 1; i < tabs.length; i++) if (ok(tabs[i]!)) return tabs[i]!.id;
    for (let i = index - 1; i >= 0; i--) if (ok(tabs[i]!)) return tabs[i]!.id;
    return null;
  };
  const survives = (t: Tab) => !closing.has(t.id) && t.connectionId === active.connectionId;
  const split = splits[active.connectionId];
  if (!split) return nearest(survives);
  const sameGroup = nearest((t) => survives(t) && groupOf(splits, t) === group);
  if (sameGroup) return sameGroup;
  const other = split.shown[group === 0 ? 1 : 0];
  if (other && !closing.has(other) && tabs.some((t) => t.id === other)) return other;
  return nearest(survives);
}

/** The surviving tab of `ids` (a group, in strip order) nearest to `previous` in `before`. */
function nearestOf(
  before: readonly Tab[],
  previous: string | null,
  ids: readonly string[],
): string | null {
  if (ids.length === 0) return null;
  const alive = new Set(ids);
  const index = before.findIndex((t) => t.id === previous);
  if (index >= 0) {
    for (let i = index + 1; i < before.length; i++)
      if (alive.has(before[i]!.id)) return before[i]!.id;
    for (let i = index - 1; i >= 0; i--) if (alive.has(before[i]!.id)) return before[i]!.id;
  }
  return ids[0] ?? null;
}

const sameIds = (a: readonly (string | null)[], b: readonly (string | null)[]) =>
  a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * Keeps the splits consistent with a state change: closed tabs leave their group, a new tab that
 * becomes active opens in the group that had the focus, each group shows the active tab when it
 * holds it (else its nearest surviving tab), and a split whose group emptied closes. A patch that
 * sets `splits` itself (Split Right, moving a tab) places its tabs on its own.
 */
function withSplits(s: TabsState, patch: Partial<TabsState>): Partial<TabsState> {
  const explicit = "splits" in patch;
  const source = patch.splits ?? s.splits;
  if (Object.keys(source).length === 0) return patch;
  const tabs = patch.tabs ?? s.tabs;
  const activeId = "activeId" in patch ? (patch.activeId ?? null) : s.activeId;
  const known = new Set(s.tabs.map((t) => t.id));
  const previous = s.tabs.find((t) => t.id === s.activeId);
  let changed = explicit;
  const splits: Record<string, Split> = {};
  for (const [connectionId, split] of Object.entries(source)) {
    const own = workspaceTabs(tabs, connectionId);
    const alive = new Set(own.map((t) => t.id));
    let right = split.right.filter((id) => alive.has(id));
    // A new tab opened while the right group had the focus joins it.
    const joined =
      !explicit &&
      activeId !== null &&
      !known.has(activeId) &&
      alive.has(activeId) &&
      previous?.connectionId === connectionId &&
      right.includes(previous.id);
    if (joined) right = [...right, activeId];
    const rightSet = new Set(right);
    const left = own.filter((t) => !rightSet.has(t.id)).map((t) => t.id);
    const rightOrdered = own.filter((t) => rightSet.has(t.id)).map((t) => t.id);
    if (left.length === 0 || rightOrdered.length === 0) {
      changed = true;
      continue;
    }
    const pick = (ids: string[], shown: string | null): string | null => {
      if (activeId !== null && ids.includes(activeId)) return activeId;
      if (shown !== null && ids.includes(shown)) return shown;
      return nearestOf(s.tabs, shown, ids);
    };
    const shown: [string | null, string | null] = [
      pick(left, split.shown[0]),
      pick(rightOrdered, split.shown[1]),
    ];
    const next: Split = { right: rightOrdered, shown };
    const same = sameIds(next.right, split.right) && sameIds(next.shown, split.shown);
    if (!same) changed = true;
    splits[connectionId] = same ? split : next;
  }
  if (!changed && Object.keys(splits).length === Object.keys(source).length) return patch;
  return { ...patch, splits };
}

function buildRequest(
  kind: CloseRequest["kind"],
  targets: readonly Tab[],
  dirty = dirtyTabs(targets),
  savedQueryDrafts?: ReadonlyMap<string, SavedQueryDraft>,
): CloseRequest | null {
  if (dirty.length === 0) return null;
  return {
    kind,
    ids: targets.map((t) => t.id),
    dirty,
    total: dirty.reduce((n, d) => n + d.count, 0),
    tableEdits: captureTableEdits(dirty),
    resultEdits: captureResultEdits(targets),
    queryDrafts: captureQueryDrafts(targets, savedQueryDrafts),
    ...(savedQueryDrafts ? { savedQueryDrafts } : {}),
  };
}

function captureQueryDrafts(
  tabs: readonly Tab[],
  savedDrafts?: ReadonlyMap<string, SavedQueryDraft>,
): CloseRequest["queryDrafts"] {
  const drafts = new Map<string, Text>();
  for (const tab of tabs) {
    if (tab.kind !== "query") continue;
    const saved = savedDrafts?.get(tab.id);
    if (tab.dirty && !saved?.main?.()) {
      const main = getEditorState(tab.id)?.doc;
      if (main) drafts.set(tab.id, main);
    }
    if (hasSplitDraft(tab.id) && !saved?.split?.()) {
      const key = splitKey(tab.id);
      const split = getEditorState(key)?.doc;
      if (split) drafts.set(key, split);
    }
  }
  return drafts;
}

function captureTableEdits(dirty: readonly DirtyTab[]): CloseRequest["tableEdits"] {
  const tableTabs = useTableTabsStore.getState().slices;
  const structureTabs = useStructureStore.getState().byTab;
  const edits = new Map<string, StagedTableEdits>();
  for (const item of dirty) {
    if (item.kind !== "table" && item.kind !== "structure") continue;
    if (item.connectionId !== undefined) continue;
    const rows = tableTabs[item.id]?.staging.changes;
    const operations = structureTabs[item.id]?.ops;
    if (rows?.size || operations?.length) edits.set(item.id, { rows, operations });
  }
  return edits;
}

function captureResultEdits(tabs: readonly Tab[]): CloseRequest["resultEdits"] {
  const snapshots = new Map<string, ReadonlyMap<string, StagedRows>>();
  for (const tab of tabs) {
    if (tab.kind !== "query") continue;
    const results = new Map<string, StagedRows>();
    for (const source of unsavedSources) {
      for (const [id, rows] of source.stagedResults?.(tab) ?? []) {
        if (rows.size > 0) results.set(id, rows);
      }
    }
    if (results.size > 0) snapshots.set(tab.id, results);
  }
  return snapshots;
}

/** Current work in the same scope as the close the user saw. */
function refreshCloseRequest(request: CloseRequest, tabs: readonly Tab[]): CloseRequest {
  const { kind, connectionId } = request;
  const targets =
    kind === "window"
      ? tabs
      : connectionId !== undefined
        ? tabs.filter((tab) => tab.connectionId === connectionId)
        : tabs.filter((tab) => request.ids.includes(tab.id));
  const dirty = dirtyTabs(targets, request.savedQueryDrafts);
  if (kind === "window") dirty.push(...connectionWork(), ...windowOnlyWork());
  else if (connectionId !== undefined) dirty.push(...connectionWork(new Set([connectionId])));
  return {
    ...request,
    ids: targets.map((tab) => tab.id),
    dirty,
    total: dirty.reduce((sum, item) => sum + item.count, 0),
    tableEdits: captureTableEdits(dirty),
    resultEdits: captureResultEdits(targets),
    queryDrafts: captureQueryDrafts(targets, request.savedQueryDrafts),
  };
}

/** A substituted edit needs approval too, even when the displayed count stays the same. */
function hasUnapprovedRowEdits(approved?: StagedRows, current?: StagedRows): boolean {
  if (!current || current === approved) return false;
  for (const [key, row] of current) {
    const prior = approved?.get(key);
    if (row === prior) continue;
    if (!prior || row.status !== prior.status) return true;
    for (const [column, value] of row.patch) {
      const allowed = prior.patch.get(column);
      if (!allowed || (value !== allowed && !valuesEqual(value, allowed))) return true;
    }
    for (const [field, value] of row.documentPatch ?? []) {
      const allowed = prior.documentPatch?.get(field);
      if (!allowed || (value !== allowed && !valuesEqual(value, allowed))) return true;
    }
  }
  return false;
}

function hasUnapprovedTableEdits(
  approved: StagedTableEdits | undefined,
  current: StagedTableEdits | undefined,
): boolean {
  if (hasUnapprovedRowEdits(approved?.rows, current?.rows)) return true;
  if (!current?.operations || current.operations === approved?.operations) return false;
  const approvedOperations = new Set(approved?.operations);
  return current.operations.some((op) => !approvedOperations.has(op));
}

function hasUnapprovedWork(approved: CloseRequest, current: CloseRequest): boolean {
  for (const [key, draft] of current.queryDrafts)
    if (!approved.queryDrafts.get(key)?.eq(draft)) return true;
  for (const [tabId, results] of current.resultEdits) {
    const prior = approved.resultEdits.get(tabId);
    for (const [id, rows] of results) if (hasUnapprovedRowEdits(prior?.get(id), rows)) return true;
  }
  const previous = new Map(approved.dirty.map((item) => [item.id, item]));
  return current.dirty.some((item) => {
    const seen = previous.get(item.id);
    return (
      !seen ||
      seen.workspaceId !== item.workspaceId ||
      (item.running && !seen.running) ||
      item.count - Number(item.running === true) > seen.count - Number(seen.running === true) ||
      item.operationIds?.some((id) => !seen.operationIds?.includes(id)) ||
      hasUnapprovedTableEdits(approved.tableEdits.get(item.id), current.tableEdits.get(item.id))
    );
  });
}

type HistoryState = Pick<TabsState, "tabs" | "activeId" | "history" | "historyIndex">;

/**
 * Drops closed tabs from the history (and the repeats that leaves behind). The current entry
 * becomes the nearest surviving one at or before it.
 */
function pruneHistory(
  history: readonly string[],
  index: number,
  tabs: readonly Tab[],
): { history: string[]; historyIndex: number } {
  const alive = new Set(tabs.map((t) => t.id));
  const out: string[] = [];
  let historyIndex = -1;
  history.forEach((id, i) => {
    if (!alive.has(id)) return;
    if (out[out.length - 1] !== id) out.push(id);
    if (i <= index) historyIndex = out.length - 1;
  });
  return { history: out, historyIndex };
}

/**
 * Records a state change in the back/forward history: closed tabs leave it, and a newly active
 * tab becomes its current entry. `back` / `forward` move through it themselves (they set
 * `historyIndex`), so they are passed through untouched.
 */
function withHistory(s: TabsState, patch: Partial<TabsState>): Partial<TabsState> {
  if ("historyIndex" in patch) return patch;
  let history = s.history;
  let historyIndex = s.historyIndex;
  if (patch.tabs && patch.tabs !== s.tabs)
    ({ history, historyIndex } = pruneHistory(history, historyIndex, patch.tabs));
  const activeId = patch.activeId;
  if (activeId && activeId !== history[historyIndex]) {
    history = [...history.slice(0, historyIndex + 1), activeId].slice(-MAX_HISTORY);
    historyIndex = history.length - 1;
  }
  if (history === s.history && historyIndex === s.historyIndex) return patch;
  return { ...patch, history, historyIndex };
}

function tabConnectionTransitioning(connections: ConnectionAvailability, tab: Tab): boolean {
  return isConnectionTransitioning(
    connections.byId[tab.connectionId],
    connections.disconnecting.includes(tab.connectionId),
  );
}

/** Skips busy workspaces without removing their tabs from history. */
function historyTarget(s: HistoryState, connections: ConnectionAvailability, dir: -1 | 1): number {
  const tabs = new Map(s.tabs.map((tab) => [tab.id, tab]));
  // With no tab showing (its last one closed), the current entry itself is "back".
  const from =
    dir === -1
      ? Math.min(
          s.history[s.historyIndex] === s.activeId ? s.historyIndex - 1 : s.historyIndex,
          s.history.length - 1,
        )
      : Math.max(s.historyIndex + 1, 0);
  for (let i = from; i >= 0 && i < s.history.length; i += dir) {
    const tab = tabs.get(s.history[i]!);
    if (tab && tab.id !== s.activeId && !tabConnectionTransitioning(connections, tab)) return i;
  }
  return -1;
}

export const canGoBack = (
  s: HistoryState,
  connections: ConnectionAvailability = useConnectionsStore.getState(),
): boolean => historyTarget(s, connections, -1) >= 0;
export const canGoForward = (
  s: HistoryState,
  connections: ConnectionAvailability = useConnectionsStore.getState(),
): boolean => historyTarget(s, connections, 1) >= 0;

type SetTabs = (update: Partial<TabsState> | ((s: TabsState) => Partial<TabsState>)) => void;

function hiddenTabIds(
  s: TabsState,
  connectionId: string,
  group: TabGroup,
  nextId?: string,
): string[] {
  const active = s.tabs.find((tab) => tab.id === s.activeId);
  if (!active) return [];
  if (connectionId !== active.connectionId)
    return workspaceTabs(s.tabs, active.connectionId).map((tab) => tab.id);

  const split = s.splits[connectionId];
  const shown = split ? split.shown[group] : active.id;
  return shown === null || shown === nextId ? [] : [shown];
}

/** Finishes edits in the group a user-created query is about to replace. */
export function prepareNewQueryTab(connectionId: string): boolean {
  const s = useTabsStore.getState();
  return (
    !s.closeRequest &&
    stageTabDrafts(hiddenTabIds(s, connectionId, focusedGroup(s, connectionId)), s.activeId)
  );
}

function navigateTab(s: TabsState, set: SetTabs, id: string | undefined, historyIndex?: number) {
  const target = s.tabs.find((tab) => tab.id === id);
  if (
    !target ||
    s.closeRequest ||
    tabConnectionTransitioning(useConnectionsStore.getState(), target)
  )
    return false;
  if (target.id === s.activeId) return true;
  if (
    !stageTabDrafts(
      hiddenTabIds(s, target.connectionId, groupOf(s.splits, target), target.id),
      s.activeId,
    )
  )
    return false;
  set({ activeId: target.id, ...(historyIndex === undefined ? {} : { historyIndex }) });
  return true;
}

function findTableTab(
  tabs: readonly Tab[],
  connectionId: string,
  table: TableRef,
  options: OpenTableOptions,
): TableTab | undefined {
  if (options.newTab) return undefined;
  return tabs.find(
    (tab): tab is TableTab =>
      isTableTab(tab) && tab.connectionId === connectionId && sameTable(tab.table, table),
  );
}

/** Routes every change the store's own actions make through the history bookkeeping. */
const tracked =
  (creator: (set: SetTabs, get: () => TabsState) => TabsState): StateCreator<TabsState> =>
  (set, get) =>
    creator(
      (update) =>
        set((s) => {
          const patch = typeof update === "function" ? update(s) : update;
          return patch === s ? s : withHistory(s, withSplits(s, patch));
        }),
      get,
    );

export const useTabsStore = create<TabsState>()(
  tracked((set, get) => ({
    tabs: [],
    transferring: null,
    activeId: null,
    closed: [],
    queryCounter: 0,
    closeRequest: null,
    history: [],
    historyIndex: -1,
    splits: {},

    open: (tab) =>
      set((s) => ({
        tabs: s.tabs.some((t) => t.id === tab.id) ? s.tabs : [...s.tabs, tab],
        activeId: tab.id,
      })),

    openTable: (connectionId, table, kind = "table", options = {}) => {
      const s = get();
      // "Open in New Tab" never looks for the table's tab, and is never a preview.
      const preview = options.preview === true && options.newTab !== true;
      const existing = findTableTab(s.tabs, connectionId, table, options);
      if (existing) {
        // A single click keeps a preview tab a preview; any other open pins it.
        const updated = { ...existing, kind };
        if (!(preview && existing.preview && unsavedCount(existing) === 0)) delete updated.preview;
        set({
          tabs: s.tabs.map((t) => (t.id === existing.id ? updated : t)),
          activeId: existing.id,
        });
        return existing.id;
      }
      const id = newId();
      const tab: Tab = {
        id,
        kind,
        connectionId,
        table,
        title: table.name,
        ...(preview ? { preview: true } : {}),
      };
      // A split workspace keeps a preview tab per group: the focused group's is replaced.
      const group = focusedGroup(s, connectionId);
      const previous = preview
        ? s.tabs.find(
            (t) =>
              t.connectionId === connectionId &&
              isTableTab(t) &&
              t.preview &&
              groupOf(s.splits, t) === group,
          )
        : undefined;
      // The preview tab is replaced in place, unless it picked up work since it opened.
      if (previous && unsavedCount(previous) === 0) {
        dropTabState([previous.id]);
        const split = s.splits[connectionId];
        set({
          tabs: s.tabs.map((t) => (t.id === previous.id ? tab : t)),
          activeId: id,
          // It takes the replaced tab's place in its group.
          ...(split?.right.includes(previous.id)
            ? {
                splits: {
                  ...s.splits,
                  [connectionId]: {
                    ...split,
                    right: split.right.map((r) => (r === previous.id ? id : r)),
                  },
                },
              }
            : {}),
        });
        return id;
      }
      if (previous) get().pin(previous.id);
      get().open(tab);
      return id;
    },

    navigateTable: (connectionId, table, kind = "table", options = {}) => {
      const s = get();
      if (s.closeRequest) return null;
      const existing = findTableTab(s.tabs, connectionId, table, options);
      const group = existing ? groupOf(s.splits, existing) : focusedGroup(s, connectionId);
      const hidden = hiddenTabIds(s, connectionId, group, existing?.id);
      if (existing && (existing.kind !== kind || options.changesFilters)) hidden.push(existing.id);
      if (!stageTabDrafts(hidden, existing?.id === s.activeId ? null : s.activeId)) return null;
      return get().openTable(connectionId, table, kind, options);
    },

    setView: (id, kind, section = "columns") => {
      const before = get();
      const current = before.tabs.find((tab) => tab.id === id);
      if (!isTableTab(current) || before.closeRequest) return;
      const was = current.kind === "structure" ? (current.section ?? "columns") : "columns";
      if (current.kind === kind && (kind === "table" || was === section)) return;
      if (!stageTabDrafts([id])) return;
      set((s) => {
        const tab = s.tabs.find((t) => t.id === id);
        if (!isTableTab(tab)) return s;
        const common: {
          id: string;
          connectionId: string;
          table: TableRef;
          title: string;
          preview?: boolean;
        } = { id: tab.id, connectionId: tab.connectionId, table: tab.table, title: tab.title };
        if (tab.preview && unsavedCount(tab) === 0) common.preview = true;
        const next: Tab =
          kind === "table"
            ? { ...common, kind: "table" }
            : section === "indexes"
              ? { ...common, kind: "structure", section }
              : { ...common, kind: "structure" };
        return { tabs: s.tabs.map((t) => (t.id === id ? next : t)) };
      });
    },

    pin: (id) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.id === id);
        if (!isTableTab(tab) || !tab.preview) return s;
        const pinned = { ...tab };
        delete pinned.preview;
        return { tabs: s.tabs.map((t) => (t.id === id ? pinned : t)) };
      }),

    newQuery: (connectionId) => {
      const id = newId();
      const n = get().queryCounter + 1;
      set({ queryCounter: n });
      get().open({ id, kind: "query", connectionId, title: `Query ${n}` });
      return id;
    },

    duplicate: (id) => {
      const s = get();
      const index = s.tabs.findIndex((t) => t.id === id);
      const source = s.tabs[index];
      if (!source || (source.kind !== "query" && !isTableTab(source))) return null;
      let tab: Tab;
      let queryCounter = s.queryCounter;
      if (source.kind === "query") {
        queryCounter += 1;
        tab = {
          id: newId(),
          kind: "query",
          connectionId: source.connectionId,
          title: `Query ${queryCounter}`,
        };
      } else {
        tab = {
          id: newId(),
          kind: source.kind,
          connectionId: source.connectionId,
          table: { ...source.table },
          title: source.title,
        };
        copyTableState(source.id, tab.id);
      }
      const tabs = [...s.tabs];
      tabs.splice(index + 1, 0, tab);
      set({ tabs, activeId: tab.id, queryCounter });
      return tab.id;
    },

    close: (id) => void get().requestClose([id]),

    closeOthers: (id) => {
      const kept = get().tabs.find((t) => t.id === id);
      if (!kept) return;
      // The kept tab is the only survivor of its workspace, so it becomes active once the others are
      // gone (now, or when the unsaved-changes dialog is confirmed). `pickNeighbour` alone would
      // not pick it when another workspace's tab was active.
      // In a split workspace: the other tabs of the kept tab's group.
      get().requestClose(
        scopeTabs(get(), kept.connectionId, kept)
          .filter((t) => t.id !== id)
          .map((t) => t.id),
        id,
      );
    },

    closeToRight: (id) => {
      const tab = get().tabs.find((t) => t.id === id);
      if (!tab) return;
      const tabs = scopeTabs(get(), tab.connectionId, tab);
      get().requestClose(tabs.slice(tabs.indexOf(tab) + 1).map((t) => t.id));
    },

    closeAll: (connectionId) => {
      const s = get();
      void get().requestClose(workspaceTabs(s.tabs, scopeOf(s, connectionId)).map((t) => t.id));
    },

    requestClose: (ids, activateAfter) => {
      const s = get();
      if (s.closeRequest) return false;
      const wanted = new Set(ids);
      const targets = s.tabs.filter((t) => wanted.has(t.id));
      if (targets.some((tab) => blockWhileCommitting(tab.connectionId))) return false;
      if (targets.length > 0) {
        const request = buildRequest("tabs", targets);
        if (request) {
          set({ closeRequest: activateAfter ? { ...request, activateAfter } : request });
          return false;
        }
        get().forceClose(targets.map((t) => t.id));
      }
      if (activateAfter) get().activate(activateAfter);
      return true;
    },

    requestCloseConnection: (connectionId, opts = {}) => {
      const s = get();
      if (s.closeRequest || s.transferring?.tab.connectionId === connectionId) return false;
      if (blockWhileCommitting(connectionId)) return false;
      const targets = s.tabs.filter((t) => t.connectionId === connectionId);
      const request = buildRequest("tabs", targets, [
        ...dirtyTabs(targets),
        ...connectionWork(new Set([connectionId])),
      ]);
      if (request) {
        set({
          closeRequest: {
            ...request,
            connectionId,
            ...(opts.keepTabs ? { keepTabs: true } : {}),
            ...(opts.onConfirm ? { onConfirm: opts.onConfirm } : {}),
          },
        });
        return false;
      }
      if (opts.keepTabs) return true;
      opts.beforeClose?.();
      if (targets.length > 0) get().forceClose(targets.map((t) => t.id));
      return true;
    },

    requestWindowClose: (drafts) => {
      const s = get();
      if (s.transferring || s.closeRequest?.kind === "window") return false;
      if (blockWhileWindowCommitting()) return false;
      const hooks = windowCloseHooks;
      if (drafts === undefined && hooks?.hasDraftsToSave(s.tabs)) {
        hooks.closeAfterSave();
        return false;
      }
      const request = buildRequest(
        "window",
        s.tabs,
        [...dirtyTabs(s.tabs, drafts), ...connectionWork(), ...windowOnlyWork()],
        drafts,
      );
      if (!request) return true;
      if (drafts === undefined) hooks?.save();
      set({ closeRequest: request });
      return false;
    },

    confirmClose: () => {
      const { closeRequest: request, tabs } = get();
      if (!request) return null;
      const blocked =
        request.kind === "window"
          ? blockWhileWindowCommitting()
          : request.connectionId !== undefined
            ? blockWhileCommitting(request.connectionId)
            : tabs.some(
                (tab) => request.ids.includes(tab.id) && blockWhileCommitting(tab.connectionId),
              );
      if (blocked) {
        set({ closeRequest: null });
        return null;
      }
      const current = refreshCloseRequest(request, tabs);
      if (hasUnapprovedWork(request, current)) {
        set({ closeRequest: { ...current, reconfirm: true } });
        return null;
      }
      set({ closeRequest: null });
      if (current.kind === "window") return current;
      current.onConfirm?.();
      if (current.keepTabs) return current;
      for (const hook of [...confirmedCloseHooks]) hook(current);
      get().forceClose(current.ids);
      if (current.activateAfter) get().activate(current.activateAfter);
      return current;
    },

    completeWindowClose: (approved) => {
      const { closeRequest, tabs, transferring } = get();
      if (approved.kind !== "window" || closeRequest || transferring) return false;
      if (blockWhileWindowCommitting()) return false;
      const current = refreshCloseRequest(approved, tabs);
      if (hasUnapprovedWork(approved, current)) {
        set({ closeRequest: { ...current, reconfirm: true } });
        return false;
      }
      for (const hook of [...confirmedCloseHooks]) hook(current);
      return true;
    },

    cancelClose: (opts) => {
      const { closeRequest } = get();
      set({ closeRequest: null });
      if (closeRequest && opts?.resumeOwnedDialogs) {
        for (const hook of [...cancelledCloseHooks]) hook(closeRequest);
      }
    },

    forceClose: (ids, opts) => {
      const closing = new Set(ids);
      const s = get();
      const removed = s.tabs.filter((t) => closing.has(t.id));
      if (removed.length === 0) return;
      dropTabState(removed.map((t) => t.id));
      set({
        tabs: s.tabs.filter((t) => !closing.has(t.id)),
        activeId: pickNeighbour(s.tabs, s.activeId, closing, s.splits),
        ...(opts?.keepHistory === false
          ? {}
          : { closed: [...s.closed, ...removed].slice(-MAX_CLOSED) }),
      });
    },

    holdForMove: (id) => {
      const before = get();
      const index = before.tabs.findIndex((t) => t.id === id);
      const tab = before.tabs[index];
      if (!tab || before.transferring || before.closeRequest) return null;
      const closing = new Set([id]);
      set({
        transferring: { tab, index },
        tabs: before.tabs.filter((t) => t.id !== id),
        activeId: pickNeighbour(before.tabs, before.activeId, closing, before.splits),
      });
      const held = get();
      const heldConnection = useConnectionsStore.getState().activeId;
      let selectionChanged = false;
      const watchSelection = (
        current: Pick<TabsState, "activeId">,
        previous: Pick<TabsState, "activeId">,
      ) => {
        if (current.activeId !== previous.activeId) selectionChanged = true;
      };
      const stopWatchingTabs = useTabsStore.subscribe(watchSelection);
      const stopWatchingConnections = useConnectionsStore.subscribe(watchSelection);
      return (moved) => {
        stopWatchingTabs();
        stopWatchingConnections();
        const current = get();
        const transferring = current.transferring?.tab;
        if (transferring?.id !== id) return;
        if (moved) {
          dropTabState([id]);
          set({ transferring: null });
          return;
        }

        const tabs = [...current.tabs];
        const next = before.tabs[index + 1];
        const nextIndex = next ? tabs.findIndex((t) => t.id === next.id) : -1;
        tabs.splice(nextIndex >= 0 ? nextIndex : Math.min(index, tabs.length), 0, transferring);
        const connectionId = transferring.connectionId;
        const split = before.splits[connectionId];
        // Returning to the same tab or empty workspace is still a deliberate selection.
        const restoreActive =
          !selectionChanged &&
          current.activeId === held.activeId &&
          useConnectionsStore.getState().activeId === heldConnection;
        set({
          tabs,
          transferring: null,
          ...(restoreActive ? { activeId: before.activeId } : {}),
          ...(restoreActive &&
          current.history === held.history &&
          current.historyIndex === held.historyIndex
            ? { history: before.history, historyIndex: before.historyIndex }
            : {}),
          ...(split && current.splits[connectionId] === held.splits[connectionId]
            ? { splits: { ...current.splits, [connectionId]: split } }
            : {}),
        });
      };
    },

    closeForConnection: (connectionId) => {
      const s = get();
      const closing = new Set(
        s.tabs.filter((t) => t.connectionId === connectionId).map((t) => t.id),
      );
      dropTabState([...closing]);
      let closeRequest = s.closeRequest;
      if (closeRequest?.connectionId === connectionId) {
        closeRequest = null;
      } else if (closeRequest) {
        const ids = closeRequest.ids.filter((id) => !closing.has(id));
        const dirty = closeRequest.dirty.filter(
          (entry) => entry.connectionId !== connectionId && entry.workspaceId !== connectionId,
        );
        if (dirty.length === 0) closeRequest = null;
        else if (
          ids.length !== closeRequest.ids.length ||
          dirty.length !== closeRequest.dirty.length
        ) {
          closeRequest = {
            ...closeRequest,
            ids,
            dirty,
            total: dirty.reduce((n, d) => n + d.count, 0),
          };
        }
      }
      set({
        tabs: s.tabs.filter((t) => !closing.has(t.id)),
        activeId: pickNeighbour(s.tabs, s.activeId, closing),
        closed: s.closed.filter((t) => t.connectionId !== connectionId),
        closeRequest,
      });
    },

    retargetConnection: (oldId, newId) => {
      if (oldId === newId) return;
      const retarget = (t: Tab): Tab =>
        t.connectionId === oldId ? { ...t, connectionId: newId } : t;
      set((s) => {
        const split = s.splits[oldId];
        const splits = { ...s.splits };
        delete splits[oldId];
        if (split) splits[newId] = split;
        return {
          tabs: s.tabs.map(retarget),
          transferring:
            s.transferring?.tab.connectionId === oldId
              ? { ...s.transferring, tab: retarget(s.transferring.tab) }
              : s.transferring,
          closed: s.closed.map(retarget),
          ...(split ? { splits } : {}),
        };
      });
    },

    setDirty: (id, dirty) =>
      set((s) => {
        const tab = s.tabs.find((t) => t.id === id);
        if (!tab || tab.kind !== "query" || (tab.dirty ?? false) === dirty) return s;
        return { tabs: s.tabs.map((t) => (t.id === id ? { ...tab, dirty } : t)) };
      }),

    activate: (id) => set((s) => (s.tabs.some((t) => t.id === id) ? { activeId: id } : s)),

    navigate: (id) => navigateTab(get(), set, id),

    clearActive: () => set((s) => (s.activeId === null ? s : { activeId: null })),

    activateIndex: (index, connectionId) => {
      const s = get();
      const tabs = scopeTabs(s, scopeOf(s, connectionId));
      const i = index >= 9 ? tabs.length - 1 : Math.min(index, tabs.length - 1);
      navigateTab(s, set, tabs[i]?.id);
    },

    next: (connectionId) => {
      const s = get();
      const tabs = scopeTabs(s, scopeOf(s, connectionId));
      if (tabs.length === 0) return;
      const i = tabs.findIndex((t) => t.id === s.activeId);
      navigateTab(s, set, tabs[(i + 1) % tabs.length]?.id);
    },

    prev: (connectionId) => {
      const s = get();
      const tabs = scopeTabs(s, scopeOf(s, connectionId));
      if (tabs.length === 0) return;
      const i = tabs.findIndex((t) => t.id === s.activeId);
      navigateTab(s, set, tabs[(i - 1 + tabs.length) % tabs.length]?.id);
    },

    move: (from, to) =>
      set((s) => {
        if (from === to || from < 0 || to < 0 || from >= s.tabs.length || to >= s.tabs.length)
          return s;
        const tabs = [...s.tabs];
        const [moved] = tabs.splice(from, 1);
        tabs.splice(to, 0, moved!);
        return { tabs };
      }),

    reopenClosed: (connectionId) => {
      const before = get();
      if (before.closeRequest || before.transferring) return;
      const tab = [...before.closed]
        .reverse()
        .find((entry) => connectionId === undefined || entry.connectionId === connectionId);
      if (!tab) return;
      if (connectionId !== undefined) {
        const connections = useConnectionsStore.getState();
        if (
          connections.byId[connectionId]?.status !== "connected" ||
          tabConnectionTransitioning(connections, tab) ||
          !prepareNewQueryTab(connectionId)
        )
          return;
      }
      set((s) => {
        const index = s.closed.lastIndexOf(tab);
        if (index < 0 || s.closeRequest || s.transferring) return s;
        let restored: Tab;
        // The query editor keeps its buffer in the closed-tab history along with the saved state.
        if (tab.kind === "query") restored = { ...tab, dirty: tab.dirty ?? false };
        else if (isTableTab(tab)) {
          const { preview: _preview, ...rest } = tab;
          restored = rest;
        } else restored = tab;
        return {
          closed: s.closed.filter((_, position) => position !== index),
          tabs: s.tabs.some((t) => t.id === tab.id) ? s.tabs : [...s.tabs, restored],
          activeId: tab.id,
        };
      });
    },

    rename: (id, title) =>
      set((s) => {
        const name = title.trim();
        const tab = s.tabs.find((t) => t.id === id);
        if (!tab || !name || tab.title === name) return s;
        return { tabs: s.tabs.map((t) => (t.id === id ? { ...t, title: name } : t)) };
      }),

    splitRight: (id) => {
      const s = get();
      const source = s.tabs.find((t) => t.id === (id ?? s.activeId));
      if (!source || !stageTabDrafts([], s.activeId)) return null;
      const copyId = newId();
      let copy: Tab;
      let queryCounter = s.queryCounter;
      if (source.kind === "query") {
        queryCounter += 1;
        copy = {
          id: copyId,
          kind: "query",
          connectionId: source.connectionId,
          title: `Query ${queryCounter}`,
        };
      } else if (isTableTab(source)) {
        copy = {
          id: copyId,
          kind: source.kind,
          connectionId: source.connectionId,
          table: { ...source.table },
          title: source.title,
        };
      } else copy = { ...source, id: copyId };
      const split = s.splits[source.connectionId];
      const left = split?.shown[0] ?? (groupOf(s.splits, source) === 0 ? source.id : null);
      set({
        tabs: [...s.tabs, copy],
        activeId: copyId,
        queryCounter,
        splits: {
          ...s.splits,
          [source.connectionId]: {
            right: [...(split?.right ?? []), copyId],
            shown: [left, copyId],
          },
        },
      });
      return copyId;
    },

    moveToGroup: (id, group, before) => {
      const s = get();
      const tab = s.tabs.find((t) => t.id === id);
      if (!tab) return;
      const connectionId = tab.connectionId;
      const split = s.splits[connectionId] ?? { right: [], shown: [null, null] };
      const own = workspaceTabs(s.tabs, connectionId);
      if (group === 1 && own.length < 2) return;
      if (
        (s.activeId !== id || groupOf(s.splits, tab) !== group) &&
        !stageTabDrafts([], s.activeId)
      )
        return;
      const right =
        group === 1
          ? [...split.right.filter((r) => r !== id), id]
          : split.right.filter((r) => r !== id);
      // Strip position: in front of `before`, else after the target group's last tab.
      const rest = s.tabs.filter((t) => t.id !== id);
      const inTarget = (t: Tab) =>
        t.connectionId === connectionId && right.includes(t.id) === (group === 1) && t.id !== id;
      let at: number;
      const beforeIndex = before ? rest.findIndex((t) => t.id === before) : -1;
      if (beforeIndex >= 0) at = beforeIndex;
      else {
        let last = -1;
        rest.forEach((t, i) => {
          if (inTarget(t)) last = i;
        });
        at = last >= 0 ? last + 1 : rest.length;
      }
      const tabs = [...rest.slice(0, at), tab, ...rest.slice(at)];
      // Leaving a workspace that was not split: the left group keeps showing the active tab.
      const shown: [string | null, string | null] = [
        split.shown[0] ?? (s.activeId !== id ? s.activeId : null),
        split.shown[1],
      ];
      shown[group] = id;
      set({
        tabs,
        activeId: id,
        splits: { ...s.splits, [connectionId]: { right, shown } },
      });
    },

    unsplit: (connectionId) =>
      set((s) => {
        if (!s.splits[connectionId]) return s;
        const splits = { ...s.splits };
        delete splits[connectionId];
        return { splits };
      }),

    back: () => {
      const s = get();
      const i = historyTarget(s, useConnectionsStore.getState(), -1);
      navigateTab(s, set, s.history[i], i);
    },

    forward: () => {
      const s = get();
      const i = historyTarget(s, useConnectionsStore.getState(), 1);
      navigateTab(s, set, s.history[i], i);
    },

    restoreTabs: (restored, layout) =>
      set((s) => {
        const known = new Set(s.tabs.map((t) => t.id));
        const added = restored.filter((t) => !known.has(t.id));
        if (added.length === 0) return s;
        const existing = layout && s.splits[layout.connectionId];
        const split =
          layout &&
          (existing
            ? { right: [...existing.right, ...layout.split.right], shown: existing.shown }
            : workspaceTabs(s.tabs, layout.connectionId).length === 0
              ? layout.split
              : undefined);
        return {
          tabs: [...s.tabs, ...added],
          queryCounter: Math.max(s.queryCounter, maxQueryNumber(added)),
          ...(layout && split ? { splits: { ...s.splits, [layout.connectionId]: split } } : {}),
        };
      }),
  })),
);

export function useActiveTab(): Tab | null {
  return useTabsStore((s) => s.tabs.find((t) => t.id === s.activeId) ?? null);
}

/** Subscribes to transitions even when the tabs and history have not changed. */
export function useTabHistoryAvailability(): { back: boolean; forward: boolean } {
  const connections = useConnectionsStore(
    useShallow(({ byId, disconnecting }) => ({ byId, disconnecting })),
  );
  return useTabsStore(
    useShallow((s) => ({ back: canGoBack(s, connections), forward: canGoForward(s, connections) })),
  );
}
