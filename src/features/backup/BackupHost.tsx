import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { useAction } from "@/features/palette/actions";
import { createJobToast } from "@/features/export/jobToast";
import { useSingleHost } from "@/features/export/singleHost";
import { ipc, isTauri } from "@/lib/ipc";
import { broadcastEvent, listenEvent, listenWindowEvent, RENDERER_ID } from "@/lib/ipc/events";
import { BackupDialog } from "./BackupDialog";
import { openBackupForActive } from "./open";
import { SyncDialog } from "./SyncDialog";
import { NativeFeatureGate } from "@/features/dialogs/NativeFeatureGate";
import type { NativeFeatureWindowSpec } from "@/features/dialogs/nativeFeatureWindow";
import { SyncSchedulesDialog } from "./SyncScheduleDialogs";
import { SyncTaskHistoryDialog } from "./SyncTaskHistoryDialog";
import { backupProgressToast, reopenBackup, useBackupStore } from "./store";
import { useConnectionsStore } from "@/stores/connections";
import {
  isSyncScheduleDue,
  type ScheduledSyncOutcome,
  type ScheduledSyncRequest,
  type SyncSchedule,
  type SyncTaskRun,
} from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

/** Name of the single-host slot BackupHost registers. */
const BACKUP_HOST = "backup-window";

/** Toast id of the progress of a job whose window was closed. */
const BACKUP_PROGRESS_TOAST = "backup-progress";

const openBackupWindow = () => openBackupForActive("backup");
const openRestoreWindow = () => openBackupForActive("restore");

type SyncRequestState = {
  open: boolean;
  profileId: string | null;
  session: number;
  scheduled: ScheduledSyncRequest | null;
};

/** Mounts backup/sync dialogs here; only the backend's session-owner window polls schedules. */
export function BackupHost() {
  const owner = useSingleHost(BACKUP_HOST);
  const [sessionOwner, setSessionOwner] = useState(false);
  const [syncRequest, setSyncRequest] = useState<SyncRequestState>({
    open: false,
    profileId: null,
    session: 0,
    scheduled: null,
  });
  const [taskHistoryOpen, setTaskHistoryOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const syncRequestRef = useRef(syncRequest);
  syncRequestRef.current = syncRequest;
  const taskHistoryOpenRef = useRef(taskHistoryOpen);
  taskHistoryOpenRef.current = taskHistoryOpen;
  const runningScheduled = useRef(false);
  const scheduledLaunchPending = useRef(false);
  const queuedManualScheduleId = useRef<string | null>(null);
  const refreshingSchedules = useRef(false);
  const hydrateSchedules = useSyncScheduleStore((state) => state.hydrate);
  const refreshSchedules = useSyncScheduleStore((state) => state.refreshSchedules);
  const refreshRuns = useSyncScheduleStore((state) => state.refreshRuns);
  const completeRun = useSyncScheduleStore((state) => state.completeRun);
  const scheduledLauncher = useRef<(schedule: SyncSchedule, manual: boolean) => void>(
    () => undefined,
  );

  const launchScheduled = (schedule: SyncSchedule, manual: boolean) => {
    if (runningScheduled.current) return;
    runningScheduled.current = true;
    const request: ScheduledSyncRequest = {
      runId: crypto.randomUUID(),
      schedule,
      manual,
      startedAt: new Date().toISOString(),
    };
    const current = syncRequestRef.current;
    const next = {
      open: true,
      profileId: schedule.sourceProfileId,
      session: current.session + 1,
      scheduled: request,
    };
    syncRequestRef.current = next;
    setSyncRequest(next);
  };
  scheduledLauncher.current = launchScheduled;

  const runScheduledNow = useCallback(
    async (scheduleId: string) => {
      if (!owner || scheduledLaunchPending.current || runningScheduled.current) return;
      scheduledLaunchPending.current = true;
      try {
        if (!(await ipc.windows.isSessionOwner().catch(() => false))) return;
        setSessionOwner(true);
        await refreshSchedules();
        const schedule = useSyncScheduleStore
          .getState()
          .schedules.find((candidate) => candidate.id === scheduleId);
        if (!schedule) {
          toast.error("This sync schedule no longer exists.");
          return;
        }
        if (!schedule.enabled) {
          toast.message("This sync schedule is paused.");
          return;
        }
        if (syncRequestRef.current.open) {
          queuedManualScheduleId.current = scheduleId;
          toast.message("Run Now will start after the current sync window closes.");
          return;
        }
        if (isTauri()) {
          try {
            const { getCurrentWindow } = await import("@tauri-apps/api/window");
            const window = getCurrentWindow();
            await window.show();
            await window.setFocus();
          } catch {
            // The scheduled run can proceed even if Windows cannot raise its owner window.
          }
        }
        scheduledLauncher.current(schedule, true);
      } catch (error) {
        toast.error("Could not start the scheduled sync", {
          description: error instanceof Error ? error.message : String(error),
        });
      } finally {
        scheduledLaunchPending.current = false;
      }
    },
    [owner, refreshSchedules],
  );

  const openSyncWindow = () => {
    if (syncRequestRef.current.scheduled) return;
    const store = useConnectionsStore.getState();
    const profileId = store.activeId ? (store.byId[store.activeId]?.info.profileId ?? null) : null;
    setSyncRequest((current) => ({
      open: true,
      profileId,
      session: current.session + 1,
      scheduled: null,
    }));
  };

  const finishScheduled = async (request: ScheduledSyncRequest, outcome: ScheduledSyncOutcome) => {
    const run: SyncTaskRun = {
      id: request.runId,
      scheduleId: request.schedule.id,
      scheduleName: request.schedule.name,
      startedAt: request.startedAt,
      finishedAt: new Date().toISOString(),
      status: outcome.status,
      details: outcome.details,
    };
    try {
      await completeRun(run, outcome);
    } catch (error) {
      toast.error("Could not save sync schedule history", {
        description: error instanceof Error ? error.message : String(error),
      });
    } finally {
      runningScheduled.current = false;
      setSyncRequest((current) =>
        current.scheduled?.runId === request.runId
          ? { ...current, open: false, scheduled: null }
          : current,
      );
    }
  };

  useAction("backup.open", owner ? openBackupWindow : null);
  useAction("restore.open", owner ? openRestoreWindow : null);
  useAction("sync.open", owner ? openSyncWindow : null);
  useAction("sync.schedules", owner ? () => setSchedulesOpen(true) : null);
  useAction("sync.task-history", () => setTaskHistoryOpen(true));

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | null = null;
    const refreshOwner = () => {
      void ipc.windows
        .isSessionOwner()
        .then((value) => {
          if (!gone) setSessionOwner(value);
        })
        .catch(() => {
          if (!gone) setSessionOwner(false);
        });
    };
    void listenWindowEvent("window:session-owner", refreshOwner).then((stop) => {
      if (gone) stop();
      else unlisten = stop;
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
    void listenEvent("sync:run-scheduled", (scheduleId) => {
      if (!gone) void runScheduledNow(scheduleId);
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
    if (syncRequest.open) return;
    const scheduleId = queuedManualScheduleId.current;
    if (!scheduleId) return;
    queuedManualScheduleId.current = null;
    void runScheduledNow(scheduleId);
  }, [syncRequest.open, runScheduledNow]);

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
    const checkDue = () => {
      if (
        !mounted ||
        !sessionOwner ||
        refreshingSchedules.current ||
        scheduledLaunchPending.current ||
        runningScheduled.current ||
        syncRequestRef.current.open
      )
        return;
      refreshingSchedules.current = true;
      void refreshSchedules()
        .then(() => {
          if (
            !mounted ||
            !sessionOwner ||
            scheduledLaunchPending.current ||
            runningScheduled.current ||
            syncRequestRef.current.open
          )
            return;
          const schedule = useSyncScheduleStore
            .getState()
            .schedules.find((candidate) => isSyncScheduleDue(candidate));
          if (schedule) scheduledLauncher.current(schedule, false);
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
  }, [owner, sessionOwner, hydrateSchedules, refreshSchedules]);

  return (
    <>
      {owner && (
        <>
          <BackupDialog />
          <NativeFeatureGate
            requestId={schedulesOpen ? "sync-schedules" : null}
            spec={
              schedulesOpen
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
              setSchedulesOpen(false);
              if (
                result &&
                typeof result === "object" &&
                "kind" in result &&
                result.kind === "run-now" &&
                "schedule" in result &&
                result.schedule &&
                typeof result.schedule === "object" &&
                "id" in result.schedule &&
                typeof result.schedule.id === "string"
              ) {
                void runScheduledNow(result.schedule.id);
              }
            }}
          >
            <SyncSchedulesDialog
              open={schedulesOpen}
              onOpenChange={setSchedulesOpen}
              onRunNow={(schedule) => {
                setSchedulesOpen(false);
                void runScheduledNow(schedule.id);
              }}
            />
          </NativeFeatureGate>
          <NativeFeatureGate
            requestId={syncRequest.open ? `sync:${syncRequest.session}` : null}
            spec={
              syncRequest.open
                ? ({
                    feature: "sync",
                    title: "Sync Database",
                    payload: {
                      initialProfileId: syncRequest.profileId,
                      scheduledSync: syncRequest.scheduled,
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
              if (result && typeof result === "object" && "kind" in result) {
                const action = result as {
                  kind?: unknown;
                  request?: ScheduledSyncRequest;
                  outcome?: ScheduledSyncOutcome;
                  schedule?: SyncSchedule;
                };
                if (action.kind === "scheduled-complete" && action.request && action.outcome) {
                  void finishScheduled(action.request, action.outcome);
                  return;
                }
                if (action.kind === "run-now" && action.schedule) {
                  void broadcastEvent("sync:run-scheduled", action.schedule.id)
                    .then(() => {
                      setSyncRequest((current) =>
                        current.scheduled ? current : { ...current, open: false },
                      );
                      toast.message("Run Now sent to the session-owner window.");
                    })
                    .catch((error: unknown) => {
                      toast.error("Could not request the scheduled sync", {
                        description: error instanceof Error ? error.message : String(error),
                      });
                    });
                  return;
                }
              }
              setSyncRequest((current) =>
                current.scheduled ? current : { ...current, open: false },
              );
            }}
          >
            <SyncDialog
              key={syncRequest.session}
              open={syncRequest.open}
              initialProfileId={syncRequest.profileId}
              scheduledSync={syncRequest.scheduled}
              onOpenChange={(open) =>
                setSyncRequest((current) =>
                  current.scheduled && open === false ? current : { ...current, open },
                )
              }
              onScheduledComplete={(request, outcome) => void finishScheduled(request, outcome)}
              onRunNowSchedule={(schedule) => {
                void broadcastEvent("sync:run-scheduled", schedule.id)
                  .then(() => {
                    setSyncRequest((current) =>
                      current.scheduled ? current : { ...current, open: false },
                    );
                    toast.message("Run Now sent to the session-owner window.");
                  })
                  .catch((error: unknown) => {
                    toast.error("Could not request the scheduled sync", {
                      description: error instanceof Error ? error.message : String(error),
                    });
                  });
              }}
            />
          </NativeFeatureGate>
        </>
      )}
      <SyncTaskHistoryDialog open={taskHistoryOpen} onOpenChange={setTaskHistoryOpen} />
    </>
  );
}
