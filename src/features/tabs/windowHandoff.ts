import { toast } from "sonner";
import { isCommitting } from "@/features/commit/store";
import { hasEditableQuickLook } from "@/features/datagrid/quicklook/windowContext";
import { hasCellDraft } from "@/features/datagrid/useDraftWork";
import { getEditorState } from "@/features/editor/editorStates";
import { pauseFileAutoSavesForClose, pauseQueryFileWrites } from "@/features/editor/fileAutoSave";
import { activeEditorKey, hasSplitDraft, isSplitOpen, splitKey } from "@/features/editor/split";
import { ensureNativeUnsavedGuard, requestWindowClose } from "@/hooks/useUnsavedGuard";
import { ipc, toIpcError, type Conjunction, type SortSpec, type WindowHandoff } from "@/lib/ipc";
import { isTauri } from "@/lib/ipc/transport";
import { focusWelcomeWindow } from "@/lib/windowDriver";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { getQueryTab } from "@/stores/queryTabs";
import { parseTab, type SessionTab, type SessionWorkspace } from "@/stores/session";
import { useTableTabsStore, type FilterRowSpec, type TableTabState } from "@/stores/tableTabs";
import { dirtyTabs, isTableTab, unsavedCount, useTabsStore, type Tab } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { shapedWindows, useWindowShape } from "@/stores/windowShape";

/**
 * Multi-window (TablePlus: File ▸ New Workspace ⌘N, "Open in New Window" on a connection, Window ▸
 * Move Tab to New Window). Every window has its own renderer stores and its own connections: a
 * new window connects again to the profile, with what to open handed over through the backend
 * (`WindowHandoff`, parked under the new window's label until its renderer takes it). A moved
 * tab travels in the saved-session tab format, so it is rebuilt like a restored tab.
 */

export const MAIN_WINDOW = "main";

/** A query tab's live buffer, as the session saves it. */
export interface HandoffQuery {
  text: string;
  cursor: number;
  filePath: string | null;
  fileRevision?: string | null;
  headOf?: string | null;
  split?: { sql: string; cursor: number; focused: boolean };
}

/** A table tab's filter bar and explicit sort as they travel to the new window. */
interface HandoffTableState {
  filters: readonly FilterRowSpec[];
  filtersVisible: boolean;
  conjunction?: Conjunction;
  filterDraft?: TableTabState["filterDraft"];
  sort?: readonly SortSpec[];
}

/** The live tab's filters, draft and sort. Null means it has no state yet. */
function liveTableState(tabId: string): HandoffTableState | null {
  const slice = useTableTabsStore.getState().slices[tabId];
  if (!slice) return null;
  return {
    filters: slice.filters,
    filtersVisible: slice.filtersVisible,
    conjunction: slice.conjunction,
    filterDraft: slice.filterDraft,
    sort: slice.sort,
  };
}

/**
 * A tab in the saved-session format. A table tab carries the given table state or its own state
 * from the table-tab store. An explicit null describes a table without state to transfer.
 */
export function handoffTab(
  tab: Tab,
  query?: HandoffQuery,
  tableState?: HandoffTableState | null,
): SessionTab {
  if (tab.kind === "tool")
    return { kind: "tool", tool: tab.tool, title: tab.title, params: tab.params ?? null };
  if (isTableTab(tab)) {
    const view = tableState === undefined ? liveTableState(tab.id) : tableState;
    return {
      kind: "table",
      table: { ...tab.table },
      view: tab.kind,
      ...(tab.kind === "structure" && tab.section === "indexes" ? { section: tab.section } : {}),
      title: tab.title,
      ...(view
        ? {
            filters: view.filters.map((f) => ({ ...f })),
            filtersVisible: view.filtersVisible,
            ...(view.conjunction === "or" ? { conjunction: "or" as const } : {}),
            ...(view.filterDraft
              ? {
                  filterDraft: {
                    rows: view.filterDraft.rows.map((row) => ({ ...row })),
                    conjunction: view.filterDraft.conjunction,
                  },
                }
              : {}),
            ...(view.sort?.length ? { sort: view.sort.map((term) => ({ ...term })) } : {}),
          }
        : {}),
    };
  }
  const q = query ?? { text: "", cursor: 0, filePath: null };
  // A clean file tab reopens from its file; anything else carries its text.
  const keep = q.filePath === null || tab.dirty === true;
  return {
    kind: "query",
    title: tab.title,
    sql: keep ? q.text : null,
    filePath: q.filePath,
    ...(q.filePath && q.fileRevision ? { fileRevision: q.fileRevision } : {}),
    ...(q.headOf ? { headOf: q.headOf } : {}),
    cursor: Math.max(0, Math.min(q.cursor, q.text.length)),
    ...(q.split ? { split: q.split } : {}),
  };
}

/** The database override a destination uses for this connection. SQLite opens its profile's file. */
export function handoffDatabase(info: OpenConnection["info"]): string | null {
  return info.driver === "sqlite" ? null : info.currentDatabase;
}

/** What the new window opens: the tab's connection (profile, database, schema) and the tab. */
export function buildHandoff(
  conn: Pick<OpenConnection, "info" | "currentSchema">,
  tab: Tab | null = null,
  query?: HandoffQuery,
): WindowHandoff {
  return {
    profileId: conn.info.profileId,
    database: handoffDatabase(conn.info),
    schema: conn.currentSchema,
    tab: tab ? handoffTab(tab, query) : null,
  };
}

/** The workspace a received handoff describes (null: an empty window). */
export function handoffWorkspace(handoff: WindowHandoff | null): SessionWorkspace | null {
  if (!handoff?.profileId) return null;
  const tab = handoff.tab === null || handoff.tab === undefined ? null : parseTab(handoff.tab);
  return {
    profileId: handoff.profileId,
    open: true,
    database: handoff.database,
    schema: handoff.schema,
    tabs: tab ? [tab] : [],
    activeTab: tab ? 0 : null,
  };
}

/**
 * Why a tab cannot move to another window, or null: staged row edits, staged structure changes
 * and staged result edits live in this window's stores and would be lost. (A query's unsaved text
 * moves with it.)
 */
export function moveRefusal(tab: Tab): string | null {
  if (useConnectionsStore.getState().byId[tab.connectionId]?.switchingDatabase)
    return "Wait for the database switch to finish.";
  if (hasEditableQuickLook(tab.id)) return `Close Quick Look for “${tab.title}” before moving it.`;
  if (hasCellDraft(tab.id))
    return `Finish or cancel the cell edit in “${tab.title}” before moving it.`;
  const running = dirtyTabs([tab])[0]?.running === true;
  const movingDrafts =
    tab.kind === "query" ? Number(!!tab.dirty) + Number(hasSplitDraft(tab.id)) : 0;
  const pending = unsavedCount(tab) - movingDrafts - Number(running);
  if (running && pending <= 0)
    return `“${tab.title}” is still running: wait for it to finish first.`;
  if (pending <= 0) return null;
  return `“${tab.title}” has ${pending} uncommitted change${pending === 1 ? "" : "s"}: commit or discard ${pending === 1 ? "it" : "them"} first.`;
}

const errorText = (e: unknown) => toIpcError(e).message;

let moveInProgress = false;

/** Leave time for the source decision before the destination's 30-second deadline. */
const MOVE_FILE_WRITE_TIMEOUT_MS = 20_000;

async function waitForMoveWrites(drained: Promise<unknown>): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      drained,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error("The tab is still saving its file. Try moving it again later.")),
          MOVE_FILE_WRITE_TIMEOUT_MS,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

let openingWelcome: Promise<boolean> | null = null;

async function focusOrOpenWindow(): Promise<boolean> {
  try {
    if (shapedWindows) {
      if (useWindowShape.getState().shape === "welcome") return true;
      if (await focusWelcomeWindow()) return true;
    }
    await ipc.windows.open(null, shapedWindows);
    return true;
  } catch (e) {
    toast.error("Could not open a new window", { description: errorText(e) });
    return false;
  }
}

/**
 * File ▸ New Workspace (⌘N / Ctrl+N) opens the connection list. On macOS and Windows, an open
 * Welcome window comes to the front, or the backend builds it. Repeated requests from the same
 * workspace share that open until its focus or build finishes.
 */
export function openNewWindow(): Promise<boolean> {
  if (!shapedWindows) return focusOrOpenWindow();
  openingWelcome ??= focusOrOpenWindow().finally(() => {
    openingWelcome = null;
  });
  return openingWelcome;
}

/**
 * A workspace window's connection list is the Welcome window (macOS, like TablePlus), never the
 * list drawn inside it: asked for (the rail's +, ⇧⌘K, the palette) while a connection is open,
 * the Welcome window comes up and this window keeps its workspace. True when it did. The browser
 * mock has one window, and a window with nothing open is the Welcome window itself.
 */
export function showListInWelcomeWindow(): boolean {
  if (!shapedWindows || !isTauri()) return false;
  if (useWindowShape.getState().shape !== "workspace") return false;
  if (useConnectionsStore.getState().activeId === null) return false;
  void openNewWindow();
  return true;
}

/**
 * Whether this window is the macOS Welcome window of a native build: what is picked in its list
 * may open in a workspace window (`routeProfileToWorkspace`).
 */
export function isWelcomeWindow(): boolean {
  return shapedWindows && isTauri() && useWindowShape.getState().shape === "welcome";
}

/**
 * A connection picked in the Welcome window while a workspace window is open (TablePlus: a new
 * workspace in the same window): that window opens the profile and comes to the front, and the
 * Welcome window closes. Resolves false when no window holds a connection (or it could not be
 * asked): the Welcome window opens the profile itself and becomes the workspace window.
 */
export async function routeProfileToWorkspace(
  profileId: string,
  close: () => Promise<unknown> = requestWindowClose,
): Promise<boolean> {
  let label: string | null;
  try {
    label = await ipc.windows.routeProfile(profileId);
  } catch (e) {
    console.warn("[window] could not hand the connection to a workspace window", e);
    return false;
  }
  if (label === null) return false;
  await close();
  return true;
}

/** "Open in New Window" on a connection: a new window connects to it. */
export async function openProfileInNewWindow(
  profileId: string,
  database: string | null = null,
): Promise<boolean> {
  try {
    await ipc.windows.open({ profileId, database, schema: null, tab: null });
    return true;
  } catch (e) {
    toast.error("Could not open a new window", { description: errorText(e) });
    return false;
  }
}

/**
 * Window ▸ Move Tab to New Window: the tab (default: the active one) reopens in a new window on
 * its connection's profile and database, and leaves this one once the destination is ready.
 * The source remains editable during connection setup. If its tab changes during setup, retry
 * from the source so nothing unprepared is removed or made editable in two windows.
 */
export async function moveTabToNewWindow(tabId?: string | null): Promise<boolean> {
  const tabs = useTabsStore.getState();
  const tab = tabs.tabs.find((t) => t.id === (tabId ?? tabs.activeId));
  if (!tab || moveInProgress) return false;
  const conn = useConnectionsStore.getState().byId[tab.connectionId];
  if (!conn) return false;
  const refusal = isCommitting(tab.connectionId)
    ? "Wait for the commit to finish."
    : moveRefusal(tab);
  if (refusal) {
    toast.error("Cannot move the tab", { description: refusal });
    return false;
  }
  const state = tab.kind === "query" ? getEditorState(tab.id) : null;
  const secondaryKey = splitKey(tab.id);
  const splitOpen = tab.kind === "query" && isSplitOpen(tab.id);
  const secondaryState = splitOpen ? getEditorState(secondaryKey) : null;
  const tableState = isTableTab(tab) ? useTableTabsStore.getState().slices[tab.id] : undefined;
  const query: HandoffQuery | undefined =
    tab.kind === "query"
      ? {
          text: state?.doc.toString() ?? "",
          cursor: state?.selection.main.head ?? 0,
          filePath: getQueryTab(tab.id).filePath,
          fileRevision: getQueryTab(tab.id).fileRevision,
          headOf: getQueryTab(tab.id).headOf,
          ...(splitOpen
            ? {
                split: {
                  sql: secondaryState?.doc.toString() ?? "",
                  cursor: secondaryState?.selection.main.head ?? 0,
                  focused: activeEditorKey(tab.id) === secondaryKey,
                },
              }
            : {}),
        }
      : undefined;
  const moveId = crypto.randomUUID();
  let child: string | null = null;
  let resumeAutoSaves: (() => void) | undefined;
  let resumeWrites: (() => void) | undefined;
  let settleSource: ((moved: boolean) => void) | null = null;
  let moved = false;
  moveInProgress = true;
  try {
    // A scheduled autosave can invalidate the file revision while the destination prepares.
    if (query) resumeAutoSaves = pauseFileAutoSavesForClose([tab.id]);
    child = await ipc.windows.open(buildHandoff(conn, tab, query), false, moveId, tab.connectionId);
    if (query) {
      const writes = pauseQueryFileWrites(tab.id);
      resumeWrites = writes.resume;
      await waitForMoveWrites(writes.drained);
    }
    const source = useTabsStore.getState();
    const liveTab = source.tabs.find((candidate) => candidate.id === tab.id);
    const liveConnection = useConnectionsStore.getState().byId[tab.connectionId];
    const liveEditor = query ? getEditorState(tab.id) : null;
    const liveSecondary = splitOpen ? getEditorState(secondaryKey) : null;
    const liveTable = isTableTab(tab) ? useTableTabsStore.getState().slices[tab.id] : undefined;
    const lateRefusal = moveRefusal(tab);
    if (
      liveTab !== tab ||
      liveConnection?.info.profileId !== conn.info.profileId ||
      liveConnection.info.currentDatabase !== conn.info.currentDatabase ||
      liveConnection.currentSchema !== conn.currentSchema ||
      liveEditor?.doc !== state?.doc ||
      liveEditor?.selection.main.head !== state?.selection.main.head ||
      (query &&
        (getQueryTab(tab.id).filePath !== query.filePath ||
          getQueryTab(tab.id).fileRevision !== query.fileRevision ||
          getQueryTab(tab.id).headOf !== query.headOf)) ||
      (query && isSplitOpen(tab.id) !== splitOpen) ||
      (query?.split && (activeEditorKey(tab.id) === secondaryKey) !== query.split.focused) ||
      liveSecondary?.doc !== secondaryState?.doc ||
      liveSecondary?.selection.main.head !== secondaryState?.selection.main.head ||
      liveTable?.filters !== tableState?.filters ||
      liveTable?.filtersVisible !== tableState?.filtersVisible ||
      liveTable?.conjunction !== tableState?.conjunction ||
      (liveTable?.filterDraft ?? null) !== (tableState?.filterDraft ?? null) ||
      liveTable?.sort !== tableState?.sort ||
      isCommitting(tab.connectionId) ||
      lateRefusal
    ) {
      throw new Error(
        lateRefusal ?? "The tab changed while the window was opening. Try moving it again.",
      );
    }
    settleSource = source.holdForMove(tab.id);
    if (!settleSource) throw new Error("Finish closing the tab before moving it.");
    if (!(await ensureNativeUnsavedGuard()))
      throw new Error("Could not protect the tab during the move.");
    moved = await ipc.windows.finishTabMove(child, moveId, true);
    if (!moved) throw new Error("The destination closed before it could take the tab.");
    return true;
  } catch (e) {
    toast.error("Could not move the tab to a new window", { description: errorText(e) });
    return false;
  } finally {
    settleSource?.(moved);
    resumeWrites?.();
    resumeAutoSaves?.();
    moveInProgress = false;
    if (child && !moved)
      void ipc.windows.finishTabMove(child, moveId, false).catch(() => undefined);
  }
}

let labelPromise: Promise<string> | null = null;

/** This window's label (cached; "main" when it cannot be told). */
export function windowLabel(): Promise<string> {
  labelPromise ??= ipc.windows.label().catch(() => MAIN_WINDOW);
  return labelPromise;
}

/** Test-only: forget the cached label. */
export function resetWindowLabelForTests(): void {
  labelPromise = null;
}

/**
 * Tells the backend which connections this window owns whenever that changes, so they are closed
 * with the window. Returns the uninstall function.
 */
export function installConnectionClaims(
  report: (ids: string[]) => Promise<void> = ipc.windows.setConnections,
): () => void {
  let sent: string | null = null;
  const sync = () => {
    const { order, disconnecting } = useConnectionsStore.getState();
    const ids = Array.from(new Set([...order, ...disconnecting])).sort();
    const key = ids.join(",");
    if (key === sent) return;
    sent = key;
    void report(ids).catch(() => {
      if (sent === key) sent = null;
    });
  };
  sync();
  return useConnectionsStore.subscribe(sync);
}

/** Split Right (⇧⌘D outside the SQL editor): the active tab's copy in the right group. */
export function splitRight(): void {
  const tabs = useTabsStore.getState();
  if (!tabs.activeId) return;
  tabs.splitRight(tabs.activeId);
  useUiStore.getState().setView("workspace");
}
