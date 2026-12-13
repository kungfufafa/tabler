import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { create } from "zustand";
import { releaseRestoreEdits } from "@/features/commit/store";
import { announceFileDone } from "@/features/notify/done";
import { notifyInBackground } from "@/features/notify/notify";
import { invalidateConnectionSchema, reportHeldTables } from "@/features/structure/invalidate";
import { capsOf } from "@/lib/caps";
import {
  ipc,
  toIpcError,
  type BackupEvent,
  type BackupJobRequest,
  type BackupJobResult,
  type BackupLogLine,
  type ConnectionProfile,
  type RestoreFileInfo,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { guardJob } from "./guard";
import { basename, formatBytes, formatElapsed, wholeRestoreProfile } from "./options";
import {
  otherRestoreWorkspaces,
  type RestoreTargetProfile,
  type RestoreWorkspace,
} from "./restoreWorkspaceBridge";
import {
  cancelHeldRestoreReads,
  checkLocalRestoreEdits,
  pendingRestoreEdits,
  resolveRestoreTarget,
  verifyRestoreConnections,
  type RestoreWorkspaceTarget,
} from "./restoreWorkspaceState";
import { describeBackupSourceError, restoreSourceProblem } from "./sourceError";

export type BackupMode = "backup" | "restore";

export interface BackupRequest {
  mode: BackupMode;
  /** Preselected saved connection (profile id); null = pick it in the dialog. */
  profileId: string | null;
  /** Preselected database; null = the connection's default. */
  database: string | null;
}

/** Lines kept in the window's log (the backend caps what it sends, too). */
export const MAX_LOG_LINES = 2_000;

export type BackupRunStatus = "running" | "failed" | "canceled" | "done";

/** A backup / restore that runs (or just ended) in the window. */
export interface BackupRun {
  jobId: string;
  mode: BackupMode;
  profileId: string;
  profileName: string;
  database: string;
  /** The file written (backup, once started) or read (restore). */
  path: string | null;
  /** The binary's command line (never holds the password). */
  command: string | null;
  startedAt: number;
  /** Ended at (for the elapsed time of a finished run). */
  endedAt: number | null;
  bytes: number;
  /** Restore: size of the file being read; null when the binary reads it itself. */
  total: number | null;
  log: BackupLogLine[];
  /** The position of the first retained line in this run's output. */
  logStartIndex: number;
  cancelling: boolean;
  refreshing: boolean;
  status: BackupRunStatus;
  error: string | null;
  /** What to try next (the backend's hint: exit code, a known remedy). */
  errorHint: string | null;
  /** Error lines in the output of a run that still succeeded (psql without ON_ERROR_STOP). */
  errors: number;
}

interface BackupState {
  /** The open window's request; null while it is closed. */
  request: BackupRequest | null;
  /** What the window shows: kept after it closes so its content stays during the exit animation. */
  shown: BackupRequest | null;
  /** Bumped on every open so the window starts from the remembered options again. */
  session: number;
  /** Owns the current picker or Safe Mode approval until it dispatches or the form closes. */
  preparation: symbol | null;
  /** Owns a dispatched SQLite copy, which does not have a cancellable dump job. */
  sqliteCopy: symbol | null;
  run: BackupRun | null;
  cancelFeedback: { title: string; description: string | undefined; warning: boolean } | null;
}

export const useBackupStore = create<BackupState>()(() => ({
  request: null,
  shown: null,
  session: 0,
  preparation: null,
  sqliteCopy: null,
  run: null,
  cancelFeedback: null,
}));

/**
 * Opens the Backup / Restore window (welcome screen buttons, File ▸ Backup… / Restore…). While a
 * job runs the window reopens on it instead.
 */
export function openBackup(request: BackupRequest): void {
  useBackupStore.setState((s) => {
    const run = s.run;
    if (run?.status === "running") {
      const current = { mode: run.mode, profileId: run.profileId, database: run.database };
      return { request: current, shown: s.request ? s.shown : current };
    }
    return {
      request,
      shown: request,
      session: s.session + 1,
      preparation: null,
      run: null,
      cancelFeedback: null,
    };
  });
}

/**
 * Closes the window; a running job keeps going, shows its progress in a toast
 * (`backupProgressToast`) and reports through a toast when it ends.
 */
export function closeBackup(): void {
  useBackupStore.setState((s) => ({
    request: null,
    preparation: null,
    run: s.run?.status === "running" ? s.run : null,
  }));
}

export function beginBackupPreparation(session?: number): symbol | null {
  const state = useBackupStore.getState();
  if (state.preparation || state.sqliteCopy || state.run?.status === "running") return null;
  if (session !== undefined && (state.session !== session || !state.request)) return null;
  const preparation = Symbol();
  useBackupStore.setState({ preparation });
  return preparation;
}

export function isBackupPreparationCurrent(preparation: symbol): boolean {
  return useBackupStore.getState().preparation === preparation;
}

export function endBackupPreparation(preparation: symbol): void {
  if (isBackupPreparationCurrent(preparation)) useBackupStore.setState({ preparation: null });
}

export function beginSqliteBackupCopy(preparation: symbol): (() => void) | null {
  if (!isBackupPreparationCurrent(preparation)) return null;
  useBackupStore.setState({ preparation: null, sqliteCopy: preparation });
  return () => {
    useBackupStore.setState((s) => (s.sqliteCopy === preparation ? { sqliteCopy: null } : s));
  };
}

/** "Show" on the progress toast: the window again, on the running job. */
export function reopenBackup(): void {
  const run = useBackupStore.getState().run;
  if (run?.status === "running")
    openBackup({ mode: run.mode, profileId: run.profileId, database: run.database });
}

/** The progress toast while the window is closed during a job; null = no toast. */
export function backupProgressToast(
  s: Pick<BackupState, "request" | "run">,
): { title: string; description: string } | null {
  const run = s.run;
  if (s.request !== null || run?.status !== "running") return null;
  return {
    title: run.mode === "backup" ? `Backing up ${run.database}` : `Restoring into ${run.database}`,
    description: run.refreshing
      ? "Refreshing restored database…"
      : `${bytesLabel(run)}${run.cancelling ? " · cancelling…" : ""}`,
  };
}

/** Lets go of the closed window's content once it has animated out. */
export function releaseBackupWindow(): void {
  useBackupStore.setState((s) => (s.request ? s : { shown: null }));
}

/** Back from a finished run to the options. */
export function dismissRun(): void {
  useBackupStore.setState((s) => (s.run?.status === "running" ? s : { run: null }));
}

function updateRun(jobId: string, patch: (run: BackupRun) => Partial<BackupRun>): void {
  useBackupStore.setState((s) =>
    s.run?.jobId === jobId ? { run: { ...s.run, ...patch(s.run) } } : s,
  );
}

function onEvent(jobId: string, e: BackupEvent): void {
  if (e.event === "started") {
    updateRun(jobId, (run) => ({ command: e.data.command, path: run.path ?? e.data.path }));
  } else if (e.event === "log") {
    updateRun(jobId, (r) => {
      const log = r.log.concat(e.data.lines);
      const removed = Math.max(0, log.length - MAX_LOG_LINES);
      return {
        log: removed > 0 ? log.slice(removed) : log,
        logStartIndex: r.logStartIndex + removed,
      };
    });
  } else {
    updateRun(jobId, () => ({ bytes: e.data.bytes, total: e.data.total }));
  }
}

export type StartJobArgs = {
  profile: ConnectionProfile;
  database: string;
  binaryPath: string;
  flags: string[];
  gzip: boolean;
  /** The app's query client: open connections on a restored database reload their schema. */
  queryClient: QueryClient;
  workspace?: RestoreWorkspace;
  requiresWorkspace?: boolean;
  now?: () => number;
} & (
  | { mode: "backup"; path: string }
  | {
      mode: "restore";
      source: RestoreFileInfo;
      onSourceProblem?: (message: string) => void;
    }
);

const isOpen = () => useBackupStore.getState().request !== null;

/**
 * A finished job: a backup shows the "open containing folder" popup (or a toast, see
 * `announceFileDone`); a restore a toast. Both post a notification while Tabler is in the
 * background.
 */
function finishedToast(mode: BackupMode, result: BackupJobResult, database: string): void {
  const name = basename(result.path);
  const details = `${name} · ${formatBytes(result.bytes)} · ${formatElapsed(result.durationMs)}`;
  if (mode === "backup") {
    announceFileDone({
      title: `Backed up ${database}`,
      popupTitle: "Backup completed",
      description: details,
      path: result.path,
    });
  } else if (result.errors > 0) {
    const title = `Restored ${database} with ${result.errors} error${result.errors === 1 ? "" : "s"}`;
    void notifyInBackground({ title, body: name });
    toast.warning(title, { description: `${name}: see the log in the Restore window.` });
  } else {
    void notifyInBackground({ title: `Restored ${database}`, body: details });
    toast.success(`Restored ${database}`, { description: details });
  }
}

/**
 * Refresh the selected database, or the entire endpoint if the dump could write beyond it.
 * MySQL lists every schema on the server, so its aliases also refresh for a single database.
 */
export async function refreshRestoredDatabase(
  qc: QueryClient,
  { connectionIds, wholeProfile }: RestoreWorkspaceTarget,
  database: string,
): Promise<void> {
  const { byId } = useConnectionsStore.getState();
  const ids = connectionIds.filter((id) => {
    const info = byId[id]?.info;
    return (
      info &&
      (wholeProfile ||
        capsOf(info).namespaces.schemas === "databaseIsSchema" ||
        info.currentDatabase === database)
    );
  });
  const held = await Promise.all(
    ids.map(async (id) => {
      try {
        await ipc.schema.invalidate(id);
      } catch (e) {
        console.warn("[backup] could not reset the schema cache", e);
      }
      cancelHeldRestoreReads(qc, id, database, wholeProfile);
      return invalidateConnectionSchema(qc, id);
    }),
  );
  reportHeldTables(held.flat());
}

async function confirmNoRestoreEdits(
  { profile, database, workspace, requiresWorkspace }: StartJobArgs,
  targetProfile: RestoreTargetProfile,
  signal: AbortSignal,
  reservationId: string | undefined,
  phase: "check" | "hold" = "check",
): Promise<void> {
  if (requiresWorkspace && !workspace) throw new Error("The owning workspace is unavailable.");
  const holdId = phase === "hold" ? reservationId : undefined;
  const coordinator = workspace ?? (holdId !== undefined ? otherRestoreWorkspaces : undefined);
  const target = await resolveRestoreTarget(targetProfile, database, reservationId, signal);
  const remote = !coordinator
    ? []
    : holdId === undefined
      ? await coordinator.checkPendingEdits(target, database, signal)
      : await coordinator.checkPendingEdits(target, database, signal, holdId);
  signal.throwIfAborted();
  if (coordinator && remote.length === 0)
    await verifyRestoreConnections(target, database, reservationId, signal);
  signal.throwIfAborted();
  const local =
    holdId !== undefined && remote.length === 0
      ? await checkLocalRestoreEdits(target, database, holdId, signal)
      : pendingRestoreEdits(target, database);
  const held = [...new Set([...local, ...remote])];
  if (held.length > 0) {
    const destination = target.wholeProfile ? `on ${profile.name}` : database;
    throw new Error(
      `Commit or discard pending edits in ${held.slice(0, 6).join(", ")} before restoring ${destination}.`,
    );
  }
}

async function refreshAfterRestore(
  { profile, database, queryClient, workspace }: StartJobArgs,
  targetProfile: RestoreTargetProfile,
  jobId: string,
  reservationId: string | undefined,
): Promise<boolean> {
  updateRun(jobId, () => ({ refreshing: true, cancelling: false }));
  try {
    const target = await resolveRestoreTarget(targetProfile, database, reservationId);
    const results = await Promise.allSettled([
      refreshRestoredDatabase(queryClient, target, database),
      Promise.resolve().then(() => workspace?.refreshRestoredDatabase(target, database)),
    ]);
    const failure = results.find((result) => result.status === "rejected");
    if (failure) throw failure.reason;
    return true;
  } catch (error) {
    toast.warning(
      `Could not refresh the workspace for ${targetProfile.wholeProfile ? profile.name : database}`,
      {
        description: toIpcError(error).message,
      },
    );
    return false;
  }
}

/**
 * Pins the backup connection or selected restore file before checking the target and Safe Mode.
 * Success closes the window with a toast; a restore whose output reported errors stays open on
 * its log. A failure stays on the log while the window is open (a toast otherwise). Resolves with
 * the result, or null when it did not complete.
 */
export async function startJob(
  args: StartJobArgs,
  preparation = beginBackupPreparation(),
): Promise<BackupJobResult | null> {
  if (preparation === null || !isBackupPreparationCurrent(preparation)) return null;
  const { mode, profile, database } = args;
  const path = mode === "restore" ? args.source.path : args.path;
  const jobId = crypto.randomUUID();
  const now = args.now ?? Date.now;
  const wholeProfile = args.mode === "restore" && wholeRestoreProfile(args.source.kind, args.flags);
  const targetProfile: RestoreTargetProfile = {
    id: profile.id,
    driver: profile.driver,
    ...(wholeProfile ? { wholeProfile: true } : {}),
  };
  const label =
    mode === "backup"
      ? `Backup ${database}`
      : `Restore ${basename(path)} ${wholeProfile ? `on ${profile.name}` : `into ${database}`}`;
  const describeError = (error: unknown) =>
    mode === "backup" ? describeBackupSourceError(error, "backup") : toIpcError(error).message;
  const controller = new AbortController();
  const { signal } = controller;
  const unsubscribe = useBackupStore.subscribe((state) => {
    if (state.preparation !== preparation) controller.abort();
  });
  let reservationId: string | undefined;
  let approvedConnectionStamp: string | undefined;
  const release = async (phase: "preparation" | "run") => {
    const reportError = (title: string, error: unknown) => {
      // A closed native window retires its reservations itself.
      if (
        phase === "preparation" &&
        args.requiresWorkspace &&
        !isBackupPreparationCurrent(preparation)
      )
        return;
      toast.warning(title, { description: toIpcError(error).message });
    };
    const releaseReservation = async (id: string) => {
      try {
        await ipc.backup.releaseRestore(id);
      } catch (error) {
        reportError(`Could not release the restore reservation for ${database}`, error);
      } finally {
        releaseRestoreEdits(id);
      }
    };
    await Promise.all([
      reservationId === undefined ? undefined : releaseReservation(reservationId),
      mode === "backup"
        ? undefined
        : ipc.backup.releaseRestoreSources(jobId).catch((error: unknown) => {
            reportError("Could not release the prepared restore file", error);
          }),
    ]);
  };
  let allowed: boolean;
  try {
    if (mode === "backup") {
      approvedConnectionStamp = await ipc.backup.syncProfileStamp(profile.id, profile.updatedAt);
      signal.throwIfAborted();
    } else {
      await ipc.backup.prepareRestoreSources(jobId, [args.source], signal);
      signal.throwIfAborted();
      reservationId = await ipc.backup.reserveRestore(
        profile.id,
        database,
        wholeProfile,
        profile.updatedAt,
      );
      signal.throwIfAborted();
      await confirmNoRestoreEdits(args, targetProfile, signal, reservationId);
    }
    allowed = await guardJob(
      profile,
      { kind: "operation", label, write: mode === "restore" },
      signal,
    ).catch((error: unknown) => {
      if (!signal.aborted)
        toast.error(`Could not connect to ${profile.name}`, {
          description: describeError(error),
        });
      return false;
    });
    if (allowed && !signal.aborted && mode === "restore")
      await confirmNoRestoreEdits(args, targetProfile, signal, reservationId, "hold");
  } catch (error) {
    allowed = false;
    if (!signal.aborted) {
      const sourceProblem = mode === "restore" ? restoreSourceProblem(error) : null;
      if (mode === "restore" && sourceProblem && args.onSourceProblem) {
        args.onSourceProblem(sourceProblem);
      } else {
        toast.error(mode === "backup" ? "Could not start Backup" : "Could not start Restore", {
          description: sourceProblem ?? describeError(error),
        });
      }
    }
  } finally {
    unsubscribe();
  }
  if (!allowed || !isBackupPreparationCurrent(preparation)) {
    if (mode === "restore") await release("preparation");
    endBackupPreparation(preparation);
    return null;
  }
  useBackupStore.setState({
    preparation: null,
    cancelFeedback: null,
    run: {
      jobId,
      mode,
      profileId: profile.id,
      profileName: profile.name,
      database,
      path: mode === "restore" ? path : null,
      command: null,
      startedAt: now(),
      endedAt: null,
      bytes: 0,
      total: null,
      log: [],
      logStartIndex: 0,
      cancelling: false,
      refreshing: false,
      status: "running",
      error: null,
      errorHint: null,
      errors: 0,
    },
  });
  const req: BackupJobRequest = {
    jobId,
    kind: mode,
    profileId: profile.id,
    database,
    binaryPath: args.binaryPath,
    flags: args.flags,
    gzip: mode === "backup" && args.gzip,
    path,
  };
  let restoreMayHaveRun = false;
  let outcome: { result: BackupJobResult } | { error: ReturnType<typeof toIpcError> };
  let refreshed = true;
  try {
    try {
      const handleEvent = (event: BackupEvent) => {
        if (mode === "restore") restoreMayHaveRun = true;
        onEvent(jobId, event);
      };
      const result = await (mode === "backup"
        ? ipc.backup.run(req, handleEvent, undefined, approvedConnectionStamp)
        : ipc.backup.runPreparedRestore(req, handleEvent, reservationId, jobId));
      outcome = { result };
    } catch (error) {
      outcome = { error: toIpcError(error) };
    }
    // The worker can reach the target before the renderer receives any event or final reply.
    if (mode === "restore" && ("result" in outcome || outcome.error.code === "INTERNAL"))
      restoreMayHaveRun = true;
    if (restoreMayHaveRun)
      refreshed = await refreshAfterRestore(args, targetProfile, jobId, reservationId);
  } finally {
    if (mode === "restore") await release("run");
  }
  if ("error" in outcome) {
    const e = outcome.error;
    const message = describeError(e);
    const what = mode === "backup" ? "Backup" : "Restore";
    const partial = restoreMayHaveRun
      ? `Check the target ${wholeProfile ? "server" : "database"} for partial changes.`
      : null;
    if (e.code !== "CANCELLED")
      void notifyInBackground({ title: `${what} of ${database} failed`, body: message });
    if (e.code === "CANCELLED") {
      const current = useBackupStore.getState();
      const showInForm = current.run?.jobId === jobId && current.request?.mode === mode;
      const title = `${what} canceled`;
      const description =
        mode === "backup"
          ? "No new backup file was saved."
          : partial
            ? `${partial} The server may still be running a statement.`
            : undefined;
      useBackupStore.setState((s) => {
        if (s.run?.jobId !== jobId) return s;
        return {
          run:
            showInForm && restoreMayHaveRun
              ? {
                  ...s.run,
                  status: "canceled",
                  endedAt: now(),
                  cancelling: false,
                  refreshing: false,
                  errorHint: description ?? null,
                }
              : null,
          cancelFeedback: showInForm ? { title, description, warning: !!partial } : null,
        };
      });
      if (!showInForm) {
        if (partial) toast.warning(title, { description });
        else toast.message(title, { description });
      }
    } else if (isOpen()) {
      updateRun(jobId, () => ({
        status: "failed",
        endedAt: now(),
        error: message,
        errorHint: [e.payload.hint, partial].filter(Boolean).join(" ") || null,
        cancelling: false,
        refreshing: false,
      }));
    } else {
      useBackupStore.setState((s) => (s.run?.jobId === jobId ? { run: null } : s));
      toast.error(
        mode === "backup" ? "Could not back up the database" : "Could not restore the database",
        {
          description: [message, partial].filter(Boolean).join(" "),
        },
      );
    }
    return null;
  }

  const { result } = outcome;
  if (mode === "restore" && (result.errors > 0 || !refreshed) && isOpen()) {
    updateRun(jobId, () => ({
      status: "done",
      endedAt: now(),
      path,
      errors: result.errors,
      bytes: result.bytes,
      refreshing: false,
    }));
  } else {
    useBackupStore.setState((s) => (s.run?.jobId === jobId ? { request: null, run: null } : s));
  }
  finishedToast(mode, result, database);
  return result;
}

/** Kills the running job's binary (a partial backup file is removed). */
export async function cancelJob(): Promise<void> {
  const run = useBackupStore.getState().run;
  if (!run || run.status !== "running" || run.cancelling || run.refreshing) return;
  updateRun(run.jobId, () => ({ cancelling: true }));
  try {
    await ipc.backup.cancel(run.jobId, true);
  } catch (err) {
    const current = useBackupStore.getState().run;
    if (current?.jobId !== run.jobId || current.status !== "running" || current.refreshing) return;
    updateRun(run.jobId, () => ({ cancelling: false }));
    toast.error("Could not cancel", { description: toIpcError(err).message });
  }
}

/** Test helper. */
export function resetBackupStore(): void {
  useBackupStore.setState({
    request: null,
    shown: null,
    session: 0,
    preparation: null,
    sqliteCopy: null,
    run: null,
    cancelFeedback: null,
  });
}

/** "3.4 MB written" (backup) / "3.4 MB of 12 MB read" (restore). */
export function bytesLabel(run: Pick<BackupRun, "mode" | "bytes" | "total">): string {
  if (run.mode === "backup") return `${formatBytes(run.bytes)} written`;
  if (run.total !== null) return `${formatBytes(run.bytes)} of ${formatBytes(run.total)} read`;
  return run.bytes > 0 ? `${formatBytes(run.bytes)} read` : "reading the archive";
}
