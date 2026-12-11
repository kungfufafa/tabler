import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { create } from "zustand";
import { blockSessionSwitchDuringRestore, blockWhileCommitting } from "@/features/commit/store";
import { closeConnectionTabs } from "@/features/connections/closeGuard";
import { openConnectionOf } from "@/features/connections/openProfile";
import { captureEditorFocus } from "@/features/editor/captureEditorFocus";
import { pauseFileAutoSavesForClose } from "@/features/editor/fileAutoSave";
import {
  beginConnectionSessionChange,
  useConnectionSessionChanges,
} from "@/features/connections/sessionChange";
import { beginExportDatabaseSwitch, closeExport, useExportStore } from "@/features/export/store";
import {
  askConnectionPassword,
  isPromptCancelled,
  takeHandedOverPassword,
} from "@/features/connections/passwordPromptStore";
import {
  fetchConnectionProfile,
  hostKeyDeclined,
  profileKeys,
  withHostKeyTrust,
} from "@/features/connections/useConnections";
import { usePaletteStore } from "@/features/palette/store";
import { resetDatabaseCaches } from "@/features/structure/invalidate";
import {
  beginWorkspaceActivation,
  connectionWorkspaceKey,
  moveWorkspace,
  railOrder,
  showWorkspace,
} from "@/features/tabs/workspaces";
import { ipc, toIpcError, type ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { workspaceKey } from "@/stores/session";
import { rememberClosedWorkspace, retainRememberedWorkspaceTabs } from "@/stores/sessionPersist";
import { useTabsStore, workspaceTabs } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";

interface DatabaseSwitchState {
  /** connectionId → database a switch is on its way to. */
  pending: Readonly<Record<string, string>>;
}

/** Database switches in flight, shared by the sidebar picker and the palette (⌘K). */
export const useDatabaseSwitchStore = create<DatabaseSwitchState>()(() => ({ pending: {} }));

// Startup and recovery can open a workspace directly, without an originating connection.
const openingDatabaseByProfile = new Map<string, string | null>();

/** The database `connectionId` is being switched to, or null. */
export function useSwitchingDatabase(connectionId: string | null): string | null {
  return useDatabaseSwitchStore((s) => (connectionId ? (s.pending[connectionId] ?? null) : null));
}

function setPending(connectionId: string, database: string | null) {
  useDatabaseSwitchStore.setState((s) => {
    const pending = { ...s.pending };
    if (database === null) delete pending[connectionId];
    else pending[connectionId] = database;
    return { pending };
  });
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** One switch at a time: a second one would race the first for the connection's info. */
function busy(connectionId: string): boolean {
  return useDatabaseSwitchStore.getState().pending[connectionId] !== undefined;
}

function changingDatabase(connectionId: string): boolean {
  return useConnectionSessionChanges.getState().pending.get(connectionId) === "database";
}

function databaseInTransition(profileId: string, database: string | null): string | undefined {
  const { byId } = useConnectionsStore.getState();
  const { pending: destinations } = useDatabaseSwitchStore.getState();
  for (const [id, change] of useConnectionSessionChanges.getState().pending) {
    const info = byId[id]?.info;
    if (
      change === "database" &&
      info?.profileId === profileId &&
      (database === null || info.currentDatabase === database || destinations[id] === database)
    )
      return id;
  }
}

function waitForDatabaseSwitch(connectionId: string): Promise<void> {
  return new Promise((resolve) => {
    const stop = useConnectionSessionChanges.subscribe(({ pending }) => {
      if (pending.get(connectionId) === "database") return;
      stop();
      resolve();
    });
  });
}

/** Keeps one workspace per profile and database in this window, including in-flight opens. */
function canSwitchInPlace(connectionId: string, profileId: string, database: string): boolean {
  if (workspaceOf(profileId, database) !== null) {
    toast.message("Database is already open", {
      description: "Open its existing workspace to keep the tabs in both workspaces.",
    });
    return false;
  }
  const opening = openingDatabaseByProfile.get(profileId);
  const switching = databaseInTransition(profileId, database);
  if (opening === database || opening === null || (switching && switching !== connectionId)) {
    toast.message("Database is opening in another workspace", {
      description: "Wait for that workspace to finish opening.",
    });
    return false;
  }
  return true;
}

/**
 * The workspace changed database in place: its saved rail position follows it (the rail orders
 * workspaces by profile and database).
 */
function renameRailKey(from: string, to: string): void {
  const ui = useUiStore.getState();
  if (from === to || !ui.railOrder.includes(from)) return;
  ui.setRailOrder(
    ui.railOrder.includes(to)
      ? ui.railOrder.filter((k) => k !== from)
      : ui.railOrder.map((k) => (k === from ? to : k)),
  );
}

async function apply(
  qc: QueryClient,
  connectionId: string,
  database: string,
  restoreEditor: ReturnType<typeof captureEditorFocus>,
): Promise<boolean> {
  // Two requests can wait on the same "Discard changes?" prompt; only the first one runs.
  if (
    busy(connectionId) ||
    blockWhileCommitting(connectionId) ||
    blockSessionSwitchDuringRestore(connectionId)
  )
    return false;
  const before = useConnectionsStore.getState().byId[connectionId];
  // The destination can have been opened while the user was reviewing Discard.
  if (!before || !canSwitchInPlace(connectionId, before.info.profileId, database)) return false;
  setPending(connectionId, database);
  useConnectionsStore.getState().setSwitchingDatabase(connectionId, true);
  try {
    if (useExportStore.getState().target?.connectionId === connectionId) closeExport();
    const info = await ipc.connections.switchDatabase(connectionId, database);
    const conns = useConnectionsStore.getState();
    const live = conns.byId[connectionId];
    if (
      !live?.switchingDatabase ||
      live.info.profileId !== before.info.profileId ||
      live.info.currentDatabase !== before.info.currentDatabase
    )
      return false;
    // The backend switched: only now do the old database's tabs go. Save its workspace first
    // (tabs still open, still keyed by the old database) for "Reopen last closed workspace".
    rememberClosedWorkspace(connectionId);
    // Remove outgoing tabs before publishing the new database to session subscribers.
    useTabsStore.getState().closeForConnection(connectionId);
    conns.setCurrentSchema(connectionId, null);
    retainRememberedWorkspaceTabs(info.profileId, info.currentDatabase);
    conns.setInfo(info);
    const after = useConnectionsStore.getState().byId[connectionId];
    if (after) renameRailKey(connectionWorkspaceKey(before), connectionWorkspaceKey(after));
    // Same connection id, another database: nothing cached for the old one may show again.
    resetDatabaseCaches(qc, connectionId);
    return true;
  } catch (e) {
    if (useConnectionsStore.getState().byId[connectionId]?.switchingDatabase) {
      toast.error("Could not switch database", { description: errorMessage(e) });
      // The workspace can accept focus again once React removes inert.
      if (restoreEditor) requestAnimationFrame(restoreEditor);
    }
    return false;
  } finally {
    useConnectionsStore.getState().setSwitchingDatabase(connectionId, false);
    setPending(connectionId, null);
  }
}

/**
 * Points `connectionId` at another database of the same server (PostgreSQL, MySQL). Switching
 * drops every tab of the connection once it succeeded, so tabs holding unsaved work get the
 * "Discard changes?" prompt first; cancelling keeps everything as it is, and so does a failed
 * switch (a toast says why). Resolves true
 * once the connection is on `database` (right away when it already is).
 */
export async function switchDatabase(
  qc: QueryClient,
  connectionId: string,
  database: string,
): Promise<boolean> {
  const connection = useConnectionsStore.getState().byId[connectionId];
  if (!connection) return false;
  if (connection.info.currentDatabase === database) return true;
  if (
    busy(connectionId) ||
    blockWhileCommitting(connectionId) ||
    blockSessionSwitchDuringRestore(connectionId) ||
    !canSwitchInPlace(connectionId, connection.info.profileId, database)
  )
    return false;
  const endChange = beginConnectionSessionChange(connectionId, "database");
  if (!endChange) {
    if (useConnectionSessionChanges.getState().pending.get(connectionId) === "encoding")
      toast.error("Wait for the encoding change to finish.");
    return false;
  }
  const endSwitch = beginExportDatabaseSwitch(connectionId);
  if (!endSwitch) {
    endChange();
    toast.error("Wait for the export or database switch to finish.");
    return false;
  }
  // The Discard prompt goes away before the backend accepts or rejects the switch.
  const resumeFileAutoSaves = pauseFileAutoSavesForClose(
    workspaceTabs(useTabsStore.getState().tabs, connectionId).map((tab) => tab.id),
  );
  try {
    // The confirmation or inert workspace can take focus away from the current draft.
    const restoreEditor =
      useConnectionsStore.getState().activeId === connectionId ? captureEditorFocus() : null;
    let applied: Promise<boolean> = Promise.resolve(false);
    // A check only: the tabs stay until the backend switched, so a failure loses nothing.
    const proceeded = await closeConnectionTabs(
      connectionId,
      () => {
        applied = apply(qc, connectionId, database, restoreEditor);
      },
      { keepTabs: true },
    );
    return proceeded && (await applied);
  } finally {
    endSwitch();
    endChange();
    resumeFileAutoSaves();
  }
}

// --- per-database workspaces ---------------------------------------------------------------

/** The open connection (workspace) of `profileId` on `database`, if any. */
export function workspaceOf(profileId: string, database: string | null): string | null {
  const s = useConnectionsStore.getState();
  const key = workspaceKey({ profileId, database });
  return (
    s.order.find((id) => {
      const conn = s.byId[id];
      return conn !== undefined && connectionWorkspaceKey(conn) === key;
    }) ?? null
  );
}

/**
 * Connects `profileId` straight to `database` (null: the profile's own) in a workspace of its
 * own. The caller can register the connection before deciding whether to show it. An
 * "Ask every time" profile is asked for its password only when the backend
 * does not have it (it keeps the one typed while any connection of the profile is open, in any
 * window); SSH host keys are confirmed as on any connect. Resolves with
 * the new connection, or null when the connect failed (a toast says why) or was cancelled.
 */
export async function connectWorkspace(
  qc: QueryClient,
  profileId: string,
  database: string | null,
  { activate = true }: { activate?: boolean } = {},
): Promise<string | null> {
  const palette = usePaletteStore.getState();
  // One connect per profile at a time (shared with the palette and the connection list).
  if (!palette.beginConnect(profileId)) return null;
  openingDatabaseByProfile.set(profileId, database);
  let name: string | null = null;
  try {
    const profile = await fetchConnectionProfile(qc, profileId);
    name = profile.name.trim() || null;
    const destination = database ?? profile.database;
    openingDatabaseByProfile.set(profileId, destination);
    if (
      (destination !== null && workspaceOf(profileId, destination) !== null) ||
      databaseInTransition(profileId, destination)
    ) {
      toast.message("Database already has a workspace", {
        description: "Open its workspace once the database change finishes.",
      });
      return null;
    }
    const attempt = (password: string | null) =>
      withHostKeyTrust(profileId, "connect", name, () =>
        ipc.connections.connect(profileId, password, database),
      );
    let info: ConnectionInfo;
    if (profile.options.passwordMode === "ask" && openConnectionOf(profileId) === null) {
      const handedOver = takeHandedOverPassword(profileId);
      if (handedOver !== undefined) info = await attempt(handedOver);
      else
        try {
          // Another window's connection of the profile may have it (the backend keeps it).
          info = await attempt(null);
        } catch (e) {
          if (toIpcError(e).code !== "AUTH_FAILED") throw e;
          info = await attempt(
            await askConnectionPassword(profile.name, "connect", profile.driver),
          );
        }
    } else info = await attempt(null);
    useConnectionsStore.getState().add(info, { activate });
    if (activate) useUiStore.getState().setView("workspace");
    void qc.invalidateQueries({ queryKey: profileKeys.all });
    return info.connectionId;
  } catch (e) {
    if (!hostKeyDeclined(e) && !isPromptCancelled(e) && toIpcError(e).code !== "CANCELLED")
      toast.error(`Could not open ${database ?? name ?? "the connection"}`, {
        description: toIpcError(e).message,
      });
    return null;
  } finally {
    openingDatabaseByProfile.delete(profileId);
    usePaletteStore.getState().endConnect(profileId);
  }
}

/**
 * TablePlus ⌘K → open a database (double-click / ↩): another database of the connection's server
 * opens in a new workspace next to this one (a connection of its own, since a session is on one
 * database); the database's workspace is shown when it is open already. "Open in Current
 * Workspace" (`switchDatabase`) keeps today's behaviour. Resolves true once that workspace shows.
 */
export async function openDatabaseWorkspace(
  qc: QueryClient,
  connectionId: string,
  database: string,
): Promise<boolean> {
  const conn = useConnectionsStore.getState().byId[connectionId];
  if (!conn) return false;
  if (conn.info.currentDatabase === database)
    return !changingDatabase(connectionId) && showWorkspace(connectionId);
  // SQLite has one database per file: nothing to open beside it.
  if (conn.info.driver === "sqlite") return false;
  const { profileId } = conn.info;
  const open = workspaceOf(profileId, database);
  if (open && !changingDatabase(open)) return showWorkspace(open);
  // Finish an initial server-only login in place: it has no database workspace to preserve.
  if (conn.info.currentDatabase === null) {
    if (changingDatabase(connectionId)) return false;
    // The switch closes the connection's maintenance tabs itself.
    const activation = beginWorkspaceActivation({ watchTabs: false });
    try {
      const switched = await switchDatabase(qc, connectionId, database);
      return switched && activation.isCurrent() && showWorkspace(connectionId);
    } finally {
      activation.cancel();
    }
  }
  if (busy(connectionId) || usePaletteStore.getState().connecting.includes(profileId)) return false;
  const activation = beginWorkspaceActivation();
  setPending(connectionId, database);
  try {
    // Don't open the outgoing database while its workspace is still changing or create a second
    // workspace for an incoming database. Resolve the intended database after the switch settles.
    let transitioning = databaseInTransition(profileId, database);
    while (transitioning) {
      await waitForDatabaseSwitch(transitioning);
      const { byId, disconnecting } = useConnectionsStore.getState();
      if (!activation.isCurrent() || !byId[connectionId] || disconnecting.includes(connectionId))
        return false;
      const ready = workspaceOf(profileId, database);
      if (ready && !changingDatabase(ready)) return showWorkspace(ready);
      transitioning = databaseInTransition(profileId, database);
    }

    const created = await connectWorkspace(qc, profileId, database, { activate: false });
    if (!created) return false;
    // The new workspace sits right after the one it was opened from.
    const rail = railOrder();
    const from = rail.indexOf(created);
    const after = rail.indexOf(connectionId);
    if (from >= 0 && after >= 0 && from !== after + 1)
      moveWorkspace(from, from > after ? after + 1 : after);
    return activation.isCurrent() && showWorkspace(created);
  } finally {
    setPending(connectionId, null);
    activation.cancel();
  }
}
