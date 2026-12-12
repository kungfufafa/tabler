import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import {
  isSyncScheduleDue,
  loadSyncScheduleData,
  saveSyncSchedules,
  saveSyncTaskRuns,
  scheduledConnectionProblem,
  scheduledSyncPlanProblem,
  syncRunNowRequest,
  syncRunNowResult,
  SYNC_CONNECTION_CHANGED,
  SYNC_INTERRUPTION_REVIEW_REQUIRED,
  SYNC_MAPPED_REVIEW_REQUIRED,
  type ScheduledSyncOwner,
  type ScheduledSyncRequest,
  type SyncSchedule,
  type SyncTaskRun,
} from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

const approvedConnections = { source: "source-route", target: "target-route" };

function schedule(overrides: Partial<SyncSchedule> = {}): SyncSchedule {
  return {
    id: "scheduled-sync",
    name: "Copy sales",
    sourceProfileId: "source-profile",
    targetProfileId: "target-profile",
    sourceDatabases: ["sales"],
    conflictPolicy: "override",
    approvedConnections,
    approvedPlan: [{ source: "sales", target: "sales", action: "Replace" }],
    frequency: "daily",
    hour: 11,
    minute: 0,
    weekday: 1,
    monthday: 1,
    date: "",
    recoveryFolder: null,
    replaceCreatedTargets: true,
    createdTargets: ["sales"],
    approvedTargetTables: [{ database: "sales", tables: ["public.orders"] }],
    enabled: true,
    nextRunAt: "2026-12-04T04:00:00.000Z",
    createdAt: "2026-12-03T04:00:00.000Z",
    lastRunAt: null,
    ...overrides,
  };
}

function run(overrides: Partial<SyncTaskRun> = {}): SyncTaskRun {
  return {
    id: "sync-run",
    scheduleId: "scheduled-sync",
    scheduleName: "Copy sales",
    startedAt: "2026-12-04T04:00:00.000Z",
    finishedAt: "2026-12-04T04:00:01.000Z",
    status: "failed",
    details: SYNC_CONNECTION_CHANGED,
    ...overrides,
  };
}

beforeEach(async () => {
  await saveSyncSchedules([]);
  await saveSyncTaskRuns([]);
  useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: true });
});

afterEach(() => vi.restoreAllMocks());

describe("scheduled Sync selected tables", () => {
  const orders = JSON.stringify(["public", "orders", "table"]);
  const customers = JSON.stringify(["public", "customers", "table"]);
  const mapped = () =>
    schedule({
      targetProfileId: "source-profile",
      conflictPolicy: "skip",
      approvedPlan: [{ source: "sales", target: "sales_archive", action: "Copy" }],
      mappedScope: { destination: "sales_archive", tables: [orders] },
      replaceCreatedTargets: false,
      createdTargets: [],
      approvedTargetTables: [{ database: "sales_archive", tables: [] }],
      frequency: "manual",
      enabled: false,
      nextRunAt: null,
    });

  it("loads exact mapped coordinates and excludes malformed records without defaulting them to automatic", async () => {
    const valid = mapped();
    const legacy = schedule({ id: "legacy" });
    const mistyped = [
      { mappedScope: undefined },
      { mappedScope: null },
      { mappedScope: { destination: "sales_archive", tables: [] } },
      { mappedScope: { destination: "sales_archive", tables: [orders, orders] } },
      { mappedScope: { destination: "sales_archive", tables: ['["public", "orders","table"]'] } },
      { mappedScope: { destination: "sales_archive", tables: ['["public","orders","typo"]'] } },
      { mappedScope: { destination: "vendor_archive", tables: [orders] } },
      { sourceDatabases: ["sales", "vendor"] },
      { approvedPlan: [{ source: "sales", target: "sales_archive", action: "Create" }] },
      { approvedPlan: [{ source: "vendor", target: "sales_archive", action: "Copy" }] },
      { approvedTargetTables: [] },
      { approvedTargetTables: [{ database: "vendor_archive", tables: [] }] },
      { approvedTargetTables: [{ database: "sales_archive", tables: ["public.orders"] }] },
      { mappedReviewRequired: "false" },
    ];
    await ipc.settings.set("backup.syncSchedules", [
      valid,
      legacy,
      ...mistyped.map((overrides, index) => ({ ...valid, ...overrides, id: `bad-${index}` })),
    ]);

    expect((await loadSyncScheduleData()).schedules).toEqual([valid, legacy]);
    await expect(
      useSyncScheduleStore.getState().add({ ...valid, mappedScope: undefined }),
    ).rejects.toThrow(/saved database plan is incomplete/i);
  });

  it("compares exactly the existing mapped names and includes the selected subset in Run now approval", () => {
    const valid = mapped();
    const catalogs = ["sales", "sales_archive", "vendor"];
    expect(scheduledSyncPlanProblem("postgres", valid, catalogs, catalogs)).toBeNull();
    expect(scheduledSyncPlanProblem("mysql", valid, catalogs, catalogs)).toBeNull();
    expect(scheduledSyncPlanProblem("postgres", valid, catalogs, ["sales", "vendor"])).toMatch(
      /destination database is no longer available/,
    );
    expect(scheduledSyncPlanProblem("mysql", valid, catalogs, ["SALES_ARCHIVE"])).toMatch(
      /destination database is no longer available/,
    );
    expect(scheduledSyncPlanProblem("postgres", valid, ["vendor"], catalogs)).toMatch(
      /source database is no longer available/,
    );
    expect(scheduledSyncPlanProblem("postgres", schedule(), catalogs, catalogs)).toMatch(
      /target database list changed/,
    );
    const withTables = (tables: string[]) => ({
      ...valid,
      mappedScope: { destination: "sales_archive", tables },
    });
    expect(syncRunNowRequest(withTables([customers]))).not.toEqual(syncRunNowRequest(valid));
    expect(syncRunNowRequest(withTables([customers, orders]))).toEqual(
      syncRunNowRequest(withTables([orders, customers])),
    );
    expect(syncRunNowRequest({ ...valid, mappedReviewRequired: true })).not.toEqual(
      syncRunNowRequest(valid),
    );
  });

  it("blocks running before approval and after mapped drift until a reviewed resave and approval", async () => {
    const off = mapped();
    const { add, claimRun, completeRun, setEnabled } = useSyncScheduleStore.getState();
    const owner = { label: "backup", instance: "one", rendererId: "renderer" };
    const blocked = run({ status: "skipped", details: "The selected target tables changed." });
    const request = (plan: SyncSchedule, runId = blocked.id) => ({
      schedule: plan,
      runId,
      manual: true,
      startedAt: blocked.startedAt,
    });
    await add(off);
    await expect(claimRun(request(off), owner)).resolves.toBe(false);

    await setEnabled(off.id, true, off);
    const approved = { ...off, enabled: true };
    expect((await loadSyncScheduleData()).schedules).toEqual([approved]);
    await expect(claimRun(request(approved), owner)).resolves.toBe(true);
    await expect(
      completeRun(blocked, { mappedReviewRequired: true }, approved, owner),
    ).resolves.toBe(true);
    const [paused] = (await loadSyncScheduleData()).schedules;
    expect(paused).toEqual({ ...off, mappedReviewRequired: true, lastRunAt: blocked.finishedAt });
    expect(syncRunNowResult({ kind: "run-now", schedule: paused })).toBeNull();
    expect(isSyncScheduleDue({ ...paused!, enabled: true, nextRunAt: blocked.finishedAt })).toBe(
      false,
    );
    await expect(claimRun(request(approved, "stale"), owner)).resolves.toBe(false);
    await expect(setEnabled(off.id, true)).rejects.toThrow(SYNC_MAPPED_REVIEW_REQUIRED);

    const edited = {
      ...off,
      mappedScope: { destination: "sales_archive", tables: [customers] },
      lastRunAt: blocked.finishedAt,
    };
    await expect(add(edited)).rejects.toThrow(SYNC_MAPPED_REVIEW_REQUIRED);
    await add(edited, paused);
    expect(await loadSyncScheduleData()).toMatchObject({ schedules: [edited], runs: [blocked] });
    await expect(claimRun(request(edited, "unapproved-review"), owner)).resolves.toBe(false);
    await setEnabled(off.id, true, edited);
    const reapproved = { ...edited, enabled: true };
    await expect(claimRun(request(approved, "stale-tables"), owner)).resolves.toBe(false);
    await expect(claimRun(request(reapproved, "reviewed-tables"), owner)).resolves.toBe(true);
  });
});

describe("scheduled Sync connection approval", () => {
  it("loads legacy schedules and history without trusting absent or incomplete route stamps", async () => {
    const bound = schedule();
    const legacy = schedule({ id: "legacy", approvedConnections: undefined });
    const incomplete = { ...legacy, id: "incomplete", approvedConnections: { source: "route" } };
    const history = run({ scheduleId: legacy.id });
    await ipc.settings.set("backup.syncSchedules", [bound, legacy, incomplete]);
    await saveSyncTaskRuns([history]);

    const data = await loadSyncScheduleData();
    expect(data.schedules).toEqual([bound, legacy, { ...legacy, id: incomplete.id }]);
    expect(data.runs).toEqual([history]);
    expect(data.schedules.map((saved) => scheduledConnectionProblem(saved))).toEqual([
      null,
      SYNC_CONNECTION_CHANGED,
      SYNC_CONNECTION_CHANGED,
    ]);
  });

  it("requires exact stamps for both connections and respects a saved review pause", () => {
    const bound = schedule();
    expect(scheduledConnectionProblem(bound, { ...approvedConnections })).toBeNull();
    expect(scheduledConnectionProblem(bound, null)).toBe(SYNC_CONNECTION_CHANGED);
    for (const key of ["source", "target"] as const) {
      expect(scheduledConnectionProblem(bound, { ...approvedConnections, [key]: "changed" })).toBe(
        SYNC_CONNECTION_CHANGED,
      );
    }
    expect(
      scheduledConnectionProblem(schedule({ connectionReviewRequired: true }), approvedConnections),
    ).toBe(SYNC_CONNECTION_CHANGED);
  });

  it("refuses to enable either an unbound or review-required schedule and permits pausing", async () => {
    const unbound = schedule({ id: "unbound", approvedConnections: undefined });
    const needsReview = schedule({ id: "needs-review", connectionReviewRequired: true });
    const bound = schedule({ enabled: false });
    await saveSyncSchedules([unbound, needsReview, bound]);
    const { setEnabled } = useSyncScheduleStore.getState();

    for (const saved of [unbound, needsReview]) {
      await expect(setEnabled(saved.id, true)).rejects.toThrow(SYNC_CONNECTION_CHANGED);
      await expect(setEnabled(saved.id, false)).resolves.toBeUndefined();
    }
    await setEnabled(bound.id, true);
    expect((await loadSyncScheduleData()).schedules).toEqual([
      { ...unbound, enabled: false },
      { ...needsReview, enabled: false },
      { ...bound, enabled: true, nextRunAt: expect.any(String) },
    ]);
  });

  it("persists a route-review pause and preserves inventory and run history through review", async () => {
    const approved = schedule();
    const older = run({ id: "older", status: "success", details: "" });
    await saveSyncSchedules([approved]);
    await saveSyncTaskRuns([older]);
    const { completeRun, add, setEnabled } = useSyncScheduleStore.getState();

    const blocked = run();
    await completeRun(blocked, { connectionReviewRequired: true });
    const paused = {
      ...approved,
      connectionReviewRequired: true,
      enabled: false,
      nextRunAt: null,
      lastRunAt: blocked.finishedAt,
    };
    expect(await loadSyncScheduleData()).toMatchObject({
      schedules: [paused],
      runs: [blocked, older],
    });

    const skipped = run({ id: "skipped", status: "skipped", finishedAt: "2026-12-04T04:00:02Z" });
    await completeRun(skipped);
    const lastRunAt = new Date(skipped.finishedAt).toISOString();
    expect((await loadSyncScheduleData()).schedules).toEqual([{ ...paused, lastRunAt }]);
    const { connectionReviewRequired: _reviewRequired, ...reviewable } = paused;
    const reviewed = {
      ...reviewable,
      lastRunAt,
      approvedConnections: { source: "reviewed-source", target: "reviewed-target" },
    };
    await add(reviewed);
    await setEnabled(reviewed.id, true);
    expect(await loadSyncScheduleData()).toMatchObject({
      schedules: [{ ...reviewed, enabled: true, nextRunAt: expect.any(String) }],
      runs: [skipped, blocked, older],
    });
  });

  it("leaves another window's changes or deletion in place if review was already open", async () => {
    const original = schedule({ enabled: false });
    const reviewed = {
      ...original,
      approvedConnections: { source: "new-source", target: "target" },
    };
    const updatedElsewhere = { ...original, name: "Renamed in another window" };
    await saveSyncSchedules([updatedElsewhere]);
    const { add } = useSyncScheduleStore.getState();

    await expect(add(reviewed, original)).rejects.toThrow(/changed while you were reviewing/);
    expect((await loadSyncScheduleData()).schedules).toEqual([updatedElsewhere]);

    await saveSyncSchedules([]);
    await expect(add(reviewed, original)).rejects.toThrow(/changed while you were reviewing/);
    expect((await loadSyncScheduleData()).schedules).toEqual([]);
  });

  it("records an older run without applying its result to a newly approved endpoint", async () => {
    const approved = schedule();
    const reviewed = schedule({
      approvedConnections: { source: "source-route", target: "new-target-route" },
      enabled: false,
      nextRunAt: null,
      createdTargets: [],
    });
    await saveSyncSchedules([reviewed]);
    const result = run({
      status: "success",
      details: "Completed at the previously approved target",
    });

    await useSyncScheduleStore
      .getState()
      .completeRun(
        result,
        { approvedTargetTables: [{ database: "sales", tables: ["public.old_route_only"] }] },
        approved,
      );

    expect(await loadSyncScheduleData()).toMatchObject({ schedules: [reviewed], runs: [result] });
  });
});

describe("scheduled Sync run claims", () => {
  const owner: ScheduledSyncOwner = { label: "main", instance: "window-a", rendererId: "page-a" };
  const peer: ScheduledSyncOwner = { label: "other", instance: "window-b", rendererId: "page-b" };

  function request(saved: SyncSchedule, manual = false): ScheduledSyncRequest {
    const { id, startedAt } = run();
    return { runId: id, startedAt, schedule: saved, manual };
  }

  function claimOf(run: ScheduledSyncRequest, owner: ScheduledSyncOwner) {
    return {
      runId: run.runId,
      startedAt: run.startedAt,
      ownerLabel: owner.label,
      ownerInstance: owner.instance,
      ownerRenderer: owner.rendererId,
      ...(run.manual ? { manual: true as const } : {}),
    };
  }

  it("requires the same approved inventory and a still-due occurrence before claiming", async () => {
    const saved = schedule({ nextRunAt: "2000-01-01T10:00:00Z" });
    const { claimRun } = useSyncScheduleStore.getState();
    const future = { ...saved, nextRunAt: "2999-01-01T10:00:00Z" };
    await saveSyncSchedules([future]);
    await expect(claimRun(request(future), owner)).resolves.toBe(false);
    await saveSyncSchedules([saved]);
    await expect(claimRun(request(future), owner)).resolves.toBe(false);
    const stale = { ...saved, approvedTargetTables: [{ database: "sales", tables: [] }] };
    await expect(claimRun(request(stale, true), owner)).resolves.toBe(false);
    await expect(claimRun(request(saved), owner)).resolves.toBe(true);
    const [running] = (await loadSyncScheduleData()).schedules;
    expect(running?.runClaim).toEqual(claimOf(request(saved), owner));
    expect(isSyncScheduleDue(running!)).toBe(false);
  });

  it.each(["the same schedule", "a different schedule"] as const)(
    "rejects a concurrent claim of %s committed by another window before the compare-and-set",
    async (target) => {
      const saved = schedule();
      const other = schedule({ id: "other-schedule" });
      const requested = request(saved, true);
      const competing = {
        ...request(target === "a different schedule" ? other : saved, true),
        runId: "other-run",
      };
      const competingClaim = claimOf(competing, peer);
      const schedules = [saved, other];
      await saveSyncSchedules(schedules);
      const compareAndSet = ipc.settings.compareAndSet;
      const swap = vi
        .spyOn(ipc.settings, "compareAndSet")
        .mockImplementationOnce(async (...args) => {
          await saveSyncSchedules(
            schedules.map((item) =>
              item === competing.schedule ? { ...item, runClaim: competingClaim } : item,
            ),
          );
          return compareAndSet(...args);
        });

      await expect(useSyncScheduleStore.getState().claimRun(requested, owner)).resolves.toBe(false);

      expect(swap).toHaveBeenCalledTimes(1);
      const { schedules: persisted } = await loadSyncScheduleData();
      expect(persisted.flatMap((item) => (item.runClaim ? [item.runClaim] : []))).toEqual([
        competingClaim,
      ]);
    },
  );

  it("keeps the committed claim visible if an older schedule refresh arrives late", async () => {
    const saved = schedule();
    const pending = request(saved, true);
    await saveSyncSchedules([saved]);
    const stale = await ipc.settings.get();
    let beginRead!: () => void;
    const readStarted = new Promise<void>((resolve) => (beginRead = resolve));
    let finishRead!: (settings: typeof stale) => void;
    vi.spyOn(ipc.settings, "get").mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishRead = resolve;
          beginRead();
        }),
    );
    const { claimRun, refreshSchedules } = useSyncScheduleStore.getState();
    const reading = refreshSchedules();
    try {
      await readStarted;
      await expect(claimRun(pending, owner)).resolves.toBe(true);
    } finally {
      finishRead(stale);
      await reading;
    }
    expect(useSyncScheduleStore.getState().schedules[0]?.runClaim).toEqual(claimOf(pending, owner));
  });

  it("protects a live claim and settles its result once for the claiming renderer", async () => {
    const saved = schedule();
    const result = run({ status: "success", details: "Sync completed." });
    const {
      claimRun,
      completeRun,
      add,
      delete: remove,
      setEnabled,
    } = useSyncScheduleStore.getState();
    await saveSyncSchedules([saved]);
    await expect(claimRun(request(saved, true), owner)).resolves.toBe(true);
    await expect(add({ ...saved, name: "Different plan" })).rejects.toThrow(/wait.*finish/i);
    await expect(remove(saved)).rejects.toThrow(/wait.*finish/i);
    await expect(setEnabled(saved.id, false)).rejects.toThrow(/wait.*finish/i);
    await expect(setEnabled(saved.id, true)).rejects.toThrow(/wait.*finish/i);
    await expect(
      completeRun(result, undefined, saved, { ...owner, rendererId: peer.rendererId }),
    ).resolves.toBe(false);
    await expect(completeRun(result)).resolves.toBe(false);
    expect((await loadSyncScheduleData()).runs).toEqual([]);

    await expect(completeRun(result, undefined, saved, owner)).resolves.toBe(true);
    const completed = await loadSyncScheduleData();
    expect(completed.schedules[0]).toMatchObject({ lastRunAt: result.finishedAt, enabled: true });
    expect(completed.schedules[0]?.runClaim).toBeUndefined();
    expect(completed.runs).toEqual([result]);
    await expect(completeRun(result, undefined, saved, owner)).resolves.toBe(false);
    await expect(
      completeRun({ ...result, status: "failed" }, { pauseSchedule: true }, saved, owner),
    ).resolves.toBe(false);
    expect(await loadSyncScheduleData()).toEqual(completed);
  });

  it.each([
    { frequency: "once", status: "cancelled", finishedAt: "2026-12-04T03:59:59.000Z" },
    { frequency: "daily", status: "failed", finishedAt: "2026-12-04T04:00:01.000Z" },
  ] as const)(
    "keeps the automatic $frequency occurrence when an early Run Now is $status",
    async ({ frequency, status, finishedAt }) => {
      const saved = schedule({ frequency, date: "2026-12-04" });
      const manual = { ...request(saved, true), startedAt: "2026-12-04T03:59:30.000Z" };
      const result = run({ status, startedAt: manual.startedAt, finishedAt });
      const { claimRun, completeRun } = useSyncScheduleStore.getState();
      await saveSyncSchedules([saved]);
      await expect(claimRun(manual, owner)).resolves.toBe(true);

      await completeRun(result, undefined, saved, owner);

      const completed = await loadSyncScheduleData();
      expect(completed.schedules[0]).toMatchObject({
        enabled: true,
        nextRunAt: saved.nextRunAt,
        lastRunAt: finishedAt,
      });
      expect(completed.schedules[0]?.runClaim).toBeUndefined();
      expect(completed.runs).toEqual([result]);
      expect(isSyncScheduleDue(completed.schedules[0]!, Date.parse(finishedAt))).toBe(
        status === "failed",
      );
    },
  );

  it("pauses an early Run Now if partial progress requires review", async () => {
    const saved = schedule();
    const manual = { ...request(saved, true), startedAt: "2026-12-04T03:59:30.000Z" };
    const result = run({ startedAt: manual.startedAt });
    const { claimRun, completeRun } = useSyncScheduleStore.getState();
    await saveSyncSchedules([saved]);
    await expect(claimRun(manual, owner)).resolves.toBe(true);

    await completeRun(result, { pauseSchedule: true }, saved, owner);

    const completed = await loadSyncScheduleData();
    expect(completed.schedules[0]).toMatchObject({ enabled: false, nextRunAt: null });
    expect(completed.runs).toEqual([result]);
  });

  it("keeps another live owner's claim and pauses the run from a reloaded renderer", async () => {
    const original = schedule();
    const other = schedule({ id: "other-schedule" });
    const claim = claimOf(request(original), owner);
    const otherClaim = claimOf({ ...request(other), runId: "peer-run" }, peer);
    await saveSyncSchedules([
      { ...original, runClaim: claim },
      { ...other, runClaim: otherClaim },
    ]);
    const { recoverInterruptedRuns, completeRun, setEnabled, add } =
      useSyncScheduleStore.getState();
    const readInstances = async () => ({
      [owner.label]: owner.instance,
      [peer.label]: peer.instance,
    });
    await recoverInterruptedRuns(readInstances, owner);
    expect((await loadSyncScheduleData()).runs).toEqual([]);

    await recoverInterruptedRuns(readInstances, { ...owner, rendererId: "reloaded-page" });
    const paused = await loadSyncScheduleData();
    const recovered = paused.schedules[0]!;
    expect(recovered).toMatchObject({
      enabled: false,
      nextRunAt: null,
      reviewAfterInterruption: true,
    });
    expect(recovered.runClaim).toBeUndefined();
    expect(paused.schedules[1]?.runClaim).toEqual(otherClaim);
    expect(paused.runs).toEqual([
      expect.objectContaining({ id: claim.runId, startedAt: claim.startedAt, status: "failed" }),
    ]);
    await completeRun(run({ status: "success" }), undefined, original, owner);
    await expect(setEnabled(original.id, true)).rejects.toThrow(SYNC_INTERRUPTION_REVIEW_REQUIRED);
    await expect(add({ ...recovered, enabled: true })).rejects.toThrow(
      SYNC_INTERRUPTION_REVIEW_REQUIRED,
    );

    await add({ ...recovered, enabled: true }, recovered);
    const reviewed = (await loadSyncScheduleData()).schedules[0]!;
    expect(reviewed.reviewAfterInterruption).toBeUndefined();
    expect(reviewed.enabled).toBe(false);
    await expect(setEnabled(original.id, true)).resolves.toBeUndefined();
    expect((await loadSyncScheduleData()).runs).toEqual(paused.runs);
  });

  it("refreshes owner liveness on a compare-and-set retry before clearing any new claim", async () => {
    const old = schedule();
    const newSchedule = schedule({ id: "new-schedule" });
    const oldClaim = claimOf(request(old), owner);
    const newClaim = claimOf({ ...request(newSchedule), runId: "new-run" }, peer);
    const original = { ...old, runClaim: oldClaim };
    const current = { ...newSchedule, runClaim: newClaim };
    await saveSyncSchedules([original, newSchedule]);
    const readInstances = vi
      .fn<() => Promise<Record<string, string>>>()
      .mockImplementationOnce(async () => {
        await saveSyncSchedules([original, current]);
        return {};
      })
      .mockResolvedValueOnce({ [owner.label]: "replacement-window", [peer.label]: peer.instance });

    await useSyncScheduleStore.getState().recoverInterruptedRuns(readInstances, peer);

    expect(readInstances).toHaveBeenCalledTimes(2);
    const data = await loadSyncScheduleData();
    expect(data.schedules[0]).toMatchObject({ reviewAfterInterruption: true, enabled: false });
    expect(data.schedules[1]?.runClaim).toEqual(newClaim);
    expect(data.runs.map((result) => result.id)).toEqual([oldClaim.runId]);
  });

  it("pauses a saved claim that cannot be read instead of replaying it", async () => {
    const saved = schedule();
    await ipc.settings.set("backup.syncSchedules", [{ ...saved, runClaim: { runId: "partial" } }]);
    const [interrupted] = (await loadSyncScheduleData()).schedules;
    expect(interrupted).toMatchObject({
      enabled: false,
      nextRunAt: null,
      reviewAfterInterruption: true,
    });
    expect(interrupted?.runClaim).toBeUndefined();
    await expect(
      useSyncScheduleStore.getState().claimRun(request(saved, true), owner),
    ).resolves.toBe(false);
  });
});
