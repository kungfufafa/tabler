import { create } from "zustand";
import { broadcastEvent, RENDERER_ID } from "@/lib/ipc/events";
import {
  advanceSyncSchedule,
  loadSyncScheduleData,
  loadSyncSchedules,
  loadSyncTaskRuns,
  nextSyncRunAt,
  saveSyncScheduleDataIfUnchanged,
  SYNC_RUNS_TOTAL,
  type ScheduledSyncOutcome,
  type SyncSchedule,
  type SyncTaskRun,
} from "./syncSchedule";

type SyncScheduleState = {
  schedules: SyncSchedule[];
  runs: SyncTaskRun[];
  hydrated: boolean;
  hydrate: () => Promise<void>;
  refreshSchedules: () => Promise<void>;
  add: (schedule: SyncSchedule) => Promise<void>;
  setEnabled: (id: string, enabled: boolean) => Promise<void>;
  delete: (id: string) => Promise<void>;
  refreshRuns: () => Promise<void>;
  completeRun: (
    run: SyncTaskRun,
    outcome?: Pick<ScheduledSyncOutcome, "pauseSchedule" | "approvedTargetTables">,
  ) => Promise<void>;
};

let hydration: Promise<void> | null = null;
let writeQueue = Promise.resolve();

function broadcastChanged() {
  void broadcastEvent("sync:schedules-changed", { from: RENDERER_ID }).catch((error: unknown) =>
    console.error("Could not broadcast Sync schedule changes", error),
  );
}

export const useSyncScheduleStore = create<SyncScheduleState>((set, get) => {
  const mutate = (
    update: (
      schedules: SyncSchedule[],
      runs: SyncTaskRun[],
    ) => { schedules: SyncSchedule[]; runs: SyncTaskRun[] },
  ): Promise<void> => {
    const operation = writeQueue
      .catch(() => undefined)
      .then(async () => {
        await get().hydrate();
        for (let attempt = 0; attempt < 16; attempt++) {
          const snapshot = await loadSyncScheduleData();
          const next = update(snapshot.schedules, snapshot.runs);
          if (await saveSyncScheduleDataIfUnchanged(snapshot, next.schedules, next.runs)) {
            set({ ...next, hydrated: true });
            broadcastChanged();
            return;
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

  return {
    schedules: [],
    runs: [],
    hydrated: false,
    hydrate: () => {
      if (get().hydrated) return Promise.resolve();
      if (!hydration) {
        hydration = loadSyncScheduleData()
          .then(({ schedules, runs }) => set({ schedules, runs, hydrated: true }))
          .catch((error: unknown) => {
            hydration = null;
            throw error;
          });
      }
      return hydration;
    },
    refreshSchedules: async () => {
      await writeQueue.catch(() => undefined);
      const schedules = await loadSyncSchedules();
      set({ schedules, hydrated: true });
    },
    add: (schedule) =>
      mutate((schedules, runs) => ({
        schedules: [schedule, ...schedules.filter((item) => item.id !== schedule.id)],
        runs,
      })),
    setEnabled: (id, enabled) =>
      mutate((schedules, runs) => ({
        schedules: schedules.map((schedule) => {
          if (schedule.id !== id) return schedule;
          if (!enabled) return { ...schedule, enabled: false };
          return {
            ...schedule,
            enabled: true,
            nextRunAt: nextSyncRunAt(schedule, new Date()),
          };
        }),
        runs,
      })),
    delete: (id) =>
      mutate((schedules, runs) => ({
        schedules: schedules.filter((schedule) => schedule.id !== id),
        runs: runs.filter((run) => run.scheduleId !== id),
      })),
    refreshRuns: async () => {
      await writeQueue.catch(() => undefined);
      const runs = await loadSyncTaskRuns();
      set({ runs });
    },
    completeRun: (run, outcome) =>
      mutate((currentSchedules, currentRuns) => {
        if (!currentSchedules.some((schedule) => schedule.id === run.scheduleId))
          return { schedules: currentSchedules, runs: currentRuns };
        const now = new Date(run.finishedAt);
        const schedules = currentSchedules.map((schedule) => {
          if (schedule.id !== run.scheduleId) return schedule;
          const advanced = advanceSyncSchedule(schedule, now);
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
          if (run.status === "success")
            for (const inventory of outcome?.approvedTargetTables ?? [])
              targetTables.set(inventory.database, inventory);
          const completed = {
            ...advanced,
            createdTargets,
            approvedTargetTables: [...targetTables.values()],
          };
          return outcome?.pauseSchedule
            ? { ...completed, enabled: false, nextRunAt: null }
            : completed;
        });
        const runs = [run, ...currentRuns.filter((item) => item.id !== run.id)].slice(
          0,
          SYNC_RUNS_TOTAL,
        );
        return { schedules, runs };
      }),
  };
});
