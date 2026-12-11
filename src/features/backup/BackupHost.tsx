import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { useAction } from "@/features/palette/actions";
import { createJobToast } from "@/features/export/jobToast";
import { useSingleHost } from "@/features/export/singleHost";
import { ipc, isTauri } from "@/lib/ipc";
import { broadcastEvent, listenEvent, listenWindowEvent, RENDERER_ID } from "@/lib/ipc/events";
import { BackupDialog } from "./BackupDialog";
import { listenForBackupWorkspace } from "./backupWorkspace";
import { backupDatabaseForConnection, openBackupForActive } from "./open";
import { isDumpDriver } from "./options";
import { SyncDialog } from "./SyncDialog";
import { NativeFeatureGate } from "@/features/dialogs/NativeFeatureGate";
import type { NativeFeatureWindowSpec } from "@/features/dialogs/nativeFeatureWindow";
import { SyncSchedulesDialog } from "./SyncScheduleDialogs";
import { SyncTaskHistoryDialog } from "./SyncTaskHistoryDialog";
import { backupProgressToast, reopenBackup, useBackupStore } from "./store";
import { useConnectionsStore } from "@/stores/connections";
import {
  isSyncScheduleDue,
  scheduledConnectionProblem,
  syncRunNowRequest,
  syncRunNowResult,
  syncScheduleApprovalKey,
  type ScheduledSyncOutcome,
  type ScheduledSyncOwner,
  type ScheduledSyncRequest,
  type SyncSchedule,
  type SyncRunNowRequest,
  type SyncTaskRun,
} from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";
import {
  handleLocalRestoreWorkspaceRequest,
  handleRestoreWorkspaceRequest,
  otherRestoreWorkspaces,
} from "./restoreWorkspaceBridge";
import { listenForRestoreWorkspacePeers } from "./restoreWorkspacePeers";

/** Name of the single-host slot BackupHost registers. */
const BACKUP_HOST = "backup-window";

/** Toast id of the progress of a job whose window was closed. */
const BACKUP_PROGRESS_TOAST = "backup-progress";
const SYNC_HISTORY_SAVE_TOAST = "sync-schedule-history-save";

const openBackupWindow = () => openBackupForActive("backup");
const openRestoreWindow = () => openBackupForActive("restore");

type SyncRequestState = {
  open: boolean;
  profileId: string | null;
  sourceDatabase: string | null;
  session: number;
  scheduled: ScheduledSyncRequest | null;
  reviewSchedule: SyncSchedule | null;
};

type SchedulesOpening = { session: number; open: boolean };

type PendingScheduleResult = {
  run: SyncTaskRun;
  outcome: ScheduledSyncOutcome;
  schedule: SyncSchedule;
  owner: ScheduledSyncOwner;
  saving: boolean;
};

function showScheduledResult({ run, outcome }: PendingScheduleResult, viewHistory: () => void) {
  const options = {
    id: `sync-schedule-result-${run.id}`,
    description: run.scheduleName,
    action: { label: "View history", onClick: viewHistory },
  };
  if (run.status === "success")
    toast.success(
      outcome.mappedReviewRequired
        ? "Scheduled Sync completed and paused"
        : "Scheduled Sync completed",
      options,
    );
  else if (outcome.pauseSchedule || outcome.connectionReviewRequired)
    toast.warning("Scheduled Sync needs review", options);
  else if (run.status === "failed") toast.error("Scheduled Sync did not complete", options);
  else if (run.status === "cancelled") toast.message("Scheduled Sync canceled", options);
  else toast.message("Scheduled Sync skipped", options);
}

async function readScheduledSyncOwner(): Promise<ScheduledSyncOwner | null> {
  const label = await ipc.windows.label();
  const instance = (await ipc.windows.sessionInstances())[label];
  if (!instance || !(await ipc.windows.isSessionOwner())) return null;
  return { label, instance, rendererId: RENDERER_ID };
}

function reviewScheduleId(result: unknown): string | null {
  if (
    result &&
    typeof result === "object" &&
    "kind" in result &&
    result.kind === "review-schedule" &&
    "scheduleId" in result &&
    typeof result.scheduleId === "string" &&
    result.scheduleId.trim() !== ""
  )
    return result.scheduleId;
  return null;
}

/** Mounts backup/sync dialogs here; only the backend's session-owner window polls schedules. */
export function BackupHost() {
  const qc = useQueryClient();
  const owner = useSingleHost(BACKUP_HOST);
  const [sessionOwner, setSessionOwner] = useState(false);
  const [syncRequest, setSyncRequest] = useState<SyncRequestState>({
    open: false,
    profileId: null,
    sourceDatabase: null,
    session: 0,
    scheduled: null,
    reviewSchedule: null,
  });
  const [taskHistoryOpen, setTaskHistoryOpen] = useState(false);
  const [taskHistoryRunId, setTaskHistoryRunId] = useState<string | null>(null);
  const openTaskHistory = useCallback((runId: string | null = null) => {
    setTaskHistoryRunId(runId);
    setTaskHistoryOpen(true);
  }, []);
  const [schedulesOpening, setSchedulesOpening] = useState<SchedulesOpening>({
    session: 0,
    open: false,
  });
  const schedulesOpeningRef = useRef<SchedulesOpening | null>(schedulesOpening);
  useLayoutEffect(
    () => () => {
      schedulesOpeningRef.current = null;
    },
    [],
  );
  const syncRequestRef = useRef(syncRequest);
  syncRequestRef.current = syncRequest;
  const taskHistoryOpenRef = useRef(taskHistoryOpen);
  taskHistoryOpenRef.current = taskHistoryOpen;
  const runningScheduled = useRef(false);
  const scheduledOwner = useRef<ScheduledSyncOwner | null>(null);
  const pendingResult = useRef<PendingScheduleResult | null>(null);
  const scheduledLaunchPending = useRef(false);
  const queuedManualSchedules = useRef(new Map<string, string>());
  const refreshingSchedules = useRef(false);
  const hydrateSchedules = useSyncScheduleStore((state) => state.hydrate);
  const refreshSchedules = useSyncScheduleStore((state) => state.refreshSchedules);
  const refreshRuns = useSyncScheduleStore((state) => state.refreshRuns);
  const completeRun = useSyncScheduleStore((state) => state.completeRun);
  const claimRun = useSyncScheduleStore((state) => state.claimRun);
  const recoverInterruptedRuns = useSyncScheduleStore((state) => state.recoverInterruptedRuns);
  const scheduledLauncher = useRef<(schedule: SyncSchedule, manual: boolean) => Promise<boolean>>(
    async () => false,
  );

  const saveScheduledResult = useCallback(async () => {
    const result = pendingResult.current;
    if (!result) return true;
    if (result.saving) return false;
    result.saving = true;
    try {
      const saved = await completeRun(result.run, result.outcome, result.schedule, result.owner);
      pendingResult.current = null;
      toast.dismiss(SYNC_HISTORY_SAVE_TOAST);
      if (saved) showScheduledResult(result, () => openTaskHistory(result.run.id));
      return true;
    } catch (error) {
      toast.error("Could not save sync schedule history", {
        id: SYNC_HISTORY_SAVE_TOAST,
        description: error instanceof Error ? error.message : String(error),
      });
      return false;
    } finally {
      result.saving = false;
    }
  }, [completeRun, openTaskHistory]);

  const launchScheduled = async (schedule: SyncSchedule, manual: boolean) => {
    if (runningScheduled.current || pendingResult.current || syncRequestRef.current.open)
      return false;
    runningScheduled.current = true;
    let launched = false;
    try {
      const owner = await readScheduledSyncOwner();
      if (!owner) return false;
      const request: ScheduledSyncRequest = {
        runId: crypto.randomUUID(),
        schedule,
        manual,
        startedAt: new Date().toISOString(),
      };
      if (!(await claimRun(request, owner))) return false;
      scheduledOwner.current = owner;
      const next = {
        open: true,
        profileId: schedule.sourceProfileId,
        sourceDatabase: null,
        session: syncRequestRef.current.session + 1,
        scheduled: request,
        reviewSchedule: null,
      };
      syncRequestRef.current = next;
      setSyncRequest(next);
      launched = true;
      return true;
    } finally {
      if (!launched) runningScheduled.current = false;
    }
  };
  scheduledLauncher.current = launchScheduled;

  const launchQueuedSchedules = useCallback(async () => {
    const queue = queuedManualSchedules.current;
    if (!owner || queue.size === 0 || scheduledLaunchPending.current || runningScheduled.current)
      return;
    scheduledLaunchPending.current = true;
    try {
      if (!(await ipc.windows.isSessionOwner())) {
        queue.clear();
        return;
      }
      if (!(await saveScheduledResult())) return;
      if (!syncRequestRef.current.open) {
        await refreshSchedules();
        if (useSyncScheduleStore.getState().schedules.some((schedule) => schedule.runClaim)) return;
      }
      if (!syncRequestRef.current.open && isTauri()) {
        try {
          const { getCurrentWindow } = await import("@tauri-apps/api/window");
          const window = getCurrentWindow();
          await window.show();
          await window.setFocus();
        } catch {
          // The scheduled run can proceed even if Windows cannot raise its owner window.
        }
      }
      if (syncRequestRef.current.open) {
        toast.message("Run Now will start after the current sync window closes.");
        return;
      }
      const { schedules } = useSyncScheduleStore.getState();
      for (const [scheduleId, approvalKey] of queue) {
        const schedule = schedules.find((candidate) => candidate.id === scheduleId);
        if (!schedule) {
          queue.delete(scheduleId);
          toast.error("This sync schedule no longer exists.");
          continue;
        }
        const reviewRequired = scheduledConnectionProblem(schedule);
        if (reviewRequired) {
          queue.delete(scheduleId);
          toast.warning("Scheduled Sync needs review", { description: reviewRequired });
          continue;
        }
        if (!schedule.enabled) {
          queue.delete(scheduleId);
          toast.message("This sync schedule is paused.");
          continue;
        }
        if (syncScheduleApprovalKey(schedule) !== approvalKey) {
          queue.delete(scheduleId);
          toast.warning("This sync schedule changed after Run Now was requested.", {
            description: "Open Schedules, review the current plan, and select Run now again.",
          });
          continue;
        }
        // A concurrent claim or a newer schedule snapshot can temporarily decline this run.
        if (await scheduledLauncher.current(schedule, true)) queue.delete(scheduleId);
        return;
      }
    } catch (error) {
      toast.error("Could not start the scheduled sync", {
        description: `${error instanceof Error ? error.message : String(error)} Use Run Now to retry queued schedules.`,
      });
    } finally {
      scheduledLaunchPending.current = false;
    }
  }, [owner, refreshSchedules, saveScheduledResult]);

  const runScheduledNow = useCallback(
    ({ scheduleId, approvalKey }: SyncRunNowRequest) => {
      if (!owner || syncRequestRef.current.scheduled?.schedule.id === scheduleId) return;
      queuedManualSchedules.current.set(scheduleId, approvalKey);
      void launchQueuedSchedules();
    },
    [owner, launchQueuedSchedules],
  );

  const openSyncWindow = () => {
    const current = syncRequestRef.current;
    if (current.open || runningScheduled.current) return;
    const { activeId, byId } = useConnectionsStore.getState();
    const active = activeId ? byId[activeId] : undefined;
    const next = {
      open: true,
      profileId: active?.info.profileId ?? null,
      sourceDatabase:
        active && isDumpDriver(active.info.driver) ? backupDatabaseForConnection(active) : null,
      session: current.session + 1,
      scheduled: null,
      reviewSchedule: null,
    };
    syncRequestRef.current = next;
    setSyncRequest(next);
  };

  const closeManualSync = (session: number) =>
    setSyncRequest((current) =>
      current.session === session && current.open && !current.scheduled
        ? { ...current, open: false }
        : current,
    );

  const openSchedules = () => {
    const current = schedulesOpeningRef.current;
    if (current?.open) return;
    const next = { session: (current?.session ?? 0) + 1, open: true };
    schedulesOpeningRef.current = next;
    setSchedulesOpening(next);
  };

  const closeSchedules = (opening: SchedulesOpening) => {
    if (!opening.open || schedulesOpeningRef.current !== opening) return null;
    const closed = { ...opening, open: false };
    schedulesOpeningRef.current = closed;
    setSchedulesOpening(closed);
    return closed;
  };

  const relayRunNow = (request: SyncRunNowRequest, onSent?: () => void) => {
    void broadcastEvent("sync:run-scheduled", request)
      .then(() => {
        onSent?.();
        toast.message("Run Now sent to the session-owner window.");
      })
      .catch((error: unknown) => {
        toast.error("Could not request the scheduled sync", {
          description: error instanceof Error ? error.message : String(error),
        });
      });
  };

  const openScheduleReview = async (
    scheduleId: string,
    replacingSession?: number,
    isRequested?: () => boolean,
  ) => {
    try {
      await refreshSchedules();
      if (isRequested?.() === false) return false;
      const schedule = useSyncScheduleStore
        .getState()
        .schedules.find((candidate) => candidate.id === scheduleId);
      if (!schedule) throw new Error("This sync schedule no longer exists.");
      const current = syncRequestRef.current;
      if (
        current.open &&
        current.reviewSchedule?.id === scheduleId &&
        replacingSession === undefined
      )
        return true;
      if (replacingSession !== undefined && current.session !== replacingSession) return false;
      if (
        runningScheduled.current ||
        current.scheduled ||
        (current.open && replacingSession === undefined)
      ) {
        toast.message("Close the current Sync window before reviewing a schedule.");
        return false;
      }
      if (replacingSession !== undefined && !current.open) return false;
      const next = {
        open: true,
        profileId: schedule.sourceProfileId,
        sourceDatabase: null,
        session: current.session + 1,
        scheduled: null,
        reviewSchedule: schedule,
      };
      syncRequestRef.current = next;
      setSyncRequest(next);
      return true;
    } catch (error) {
      if (isRequested?.() !== false)
        toast.error("Could not open the Sync plan", {
          description: error instanceof Error ? error.message : String(error),
        });
      return false;
    }
  };

  const finishScheduled = async (request: ScheduledSyncRequest, outcome: ScheduledSyncOutcome) => {
    const owner = scheduledOwner.current;
    if (
      !owner ||
      pendingResult.current ||
      syncRequestRef.current.scheduled?.runId !== request.runId
    )
      return;
    const run: SyncTaskRun = {
      id: request.runId,
      scheduleId: request.schedule.id,
      scheduleName: request.schedule.name,
      startedAt: request.startedAt,
      finishedAt: new Date().toISOString(),
      status: outcome.status,
      details: outcome.details,
    };
    pendingResult.current = { run, outcome, schedule: request.schedule, owner, saving: false };
    runningScheduled.current = false;
    scheduledOwner.current = null;
    const closed = { ...syncRequestRef.current, open: false, scheduled: null };
    syncRequestRef.current = closed;
    setSyncRequest(closed);
    if (await saveScheduledResult()) void launchQueuedSchedules();
  };

  useAction("backup.open", owner ? openBackupWindow : null);
  useAction("restore.open", owner ? openRestoreWindow : null);
  useAction("sync.open", owner ? openSyncWindow : null);
  useAction("sync.schedules", owner ? openSchedules : null);
  useAction("sync.task-history", () => openTaskHistory());

  useEffect(() => {
    if (!owner) return;
    const stopBackup = listenForBackupWorkspace(qc);
    const stopPeers = listenForRestoreWorkspacePeers((request) =>
      handleLocalRestoreWorkspaceRequest(qc, request),
    );
    return () => {
      stopBackup();
      stopPeers();
    };
  }, [owner, qc]);

  useEffect(() => {
    let gone = false;
    let latestRead = 0;
    let unlisten: (() => void) | null = null;
    const refreshOwner = () => {
      const read = ++latestRead;
      void ipc.windows
        .isSessionOwner()
        .then((value) => {
          if (!gone && read === latestRead) setSessionOwner(value);
        })
        .catch(() => {
          if (!gone && read === latestRead) setSessionOwner(false);
        });
    };
    void listenWindowEvent("window:session-owner", refreshOwner).then((stop) => {
      if (gone) stop();
      else {
        unlisten = stop;
        refreshOwner();
      }
    });
    refreshOwner();
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | null = null;
    void listenWindowEvent("backup:open-sync", () => {
      if (!gone && owner) openSyncWindow();
    }).then((stop) => {
      if (gone) stop();
      else unlisten = stop;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [owner]);

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | null = null;
    void listenEvent("sync:run-scheduled", (request) => {
      if (!gone) void runScheduledNow(request);
    }).then((stop) => {
      if (gone) stop();
      else unlisten = stop;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [runScheduledNow]);

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | null = null;
    void listenEvent("sync:schedules-changed", ({ from }) => {
      if (gone || !owner || from === RENDERER_ID) return;
      void Promise.all([refreshSchedules(), refreshRuns()]).catch((error: unknown) => {
        if (!syncRequestRef.current.open && !taskHistoryOpenRef.current) return;
        toast.error("Could not refresh Sync schedules from another window", {
          id: "sync-schedule-cross-window-refresh",
          description: error instanceof Error ? error.message : String(error),
        });
      });
    }).then((stop) => {
      if (gone) stop();
      else unlisten = stop;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [owner, refreshSchedules, refreshRuns]);

  useEffect(() => {
    if (!syncRequest.open) void launchQueuedSchedules();
  }, [syncRequest.open, launchQueuedSchedules]);

  useEffect(() => {
    if (!owner) return;
    const job = createJobToast({ id: BACKUP_PROGRESS_TOAST, onShow: reopenBackup });
    job.sync(backupProgressToast(useBackupStore.getState()));
    const off = useBackupStore.subscribe((state) => job.sync(backupProgressToast(state)));
    return () => {
      off();
      job.sync(null);
    };
  }, [owner]);

  useEffect(() => {
    let mounted = true;
    let timer: ReturnType<typeof setInterval> | null = null;
    const canCheckDue = () =>
      mounted &&
      sessionOwner &&
      !scheduledLaunchPending.current &&
      !runningScheduled.current &&
      !syncRequestRef.current.open;
    const checkDue = () => {
      if (!mounted || !sessionOwner || refreshingSchedules.current) return;
      refreshingSchedules.current = true;
      void saveScheduledResult()
        .then(async (saved) => {
          if (!saved || !canCheckDue()) return;
          await refreshSchedules();
          if (!canCheckDue()) return;
          if (useSyncScheduleStore.getState().schedules.some((schedule) => schedule.runClaim)) {
            const owner = await readScheduledSyncOwner();
            if (!owner || !canCheckDue()) return;
            await recoverInterruptedRuns(ipc.windows.sessionInstances, owner);
            if (!canCheckDue()) return;
          }
          if (queuedManualSchedules.current.size > 0) {
            await launchQueuedSchedules();
            if (!canCheckDue()) return;
          }
          const schedule = useSyncScheduleStore
            .getState()
            .schedules.find(
              (candidate) => isSyncScheduleDue(candidate) && !scheduledConnectionProblem(candidate),
            );
          if (schedule) await scheduledLauncher.current(schedule, false);
        })
        .catch((error: unknown) => {
          toast.error("Could not refresh sync schedules", {
            id: "sync-schedule-refresh",
            description: error instanceof Error ? error.message : String(error),
          });
        })
        .finally(() => {
          refreshingSchedules.current = false;
        });
    };
    void hydrateSchedules()
      .then(() => {
        if (!mounted || !owner) return;
        if (!sessionOwner) return;
        checkDue();
        timer = setInterval(checkDue, 10_000);
      })
      .catch((error: unknown) => {
        toast.error("Could not load sync schedules", {
          description: error instanceof Error ? error.message : String(error),
        });
      });
    return () => {
      mounted = false;
      if (timer !== null) clearInterval(timer);
    };
  }, [
    owner,
    sessionOwner,
    hydrateSchedules,
    launchQueuedSchedules,
    recoverInterruptedRuns,
    refreshSchedules,
    saveScheduledResult,
  ]);

  return (
    <>
      {owner && (
        <>
          <BackupDialog workspace={otherRestoreWorkspaces} />
          <NativeFeatureGate
            requestId={schedulesOpening.open ? `sync-schedules:${schedulesOpening.session}` : null}
            spec={
              schedulesOpening.open
                ? {
                    feature: "sync-schedules",
                    title: "Sync Schedules",
                    payload: null,
                    width: 960,
                    height: 760,
                    minWidth: 820,
                    minHeight: 600,
                    resizable: true,
                    maximizable: true,
                  }
                : null
            }
            onResult={(result) => {
              const closed = closeSchedules(schedulesOpening);
              if (!closed) return;
              const reviewId = reviewScheduleId(result);
              if (reviewId) {
                void openScheduleReview(
                  reviewId,
                  undefined,
                  () => schedulesOpeningRef.current === closed,
                );
                return;
              }
              const request = syncRunNowResult(result);
              if (request) relayRunNow(request);
            }}
          >
            <SyncSchedulesDialog
              open={schedulesOpening.open}
              onOpenChange={(open) => {
                if (!open) closeSchedules(schedulesOpening);
              }}
              onRunNow={(schedule) =>
                relayRunNow(syncRunNowRequest(schedule), () => closeSchedules(schedulesOpening))
              }
              onReview={(schedule) => {
                void openScheduleReview(
                  schedule.id,
                  undefined,
                  () => schedulesOpeningRef.current === schedulesOpening,
                ).then((opened) => {
                  if (opened) closeSchedules(schedulesOpening);
                });
              }}
            />
          </NativeFeatureGate>
          <NativeFeatureGate
            requestId={syncRequest.open ? `sync:${syncRequest.session}` : null}
            handleOwnerRequest={(request) => handleRestoreWorkspaceRequest(qc, request)}
            spec={
              syncRequest.open
                ? ({
                    feature: "sync",
                    title: "Sync Database",
                    payload: {
                      initialProfileId: syncRequest.profileId,
                      initialSourceDatabase: syncRequest.sourceDatabase,
                      scheduledSync: syncRequest.scheduled,
                      reviewSchedule: syncRequest.reviewSchedule,
                    },
                    width: 1200,
                    height: 860,
                    minWidth: 960,
                    minHeight: 620,
                    resizable: true,
                    maximizable: true,
                  } satisfies NativeFeatureWindowSpec)
                : null
            }
            onResult={(result) => {
              const reviewId = reviewScheduleId(result);
              if (reviewId && !syncRequest.scheduled) {
                const { session } = syncRequest;
                void openScheduleReview(reviewId, session).then((opened) => {
                  if (!opened)
                    setSyncRequest((current) =>
                      current.session === session && !current.scheduled
                        ? { ...current, open: false }
                        : current,
                    );
                });
                return;
              }
              if (result === null && syncRequest.scheduled) {
                const details =
                  "The Sync window closed before it reported a result. Check the target database and recovery backups before running this schedule again.";
                void finishScheduled(syncRequest.scheduled, {
                  status: "failed",
                  details,
                  pauseSchedule: true,
                  ...(syncRequest.scheduled.schedule.mappedScope
                    ? { mappedReviewRequired: true }
                    : {}),
                });
                return;
              }
              if (result && typeof result === "object" && "kind" in result) {
                const action = result as {
                  kind?: unknown;
                  request?: ScheduledSyncRequest;
                  outcome?: ScheduledSyncOutcome;
                };
                if (action.kind === "scheduled-complete" && action.request && action.outcome) {
                  void finishScheduled(action.request, action.outcome);
                  return;
                }
                const request = syncRunNowResult(result);
                if (request) {
                  // The native result has already closed its child, even if the relay fails.
                  closeManualSync(syncRequest.session);
                  relayRunNow(request);
                  return;
                }
              }
              closeManualSync(syncRequest.session);
            }}
          >
            <SyncDialog
              key={syncRequest.session}
              open={syncRequest.open}
              initialProfileId={syncRequest.profileId}
              initialSourceDatabase={syncRequest.sourceDatabase}
              workspace={otherRestoreWorkspaces}
              scheduledSync={syncRequest.scheduled}
              reviewSchedule={syncRequest.reviewSchedule}
              onOpenChange={(open) =>
                setSyncRequest((current) =>
                  current.scheduled && open === false ? current : { ...current, open },
                )
              }
              onScheduledComplete={(request, outcome) => void finishScheduled(request, outcome)}
              onReviewSchedule={(schedule) =>
                void openScheduleReview(schedule.id, syncRequest.session)
              }
              onRunNowSchedule={(schedule) =>
                relayRunNow(syncRunNowRequest(schedule), () => closeManualSync(syncRequest.session))
              }
            />
          </NativeFeatureGate>
        </>
      )}
      <SyncTaskHistoryDialog
        open={taskHistoryOpen}
        onOpenChange={setTaskHistoryOpen}
        requestedRunId={taskHistoryRunId}
      />
    </>
  );
}
