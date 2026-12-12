import { EditorSelection } from "@codemirror/state";
import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { hasOpeningConnection, openConnectionOf } from "@/features/connections/openProfile";
import { profileKeys } from "@/features/connections/useConnections";
import { useDeepLinkStore } from "@/features/deeplink/store";
import { scheduleFileAutoSave } from "@/features/editor/fileAutoSave";
import { editorOf } from "@/features/editor/language";
import { inspectEditorSqlFile, sqlPreviewNotice } from "@/features/editor/files";
import { applyToEditor, dropEditor, markSaved, seedEditor } from "@/features/editor/editorStates";
import { dropSplit, openSplit, setFocusedPane, splitKey } from "@/features/editor/split";
import { usePaletteStore } from "@/features/palette/store";
import { connectWorkspace, switchDatabase, workspaceOf } from "@/features/sidebar/switchDatabase";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { filterMemoryKey, initialFilterState } from "@/features/table-tab/filterMemory";
import { isFilterOp } from "@/features/table-tab/filters";
import { recallColumnLayout } from "@/features/table-tab/tableViewMemory";
import { getToolTab, restoreToolParams } from "@/features/tabs/toolTabs";
import {
  handoffDatabase,
  handoffWorkspace,
  MAIN_WINDOW,
  windowLabel,
} from "@/features/tabs/windowHandoff";
import {
  beginWorkspaceActivation,
  connectionWorkspaceKey,
  showWorkspace,
} from "@/features/tabs/workspaces";
import { ensureNativeUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { ipc, isMock, tableKey, type SqlFileHead, type TableSummary } from "@/lib/ipc";
import { listenWindowEvent, type Unlisten } from "@/lib/ipc/events";
import { rememberRestoredTab } from "./activeSync";
import {
  claimWindowRecovery,
  settleWindowRecovery,
  windowRecoveryClaimIsCurrent,
  type WindowRecoveryClaim,
} from "./closedWindowSessions";
import { isConnectionTransitioning, useConnectionsStore } from "./connections";
import { getPrefs } from "./prefs";
import { updateQueryTab, useQueryTabsStore } from "./queryTabs";
import {
  applyAutoSave,
  clampCursor,
  queryTabContent,
  workspaceKey,
  type SessionTab,
  type SessionWorkspace,
} from "./session";
import {
  beginRestoring,
  bindRestoring,
  closeRemembered,
  endRestoring,
  flushSession,
  installSecondarySessionPersistence,
  installSessionPersistence,
  isRestoring,
  loadSession,
  mostRecentlyClosedWorkspace,
  rememberedWorkspace,
  rememberRestoredRecovery,
  retryPartialRecoveryCheckpoint,
  selectRestoredTab,
  setRemembered,
  wasRestoring,
  type RestoredRecoveryTab,
} from "./sessionPersist";
import { useTableTabsStore } from "./tableTabs";
import { useTabsStore, type Split, type Tab } from "./tabs";
import { useUiStore } from "./ui";
import { startupOpening, useWindowShape } from "./windowShape";

/**
 * Rebuilds saved workspaces when a connection opens. "At launch" controls whether previous
 * workspaces reconnect automatically. Remembered tabs can also come back after choosing a profile.
 */

const RESTORE_TOAST_ID = "session-restore";

export interface RestoreOptions {
  /**
   * Restore table tabs too (they are checked against the database and skipped when gone), and
   * the tool tabs (they belong to the database too).
   */
  tables: boolean;
  /**
   * Apply "Auto Save SQL Query Tab" to the SQL Query tabs (default). A tab moved from another
   * window keeps its text whatever the setting says.
   */
  autoSave?: boolean;
  /** Explicitly reopening a recovery makes the previously saved draft available for editing. */
  keepDrafts?: boolean;
}

export interface RestoreResult {
  restored: number;
  /** Tabs skipped without a file to retry, by title. */
  skipped: string[];
  /** The connection went away or moved before the tabs could open. */
  interrupted?: true;
  /**
   * Table tabs reopened without checking that their table exists (the lookup failed: a lost
   * connection or a refused catalog query is not a missing table).
   */
  unchecked?: string[];
  /** Linked tabs a later reopen can retry when their files are readable. */
  unreadableFiles?: Pick<SessionWorkspace, "tabs" | "activeTab">;
}

export interface PreparedWorkspaceTabs {
  /** Tabs available after checking the workspace's saved tables and files. */
  result: RestoreResult;
  /** The IDs reserved for this preparation. */
  tabIds: readonly string[];
  /** Live IDs and original journal indexes when restoring without autosave filtering. */
  recoveryTabs: readonly RestoredRecoveryTab[];
  /** Original journal indexes for unreadable files when recovering without autosave filtering. */
  unreadableFileIndexes: readonly number[];
  /** Opens the prepared tabs once, if the connection is still on the same profile and database. */
  activate: () => RestoreResult;
}

/** The schema whose table list a saved table lives in (`null`: the connection's default). */
async function defaultSchema(qc: QueryClient, connectionId: string): Promise<string | null> {
  const schemas = await qc.fetchQuery({
    queryKey: schemaKeys.schemas(connectionId),
    queryFn: () => ipc.schema.schemas(connectionId),
    staleTime: 5 * 60_000,
  });
  return schemas.find((s) => s.isDefault)?.name ?? schemas[0]?.name ?? null;
}

/** Keys (`tableKey`) of the tables that exist, for the schemas the saved table tabs use. */
async function existingTables(
  qc: QueryClient,
  connectionId: string,
  tabs: readonly SessionTab[],
): Promise<Map<string | null, Set<string> | null>> {
  const schemas = new Set<string | null>();
  for (const t of tabs) if (t.kind === "table") schemas.add(t.table.schema);
  const out = new Map<string | null, Set<string> | null>();
  await Promise.all(
    [...schemas].map(async (schema) => {
      try {
        const name = schema ?? (await defaultSchema(qc, connectionId));
        if (name === null) return void out.set(schema, null);
        const tables = await qc.fetchQuery<TableSummary[]>({
          queryKey: schemaKeys.tables(connectionId, name),
          queryFn: () => ipc.schema.tables(connectionId, name),
          staleTime: 60_000,
        });
        out.set(schema, new Set(tables.map((t) => t.name)));
      } catch {
        // Cannot tell: the tabs come back and say so (a failed lookup is not a missing table).
        out.set(schema, null);
      }
    }),
  );
  return out;
}

type CheckedSqlFile = SqlFileHead | "unreadable" | null;

async function readFiles(tabs: readonly SessionTab[]): Promise<Map<string, CheckedSqlFile>> {
  const paths = new Set<string>();
  for (const t of tabs) if (t.kind === "query" && t.filePath) paths.add(t.filePath);
  const out = new Map<string, CheckedSqlFile>();
  await Promise.all(
    [...paths].map(async (path) => {
      try {
        // A big file is not loaded at start-up without asking (File ▸ Open asks what to do with
        // it): its tab is left out, like the tab of a file that is gone.
        const file = await inspectEditorSqlFile(path);
        out.set(path, file?.preview ?? null);
      } catch {
        out.set(path, "unreadable");
      }
    }),
  );
  return out;
}

function restoreCaret(key: string, cursor: number): void {
  if (cursor > 0)
    applyToEditor(key, (state) => ({
      selection: EditorSelection.cursor(clampCursor(cursor, state.doc.length)),
    }));
}

function restoreConnection(connectionId: string) {
  const { byId, disconnecting } = useConnectionsStore.getState();
  const connection = byId[connectionId];
  return isConnectionTransitioning(connection, disconnecting.includes(connectionId))
    ? undefined
    : connection;
}

/**
 * Checks which saved tabs can open. Editor documents, file associations and table state are
 * installed together when the caller activates the preparation.
 */
export async function prepareWorkspaceTabs(
  qc: QueryClient,
  connectionId: string,
  ws: SessionWorkspace,
  opts: RestoreOptions,
): Promise<PreparedWorkspaceTabs> {
  const interrupted: RestoreResult = { restored: 0, skipped: [], interrupted: true };
  const interruptedPreparation = {
    result: interrupted,
    tabIds: [],
    recoveryTabs: [],
    unreadableFileIndexes: [],
    activate: () => interrupted,
  };
  const conn = restoreConnection(connectionId);
  if (!conn) return interruptedPreparation;
  const { profileId, currentDatabase } = conn.info;
  const canOpen = () => {
    const current = restoreConnection(connectionId);
    return (
      current?.info.profileId === profileId && current.info.currentDatabase === currentDatabase
    );
  };
  const saved =
    opts.autoSave === false || opts.keepDrafts
      ? { tabs: [...ws.tabs], activeTab: ws.activeTab }
      : applyAutoSave(ws.tabs, getPrefs().autoSaveQueryTabs, ws.activeTab);
  const wanted = saved.tabs.filter((t) => opts.tables || t.kind === "query");
  const activeSaved = saved.activeTab === null ? null : saved.tabs[saved.activeTab];
  const [tables, files] = await Promise.all([
    opts.tables ? existingTables(qc, connectionId, wanted) : Promise.resolve(null),
    readFiles(wanted),
  ]);
  if (!canOpen()) return interruptedPreparation;

  const dialect = editorOf(conn.info)?.dialect;
  const language = dialect ? { dialect } : undefined;
  const restored: Tab[] = [];
  const initialize: (() => void)[] = [];
  const skipped: string[] = [];
  const unreadableFiles: SessionTab[] = [];
  const unreadableFileIndexes: number[] = [];
  const recoveryTabs: RestoredRecoveryTab[] = [];
  const unchecked: string[] = [];
  const right: string[] = [];
  const shown: [string | null, string | null] = [null, null];
  let activeId: string | null = null;
  for (const t of wanted) {
    const id = crypto.randomUUID();
    if (t.kind === "table") {
      const label = t.title === t.table.name ? tableKey(t.table).replace(/^\./, "") : t.title;
      const known = tables?.get(t.table.schema) ?? null;
      if (known && !known.has(t.table.name)) {
        skipped.push(label);
        continue;
      }
      // A failed lookup is not a missing table: the tab comes back (and says it was not checked).
      if (!known) unchecked.push(label);
      restored.push({
        id,
        kind: t.view,
        connectionId,
        table: { ...t.table },
        title: t.title,
        ...(t.view === "structure" && t.section === "indexes" ? { section: t.section } : {}),
      });
      // Seed the saved view from its first page, including the table's remembered column layout.
      if (t.filters !== undefined || t.sort !== undefined) {
        const layoutKey = filterMemoryKey(profileId, currentDatabase, t.table);
        const filters = t.filters?.map((f) => ({ ...f }));
        const sort = t.sort?.map((term) => ({ ...term }));
        const filterDraft = t.filterDraft && {
          rows: t.filterDraft.rows.map((row) => ({ ...row })),
          conjunction: t.filterDraft.conjunction,
        };
        const { filtersVisible = true, conjunction = "and" } = t;
        initialize.push(() => {
          const layout = recallColumnLayout(layoutKey);
          const filterState = filters
            ? { filters, filtersVisible, conjunction }
            : initialFilterState(layoutKey, getPrefs().filterDefaultState, isFilterOp);
          useTableTabsStore.getState().update(id, {
            ...filterState,
            ...(filterDraft ? { filterDraft } : {}),
            ...(sort ? { sort } : {}),
            offset: 0,
            ...(layout ? { columnState: layout } : {}),
          });
        });
      }
    } else if (t.kind === "tool") {
      // Its feature checks the params (a tool that is gone, or params it refuses: left out).
      const params = getToolTab(t.tool) ? restoreToolParams(t.tool, t.params) : null;
      if (params === null) {
        skipped.push(t.title);
        continue;
      }
      restored.push({ id, kind: "tool", connectionId, tool: t.tool, title: t.title, params });
    } else {
      const { cursor, filePath, headOf, split } = t;
      const checked = filePath ? files.get(filePath) : undefined;
      const file = checked === "unreadable" ? null : checked;
      const draftSourceChanged =
        t.sql !== null && file != null && (!t.fileRevision || t.fileRevision !== file.revision);
      const unverifiedFile = !!filePath && (!file || draftSourceChanged);
      const fromFileOrDraft = queryTabContent(t, unverifiedFile ? null : file?.text);
      // Restore old text as a copy when the source is unavailable or its revision changed.
      // A move leaves the original tab in place in either case.
      const recovered =
        unverifiedFile && opts.autoSave !== false && !!(fromFileOrDraft || split?.sql);
      const content = fromFileOrDraft ?? (recovered ? { doc: "", saved: "" } : null);
      if (!content || (unverifiedFile && opts.autoSave === false)) {
        if (checked === "unreadable" && opts.autoSave !== false) {
          unreadableFiles.push(t);
          if (opts.keepDrafts) unreadableFileIndexes.push(ws.tabs.indexOf(t));
        } else skipped.push(t.title);
        continue;
      }
      initialize.push(() => {
        // A connection without a core dialect keeps the text, though it has no SQL editor to show.
        seedEditor(id, content.doc, language);
        markSaved(id, content.saved);
        restoreCaret(id, cursor);
        if (recovered)
          toast.warning(
            draftSourceChanged ? `Could not verify ${t.title}` : `Could not reopen ${t.title}`,
            {
              description: fromFileOrDraft
                ? "Recovered the unsaved SQL in a query tab without a file."
                : "Recovered the second pane’s SQL in a query tab without a file.",
            },
          );
        else if (filePath) updateQueryTab(id, { filePath, fileRevision: file?.revision ?? null });
        if (headOf)
          updateQueryTab(id, {
            headOf,
            headNotice: !filePath || recovered ? sqlPreviewNotice(headOf) : null,
          });
        if (split) {
          const key = splitKey(id);
          seedEditor(key, split.sql, language);
          restoreCaret(key, split.cursor);
          openSplit(id);
          setFocusedPane(id, split.focused ? "split" : "main");
        }
      });
      restored.push({
        id,
        kind: "query",
        connectionId,
        title: recovered ? `${t.title} (Recovered)` : t.title,
        ...(content.doc !== content.saved ? { dirty: true } : {}),
      });
    }
    if (opts.keepDrafts) recoveryTabs.push({ id, sourceIndex: ws.tabs.indexOf(t) });
    if (t.group === 1) right.push(id);
    if (t.shown) shown[t.group ?? 0] ??= id;
    if (t === activeSaved) activeId = id;
  }
  activeId ??= shown[0] ?? shown[1] ?? restored[0]?.id ?? null;
  const split: Split | undefined =
    right.length > 0 && right.length < restored.length ? { right, shown } : undefined;
  const unreadableActive = activeSaved ? unreadableFiles.indexOf(activeSaved) : -1;
  const result: RestoreResult = {
    restored: restored.length,
    skipped,
    ...(unchecked.length > 0 ? { unchecked } : {}),
    ...(unreadableFiles.length > 0
      ? {
          unreadableFiles: {
            tabs: unreadableFiles,
            activeTab: unreadableActive === -1 ? null : unreadableActive,
          },
        }
      : {}),
  };
  let activated: RestoreResult | undefined;
  return {
    result,
    tabIds: restored.map((tab) => tab.id),
    recoveryTabs,
    unreadableFileIndexes,
    activate: () => {
      if (activated) return activated;
      if (!canOpen()) return (activated = interrupted);
      activated = result;
      for (const init of initialize) init();
      useTabsStore.getState().restoreTabs(restored, split ? { connectionId, split } : undefined);
      // Show it unless the user moved on meanwhile (another workspace, or a tab of this one).
      const { tabs, activeId: visibleId } = useTabsStore.getState();
      const visible = tabs.find((t) => t.id === visibleId);
      const onScreen = useConnectionsStore.getState().activeId === connectionId;
      if (activeId) {
        if (!onScreen) rememberRestoredTab(connectionId, activeId);
        else if (visible?.connectionId !== connectionId) selectRestoredTab(connectionId, activeId);
      }
      return result;
    },
  };
}

/** Restores a saved workspace's tabs after the workspace's existing tabs, in their saved order. */
export async function restoreWorkspaceTabs(
  qc: QueryClient,
  connectionId: string,
  ws: SessionWorkspace,
  opts: RestoreOptions,
): Promise<RestoreResult> {
  const prepared = await prepareWorkspaceTabs(qc, connectionId, ws, opts);
  return prepared.activate();
}

/**
 * SQL Query tabs came back on another database than the one they were saved on (the switch back
 * failed, or the connection opens on another one): their text is kept, but the user must know
 * where they run now. Table tabs are never reopened on another database.
 */
function reportMoved(
  name: string,
  restored: number,
  database: string | null | undefined,
  saved: string,
): void {
  if (restored === 0) return;
  const tabs = restored === 1 ? "1 SQL tab" : `${restored} SQL tabs`;
  toast.warning(`Restored ${tabs} on ${database ?? "the default database"} (was ${saved})`, {
    description: name,
  });
}

const shortList = (names: readonly string[]) =>
  names.slice(0, 5).join(", ") + (names.length > 5 ? "…" : "");

function reportSkipped(
  name: string,
  skipped: readonly string[],
  unchecked: readonly string[] = [],
  unreadableFiles?: RestoreResult["unreadableFiles"],
): void {
  if (unreadableFiles)
    toast.warning("Could not reopen the SQL files", {
      description: `Could not read ${shortList(unreadableFiles.tabs.map((tab) => tab.title))}. Check the files and choose Reopen Last Closed Workspace again.`,
    });
  if (skipped.length > 0)
    toast.warning(`Some tabs of ${name} were not reopened`, {
      description: `No longer there: ${shortList(skipped)}.`,
    });
  if (unchecked.length > 0)
    toast.warning(`Could not check some tabs of ${name}`, {
      description: `Reopened without checking that they still exist: ${shortList(unchecked)}.`,
    });
}

/**
 * Waits for the connect `openProfile` started (or found): the profile's open connection, or null
 * once its connect ended without one (the connect flow already told the user why).
 */
export function waitForProfileConnection(profileId: string): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false;
    const unsubscribers: (() => void)[] = [];
    const finish = (id: string | null) => {
      done = true;
      unsubscribers.forEach((u) => u());
      resolve(id);
    };
    const check = () => {
      if (done) return;
      const id = openConnectionOf(profileId);
      if (id) finish(id);
      else if (!usePaletteStore.getState().connecting.includes(profileId)) finish(null);
    };
    unsubscribers.push(useConnectionsStore.subscribe(check), usePaletteStore.subscribe(check));
    check();
  });
}

/**
 * Puts a reopened connection back on its saved database and schema; false when it is not on the
 * saved database after an attempted switch, and null when the restore's connection or database
 * changed while it was preparing the location.
 */
async function restoreLocation(
  qc: QueryClient,
  connectionId: string,
  ws: SessionWorkspace,
): Promise<boolean | null> {
  const current = () => restoreConnection(connectionId);
  let location = current();
  if (location?.info.profileId !== ws.profileId) return null;
  if (
    ws.database &&
    location.info.driver !== "sqlite" &&
    location.info.currentDatabase !== ws.database
  ) {
    // Reports its own failure (toast).
    const switched = await switchDatabase(qc, connectionId, ws.database);
    const next = current();
    if (next?.info.profileId !== ws.profileId) return null;
    if (!switched && next.info.currentDatabase !== location.info.currentDatabase) return null;
    if (!switched || next.info.currentDatabase !== ws.database) return false;
    location = next;
  }
  if (ws.schema) {
    const schemas = await qc
      .fetchQuery({
        queryKey: schemaKeys.schemas(connectionId),
        queryFn: () => ipc.schema.schemas(connectionId),
        staleTime: 5 * 60_000,
      })
      .catch(() => null);
    const next = current();
    if (
      next?.info.profileId !== ws.profileId ||
      next.info.currentDatabase !== location.info.currentDatabase
    )
      return null;
    if (next.currentSchema === location.currentSchema && schemas?.some((s) => s.name === ws.schema))
      useConnectionsStore.getState().setCurrentSchema(connectionId, ws.schema);
  }
  return true;
}

let started = false;
let startupRestore: { profileId: string; done: Promise<void> } | null = null;

/** A link can wait for its profile's startup connection, location and tabs to settle. */
export function pendingStartupRestore(profileId: string): Promise<void> | undefined {
  return startupRestore?.profileId === profileId ? startupRestore.done : undefined;
}

export interface StartupDeps {
  qc: QueryClient;
  /** Opens a profile locally in the background through `useOpenProfile`. */
  openProfile: (profileId: string) => void;
  /** Resolves once the preferences were read (`loadPrefs`). */
  prefsLoaded: () => Promise<void>;
}

/**
 * Reads the saved session and starts persisting it. When "At launch" is set to reopen previous
 * workspaces, reconnects them in rail order and shows the workspace and tab that were on screen.
 * A failed connection keeps its remembered tabs for the next time it opens. Runs once per session.
 */
export async function restoreAtStartup(deps: StartupDeps): Promise<void> {
  if (started) return;
  started = true;
  const [session] = await Promise.all([loadSession(), deps.prefsLoaded().catch(() => undefined)]);
  if (!session) return;
  // Profiles deleted since: nothing to reopen.
  const profiles = await deps.qc
    .fetchQuery({ queryKey: profileKeys.all, queryFn: ipc.profiles.list, staleTime: 60_000 })
    .catch(() => null);
  const exists = (id: string) => !profiles || profiles.some((p) => p.id === id);
  const workspaces = session.workspaces.filter((w) => exists(w.profileId));
  setRemembered(workspaces);
  installSessionPersistence();
  installConnectRestore(deps.qc);

  const pristine =
    useConnectionsStore.getState().order.length === 0 &&
    useTabsStore.getState().tabs.length === 0 &&
    !hasOpeningConnection();
  const toOpen = workspaces.filter((w) => w.open);
  if (getPrefs().startupAction !== "workspaces" || !pristine || toOpen.length === 0) {
    closeRemembered();
    return;
  }
  // The window is a workspace window from here on (not the Welcome window, then a workspace).
  startupOpening();
  const activation = beginWorkspaceActivation();
  const stopLinks = useWindowShape.subscribe((current, previous) => {
    if (current.linking > previous.linking) activation.cancel();
  });
  const stopFiles = useDeepLinkStore.subscribe(({ pendingFiles, fileConnectionChoices }) => {
    if (pendingFiles.length > 0 || fileConnectionChoices.length > 0) activation.cancel();
  });
  toast.loading(toOpen.length === 1 ? "Reopening workspace…" : "Reopening workspaces…", {
    id: RESTORE_TOAST_ID,
  });
  /** Workspace key → its reopened connection. */
  const reopened = new Map<string, string>();
  const activeProfile = session.activeProfileId;
  const preferred = activeProfile
    ? workspaceKey({ profileId: activeProfile, database: session.activeDatabase ?? null })
    : null;
  const connected: string[] = [];
  try {
    for (const ws of toOpen) {
      // Leave a foreground connect to its owner. Its exact database can restore on connection.
      const existing = openConnectionOf(ws.profileId);
      if (
        usePaletteStore.getState().connecting.includes(ws.profileId) ||
        (existing && (ws.database === null || workspaceOf(ws.profileId, ws.database)))
      )
        continue;
      const token = beginRestoring(ws);
      let finish!: () => void;
      const done = new Promise<void>((resolve) => {
        finish = resolve;
      });
      startupRestore = { profileId: ws.profileId, done };
      let connectionId: string | null = null;
      let consumed = false;
      let unreadableFiles: RestoreResult["unreadableFiles"];
      try {
        // A profile's second workspace (another database) gets a connection of its own.
        if (existing && ws.database !== null)
          connectionId = await connectWorkspace(deps.qc, ws.profileId, ws.database, {
            activate: false,
          });
        else {
          deps.openProfile(ws.profileId);
          connectionId = await waitForProfileConnection(ws.profileId);
        }
        if (!connectionId) continue;
        connected.push(connectionId);
        bindRestoring(token, connectionId);
        const located = await restoreLocation(deps.qc, connectionId, ws);
        if (located === null) continue;
        // Off the saved database only the SQL Query tabs come back (`restored` counts them).
        const result = await restoreWorkspaceTabs(deps.qc, connectionId, ws, {
          tables: located && getPrefs().reopenWorkspaces,
        });
        if (result.interrupted) continue;
        consumed = true;
        unreadableFiles = result.unreadableFiles;
        const { restored, skipped, unchecked } = result;
        const key = workspaceKey(ws);
        reopened.set(key, connectionId);
        if (key === preferred && activation.isCurrent()) showWorkspace(connectionId);
        const info = useConnectionsStore.getState().byId[connectionId]?.info;
        const name = info?.name ?? "the workspace";
        reportSkipped(name, skipped, unchecked, unreadableFiles);
        if (!located && ws.database)
          reportMoved(name, restored, info?.currentDatabase, ws.database);
      } catch (err) {
        console.warn("[session] restore failed", err);
      } finally {
        endRestoring(token, consumed, unreadableFiles);
        startupRestore = null;
        finish();
      }
    }
    if (activation.isCurrent()) {
      const { byId } = useConnectionsStore.getState();
      const savedTarget = preferred ? reopened.get(preferred) : undefined;
      const sibling = activeProfile
        ? toOpen
            .filter((ws) => ws.profileId === activeProfile)
            .map((ws) => reopened.get(workspaceKey(ws)))
            .find((id) => id !== undefined && byId[id])
        : undefined;
      const target =
        (savedTarget && byId[savedTarget] ? savedTarget : sibling) ??
        connected.reverse().find((id) => byId[id]);
      if (target) showWorkspace(target);
    }
  } finally {
    activation.cancel();
    stopLinks();
    stopFiles();
    toast.dismiss(RESTORE_TOAST_ID);
  }
}

let reopeningLastClosed = false;
let recoveryReleaseToRetry: WindowRecoveryClaim | null = null;

/** A failed reopen may retain its exact lease if the recovery journal was temporarily unavailable. */
async function releaseFailedReopen(claim: WindowRecoveryClaim): Promise<void> {
  recoveryReleaseToRetry = claim;
  const released = await settleWindowRecovery(claim, false);
  if (!released && (await windowRecoveryClaimIsCurrent(claim))) {
    throw new Error("Could not release the previous workspace recovery. Try reopening again.");
  }
  recoveryReleaseToRetry = null;
}

/** File ▸ Reopen last closed workspace…: reconnects and restores the full saved workspace. */
export async function reopenLastClosedWorkspace(qc: QueryClient | undefined): Promise<void> {
  if (reopeningLastClosed) return;
  reopeningLastClosed = true;
  const activation = beginWorkspaceActivation();
  let recovery: WindowRecoveryClaim | null = null;
  let keepRecoveryClaim = false;
  try {
    if (recoveryReleaseToRetry) {
      try {
        await releaseFailedReopen(recoveryReleaseToRetry);
      } catch (err) {
        console.warn("[session] could not retry releasing workspace recovery", err);
        toast.error("Could not reopen the workspace", {
          description: "Could not release the previous workspace recovery. Try again.",
        });
        return;
      }
    }
    if (!(await retryPartialRecoveryCheckpoint())) {
      toast.error("Could not reopen the workspace", {
        description: "Could not save the previously reopened tabs. Try again.",
      });
      return;
    }
    const remembered = mostRecentlyClosedWorkspace();
    try {
      const [label, instances] = await Promise.all([windowLabel(), ipc.windows.sessionInstances()]);
      const instanceId = instances[label];
      if (instanceId)
        recovery = await claimWindowRecovery(
          new Set(Object.values(instances)),
          instanceId,
          remembered?.closedAt,
        );
    } catch (err) {
      console.warn("[session] could not read workspace recoveries", err);
      if (!remembered) {
        toast.error("Could not reopen the workspace");
        return;
      }
    }
    const ws = recovery?.workspace ?? remembered;
    if (!ws) {
      toast.info("No recently closed workspace");
      return;
    }
    if (!qc) {
      toast.error("Could not reopen the workspace");
      return;
    }
    const existing = workspaceOf(ws.profileId, ws.database);
    if (existing) {
      const destination = restoreConnection(existing);
      if (!destination) return;
      if (activation.isCurrent()) showWorkspace(existing);
      if (isRestoring(ws) || destination.status !== "connected") return;
    }

    const token = beginRestoring(ws, {
      appendToLive: existing !== null,
      fromRecovery: recovery !== null,
    });
    let consumed = false;
    let unreadableFiles: RestoreResult["unreadableFiles"];
    try {
      // Suppress the ordinary connect-time restore: an explicit Reopen action always brings back
      // table and tool tabs even when automatic workspace restoration is disabled in Preferences.
      const connectionId =
        existing ?? (await connectWorkspace(qc, ws.profileId, ws.database, { activate: false }));
      if (!connectionId) return;
      if (!existing && activation.isCurrent()) showWorkspace(connectionId);
      bindRestoring(token, connectionId, existing ? ws.database : undefined);
      // An already-open workspace keeps its own schema while the saved tabs are read.
      const located = existing ? true : await restoreLocation(qc, connectionId, ws);
      if (located === null) return;
      const prepared = await prepareWorkspaceTabs(qc, connectionId, ws, {
        tables: located,
        keepDrafts: recovery !== null,
      });
      const result = prepared.activate();
      if (result.interrupted) return;
      const { restored, skipped, unchecked } = result;
      unreadableFiles = result.unreadableFiles;
      const name = useConnectionsStore.getState().byId[connectionId]?.info.name ?? "the workspace";
      reportSkipped(name, skipped, unchecked, unreadableFiles);
      if (restored === 0 && unreadableFiles) return;
      consumed = true;
      if (recovery) {
        rememberRestoredRecovery(recovery, prepared.recoveryTabs, prepared.unreadableFileIndexes);
        keepRecoveryClaim = true;
      }
      if (!located && ws.database)
        reportMoved(
          name,
          restored,
          useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase,
          ws.database,
        );
    } catch (err) {
      console.warn("[session] reopen workspace failed", err);
      toast.error("Could not restore the workspace", {
        description: err instanceof Error ? err.message : String(err),
      });
    } finally {
      endRestoring(token, consumed, recovery ? undefined : unreadableFiles);
      if (consumed && unreadableFiles) await flushSession();
    }
  } finally {
    activation.cancel();
    if (recovery && !keepRecoveryClaim)
      await releaseFailedReopen(recovery).catch((err: unknown) =>
        console.warn("[session] could not release workspace recovery", err),
      );
    reopeningLastClosed = false;
  }
}

let uninstallConnectRestore: (() => void) | null = null;

type ConnectionsSnapshot = ReturnType<typeof useConnectionsStore.getState>;

/**
 * Whether the new connection `id` of `s` is not the first of its workspace (profile + database):
 * a reconnect (the same update closed the connection of that workspace it replaces), or a second
 * connection of a workspace another connection already holds (it must not restore twice). A
 * profile's other workspace being open does not make it one: a connection on another database
 * is a workspace of its own, with its own remembered tabs.
 */
function isReconnect(s: ConnectionsSnapshot, prev: ConnectionsSnapshot, id: string): boolean {
  const conn = s.byId[id];
  if (!conn) return false;
  const key = connectionWorkspaceKey(conn);
  const replaces = prev.order.find((p) => {
    const old = prev.byId[p];
    return old !== undefined && !s.byId[p] && connectionWorkspaceKey(old) === key;
  });
  if (replaces && !wasRestoring(replaces, conn.info.currentDatabase)) return true;
  return s.order.slice(0, s.order.indexOf(id)).some((o) => {
    const other = s.byId[o];
    return other !== undefined && connectionWorkspaceKey(other) === key;
  });
}

/**
 * A profile connected later whose workspace is still remembered (not reopened at startup, or its
 * reconnect failed) gets its tabs back, unless it already has some. SQL Query tabs follow the
 * auto-save setting. Table and tool tabs require the same database and "Restore workspace tabs".
 */
export function installConnectRestore(qc: QueryClient): void {
  if (uninstallConnectRestore) return;
  uninstallConnectRestore = useConnectionsStore.subscribe((s, prev) => {
    for (const id of s.order) {
      if (prev.byId[id]) continue;
      const conn = s.byId[id];
      if (!conn) continue;
      const { profileId, currentDatabase } = conn.info;
      // The profile's first connection may land on another database than the saved one and takes
      // that workspace's SQL tabs; one that comes while the profile is already open is a workspace
      // of its own and restores only its own database's entry, never another one's.
      const profileIsOpen = s.order.some(
        (o) => o !== id && s.byId[o]?.info.profileId === profileId,
      );
      const ws = rememberedWorkspace(profileId, currentDatabase, { exact: profileIsOpen });
      // A reconnect swaps the connection id but keeps the workspace (and its tabs); the startup
      // restore handles the profiles it reopens itself.
      if (!ws || isRestoring(ws) || isReconnect(s, prev, id)) continue;
      const sameDatabase = ws.database === null || ws.database === currentDatabase;
      // Keep a workspace queued for startup available on its own database until it is restored.
      if (ws.open && !sameDatabase) continue;
      const token = beginRestoring(ws);
      bindRestoring(token, id, currentDatabase);
      const hasTabs = useTabsStore.getState().tabs.some((t) => t.connectionId === id);
      const restore = hasTabs
        ? Promise.resolve<RestoreResult>({ restored: 0, skipped: [] })
        : restoreWorkspaceTabs(qc, id, ws, {
            tables: getPrefs().reopenWorkspaces && sameDatabase,
          });
      void restore.then(
        ({ restored, skipped, unchecked, interrupted, unreadableFiles }) => {
          endRestoring(token, !interrupted, unreadableFiles);
          if (interrupted) return;
          reportSkipped(conn.info.name, skipped, unchecked, unreadableFiles);
          // Off the saved database only the SQL Query tabs come back (`restored` counts them).
          if (!sameDatabase && ws.database)
            reportMoved(conn.info.name, restored, currentDatabase, ws.database);
        },
        (err: unknown) => {
          endRestoring(token, false);
          console.warn("[session] restore failed", err);
        },
      );
    }
  });
}

/**
 * This window keeps the session saved from now on: the window that did closed (or every window
 * had, and this one opened after). Reads the saved session (the closed window wrote it last),
 * keeps its workspaces remembered but closed (they went away with their window, so they are not
 * reopened at the next start, but connecting their profile brings their tabs back) and starts
 * saving with this window's workspaces live. Once per window; false when it already keeps it (the
 * main window does from startup).
 */
export async function adoptSession(qc: QueryClient): Promise<boolean> {
  if (started) return false;
  started = true;
  const session = await loadSession();
  if (!session) {
    started = false;
    return false;
  }
  setRemembered(session.workspaces);
  closeRemembered(Date.now());
  installSessionPersistence();
  installConnectRestore(qc);
  return true;
}

/**
 * A window other than the main one keeps the session saved once it is its keeper: at startup when
 * the backend says so, or when the backend tells it the keeper closed (`window:session-owner`).
 * Returns the uninstall function.
 */
export function installSessionOwnership(qc: QueryClient): () => void {
  let gone = false;
  let unlisten: Unlisten | null = null;
  let stopSecondary: (() => void) | undefined;
  const adopt = () => {
    if (!gone) void adoptSession(qc).catch((err: unknown) => console.warn("[session]", err));
  };
  void listenWindowEvent("window:session-owner", adopt)
    .then((u) => {
      if (gone) u();
      else unlisten = u;
    })
    .catch((error: unknown) => {
      if (!gone) console.warn("[session] owner listener unavailable", error);
    })
    .then(async () => {
      if (gone) return;
      const label = await windowLabel();
      // Subscribe first, so a promotion during the startup check cannot be missed.
      // The main window keeps the session from startup (`restoreAtStartup`).
      if (gone || label === MAIN_WINDOW) return;
      const instances = await ipc.windows.sessionInstances();
      if (gone) return;
      const instanceId = instances[label];
      if (instanceId) stopSecondary = installSecondarySessionPersistence(instanceId);
      if (await ipc.windows.isSessionOwner().catch(() => false)) adopt();
    })
    .catch((err: unknown) => {
      if (!gone) console.warn("[session] could not initialize window recovery", err);
    });
  return () => {
    gone = true;
    unlisten?.();
    stopSecondary?.();
  };
}

/** Test-only: allow another startup restore and drop the connect hook. */
export function resetSessionRestoreForTests(): void {
  started = false;
  recoveryReleaseToRetry = null;
  uninstallConnectRestore?.();
  uninstallConnectRestore = null;
}

export interface HandoffDeps {
  qc: QueryClient;
  /** Resolves once the preferences were read (`loadPrefs`). */
  prefsLoaded: () => Promise<void>;
}

interface HandoffConnection {
  id: string;
  database: string | null;
}

/** A default-database handoff uses the database first opened for it, even after a switch. */
function currentHandoffConnection(opened: HandoffConnection, ws: SessionWorkspace) {
  const conn = useConnectionsStore.getState().byId[opened.id];
  return conn?.status === "connected" &&
    !conn.switchingDatabase &&
    conn.info.profileId === ws.profileId &&
    conn.info.currentDatabase === opened.database &&
    (ws.database === null || opened.database === ws.database)
    ? conn
    : null;
}

async function connectHandoff(
  deps: HandoffDeps,
  ws: SessionWorkspace,
): Promise<HandoffConnection | null> {
  // Opened with a connection: a workspace window from the start.
  startupOpening();
  await deps.prefsLoaded().catch(() => undefined);
  const connectionId = await connectWorkspace(deps.qc, ws.profileId, ws.database);
  if (!connectionId) return null;
  const connected = useConnectionsStore.getState().byId[connectionId];
  if (!connected) return null;
  const opened = { id: connectionId, database: connected.info.currentDatabase };
  if (ws.schema && currentHandoffConnection(opened, ws)) {
    try {
      const schemas = await deps.qc.fetchQuery({
        queryKey: schemaKeys.schemas(connectionId),
        queryFn: () => ipc.schema.schemas(connectionId),
        staleTime: 5 * 60_000,
      });
      const current = currentHandoffConnection(opened, ws);
      if (
        current?.currentSchema === connected.currentSchema &&
        schemas.some((s) => s.name === ws.schema)
      )
        useConnectionsStore.getState().setCurrentSchema(connectionId, ws.schema);
    } catch {
      // The sidebar shows the default schema.
    }
  }
  return opened;
}

function ownsMoveDestination(connectionId: string, ws: SessionWorkspace): boolean {
  const { byId, activeId } = useConnectionsStore.getState();
  const conn = byId[connectionId];
  return (
    conn?.status === "connected" &&
    !conn.switchingDatabase &&
    activeId === connectionId &&
    conn.info.profileId === ws.profileId &&
    handoffDatabase(conn.info) === ws.database
  );
}

function discardMovedTabs(ids: readonly string[]): void {
  // Clear the unmounted documents before closing, so they cannot become the last SQL script.
  for (const id of ids) {
    dropEditor(id);
    dropEditor(splitKey(id));
    dropSplit(id);
  }
  useTabsStore.getState().forceClose([...ids], { keepHistory: false });
  for (const id of ids) {
    useQueryTabsStore.getState().remove(id);
    // An activation can fail before a prepared table tab has joined the tab strip.
    if (useTableTabsStore.getState().slices[id]) useTableTabsStore.getState().remove(id);
  }
}

async function openMovedTab(
  deps: HandoffDeps,
  moveId: string,
  ws: SessionWorkspace | null,
): Promise<string | null> {
  useWindowShape.setState({ preparingTabMove: true });
  let connectionId: string | null = null;
  let prepared: PreparedWorkspaceTabs | null = null;
  let autoSaveTabId: string | undefined;
  try {
    try {
      if (ws && ws.tabs.length === 1) {
        connectionId = (await connectHandoff(deps, ws))?.id ?? null;
        if (connectionId && ownsMoveDestination(connectionId, ws)) {
          prepared = await prepareWorkspaceTabs(deps.qc, connectionId, ws, {
            tables: true,
            autoSave: false,
          });
        }
      }
    } catch (error) {
      console.warn("[session] could not prepare the moved tab", error);
    }
    const ready = !!(
      prepared?.result.restored === 1 &&
      connectionId &&
      ws &&
      ownsMoveDestination(connectionId, ws)
    );
    const accepted = await ipc.windows.prepareTabMove(moveId, ready).catch(() => false);
    if (accepted) {
      let opened = false;
      try {
        opened = !!(
          ready &&
          connectionId &&
          ws &&
          ownsMoveDestination(connectionId, ws) &&
          prepared?.activate().restored === 1 &&
          (await ensureNativeUnsavedGuard()) &&
          ownsMoveDestination(connectionId, ws)
        );
      } catch (error) {
        console.warn("[session] could not open the moved tab", error);
      }
      const confirmed = await ipc.windows.confirmTabMove(moveId, opened).catch(() => false);
      if (confirmed && opened && connectionId && prepared) {
        const [id] = prepared.tabIds;
        if (
          useTabsStore
            .getState()
            .tabs.some((tab) => tab.id === id && tab.kind === "query" && tab.dirty)
        )
          autoSaveTabId = id;
        const name =
          useConnectionsStore.getState().byId[connectionId]?.info.name ?? "the workspace";
        reportSkipped(name, prepared.result.skipped, prepared.result.unchecked);
        return connectionId;
      }
      if (prepared) discardMovedTabs(prepared.tabIds);
    }
    // The native registry disposes the canceled destination. The browser mock keeps it usable.
    if (
      isMock &&
      connectionId &&
      !useTabsStore.getState().tabs.some((tab) => tab.connectionId === connectionId)
    ) {
      await ipc.connections.disconnect(connectionId).catch(() => undefined);
      useConnectionsStore.getState().remove(connectionId);
      if (useConnectionsStore.getState().order.length === 0)
        useUiStore.getState().setView("launcher");
    }
    return null;
  } finally {
    useWindowShape.setState({ preparingTabMove: false });
    // File writes start only after the native move transfers ownership to this window.
    if (autoSaveTabId) scheduleFileAutoSave(autoSaveTabId);
  }
}

/** Opens the handed-over connection and activates its tab when the move is accepted. */
export async function openHandoff(deps: HandoffDeps): Promise<string | null> {
  const handoff = await ipc.windows.takeHandoff().catch(() => null);
  const ws = handoffWorkspace(handoff);
  if (handoff?.moveId) return openMovedTab(deps, handoff.moveId, ws);
  if (!ws) return null;
  try {
    const opened = await connectHandoff(deps, ws);
    if (!opened) return null;
    if (ws.tabs.length === 0) return opened.id;
    const target = currentHandoffConnection(opened, ws);
    const result = target
      ? await restoreWorkspaceTabs(deps.qc, opened.id, ws, { tables: true, autoSave: false })
      : null;
    if (!result || result.interrupted) {
      toast.warning("Could not open the linked tab", {
        description: "The connection or database changed while the window was opening.",
      });
    } else reportSkipped(target?.info.name ?? "the workspace", result.skipped, result.unchecked);
    return opened.id;
  } finally {
    void ipc.windows.finishHandoff().catch((error: unknown) => {
      console.warn("[session] could not finish the workspace handoff", error);
    });
  }
}
