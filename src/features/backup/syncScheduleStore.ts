import { create } from "zustand";
import { broadcastEvent, RENDERER_ID } from "@/lib/ipc/events";
import {
  advanceSyncSchedule,
  isSyncScheduleDue,
  loadSyncScheduleData,
  loadSyncSchedules,
  loadSyncTaskRuns,
  nextSyncRunAt,
  saveSyncScheduleDataIfUnchanged,
  scheduledConnectionProblem,
  syncScheduleApprovalKey,
  SYNC_INTERRUPTION_REVIEW_REQUIRED,
  SYNC_MAPPED_REVIEW_REQUIRED,
  SYNC_RUNS_TOTAL,
  validMappedSyncPlan,
  type ScheduledSyncOutcome,
  type ScheduledSyncOwner,
  type ScheduledSyncRequest,
  type SyncSchedule,
  type SyncTaskRun,
} from "./syncSchedule";

type SyncScheduleState = {
  schedules: SyncSchedule[];
  runs: SyncTaskRun[];
  hydrated: boolean;
  hydrate: () => Promise<void>;
  refreshSchedules: () => Promise<void>;
  add: (schedule: SyncSchedule, reviewed?: SyncSchedule) => Promise<void>;
  setEnabled: (id: string, enabled: boolean, expectedSchedule?: SyncSchedule) => Promise<void>;
  delete: (expectedSchedule: SyncSchedule) => Promise<void>;
  refreshRuns: () => Promise<void>;
  claimRun: (request: ScheduledSyncRequest, owner: ScheduledSyncOwner) => Promise<boolean>;
  recoverInterruptedRuns: (
    readInstances: () => Promise<Record<string, string>>,
    currentOwner: ScheduledSyncOwner,
  ) => Promise<void>;
  completeRun: (
    run: SyncTaskRun,
    outcome?: Pick<
      ScheduledSyncOutcome,
      "pauseSchedule" | "approvedTargetTables" | "connectionReviewRequired" | "mappedReviewRequired"
    >,
    expectedSchedule?: SyncSchedule,
    owner?: ScheduledSyncOwner,
  ) => Promise<boolean>;
};

type ScheduleChanges = { schedules: SyncSchedule[]; runs: SyncTaskRun[] };
type ScheduleUpdateResult = ScheduleChanges | "committed" | null;
type ScheduleUpdate = (
  schedules: SyncSchedule[],
  runs: SyncTaskRun[],
) => ScheduleUpdateResult | Promise<ScheduleUpdateResult>;

let hydration: Promise<void> | null = null;
let writeQueue = Promise.resolve();

function broadcastChanged() {
  void broadcastEvent("sync:schedules-changed", { from: RENDERER_ID }).catch((error: unknown) =>
    console.error("Could not broadcast Sync schedule changes", error),
  );
}

function sameScheduleVersion(a: SyncSchedule, b: SyncSchedule): boolean {
  return (
    syncScheduleApprovalKey(a) === syncScheduleApprovalKey(b) &&
    a.name === b.name &&
    a.hour === b.hour &&
    a.minute === b.minute &&
    a.weekday === b.weekday &&
    a.monthday === b.monthday &&
    a.date === b.date &&
    a.enabled === b.enabled &&
    a.nextRunAt === b.nextRunAt &&
    a.lastRunAt === b.lastRunAt &&
    a.createdAt === b.createdAt &&
    Boolean(a.reviewAfterInterruption) === Boolean(b.reviewAfterInterruption)
  );
}

function requireInactive(schedule: SyncSchedule | undefined): void {
  if (schedule?.runClaim) throw new Error("Wait for this Sync schedule to finish.");
}

export const useSyncScheduleStore = create<SyncScheduleState>((set, get) => {
  // Concurrent refreshes must not hide a newer run claim or completion.
  let readSnapshot = 0;
  let appliedScheduleSnapshot = 0;
  let appliedRunSnapshot = 0;
  const unconfirmedRunWrites = new WeakMap<SyncTaskRun, string | null>();
  const schedulesFromSnapshot = (snapshot: number, schedules: SyncSchedule[]) => {
    if (snapshot < appliedScheduleSnapshot) return undefined;
    appliedScheduleSnapshot = snapshot;
    return { schedules };
  };
  const runsFromSnapshot = (snapshot: number, runs: SyncTaskRun[]) => {
    if (snapshot < appliedRunSnapshot) return undefined;
    appliedRunSnapshot = snapshot;
    return { runs };
  };

  const mutate = (update: ScheduleUpdate, onWriteError?: () => void): Promise<boolean> => {
    const operation = writeQueue
      .catch(() => undefined)
      .then(async () => {
        await get().hydrate();
        for (let attempt = 0; attempt < 16; attempt++) {
          const snapshot = await loadSyncScheduleData();
          const next = await update(snapshot.schedules, snapshot.runs);
          if (!next) return false;
          if (
            next === "committed" ||
            (await saveSyncScheduleDataIfUnchanged(snapshot, next.schedules, next.runs).catch(
              (error: unknown) => {
                onWriteError?.();
                throw error;
              },
            ))
          ) {
            const { schedules, runs } = next === "committed" ? snapshot : next;
            appliedScheduleSnapshot = appliedRunSnapshot = ++readSnapshot;
            set({ schedules, runs, hydrated: true });
            broadcastChanged();
            return true;
          }
          await new Promise<void>((resolve) =>
            setTimeout(resolve, Math.min((attempt + 1) * 8, 64)),
          );
        }
        throw new Error("Sync schedules changed in another window too many times. Try again.");
      });
    writeQueue = operation.then(
      () => undefined,
      () => undefined,
    );
    return operation;
  };
  const save = async (update: ScheduleUpdate) => {
    await mutate(update);
  };

  return {
    schedules: [],
    runs: [],
    hydrated: false,
    hydrate: () => {
      if (get().hydrated) return Promise.resolve();
      if (!hydration) {
        const snapshot = ++readSnapshot;
        hydration = loadSyncScheduleData()
          .then(({ schedules, runs }) =>
            set({
              ...schedulesFromSnapshot(snapshot, schedules),
              ...runsFromSnapshot(snapshot, runs),
              hydrated: true,
            }),
          )
          .catch((error: unknown) => {
            hydration = null;
            throw error;
          });
      }
      return hydration;
    },
    refreshSchedules: async () => {
      await writeQueue.catch(() => undefined);
      const snapshot = ++readSnapshot;
      const schedules = await loadSyncSchedules();
      const update = schedulesFromSnapshot(snapshot, schedules);
      if (update) set({ ...update, hydrated: true });
    },
    add: (schedule, reviewed) =>
      save((schedules, runs) => {
        const saved = schedules.find((item) => item.id === schedule.id);
        requireInactive(saved);
        if (reviewed && (!saved || JSON.stringify(saved) !== JSON.stringify(reviewed)))
          throw new Error(
            "This schedule changed while you were reviewing it. Reopen the review and try again.",
          );
        const { runClaim: _claim, ...draft } = schedule;
        if (saved?.reviewAfterInterruption) {
          if (!reviewed) throw new Error(SYNC_INTERRUPTION_REVIEW_REQUIRED);
          delete draft.reviewAfterInterruption;
          draft.enabled = false;
          draft.nextRunAt = null;
        }
        if (saved?.mappedReviewRequired) {
          if (!reviewed) throw new Error(SYNC_MAPPED_REVIEW_REQUIRED);
          delete draft.mappedReviewRequired;
          draft.enabled = false;
          draft.nextRunAt = null;
        }
        if (!validMappedSyncPlan(draft)) throw new Error("The saved database plan is incomplete.");
        if (draft.mappedReviewRequired) {
          draft.enabled = false;
          draft.nextRunAt = null;
        }
        return {
          schedules: [draft, ...schedules.filter((item) => item.id !== schedule.id)],
          runs,
        };
      }),
    setEnabled: (id, enabled, expectedSchedule) =>
      save((schedules, runs) => {
        if (expectedSchedule) {
          const saved = schedules.find((schedule) => schedule.id === id);
          if (
            !saved ||
            saved.id !== expectedSchedule.id ||
            !sameScheduleVersion(saved, expectedSchedule)
          )
            throw new Error(
              "This schedule changed while waiting for approval. Review the current plan, then try again.",
            );
        }
        return {
          schedules: schedules.map((schedule) => {
            if (schedule.id !== id) return schedule;
            requireInactive(schedule);
            if (!enabled) return { ...schedule, enabled: false };
            if (schedule.reviewAfterInterruption)
              throw new Error(SYNC_INTERRUPTION_REVIEW_REQUIRED);
            if (schedule.mappedReviewRequired) throw new Error(SYNC_MAPPED_REVIEW_REQUIRED);
            const connectionProblem = scheduledConnectionProblem(schedule);
            if (connectionProblem) throw new Error(connectionProblem);
            return {
              ...schedule,
              enabled: true,
              nextRunAt: nextSyncRunAt(schedule, new Date()),
            };
          }),
          runs,
        };
      }),
    delete: (expectedSchedule) =>
      save((schedules, runs) => {
        const { id } = expectedSchedule;
        const saved = schedules.find((schedule) => schedule.id === id);
        requireInactive(saved);
        if (!saved || !sameScheduleVersion(saved, expectedSchedule))
          throw new Error(
            "This schedule changed while waiting for confirmation. Review the current plan, then try again.",
          );
        return {
          schedules: schedules.filter((schedule) => schedule.id !== id),
          runs: runs.filter((run) => run.scheduleId !== id),
        };
      }),
    refreshRuns: async () => {
      await writeQueue.catch(() => undefined);
      const snapshot = ++readSnapshot;
      const runs = await loadSyncTaskRuns();
      const update = runsFromSnapshot(snapshot, runs);
      if (update) set(update);
    },
    claimRun: (request, owner) =>
      mutate((schedules, runs) => {
        const saved = schedules.find((schedule) => schedule.id === request.schedule.id);
        if (
          !saved?.enabled ||
          schedules.some((schedule) => schedule.runClaim) ||
          saved.reviewAfterInterruption ||
          saved.mappedReviewRequired ||
          scheduledConnectionProblem(saved) !== null ||
          !sameScheduleVersion(saved, request.schedule) ||
          (!request.manual && !isSyncScheduleDue(saved)) ||
          runs.some((run) => run.id === request.runId)
        )
          return null;
        return {
          schedules: schedules.map((schedule) =>
            schedule === saved
              ? {
                  ...schedule,
                  runClaim: {
                    runId: request.runId,
                    startedAt: request.startedAt,
                    ownerLabel: owner.label,
                    ownerInstance: owner.instance,
                    ownerRenderer: owner.rendererId,
                    ...(request.manual ? { manual: true } : {}),
                  },
                }
              : schedule,
          ),
          runs,
        };
      }),
    recoverInterruptedRuns: async (readInstances, currentOwner) => {
      await mutate(async (schedules, history) => {
        if (!schedules.some((schedule) => schedule.runClaim)) return null;
        // Read liveness after the settings snapshot so it covers claims made during a retry.
        const instances = await readInstances();
        const finishedAt = new Date().toISOString();
        const interrupted: SyncTaskRun[] = [];
        const paused = schedules.map((schedule) => {
          const { runClaim, ...saved } = schedule;
          if (!runClaim) return schedule;
          const stillLive = instances[runClaim.ownerLabel] === runClaim.ownerInstance;
          const reloaded =
            currentOwner.label === runClaim.ownerLabel &&
            currentOwner.instance === runClaim.ownerInstance &&
            currentOwner.rendererId !== runClaim.ownerRenderer;
          if (stillLive && !reloaded) return schedule;
          interrupted.push({
            id: runClaim.runId,
            scheduleId: schedule.id,
            scheduleName: schedule.name,
            startedAt: runClaim.startedAt,
            finishedAt,
            status: "failed",
            details:
              "Tabler closed before this scheduled sync reported a result. Check the target database and recovery backups before reviewing the schedule.",
          });
          return {
            ...saved,
            enabled: false,
            nextRunAt: null,
            lastRunAt: finishedAt,
            reviewAfterInterruption: true,
          };
        });
        if (interrupted.length === 0) return null;
        const ids = new Set(interrupted.map((run) => run.id));
        return {
          schedules: paused,
          runs: [...interrupted, ...history.filter((run) => !ids.has(run.id))].slice(
            0,
            SYNC_RUNS_TOTAL,
          ),
        };
      });
    },
    completeRun: async (run, outcome, expectedSchedule, owner) => {
      const ownerKey = owner
        ? JSON.stringify([owner.label, owner.instance, owner.rendererId])
        : null;
      const persisted = await mutate(
        (currentSchedules, currentRuns) => {
          const existing = currentRuns.find((entry) => entry.id === run.id);
          if (existing) {
            // A compare-and-set may have committed before its response was lost.
            return unconfirmedRunWrites.get(run) === ownerKey &&
              existing.scheduleId === run.scheduleId &&
              existing.scheduleName === run.scheduleName &&
              existing.startedAt === run.startedAt &&
              existing.finishedAt === run.finishedAt &&
              existing.status === run.status &&
              existing.details === run.details
              ? "committed"
              : null;
          }
          const saved = currentSchedules.find((schedule) => schedule.id === run.scheduleId);
          if (!saved) return null;
          const claim = saved.runClaim;
          if (owner) {
            if (
              claim?.runId !== run.id ||
              claim.startedAt !== run.startedAt ||
              claim.ownerLabel !== owner.label ||
              claim.ownerInstance !== owner.instance ||
              claim.ownerRenderer !== owner.rendererId
            )
              return null;
          } else if (claim) return null;

          const now = new Date(run.finishedAt);
          const schedules = currentSchedules.map((schedule) => {
            if (schedule !== saved) return schedule;
            const { runClaim: _claim, ...settled } = schedule;
            if (expectedSchedule && !sameScheduleVersion(schedule, expectedSchedule))
              return settled;
            // An early Run Now that did not succeed leaves the scheduled occurrence pending.
            const keepOccurrence =
              claim?.manual &&
              run.status !== "success" &&
              schedule.nextRunAt !== null &&
              Date.parse(schedule.nextRunAt) > Date.parse(run.startedAt);
            const advanced = keepOccurrence
              ? { ...settled, lastRunAt: run.finishedAt }
              : advanceSyncSchedule(settled, now);
            const createdTargets =
              run.status === "success" &&
              schedule.replaceCreatedTargets &&
              schedule.frequency !== "once"
                ? [
                    ...new Set([
                      ...schedule.createdTargets,
                      ...schedule.approvedPlan.flatMap((row) =>
                        row.action === "Create" && row.source !== null && row.target !== null
                          ? [row.target]
                          : [],
                      ),
                    ]),
                  ]
                : schedule.createdTargets;
            const targetTables = new Map(
              schedule.approvedTargetTables.map((inventory) => [inventory.database, inventory]),
            );
            let mappedReviewRequired = schedule.mappedReviewRequired;
            if (schedule.mappedScope && outcome?.mappedReviewRequired) mappedReviewRequired = true;
            if (run.status === "success") {
              for (const inventory of outcome?.approvedTargetTables ?? []) {
                if (
                  schedule.mappedScope &&
                  !validMappedSyncPlan({ ...schedule, approvedTargetTables: [inventory] })
                ) {
                  mappedReviewRequired = true;
                  continue;
                }
                targetTables.set(inventory.database, inventory);
              }
            }
            const connectionReviewRequired =
              outcome?.connectionReviewRequired ?? schedule.connectionReviewRequired;
            const completed = {
              ...advanced,
              createdTargets,
              approvedTargetTables: [...targetTables.values()],
              ...(connectionReviewRequired === undefined ? {} : { connectionReviewRequired }),
              ...(mappedReviewRequired === undefined ? {} : { mappedReviewRequired }),
            };
            return outcome?.pauseSchedule || connectionReviewRequired || mappedReviewRequired
              ? { ...completed, enabled: false, nextRunAt: null }
              : completed;
          });
          const runs = [run, ...currentRuns].slice(0, SYNC_RUNS_TOTAL);
          return { schedules, runs };
        },
        () => unconfirmedRunWrites.set(run, ownerKey),
      );
      if (unconfirmedRunWrites.get(run) === ownerKey) unconfirmedRunWrites.delete(run);
      return persisted;
    },
  };
});
