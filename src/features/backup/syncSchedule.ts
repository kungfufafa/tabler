import { ipc } from "@/lib/ipc";

export type SyncScheduleFrequency = "once" | "hourly" | "daily" | "weekly" | "monthly" | "manual";
export type SyncScheduleConflictPolicy = "skip" | "override" | "keepBoth";
export type ApprovedSyncRow = {
  source: string | null;
  target: string | null;
  action: "Create" | "Replace" | "Kept" | "Skip";
};

export type ApprovedTargetInventory = {
  database: string;
  /** Sorted schema/name/kind signatures for tables and views in this target database. */
  tables: string[];
};

export type SyncSchedule = {
  id: string;
  name: string;
  sourceProfileId: string;
  targetProfileId: string;
  sourceDatabases: string[];
  conflictPolicy: SyncScheduleConflictPolicy;
  approvedPlan: ApprovedSyncRow[];
  frequency: SyncScheduleFrequency;
  hour: number;
  minute: number;
  weekday: number;
  monthday: number;
  date: string;
  recoveryFolder: string | null;
  /** Created targets may be replaced on later runs only after an explicit schedule-form approval. */
  replaceCreatedTargets: boolean;
  /** Targets this schedule created on a fully successful run. */
  createdTargets: string[];
  /** Approved destination table inventory; refreshed after each successful scheduled sync. */
  approvedTargetTables: ApprovedTargetInventory[];
  enabled: boolean;
  nextRunAt: string | null;
  createdAt: string;
  lastRunAt: string | null;
};

export type SyncTaskRun = {
  id: string;
  scheduleId: string;
  scheduleName: string;
  startedAt: string;
  finishedAt: string;
  status: "success" | "failed" | "skipped" | "cancelled";
  details: string;
};

export type ScheduledSyncRequest = {
  runId: string;
  schedule: SyncSchedule;
  manual: boolean;
  startedAt: string;
};

export type ScheduledSyncOutcome = {
  status: SyncTaskRun["status"];
  details: string;
  pauseSchedule?: boolean;
  approvedTargetTables?: ApprovedTargetInventory[];
};

const SCHEDULES_KEY = "backup.syncSchedules";
const RUNS_KEY = "backup.syncTaskRuns";
export const SYNC_RUNS_PER_SCHEDULE = 20;
export const SYNC_RUNS_TOTAL = 500;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function validApprovedRow(value: unknown): value is ApprovedSyncRow {
  if (!isRecord(value)) return false;
  return (
    (value.source === null || typeof value.source === "string") &&
    (value.target === null || typeof value.target === "string") &&
    ["Create", "Replace", "Kept", "Skip"].includes(String(value.action))
  );
}

function validSchedule(value: unknown): value is SyncSchedule {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.name === "string" &&
    typeof value.sourceProfileId === "string" &&
    typeof value.targetProfileId === "string" &&
    Array.isArray(value.sourceDatabases) &&
    value.sourceDatabases.every((item) => typeof item === "string") &&
    ["skip", "override", "keepBoth"].includes(String(value.conflictPolicy)) &&
    Array.isArray(value.approvedPlan) &&
    value.approvedPlan.every(validApprovedRow) &&
    ["once", "hourly", "daily", "weekly", "monthly", "manual"].includes(String(value.frequency)) &&
    Number.isInteger(value.hour) &&
    Number(value.hour) >= 0 &&
    Number(value.hour) <= 23 &&
    Number.isInteger(value.minute) &&
    Number(value.minute) >= 0 &&
    Number(value.minute) <= 59 &&
    Number.isInteger(value.weekday) &&
    Number(value.weekday) >= 0 &&
    Number(value.weekday) <= 6 &&
    Number.isInteger(value.monthday) &&
    Number(value.monthday) >= 1 &&
    Number(value.monthday) <= 31 &&
    typeof value.date === "string" &&
    (value.recoveryFolder === null || typeof value.recoveryFolder === "string") &&
    (value.replaceCreatedTargets === undefined ||
      typeof value.replaceCreatedTargets === "boolean") &&
    (value.createdTargets === undefined ||
      (Array.isArray(value.createdTargets) &&
        value.createdTargets.every((item) => typeof item === "string"))) &&
    (value.approvedTargetTables === undefined ||
      (Array.isArray(value.approvedTargetTables) &&
        value.approvedTargetTables.every(
          (item) =>
            isRecord(item) &&
            typeof item.database === "string" &&
            Array.isArray(item.tables) &&
            item.tables.every((table) => typeof table === "string"),
        ))) &&
    typeof value.enabled === "boolean" &&
    (value.nextRunAt === null || typeof value.nextRunAt === "string") &&
    typeof value.createdAt === "string" &&
    (value.lastRunAt === null || typeof value.lastRunAt === "string")
  );
}

function validRun(value: unknown): value is SyncTaskRun {
  if (!isRecord(value)) return false;
  return (
    typeof value.id === "string" &&
    typeof value.scheduleId === "string" &&
    typeof value.scheduleName === "string" &&
    typeof value.startedAt === "string" &&
    typeof value.finishedAt === "string" &&
    ["success", "failed", "skipped", "cancelled"].includes(String(value.status)) &&
    typeof value.details === "string"
  );
}

export async function loadSyncSchedules(): Promise<SyncSchedule[]> {
  const value = (await ipc.settings.get())[SCHEDULES_KEY];
  return parseSyncSchedules(value);
}

function parseSyncSchedules(value: unknown): SyncSchedule[] {
  return Array.isArray(value)
    ? value.filter(validSchedule).map((schedule) => ({
        ...schedule,
        replaceCreatedTargets: schedule.replaceCreatedTargets ?? false,
        createdTargets: schedule.createdTargets ?? [],
        approvedTargetTables: schedule.approvedTargetTables ?? [],
      }))
    : [];
}

export async function saveSyncSchedules(schedules: readonly SyncSchedule[]): Promise<void> {
  await ipc.settings.set(SCHEDULES_KEY, schedules);
}

export async function loadSyncTaskRuns(): Promise<SyncTaskRun[]> {
  const value = (await ipc.settings.get())[RUNS_KEY];
  return parseSyncTaskRuns(value);
}

function parseSyncTaskRuns(value: unknown): SyncTaskRun[] {
  return Array.isArray(value) ? value.filter(validRun) : [];
}

export async function saveSyncTaskRuns(runs: readonly SyncTaskRun[]): Promise<void> {
  await ipc.settings.set(RUNS_KEY, runs.slice(0, SYNC_RUNS_TOTAL));
}

export type SyncScheduleDataSnapshot = {
  /** Raw values used for the app DB compare-and-set; missing keys are represented by `null`. */
  expected: Record<string, unknown>;
  schedules: SyncSchedule[];
  runs: SyncTaskRun[];
};

/** Reads both saved settings as one compare-and-set snapshot for a cross-window mutation. */
export async function loadSyncScheduleData(): Promise<SyncScheduleDataSnapshot> {
  const settings = await ipc.settings.get();
  const rawSchedules = settings[SCHEDULES_KEY] ?? null;
  const rawRuns = settings[RUNS_KEY] ?? null;
  return {
    expected: { [SCHEDULES_KEY]: rawSchedules, [RUNS_KEY]: rawRuns },
    schedules: parseSyncSchedules(rawSchedules),
    runs: parseSyncTaskRuns(rawRuns),
  };
}

/** Atomically saves schedules and runs only if no window changed either setting since the read. */
export async function saveSyncScheduleDataIfUnchanged(
  snapshot: SyncScheduleDataSnapshot,
  schedules: readonly SyncSchedule[],
  runs: readonly SyncTaskRun[],
): Promise<boolean> {
  return ipc.settings.compareAndSet(snapshot.expected, {
    [SCHEDULES_KEY]: schedules,
    [RUNS_KEY]: runs.slice(0, SYNC_RUNS_TOTAL),
  });
}

function atLocalTime(day: Date, hour: number, minute: number): Date {
  return new Date(day.getFullYear(), day.getMonth(), day.getDate(), hour, minute, 0, 0);
}

function atMonthDay(
  year: number,
  month: number,
  monthday: number,
  hour: number,
  minute: number,
): Date {
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(monthday, lastDay), hour, minute, 0, 0);
}

/** Next local-time occurrence. Manual schedules deliberately have no automatic run time. */
export function nextSyncRunAt(
  schedule: Pick<SyncSchedule, "frequency" | "hour" | "minute" | "weekday" | "monthday" | "date">,
  after = new Date(),
): string | null {
  const next = new Date(after);
  switch (schedule.frequency) {
    case "manual":
      return null;
    case "once": {
      const [year, month, day] = schedule.date.split("-").map(Number);
      if (!year || !month || !day || month > 12 || day > 31) return null;
      const at = new Date(year, month - 1, day, schedule.hour, schedule.minute, 0, 0);
      if (at.getFullYear() !== year || at.getMonth() !== month - 1 || at.getDate() !== day)
        return null;
      return at > after ? at.toISOString() : null;
    }
    case "hourly": {
      next.setMinutes(schedule.minute, 0, 0);
      if (next <= after) next.setHours(next.getHours() + 1);
      return next.toISOString();
    }
    case "daily": {
      let at = atLocalTime(after, schedule.hour, schedule.minute);
      if (at <= after) {
        const tomorrow = new Date(after);
        tomorrow.setDate(tomorrow.getDate() + 1);
        at = atLocalTime(tomorrow, schedule.hour, schedule.minute);
      }
      return at.toISOString();
    }
    case "weekly": {
      const daysAhead = (schedule.weekday - after.getDay() + 7) % 7;
      next.setDate(next.getDate() + daysAhead);
      let at = atLocalTime(next, schedule.hour, schedule.minute);
      if (at <= after) {
        next.setDate(next.getDate() + 7);
        at = atLocalTime(next, schedule.hour, schedule.minute);
      }
      return at.toISOString();
    }
    case "monthly": {
      let at = atMonthDay(
        after.getFullYear(),
        after.getMonth(),
        schedule.monthday,
        schedule.hour,
        schedule.minute,
      );
      if (at <= after)
        at = atMonthDay(
          after.getFullYear(),
          after.getMonth() + 1,
          schedule.monthday,
          schedule.hour,
          schedule.minute,
        );
      return at.toISOString();
    }
  }
}

export function approvedSyncPlanKey(rows: readonly ApprovedSyncRow[]): string {
  return JSON.stringify(rows.map(({ source, target, action }) => ({ source, target, action })));
}

/** Expected plan after a recurring schedule has created its initially-missing targets. */
export function scheduledApprovedSyncPlanKey(schedule: SyncSchedule): string {
  const createdTargets = new Set(
    schedule.replaceCreatedTargets && schedule.frequency !== "once" ? schedule.createdTargets : [],
  );
  return approvedSyncPlanKey(
    schedule.approvedPlan.map((row) =>
      row.action === "Create" && row.target !== null && createdTargets.has(row.target)
        ? { ...row, action: "Replace" as const }
        : row,
    ),
  );
}

/** Stops a scheduled overwrite when a target's table plan changes after approval. */
export function scheduledTargetInventoryProblem(
  driver: "postgres" | "mysql",
  schedule: SyncSchedule,
  current: readonly ApprovedTargetInventory[],
): string | null {
  const currentByKey = new Map(
    current.map((inventory) => [databaseKey(driver, inventory.database), inventory.tables]),
  );
  for (const approved of schedule.approvedTargetTables) {
    const actual = currentByKey.get(databaseKey(driver, approved.database));
    if (!actual)
      return `Could not inspect the tables in target database ${approved.database}. Review the schedule.`;
    if (JSON.stringify([...approved.tables].sort()) !== JSON.stringify([...actual].sort()))
      return `The tables in target database ${approved.database} changed. Review the schedule before syncing.`;
  }
  return null;
}

function databaseKey(driver: "postgres" | "mysql", name: string): string {
  return driver === "mysql" ? name.toLowerCase() : name;
}

/** Ensures a saved approval still describes the current source and destination databases. */
export function scheduledSyncPlanProblem(
  driver: "postgres" | "mysql",
  schedule: SyncSchedule,
  sourceDatabases: readonly string[],
  targetDatabases: readonly string[],
): string | null {
  const sourceKeys = new Set(sourceDatabases.map((name) => databaseKey(driver, name)));
  const scheduledSourceKeys = new Set(
    schedule.sourceDatabases.map((name) => databaseKey(driver, name)),
  );
  if ([...scheduledSourceKeys].some((key) => !sourceKeys.has(key)))
    return "A scheduled source database is no longer available. Review the schedule.";

  const targetKeys = new Set(targetDatabases.map((name) => databaseKey(driver, name)));
  const createdTargets = new Set(schedule.replaceCreatedTargets ? schedule.createdTargets : []);
  const sourceRows = schedule.approvedPlan.filter((row) => row.source !== null);
  const mappedSourceKeys = new Set<string>();
  for (const row of sourceRows) {
    if (!row.source || !row.target) return "The saved database plan is incomplete.";
    const sourceKey = databaseKey(driver, row.source);
    if (mappedSourceKeys.has(sourceKey))
      return "A source database appears more than once in the saved plan.";
    mappedSourceKeys.add(sourceKey);
    if (!sourceKeys.has(sourceKey))
      return "A scheduled source database is no longer available. Review the schedule.";
    const targetKey = databaseKey(driver, row.target);
    const targetExists = targetKeys.has(targetKey);
    const createdBySchedule =
      row.action === "Create" && schedule.frequency !== "once" && createdTargets.has(row.target);
    if (row.action === "Create" && createdBySchedule && !targetExists)
      return "A target database created by this schedule is no longer available. Review the schedule.";
    if (row.action === "Create" && !createdBySchedule && targetExists)
      return "A target database name is now occupied. Review and approve this schedule again.";
    if ((row.action === "Replace" || row.action === "Skip") && !targetExists)
      return "A target database from the saved plan is missing. Review and approve this schedule again.";
  }
  if (mappedSourceKeys.size !== scheduledSourceKeys.size)
    return "The saved database plan does not cover every scheduled source.";

  const expectedExistingKeys = new Set(
    schedule.approvedPlan
      .filter(
        (row) =>
          row.target !== null &&
          (row.action === "Replace" ||
            row.action === "Skip" ||
            row.action === "Kept" ||
            (row.action === "Create" &&
              schedule.frequency !== "once" &&
              createdTargets.has(row.target))),
      )
      .map((row) => databaseKey(driver, row.target!)),
  );
  if (
    expectedExistingKeys.size !== targetKeys.size ||
    [...expectedExistingKeys].some((key) => !targetKeys.has(key))
  )
    return "The target database list changed. Review and approve this schedule again.";
  return null;
}

export function isSyncScheduleDue(schedule: SyncSchedule, now = Date.now()): boolean {
  return schedule.enabled && schedule.nextRunAt !== null && Date.parse(schedule.nextRunAt) <= now;
}

export function advanceSyncSchedule(schedule: SyncSchedule, after = new Date()): SyncSchedule {
  const nextRunAt = nextSyncRunAt(schedule, after);
  return {
    ...schedule,
    enabled: schedule.frequency === "once" ? false : schedule.enabled,
    nextRunAt,
    lastRunAt: after.toISOString(),
  };
}
