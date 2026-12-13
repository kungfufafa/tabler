import { toast } from "sonner";
import { getEditorState, subscribeEditor } from "@/features/editor/editorStates";
import {
  activeEditorKey,
  hasSplitDraft,
  isSplitOpen,
  splitKey,
  useSplitStore,
} from "@/features/editor/split";
import { persistsToolTab } from "@/features/tabs/toolTabs";
import { railOrder } from "@/features/tabs/workspaces";
import { closeWindowNow, pendingQuitRequest } from "@/hooks/useUnsavedGuard";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import { ipc, isMock } from "@/lib/ipc";
import { lastShownTab } from "./activeSync";
import {
  clearWindowRecovery,
  commitWindowRecoveries,
  windowRecoveryClaimIsCurrent,
  writeWindowRecovery,
  type WindowRecoveryCheckpoint,
  type WindowRecoveryClaim,
} from "./closedWindowSessions";
import { useConnectionsStore } from "./connections";
import { getPrefs, usePrefsStore } from "./prefs";
import { getQueryTab, useQueryTabsStore } from "./queryTabs";
import {
  buildSession,
  keepsQueryText,
  parseSession,
  serializeWorkspace,
  SESSION_KEY,
  workspaceKey,
  type LiveQueryTab,
  type Session,
  type SessionTab,
  type SessionWorkspace,
} from "./session";
import { useTableTabsStore } from "./tableTabs";
import {
  retainedTabs,
  setWindowCloseHooks,
  useTabsStore,
  workspaceTabs,
  type SavedQueryDraft,
  type Tab,
} from "./tabs";
import { useWindowShape } from "./windowShape";

/**
 * Keeps the saved session (see `session.ts`) in step with the app: every change to the open
 * workspaces, their tabs, a query buffer or its caret schedules a debounced write to the app DB
 * settings (`session`); leaving the page or closing the window writes right away.
 */

export const SESSION_SAVE_DEBOUNCE_MS = 500;
/** How long closing the window waits for the session write before asking about the drafts. */
export const SESSION_CLOSE_TIMEOUT_MS = 2_000;
/** The browser mock's settings live in memory; this mirror lets `pnpm dev:mock` restore too. */
export const MOCK_SESSION_LOCAL_KEY = "tabler.mock.session";

/** Workspaces from the stored session that are not live (not reconnected yet, or failed). */
let remembered: SessionWorkspace[] = [];
/** Saved tabs that are still pending after their database has become live. */
const pendingRememberedTabs = new WeakSet<SessionWorkspace>();

/**
 * A saved workspace being restored: its entry stands in for a newly opened workspace or is
 * saved alongside the live tabs when the connection was already open.
 */
export interface RestoreToken {
  readonly ws: SessionWorkspace;
  readonly savedEntry: SessionWorkspace | undefined;
  readonly known: ReadonlySet<string>;
  readonly appendToLive: boolean;
  readonly fromRecovery: boolean;
  readonly settled: Promise<void>;
  readonly finish: () => void;
  selectedTab: string | null;
  connectionId: string | null;
  database?: string | null;
}
const restoring: RestoreToken[] = [];
let lastWritten: string | null = null;
let sessionWrite: Promise<string | null> = Promise.resolve(null);
let timer: ReturnType<typeof setTimeout> | null = null;
let teardown: (() => void) | null = null;
type SessionWriter =
  { kind: "primary" } | { kind: "secondary"; instanceId: string; recoveryId: string };
let writer: SessionWriter | null = null;
let retiredRecovery: string | null = null;
let lastSecondarySave: { id: string; session: Session } | null = null;

export interface RestoredRecoveryTab {
  id: string;
  sourceIndex: number;
}

interface RestoredRecovery {
  tabs: readonly RestoredRecoveryTab[];
  unreadableFileIndexes: readonly number[];
  checkpointAttempted: boolean;
}

const restoredRecoveries = new Map<WindowRecoveryClaim, RestoredRecovery>();

function readMockLocal(): unknown {
  try {
    const raw = globalThis.localStorage?.getItem(MOCK_SESSION_LOCAL_KEY);
    return raw ? (JSON.parse(raw) as unknown) : null;
  } catch {
    return null;
  }
}

function writeMockLocal(json: string): void {
  try {
    globalThis.localStorage?.setItem(MOCK_SESSION_LOCAL_KEY, json);
  } catch {
    // Storage unavailable or full: the mock only loses its restore.
  }
}

/** A failed read is distinct from an empty session so the caller cannot overwrite saved drafts. */
export async function loadSession(): Promise<Session | null> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const stored = (await ipc.settings.get())[SESSION_KEY];
      return parseSession(stored ?? (isMock ? readMockLocal() : null));
    } catch (error) {
      if (attempt === 1) console.warn("[session] load failed", error);
    }
  }
  const local = isMock ? readMockLocal() : null;
  if (local !== null) return parseSession(local);
  const locale = resolveUiLocale(getPrefs().uiLanguage);
  toast.warning(uiText("Could not load the previous session", locale), {
    description: uiText("Save open queries to files until you can restart Tabler.", locale),
  });
  return null;
}

/**
 * The remembered (not live) workspace of a profile: the one on `database` when there is one (a
 * profile can have a workspace per database), else its first. With `exact` only the one on
 * `database` counts, never another database's: a profile's first connection may land on another
 * database than the saved one and take its tabs, but a further workspace of an already open
 * profile must not consume (and so lose) a workspace of a database it is not on.
 */
export function rememberedWorkspace(
  profileId: string,
  database?: string | null,
  opts: { exact?: boolean } = {},
): SessionWorkspace | null {
  const own = remembered.filter((w) => w.profileId === profileId);
  if (database !== undefined) {
    const same = own.find((w) => workspaceKey(w) === workspaceKey({ profileId, database }));
    if (same) return same;
  }
  return opts.exact ? null : (own[0] ?? null);
}

/** An in-place switch opens the database without restoring its old tabs. Keep them in saves. */
export function retainRememberedWorkspaceTabs(profileId: string, database: string | null): void {
  const workspace = rememberedWorkspace(profileId, database, { exact: true });
  if (workspace) pendingRememberedTabs.add(workspace);
}

/** The most recently closed workspace snapshot, for File ▸ Reopen last closed workspace…. */
export function mostRecentlyClosedWorkspace(): SessionWorkspace | null {
  const ws = remembered.find((entry) => !entry.open);
  return ws ? { ...ws } : null;
}

/** Connections whose workspace was saved before their tabs closed (`snapshotWorkspaceForClose`). */
const snapshotted = new Set<string>();

/**
 * Saves a connection's workspace NOW, while its tabs are still open, and makes the later
 * `rememberClosedWorkspace` of its disconnect a no-op (it would find the tabs gone and save an
 * empty workspace over this one).
 */
export function snapshotWorkspaceForClose(connectionId: string): void {
  snapshotted.delete(connectionId);
  rememberClosedWorkspace(connectionId);
  snapshotted.add(connectionId);
}

/** Forgets a snapshot mark whose close did not go on (the next real close saves its own). */
export function clearWorkspaceSnapshotMark(connectionId: string): void {
  snapshotted.delete(connectionId);
}

/** Saves a connection's workspace before disconnect removes its tabs and live connection. */
export function rememberClosedWorkspace(connectionId: string): void {
  if (snapshotted.delete(connectionId)) return;
  const connections = useConnectionsStore.getState();
  const conn = connections.byId[connectionId];
  if (!conn) return;
  const key = workspaceKey({
    profileId: conn.info.profileId,
    database: conn.info.currentDatabase,
  });
  // A duplicate session of the same profile/database still keeps this workspace open.
  if (
    connections.order.some(
      (id) =>
        id !== connectionId &&
        connections.byId[id] !== undefined &&
        workspaceKey({
          profileId: connections.byId[id]!.info.profileId,
          database: connections.byId[id]!.info.currentDatabase,
        }) === key,
    )
  )
    return;
  const snapshot = currentSession().workspaces.find((ws) => workspaceKey(ws) === key);
  if (!snapshot) return;
  remembered = [
    { ...snapshot, open: false, closedAt: Date.now() },
    ...remembered.filter((ws) => workspaceKey(ws) !== key),
  ];
  scheduleSave();
}

/** Replaces the remembered workspaces (startup). */
export function setRemembered(workspaces: readonly SessionWorkspace[]): void {
  remembered = workspaces.map((w) => ({ ...w }));
  scheduleSave();
}

/** Marks every remembered workspace closed: it is reopened on connect, not at startup. */
export function closeRemembered(closedAt?: number): void {
  remembered = remembered.map((w) =>
    w.open ? { ...w, open: false, ...(closedAt === undefined ? {} : { closedAt }) } : w,
  );
  scheduleSave();
}

/** A saved workspace is being restored: keep writing that, not the half-built live one. */
export function beginRestoring(
  ws: SessionWorkspace,
  {
    appendToLive = false,
    fromRecovery = false,
  }: { appendToLive?: boolean; fromRecovery?: boolean } = {},
): RestoreToken {
  const connections = useConnectionsStore.getState();
  const known = new Set(
    connections.order.filter((id) => connections.byId[id]?.info.profileId === ws.profileId),
  );
  const savedEntry = fromRecovery
    ? undefined
    : remembered.find((entry) => workspaceKey(entry) === workspaceKey(ws));
  let finish!: () => void;
  const settled = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const token: RestoreToken = {
    ws,
    savedEntry,
    known,
    appendToLive,
    fromRecovery,
    settled,
    finish,
    selectedTab: null,
    connectionId: null,
  };
  restoring.push(token);
  return token;
}

/** Automatic restores can pin a database once the connection has selected it. */
export function bindRestoring(
  token: RestoreToken,
  connectionId: string,
  database?: string | null,
): void {
  token.connectionId = connectionId;
  token.database = database;
}

export function isRestoring(ws: SessionWorkspace): boolean {
  const { byId } = useConnectionsStore.getState();
  return restoring.some((t) => {
    if (t.ws.profileId !== ws.profileId) return false;
    if (t.connectionId === null) return true;
    const info = byId[t.connectionId]?.info;
    return (
      info?.profileId === ws.profileId &&
      (t.database === undefined || info.currentDatabase === t.database) &&
      workspaceKey(t.ws) === workspaceKey(ws)
    );
  });
}

/** An in-place reconnect may have replaced the session before its saved tabs could open. */
export function wasRestoring(connectionId: string, database: string | null): boolean {
  return restoring.some(
    (t) => t.connectionId === connectionId && (t.database === undefined || t.database === database),
  );
}

/**
 * Restoring is over. `consumed`: the live workspace now stands for the saved one (it is forgotten);
 * unreadable saved tabs can remain for an explicit retry. A failed restore keeps the whole entry.
 */
export function endRestoring(
  token: RestoreToken,
  consumed: boolean,
  remainder?: Pick<SessionWorkspace, "tabs" | "activeTab">,
): void {
  const i = restoring.indexOf(token);
  if (i < 0) return;
  restoring.splice(i, 1);
  // A close or a newer restore may have written a different snapshot for the same workspace.
  if (consumed) {
    remembered = remembered.flatMap((w) => {
      if (w !== token.savedEntry) return [w];
      if (!remainder?.tabs.length) return [];
      const pending = { ...w, ...remainder, open: false };
      pendingRememberedTabs.add(pending);
      return [pending];
    });
  } else if (
    token.savedEntry &&
    !restoring.some((current) => current.savedEntry === token.savedEntry)
  )
    remembered = remembered.map((w) => {
      if (w !== token.savedEntry) return w;
      const closed = w.open ? { ...w, open: false } : w;
      if (token.connectionId !== null) pendingRememberedTabs.add(closed);
      return closed;
    });
  scheduleSave();
  token.finish();
}

/** The restore a live connection is being rebuilt by, if any. */
function restoreOf(
  connectionId: string,
  profileId: string,
  database: string | null,
): RestoreToken | null {
  return (
    restoring.find(
      (t) =>
        t.ws.profileId === profileId &&
        ((t.connectionId === connectionId &&
          (t.database === undefined || t.database === database)) ||
          (t.connectionId === null && !t.known.has(connectionId))),
    ) ?? null
  );
}

function restoreForConnection(connectionId: string): RestoreToken | null {
  const info = useConnectionsStore.getState().byId[connectionId]?.info;
  return info ? restoreOf(connectionId, info.profileId, info.currentDatabase) : null;
}

/** An Open File can reuse a linked tab once this workspace restores it. */
export function pendingLinkedTabRestore(
  connectionId: string,
): Readonly<Pick<RestoreToken, "settled" | "selectedTab">> | undefined {
  const token = restoreForConnection(connectionId);
  if (token?.ws.tabs.some((tab) => tab.kind === "query" && tab.filePath)) return token;
}

/** Records a default restored selection so it can be distinguished from the user's navigation. */
export function selectRestoredTab(connectionId: string, tabId: string): void {
  const token = restoreForConnection(connectionId);
  if (token) token.selectedTab = tabId;
  useTabsStore.getState().activate(tabId);
}

function liveQuery(tabId: string): LiveQueryTab {
  const state = getEditorState(tabId);
  const { filePath, fileRevision, headOf } = getQueryTab(tabId);
  const key = splitKey(tabId);
  const open = isSplitOpen(tabId);
  const split = open ? getEditorState(key) : null;
  return {
    text: state?.doc.toString() ?? "",
    cursor: state?.selection.main.head ?? 0,
    filePath,
    fileRevision,
    headOf,
    ...(open
      ? {
          split: {
            sql: split?.doc.toString() ?? "",
            cursor: split?.selection.main.head ?? 0,
            focused: activeEditorKey(tabId) === key,
          },
        }
      : {}),
  };
}

/** The session as it would be written now. */
export function currentSession(tabIds?: Map<SessionTab, string>): Session {
  const connections = useConnectionsStore.getState();
  const tabState = useTabsStore.getState();
  const tabs = retainedTabs(tabState);
  const tableTabs = useTableTabsStore.getState().slices;
  const mode = getPrefs().autoSaveQueryTabs;
  const live: SessionWorkspace[] = [];
  const standIns = new Set<RestoreToken>();
  const pendingByKey = new Map(
    remembered.filter((ws) => pendingRememberedTabs.has(ws)).map((ws) => [workspaceKey(ws), ws]),
  );
  // Rail order (the user may have dragged it).
  for (const id of railOrder()) {
    const conn = connections.byId[id];
    if (!conn) continue;
    const { profileId, currentDatabase } = conn.info;
    const restore = restoreOf(id, profileId, currentDatabase);
    // A claimed journal already protects these tabs while they are being prepared. Writing
    // them here would leave a second durable copy without consuming the source claim.
    const token = restore?.fromRecovery ? null : restore;
    if (token && !token.appendToLive) {
      if (!standIns.has(token)) live.push({ ...token.ws, open: true });
      standIns.add(token);
      continue;
    }
    const snapshot = serializeWorkspace(
      {
        profileId,
        database: currentDatabase,
        schema: conn.currentSchema,
        tabs: workspaceTabs(tabs, id),
        split: tabState.splits[id],
        activeTabId: lastShownTab(id),
        tableState: (tabId) => {
          const slice = tableTabs[tabId];
          if (!slice) return undefined;
          const { filters, conjunction, filtersVisible, filterDraft, sort } = slice;
          return {
            filters,
            conjunction,
            filtersVisible,
            ...(filterDraft ? { filterDraft } : {}),
            ...(sort.length > 0 ? { sort } : {}),
          };
        },
        query: liveQuery,
        keepsTool: persistsToolTab,
      },
      mode,
      tabIds,
    );
    const pending = token?.ws ?? pendingByKey.get(workspaceKey(snapshot));
    if (pending) {
      if (snapshot.activeTab === null && pending.activeTab !== null)
        snapshot.activeTab = snapshot.tabs.length + pending.activeTab;
      snapshot.tabs.push(...pending.tabs);
    }
    live.push(snapshot);
  }
  const active = connections.activeId ? connections.byId[connections.activeId] : undefined;
  return buildSession(
    live,
    remembered,
    active?.info.profileId ?? null,
    active?.info.currentDatabase ?? null,
  );
}

/** Holds the claim until reopened drafts are durable; unreadable source indexes stay recoverable. */
export function rememberRestoredRecovery(
  claim: WindowRecoveryClaim,
  tabs: readonly RestoredRecoveryTab[],
  unreadableFileIndexes: readonly number[],
): void {
  restoredRecoveries.set(claim, {
    tabs,
    unreadableFileIndexes,
    checkpointAttempted: false,
  });
  scheduleSave();
}

/** Tabs still protected by a source entry must not also appear in the destination. */
function withoutHeldTabs(
  session: Session,
  tabIds: ReadonlyMap<SessionTab, string>,
  held: ReadonlySet<string>,
): Session {
  if (held.size === 0) return session;
  const workspaces = session.workspaces.map((workspace) => {
    const tabs = workspace.tabs.filter((tab) => !held.has(tabIds.get(tab) ?? ""));
    if (tabs.length === workspace.tabs.length) return workspace;
    const active = workspace.activeTab === null ? undefined : workspace.tabs[workspace.activeTab];
    const activeTab = active ? tabs.indexOf(active) : -1;
    return { ...workspace, tabs, activeTab: activeTab === -1 ? null : activeTab };
  });
  return { ...session, workspaces };
}

async function commitRestoredRecoveries(
  target: SessionWriter,
  session: Session,
  tabIds: Map<SessionTab, string>,
): Promise<{ session: Session; outcome: "none" | "deferred" | "committed" }> {
  const savedTabs = new Map<string, SessionTab>();
  for (const workspace of session.workspaces)
    for (const tab of workspace.tabs) {
      const id = tabIds.get(tab);
      if (id) savedTabs.set(id, tab);
    }
  const liveTabs = new Map(useTabsStore.getState().tabs.map((tab) => [tab.id, tab]));
  const heldIds = new Set<string>();
  const changes: { checkpoint: WindowRecoveryCheckpoint; held: RestoredRecoveryTab[] }[] = [];
  for (const [claim, recovery] of restoredRecoveries) {
    if (writer !== target) return { session, outcome: "deferred" };
    const { tabs, unreadableFileIndexes } = recovery;
    const openTabs: RestoredRecoveryTab[] = [];
    const retryTabIndexes = [...unreadableFileIndexes];
    for (const tab of tabs) {
      if (liveTabs.has(tab.id)) openTabs.push(tab);
      else retryTabIndexes.push(tab.sourceIndex);
    }
    const held = openTabs.filter(({ id }) => {
      const stored = savedTabs.get(id);
      if (!stored) return true;
      if (stored.kind !== "query") return false;
      const draft = liveQuery(id);
      const tab = liveTabs.get(id);
      const dirty = tab?.kind === "query" && tab.dirty === true;
      return (
        ((!draft.filePath || dirty) && stored.sql !== draft.text) ||
        (stored.headOf ?? null) !== (draft.headOf ?? null) ||
        (!!draft.split?.sql && stored.split?.sql !== draft.split.sql)
      );
    });
    for (const { id } of held) heldIds.add(id);
    if (held.length > 0 && held.length === openTabs.length && retryTabIndexes.length === 0)
      continue;
    recovery.checkpointAttempted = true;
    changes.push({
      checkpoint: {
        claim,
        retryTabIndexes,
        heldTabIndexes: held.map(({ sourceIndex }) => sourceIndex),
      },
      held,
    });
  }
  session = withoutHeldTabs(session, tabIds, heldIds);
  if (changes.length === 0) return { session, outcome: "none" };
  if (writer !== target) return { session, outcome: "deferred" };
  const destination =
    target.kind === "primary"
      ? { kind: "primary" as const, session }
      : { kind: "secondary" as const, id: target.recoveryId, owner: target.instanceId, session };
  const retained = await commitWindowRecoveries(
    changes.map(({ checkpoint }) => checkpoint),
    destination,
  );
  if (!retained) {
    // An unchecked write would duplicate the restored tabs while their claims still exist.
    for (const {
      checkpoint: { claim },
    } of changes) {
      if (!(await windowRecoveryClaimIsCurrent(claim))) {
        restoredRecoveries.delete(claim);
        scheduleSave();
      }
    }
    return { session, outcome: "deferred" };
  }
  for (const [
    index,
    {
      checkpoint: { claim },
      held,
    },
  ] of changes.entries()) {
    restoredRecoveries.delete(claim);
    const updated = retained[index];
    if (updated)
      restoredRecoveries.set(updated, {
        tabs: held.map(({ id }, sourceIndex) => ({ id, sourceIndex })),
        unreadableFileIndexes: [],
        checkpointAttempted: false,
      });
  }
  return { session, outcome: "committed" };
}

function includesRetiredWorkspaceTabs(session: Session, retired: Session): boolean {
  return retired.workspaces.every((workspace) => {
    const saved = session.workspaces.find((item) => workspaceKey(item) === workspaceKey(workspace));
    return (
      workspace.tabs.length === 0 || JSON.stringify(saved?.tabs) === JSON.stringify(workspace.tabs)
    );
  });
}

function writeNow({ refreshRecovery = false, retryOnFailure = false } = {}): Promise<
  string | null
> {
  const installed = teardown;
  if (!installed) return Promise.resolve(null);
  const attempt: Promise<string | null> = sessionWrite.then(async () => {
    const target = writer;
    if (teardown !== installed || !target) return null;
    if (target.kind === "secondary" && useWindowShape.getState().preparingTabMove) return null;
    try {
      const tabIds = restoredRecoveries.size ? new Map<SessionTab, string>() : undefined;
      const snapshot = currentSession(tabIds);
      const { session, outcome: recoveryWrite } = tabIds
        ? await commitRestoredRecoveries(target, snapshot, tabIds)
        : { session: snapshot, outcome: "none" };
      const json = JSON.stringify(session);
      if (teardown !== installed || writer !== target) return null;
      if (recoveryWrite === "deferred") return null;
      if (
        recoveryWrite === "none" &&
        (json !== lastWritten || (refreshRecovery && target.kind === "secondary"))
      ) {
        try {
          if (target.kind === "primary") await ipc.settings.set(SESSION_KEY, session);
          else if (session.workspaces.length === 0 && lastWritten === null) return json;
          else if (!(await writeWindowRecovery(target.recoveryId, target.instanceId, session)))
            return null;
        } catch (error) {
          const stillLatest = () =>
            sessionWrite === attempt && teardown === installed && writer === target;
          if (retryOnFailure && timer === null && stillLatest()) {
            timer = setTimeout(() => {
              timer = null;
              if (stillLatest()) void writeNow();
            }, SESSION_SAVE_DEBOUNCE_MS);
          }
          throw error;
        }
      }
      if (target.kind === "secondary") lastSecondarySave = { id: target.recoveryId, session };
      if (teardown !== installed || writer !== target) return null;
      lastWritten = json;
      if (target.kind === "primary") {
        if (isMock) writeMockLocal(json);
        if (
          lastSecondarySave &&
          retiredRecovery === lastSecondarySave.id &&
          includesRetiredWorkspaceTabs(session, lastSecondarySave.session)
        ) {
          const retired = retiredRecovery;
          // A promoted window's old entry stays recoverable until its primary snapshot is durable.
          try {
            if (await clearWindowRecovery(retired)) {
              retiredRecovery = null;
              lastSecondarySave = null;
            }
          } catch (error) {
            console.warn("[session] could not clear the promoted recovery", error);
          }
        }
      }
      return json;
    } catch (err) {
      console.warn("[session] save failed", err);
      return null;
    }
  });
  sessionWrite = attempt;
  return attempt;
}

/** Schedules a debounced write (no-op until persistence is installed). */
export function scheduleSave(): void {
  if (!teardown) return;
  if (timer !== null) clearTimeout(timer);
  timer = setTimeout(() => {
    timer = null;
    void writeNow({ retryOnFailure: true });
  }, SESSION_SAVE_DEBOUNCE_MS);
}

/** Writes the session right away (pending changes included). */
export function flushSession(refreshRecovery = false): Promise<string | null> {
  if (timer !== null) clearTimeout(timer);
  timer = null;
  return writeNow({ refreshRecovery });
}

/** Finish an interrupted partial checkpoint before Reopen asks for another source claim. */
export async function retryPartialRecoveryCheckpoint(): Promise<boolean> {
  const pending = () => {
    if (restoredRecoveries.size === 0) return false;
    const open = new Set(useTabsStore.getState().tabs.map(({ id }) => id));
    return [...restoredRecoveries.values()].some(
      ({ checkpointAttempted, unreadableFileIndexes, tabs }) =>
        (checkpointAttempted && unreadableFileIndexes.length > 0) ||
        tabs.some(({ id }) => !open.has(id)),
    );
  };
  if (pending()) await flushSession();
  return !pending();
}

/** Whether closing should wait for a session write before showing any discard prompt. */
function hasDraftsToSave(tabs: readonly Tab[]): boolean {
  const mode = getPrefs().autoSaveQueryTabs;
  if (mode === "none") return false;
  return tabs.some((tab) => {
    if (tab.kind !== "query") return false;
    const needsSave = hasSplitDraft(tab.id) || (tab.dirty && getQueryTab(tab.id).filePath === null);
    if (!needsSave) return false;
    const index = workspaceTabs(tabs, tab.connectionId)
      .filter((t) => t.kind === "query")
      .findIndex((t) => t.id === tab.id);
    return keepsQueryText(mode, index);
  });
}

async function saveForWindowClose(): Promise<string | null> {
  let deadline: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      flushSession(true),
      new Promise<null>((resolve) => {
        deadline = setTimeout(() => resolve(null), SESSION_CLOSE_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(deadline);
  }
}

/** Drafts emitted by the live tabs in the exact snapshot written to settings. */
function savedDrafts(written: string | null): ReadonlyMap<string, SavedQueryDraft> {
  const saved = new Map<string, SavedQueryDraft>();
  if (!written) return saved;
  const tabIds = new Map<SessionTab, string>();
  const session = currentSession(tabIds);
  if (written !== JSON.stringify(session)) return saved;

  const matchesSaved = (key: string, sql: string) => () =>
    (getEditorState(key)?.doc.toString() ?? "") === sql;
  for (const ws of session.workspaces) {
    for (const tab of ws.tabs) {
      if (tab.kind !== "query") continue;
      const id = tabIds.get(tab);
      if (!id) continue;
      const main =
        tab.filePath === null && tab.sql !== null ? matchesSaved(id, tab.sql) : undefined;
      const split = tab.split?.sql ? matchesSaved(splitKey(id), tab.split.sql) : undefined;
      if (main || split) saved.set(id, { main, split });
    }
  }
  return saved;
}

/** Re-subscribes to the editors of the open query tabs (buffer and caret changes). */
function syncEditorSubscriptions(subs: Map<string, () => void>): void {
  const open = new Set(
    useTabsStore
      .getState()
      .tabs.filter((t) => t.kind === "query")
      .flatMap((t) => [t.id, splitKey(t.id)]),
  );
  for (const [id, unsubscribe] of subs)
    if (!open.has(id)) {
      unsubscribe();
      subs.delete(id);
    }
  for (const id of open) if (!subs.has(id)) subs.set(id, subscribeEditor(id, scheduleSave));
}

/**
 * Starts writing the session (call once the stored one was read, so startup never overwrites it
 * with an empty app). Returns the uninstall function.
 */
function installPersistence(target: SessionWriter): () => void {
  if (teardown) return teardown;
  writer = target;
  const editorSubs = new Map<string, () => void>();
  let savingForClose: symbol | null = null;
  const closeAfterSave = async () => {
    if (savingForClose) return;
    const attempt = Symbol();
    savingForClose = attempt;
    const finish = () => {
      if (savingForClose === attempt) savingForClose = null;
    };
    const quit = pendingQuitRequest();
    try {
      const written = await saveForWindowClose();
      if (teardown !== uninstall) return;
      if (!written) toast.error("Could not save SQL drafts before closing");
      // New edits may have arrived during the write, including staged edits outside the session.
      const canClose = () => {
        const approved =
          teardown === uninstall &&
          (quit === null || pendingQuitRequest() === quit) &&
          useTabsStore.getState().requestWindowClose(savedDrafts(written));
        // A revalidation may already have opened a fresh confirmation. Allow a new close
        // as soon as that happens, even if the previous native request is still returning.
        if (!approved) finish();
        return approved;
      };
      if (canClose()) await closeWindowNow(canClose);
    } finally {
      finish();
    }
  };
  const unsubscribers = [
    useTabsStore.subscribe((s, prev) => {
      if (s.tabs !== prev.tabs) syncEditorSubscriptions(editorSubs);
      if (
        s.tabs !== prev.tabs ||
        s.activeId !== prev.activeId ||
        s.splits !== prev.splits ||
        s.transferring !== prev.transferring
      )
        scheduleSave();
    }),
    useConnectionsStore.subscribe(scheduleSave),
    useTableTabsStore.subscribe((s, prev) => {
      const tableStateChanged = Object.entries(s.slices).some(([id, slice]) => {
        const old = prev.slices[id];
        return (
          !old ||
          slice.filters !== old.filters ||
          slice.conjunction !== old.conjunction ||
          slice.filtersVisible !== old.filtersVisible ||
          slice.filterDraft !== old.filterDraft ||
          slice.sort !== old.sort
        );
      });
      if (tableStateChanged) scheduleSave();
    }),
    useQueryTabsStore.subscribe((s, prev) => {
      const fileChanged = Object.entries(s.slices).some(([id, slice]) => {
        const old = prev.slices[id];
        return (
          slice.filePath !== (old?.filePath ?? null) ||
          (slice.fileRevision ?? null) !== (old?.fileRevision ?? null) ||
          (slice.headOf ?? null) !== (old?.headOf ?? null)
        );
      });
      if (fileChanged) scheduleSave();
    }),
    useSplitStore.subscribe((s, prev) => {
      if (s.open !== prev.open || s.focused !== prev.focused) scheduleSave();
    }),
    usePrefsStore.subscribe((s, prev) => {
      if (s.prefs.autoSaveQueryTabs !== prev.prefs.autoSaveQueryTabs) scheduleSave();
    }),
    useWindowShape.subscribe((s, prev) => {
      if (!s.preparingTabMove && prev.preparingTabMove) scheduleSave();
    }),
    setWindowCloseHooks({
      hasDraftsToSave,
      save: () => void flushSession(),
      closeAfterSave: () => void closeAfterSave(),
      saveBeforeClose: async () => {
        const savingWriter = writer;
        const written = await saveForWindowClose();
        if (teardown !== uninstall || writer !== savingWriter) return false;
        const current = currentSession();
        if (current.workspaces.length === 0) return true;
        const json = JSON.stringify(current);
        // Secondary recovery entries also need a fresh timestamp to count as recently closed.
        return written === json || (savingWriter?.kind === "primary" && lastWritten === json);
      },
    }),
  ];
  const flush = () => void flushSession();
  const onHidden = () => {
    if (document.visibilityState === "hidden") flush();
  };
  window.addEventListener("pagehide", flush);
  window.addEventListener("beforeunload", flush);
  window.addEventListener("blur", flush);
  document.addEventListener("visibilitychange", onHidden);
  syncEditorSubscriptions(editorSubs);

  const uninstall = () => {
    unsubscribers.forEach((u) => u());
    for (const u of editorSubs.values()) u();
    editorSubs.clear();
    window.removeEventListener("pagehide", flush);
    window.removeEventListener("beforeunload", flush);
    window.removeEventListener("blur", flush);
    document.removeEventListener("visibilitychange", onHidden);
    if (teardown === uninstall) {
      if (timer !== null) clearTimeout(timer);
      timer = null;
      teardown = null;
      writer = null;
      lastWritten = null;
    }
  };
  teardown = uninstall;
  scheduleSave();
  return uninstall;
}

export function installSessionPersistence(): () => void {
  if (writer?.kind === "secondary") {
    retiredRecovery = writer.recoveryId;
    writer = { kind: "primary" };
    lastWritten = null;
    scheduleSave();
  }
  return installPersistence({ kind: "primary" });
}

/** Each additional workspace keeps a separate, recoverable snapshot under its native identity. */
export function installSecondarySessionPersistence(instanceId: string): () => void {
  if (teardown) return () => undefined;
  // A reload keeps the native window but starts a fresh renderer. Its previous checkpoint must
  // survive if the new renderer opens a different workspace or becomes the session owner.
  const target = { kind: "secondary" as const, instanceId, recoveryId: crypto.randomUUID() };
  const uninstall = installPersistence(target);
  return () => {
    if (writer === target) uninstall();
  };
}

/** Test-only: forget everything (uninstalls persistence). */
export function resetSessionForTests(): void {
  teardown?.();
  teardown = null;
  remembered = [];
  snapshotted.clear();
  for (const token of restoring.splice(0)) token.finish();
  restoredRecoveries.clear();
  retiredRecovery = null;
  lastSecondarySave = null;
  lastWritten = null;
  sessionWrite = Promise.resolve(null);
}
