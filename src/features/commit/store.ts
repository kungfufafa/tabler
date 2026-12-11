import { create } from "zustand";
import { toast } from "sonner";
import type { DefinitionRestore } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";

/** Where the last workspace commit of a connection stopped (shown in its Preview sheet). */
export interface CommitFailure {
  connectionId: string;
  /** The failing part (`WorkspaceSource.key`); null when the server did not say. */
  key: string | null;
  message: string;
  /** The server's detail and hint. */
  detail: string | null;
  /** Index of the failing statement in that part's `sql`. */
  statementIndex: number | null;
  /** That part's statements as they were sent. */
  sql: string[];
  /** It all ran in one transaction, so nothing stayed ("All changes were reverted"). */
  atomic: boolean;
  /** The submitted changes associated with a confirmed rollback. */
  rollbackDraft?: string;
  /** No outcome was acknowledged. A retry needs to be reviewed. */
  outcomeUnknown?: true;
  /**
   * For a failed definition on MySQL (which drops the old routine before it creates the new one):
   * what became of the previous version, put back or handed back as text.
   */
  restore: DefinitionRestore | null;
}

/** The open Preview sheet; `onCommitted` runs once after its own commit went through. */
export interface WorkspaceReview {
  connectionId: string;
  onCommitted: (() => void) | null;
  planChanged?: true;
}

interface CommitState {
  sheet: WorkspaceReview | null;
  /** Connections whose workspace is being committed right now. */
  committing: Record<string, true>;
  /** The local connections protected by each active Restore reservation. */
  restoreHolds: ReadonlyMap<string, ReadonlySet<string>>;
  /** A connection on the endpoint cannot enter or leave another database during Restore. */
  restoreSwitchHolds: ReadonlyMap<string, ReadonlySet<string>>;
  /** Released reservation IDs whose delayed notifications can no longer acquire a hold. */
  retiredRestoreReservations: ReadonlySet<string>;
  failures: Readonly<Record<string, CommitFailure>>;
  /**
   * Bumped per tab once its staged work was committed or discarded: its grid clears the
   * selection of the edited rows (TablePlus #2979), its structure view resets.
   */
  generation: Record<string, number>;
}

export const useCommitStore = create<CommitState>()(() => ({
  sheet: null,
  committing: {},
  restoreHolds: new Map(),
  restoreSwitchHolds: new Map(),
  retiredRestoreReservations: new Set(),
  failures: {},
  generation: {},
}));

export function openWorkspaceSheet(
  connectionId: string,
  onCommitted: (() => void) | null = null,
  options?: Pick<WorkspaceReview, "planChanged">,
): void {
  useCommitStore.setState({ sheet: { connectionId, onCommitted, ...options } });
}

export function closeWorkspaceSheet(): void {
  useCommitStore.setState({ sheet: null });
}

export const COMMIT_BUSY_REASON = "Wait for the commit to finish";
export const RESTORE_BUSY_REASON = "Wait for Restore to finish";

type WorkspaceBusyReason = typeof COMMIT_BUSY_REASON | typeof RESTORE_BUSY_REASON;

function containsRestoreHold(holds: CommitState["restoreHolds"], connectionId: string): boolean {
  for (const connections of holds.values()) {
    if (connections.has(connectionId)) return true;
  }
  return false;
}

function busyReason(state: CommitState, connectionId: string | null): WorkspaceBusyReason | null {
  if (connectionId === null) return null;
  if (containsRestoreHold(state.restoreHolds, connectionId)) return RESTORE_BUSY_REASON;
  return state.committing[connectionId] === true ? COMMIT_BUSY_REASON : null;
}

export function workspaceBusyReason(connectionId: string | null): WorkspaceBusyReason | null {
  return busyReason(useCommitStore.getState(), connectionId);
}

export function useWorkspaceBusyReason(connectionId: string | null): WorkspaceBusyReason | null {
  return useCommitStore((state) => busyReason(state, connectionId));
}

export function isCommitting(connectionId: string | null): boolean {
  return workspaceBusyReason(connectionId) !== null;
}

export function useCommitting(connectionId: string | null): boolean {
  return useCommitStore((state) => busyReason(state, connectionId) !== null);
}

function reportBusy(reason: WorkspaceBusyReason | null): boolean {
  if (reason === null) return false;
  toast.message(reason, {
    id:
      reason === RESTORE_BUSY_REASON
        ? "workspace-restore-in-progress"
        : "workspace-commit-in-progress",
  });
  return true;
}

/** Checks again at mutation time, including commands from a stale menu or a native child. */
export function blockWhileCommitting(connectionId: string | null): boolean {
  return reportBusy(workspaceBusyReason(connectionId));
}

export function isRestoreSessionSwitchHeld(connectionId: string): boolean {
  return containsRestoreHold(useCommitStore.getState().restoreSwitchHolds, connectionId);
}

export function blockSessionSwitchDuringRestore(connectionId: string): boolean {
  return isRestoreSessionSwitchHeld(connectionId) && reportBusy(RESTORE_BUSY_REASON);
}

/** A renderer owns every workspace in its window, including ones that are out of view. */
export function hasCommitInProgress(): boolean {
  return windowBusyReason() !== null;
}

export function blockWhileWindowCommitting(): boolean {
  return reportBusy(windowBusyReason());
}

function windowBusyReason(): WorkspaceBusyReason | null {
  const { committing, restoreHolds } = useCommitStore.getState();
  if (restoreHolds.size > 0) return RESTORE_BUSY_REASON;
  return Object.keys(committing).length > 0 ? COMMIT_BUSY_REASON : null;
}

function updateRestoreHold(
  holds: CommitState["restoreHolds"],
  reservationId: string,
  connectionIds: readonly string[],
): CommitState["restoreHolds"] {
  const connections = new Set(connectionIds);
  const previous = holds.get(reservationId);
  if (connections.size === (previous?.size ?? 0) && connectionIds.every((id) => previous?.has(id)))
    return holds;

  const updated = new Map(holds);
  if (connections.size > 0) updated.set(reservationId, connections);
  else updated.delete(reservationId);
  return updated;
}

/** Protects edits to the target and database switches on its endpoint in one state change. */
export function holdRestoreEdits(
  reservationId: string,
  editConnectionIds: readonly string[],
  switchConnectionIds: readonly string[] = editConnectionIds,
): boolean {
  const state = useCommitStore.getState();
  if (state.retiredRestoreReservations.has(reservationId)) return false;
  const restoreHolds = updateRestoreHold(state.restoreHolds, reservationId, editConnectionIds);
  const restoreSwitchHolds = updateRestoreHold(
    state.restoreSwitchHolds,
    reservationId,
    switchConnectionIds,
  );
  if (restoreHolds !== state.restoreHolds || restoreSwitchHolds !== state.restoreSwitchHolds)
    useCommitStore.setState({ restoreHolds, restoreSwitchHolds });
  return !useCommitStore.getState().retiredRestoreReservations.has(reservationId);
}

export function releaseRestoreEdits(reservationId: string): void {
  useCommitStore.setState((state) => {
    if (state.retiredRestoreReservations.has(reservationId)) return state;
    return {
      retiredRestoreReservations: new Set(state.retiredRestoreReservations).add(reservationId),
      restoreHolds: updateRestoreHold(state.restoreHolds, reservationId, []),
      restoreSwitchHolds: updateRestoreHold(state.restoreSwitchHolds, reservationId, []),
    };
  });
}

export function setCommitting(connectionId: string, on: boolean): void {
  useCommitStore.setState((s) => {
    if ((s.committing[connectionId] === true) === on) return s;
    const committing = { ...s.committing };
    if (on) committing[connectionId] = true;
    else delete committing[connectionId];
    return { committing };
  });
}

export function setFailure(failure: CommitFailure): void {
  if (!useConnectionsStore.getState().byId[failure.connectionId]) return;
  useCommitStore.setState((s) => ({
    failures: { ...s.failures, [failure.connectionId]: failure },
  }));
}

/** Forgets the connection's last failure. */
export function clearFailure(connectionId: string): void {
  useCommitStore.setState((s) => {
    if (!s.failures[connectionId]) return s;
    const failures = { ...s.failures };
    delete failures[connectionId];
    return { failures };
  });
}

useConnectionsStore.subscribe((next, previous) => {
  if (next.byId === previous.byId) return;
  for (const id of Object.keys(useCommitStore.getState().failures)) {
    const current = next.byId[id];
    if (!current || current.info.currentDatabase !== previous.byId[id]?.info.currentDatabase)
      clearFailure(id);
  }
});

export function bumpGeneration(tabId: string): void {
  useCommitStore.setState((s) => ({
    generation: { ...s.generation, [tabId]: (s.generation[tabId] ?? 0) + 1 },
  }));
}

/** `generation` of a tab: 0 until its staged work was first committed or discarded. */
export function useCommitGeneration(tabId: string): number {
  return useCommitStore((s) => s.generation[tabId] ?? 0);
}

/** Test helper. */
export function resetCommitStore(): void {
  useCommitStore.setState({
    sheet: null,
    committing: {},
    restoreHolds: new Map(),
    restoreSwitchHolds: new Map(),
    retiredRestoreReservations: new Set(),
    failures: {},
    generation: {},
  });
}
