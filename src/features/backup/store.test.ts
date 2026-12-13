import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  resetCommitStore,
  RESTORE_BUSY_REASON,
  workspaceBusyReason,
} from "@/features/commit/store";
import * as quickLook from "@/features/datagrid/quicklook/QuickLookWindowHost";
import * as notifications from "@/features/notify/notify";
import { ipc, type ConnectionInfo, type ConnectionProfile, type Driver } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { registerWindowWork } from "@/stores/tabs";
import * as backupGuard from "./guard";
import {
  beginBackupPreparation,
  closeBackup,
  openBackup,
  refreshRestoredDatabase,
  resetBackupStore,
  startJob,
  useBackupStore,
} from "./store";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

const guard = vi.hoisted(() => ({
  guardExecution: vi.fn(async () => true),
  READ_ONLY_MESSAGE: "This connection is read-only",
}));
vi.mock("@/features/safety/guard", () => guard);

function open(connectionId: string, profileId: string, driver: Driver, database: string) {
  const info: ConnectionInfo = {
    connectionId,
    profileId,
    name: profileId,
    color: null,
    driver,
    serverVersion: "1",
    currentDatabase: database,
    currentUser: null,
    tunnel: null,
    readOnly: false,
  };
  useConnectionsStore.getState().add(info);
}

/** Order of the backend cache resets and the renderer's table-list invalidations. */
function track(qc: QueryClient) {
  const calls: string[] = [];
  vi.spyOn(ipc.schema, "invalidate").mockImplementation(async (id) => {
    calls.push(`backend ${id}`);
  });
  const original = qc.invalidateQueries.bind(qc);
  vi.spyOn(qc, "invalidateQueries").mockImplementation((filters, options) => {
    const key = filters?.queryKey;
    if (key?.[0] === "tables") calls.push(`tables ${String(key[1])}`);
    return original(filters, options);
  });
  return calls;
}

beforeEach(() => {
  resetBackupStore();
  resetCommitStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("refreshRestoredDatabase", () => {
  it("reloads matching PostgreSQL connections on the restored database, including aliases", async () => {
    open("c-a", "p1", "postgres", "analytics");
    open("c-b", "p1", "postgres", "tabler_dev");
    open("c-c", "p1", "postgres", "analytics");
    open("c-alias", "p2", "postgres", "analytics");
    const qc = new QueryClient();
    const calls = track(qc);
    await refreshRestoredDatabase(qc, { connectionIds: ["c-a", "c-b", "c-alias"] }, "analytics");
    // The backend's cache goes first, so the refetch does not read the old schema.
    expect(calls).toEqual(["backend c-a", "backend c-alias", "tables c-a", "tables c-alias"]);
  });

  it("reloads every matching MySQL connection even when its current database differs", async () => {
    open("c-a", "p1", "mysql", "shop");
    open("c-b", "p1", "mysql", "sys");
    open("c-c", "p2", "mysql", "shop");
    const qc = new QueryClient();
    const calls = track(qc);
    await refreshRestoredDatabase(qc, { connectionIds: ["c-a", "c-b"] }, "shop");
    expect(calls).toEqual(["backend c-a", "backend c-b", "tables c-a", "tables c-b"]);
  });
});

it("refreshes every matching database after an endpoint-wide Restore", async () => {
  open("initial", "p1", "postgres", "analytics");
  open("other-db", "alias", "postgres", "warehouse");
  open("other-server", "p2", "postgres", "warehouse");
  const qc = new QueryClient();
  const calls = track(qc);
  await refreshRestoredDatabase(
    qc,
    { connectionIds: ["initial", "other-db"], wholeProfile: true },
    "analytics",
  );
  expect(calls).toEqual([
    "backend initial",
    "backend other-db",
    "tables initial",
    "tables other-db",
  ]);
});

describe("startJob", () => {
  const sourceChanged =
    "The saved source connection changed. Reopen Backup and review the source before trying again.";

  async function restoreJob() {
    const profile = await ipc.profiles.get("p-local-pg");
    return {
      mode: "restore" as const,
      profile,
      database: "analytics",
      binaryPath: "/opt/homebrew/opt/postgresql@17/bin/pg_restore",
      flags: [],
      gzip: false,
      source: await ipc.backup.inspectFile("/x/app.dump"),
      queryClient: new QueryClient(),
      workspace: {
        checkPendingEdits: vi.fn().mockResolvedValue([]),
        refreshRestoredDatabase: vi.fn(),
      },
    };
  }

  const saveProfile = (profile: ConnectionProfile) =>
    ipc.profiles.save({
      profile,
      clearPassword: false,
      password: null,
      sshPassword: null,
      sshPassphrase: null,
    });

  async function backupJob() {
    const job = await restoreJob();
    const profile = await saveProfile({
      ...job.profile,
      id: crypto.randomUUID(),
      name: "Backup approval fixture",
      host: "approved-backup.example.test",
      updatedAt: "",
    });
    return {
      ...job,
      mode: "backup" as const,
      profile,
      database: "tabler_dev",
      binaryPath: "/opt/homebrew/opt/postgresql@17/bin/pg_dump",
      path: "/tmp/backup-approval-fixture.sql",
    };
  }

  it("rejects a Backup source revision that changed before preparation", async () => {
    const job = await backupJob();
    const guardJob = vi.spyOn(backupGuard, "guardJob");
    const stamp = vi.spyOn(ipc.backup, "syncProfileStamp");
    const run = vi.spyOn(ipc.backup, "run");
    toast.error.mockClear();

    try {
      await saveProfile({ ...job.profile, host: "different-backup.example.test" });

      await expect(startJob(job)).resolves.toBeNull();
      expect(stamp).toHaveBeenCalledExactlyOnceWith(job.profile.id, job.profile.updatedAt);
      expect(guardJob).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not start Backup", {
        description: sourceChanged,
      });
    } finally {
      await ipc.profiles.delete(job.profile.id);
    }
  });

  it("rejects a Backup source route that changed during Safe Mode approval", async () => {
    const job = await backupJob();
    const { profile } = job;
    const approvedStamp = await ipc.backup.syncProfileStamp(profile.id, profile.updatedAt);
    const stamp = vi.spyOn(ipc.backup, "syncProfileStamp");
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const guardJob = vi.spyOn(backupGuard, "guardJob").mockReturnValueOnce(approval);
    const run = vi.spyOn(ipc.backup, "run");
    const notify = vi.spyOn(notifications, "notifyInBackground").mockResolvedValue(false);
    openBackup({ mode: "backup", profileId: profile.id, database: job.database });
    const start = startJob(job);

    try {
      await vi.waitFor(() => expect(guardJob).toHaveBeenCalledOnce());
      expect(run).not.toHaveBeenCalled();
      await saveProfile({ ...profile, host: "different-backup.example.test" });
      answer(true);

      await expect(start).resolves.toBeNull();
      expect(stamp).toHaveBeenCalledExactlyOnceWith(profile.id, profile.updatedAt);
      expect(run).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ profileId: profile.id, kind: "backup" }),
        expect.any(Function),
        undefined,
        approvedStamp,
      );
      expect(useBackupStore.getState().run).toMatchObject({
        status: "failed",
        error: sourceChanged,
        path: null,
      });
      expect(notify).toHaveBeenCalledExactlyOnceWith({
        title: `Backup of ${job.database} failed`,
        body: sourceChanged,
      });
    } finally {
      answer(false);
      await start;
      await ipc.profiles.delete(profile.id);
    }
  });

  it("keeps other backup input errors and their hints intact", async () => {
    const job = await backupJob();
    const message = "Choose an installed backup tool.";
    const hint = "Choose a different client version.";
    vi.spyOn(ipc.backup, "run").mockRejectedValueOnce({ code: "INVALID_INPUT", message, hint });
    openBackup({ mode: "backup", profileId: job.profile.id, database: job.database });

    try {
      await expect(startJob(job)).resolves.toBeNull();
      expect(useBackupStore.getState().run).toMatchObject({
        status: "failed",
        error: message,
        errorHint: hint,
      });
    } finally {
      await ipc.profiles.delete(job.profile.id);
    }
  });

  it.each(["success", "error"] as const)(
    "ignores a stale Backup source check %s after reopening Backup",
    async (outcome) => {
      const job = await backupJob();
      let resolveStamp!: (stamp: string) => void;
      let rejectStamp!: (error: Error) => void;
      const check = new Promise<string>((resolve, reject) => {
        resolveStamp = resolve;
        rejectStamp = reject;
      });
      const stamp = vi.spyOn(ipc.backup, "syncProfileStamp").mockReturnValueOnce(check);
      const guardJob = vi.spyOn(backupGuard, "guardJob");
      const run = vi.spyOn(ipc.backup, "run");
      toast.error.mockClear();
      const request = { mode: job.mode, profileId: job.profile.id, database: job.database };
      openBackup(request);
      const start = startJob(job);

      try {
        await vi.waitFor(() => expect(stamp).toHaveBeenCalledOnce());
        closeBackup();
        openBackup(request);
        const current = beginBackupPreparation(useBackupStore.getState().session);
        expect(current).not.toBeNull();
        if (outcome === "success") resolveStamp("old-source-stamp");
        else rejectStamp(new Error("Old source check failed"));

        await expect(start).resolves.toBeNull();
        expect(useBackupStore.getState().preparation).toBe(current);
        expect(guardJob).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        expect(toast.error).not.toHaveBeenCalled();
      } finally {
        resolveStamp("old-source-stamp");
        await start;
        closeBackup();
        await ipc.profiles.delete(job.profile.id);
      }
    },
  );

  it("reports a target's active reservation before checking staging or Safe Mode", async () => {
    const job = await restoreJob();
    const conflict = await ipc.backup.reserveRestore(job.profile.id, job.database, false);
    const guardJob = vi.spyOn(backupGuard, "guardJob");
    const run = vi.spyOn(ipc.backup, "runPreparedRestore");
    toast.error.mockClear();
    try {
      await expect(startJob(job)).resolves.toBeNull();
      expect(job.workspace.checkPendingEdits).not.toHaveBeenCalled();
      expect(guardJob).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not start Restore", {
        description: expect.stringContaining("Another Restore or Sync is using"),
      });
    } finally {
      await ipc.backup.releaseRestore(conflict);
    }
  });

  it("releases an abandoned source preparation without advancing a reopened Restore", async () => {
    const job = await restoreJob();
    let respond!: () => void;
    const held = new Promise<void>((resolve) => (respond = resolve));
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources").mockReturnValueOnce(held);
    const release = vi.spyOn(ipc.backup, "releaseRestoreSources");
    const reserve = vi.spyOn(ipc.backup, "reserveRestore");
    const guardJob = vi.spyOn(backupGuard, "guardJob");
    const request = { mode: job.mode, profileId: job.profile.id, database: job.database };
    openBackup(request);
    const first = startJob(job);

    try {
      expect(prepare).toHaveBeenCalledOnce();
      const [preparationId, , signal] = prepare.mock.calls[0]!;
      closeBackup();
      openBackup(request);
      const current = beginBackupPreparation(useBackupStore.getState().session);
      expect(signal?.aborted).toBe(true);
      expect(current).not.toBeNull();

      respond();
      await expect(first).resolves.toBeNull();
      expect(release).toHaveBeenCalledExactlyOnceWith(preparationId);
      expect(useBackupStore.getState().preparation).toBe(current);
      expect(reserve).not.toHaveBeenCalled();
      expect(guardJob).not.toHaveBeenCalled();
    } finally {
      respond();
      await first;
      closeBackup();
    }
  });

  it("holds its archive target while Safe Mode waits and releases when approval is declined", async () => {
    const job = await restoreJob();
    let decline!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (decline = resolve));
    const guardJob = vi.spyOn(backupGuard, "guardJob").mockReturnValueOnce(approval);
    const run = vi.spyOn(ipc.backup, "runPreparedRestore");
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources");
    const release = vi.spyOn(ipc.backup, "releaseRestoreSources");
    const start = startJob(job);
    try {
      await vi.waitFor(() => expect(guardJob).toHaveBeenCalledOnce());
      expect(prepare).toHaveBeenCalledExactlyOnceWith(
        expect.any(String),
        [job.source],
        expect.any(AbortSignal),
      );
      expect(prepare.mock.invocationCallOrder[0]!).toBeLessThan(
        guardJob.mock.invocationCallOrder[0]!,
      );
      expect(release).not.toHaveBeenCalled();
      await expect(ipc.backup.reserveRestore(job.profile.id, job.database, false)).rejects.toThrow(
        "Another Restore or Sync is using",
      );
      const unrelated = await ipc.backup.reserveRestore(job.profile.id, "other_database", false);
      await ipc.backup.releaseRestore(unrelated);
      expect(run).not.toHaveBeenCalled();
    } finally {
      decline(false);
      await expect(start).resolves.toBeNull();
    }
    expect(release).toHaveBeenCalledExactlyOnceWith(prepare.mock.calls[0]?.[0]);
    const next = await ipc.backup.reserveRestore(job.profile.id, job.database, false);
    await ipc.backup.releaseRestore(next);
  });

  it.each(["finished", "canceled"] as const)(
    "holds only the target's local edits after Safe Mode until Restore is %s",
    async (outcome) => {
      const job = await restoreJob();
      const connectionIds = ["restore-local", "restore-remote", "unrelated"];
      open("restore-local", job.profile.id, job.profile.driver, job.database);
      open("unrelated", job.profile.id, job.profile.driver, "different_database");
      vi.spyOn(ipc.backup, "restoreConnections").mockResolvedValue(connectionIds);
      vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
      let approve!: (allowed: boolean) => void;
      const approval = new Promise<boolean>((resolve) => (approve = resolve));
      const guardJob = vi.spyOn(backupGuard, "guardJob").mockReturnValueOnce(approval);
      let finish!: () => void;
      const working = new Promise<void>((resolve) => (finish = resolve));
      const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockImplementation(async (request) => {
        await working;
        if (outcome === "canceled") throw { code: "CANCELLED", message: "Canceled" };
        return { path: request.path, bytes: 10, errors: 0, durationMs: 1 };
      });
      const release = vi.spyOn(ipc.backup, "releaseRestore");
      const target = { id: job.profile.id, driver: job.profile.driver, connectionIds };
      const pending = startJob(job);

      try {
        await vi.waitFor(() => expect(guardJob).toHaveBeenCalledOnce());
        expect(job.workspace.checkPendingEdits).toHaveBeenCalledExactlyOnceWith(
          target,
          job.database,
          expect.any(AbortSignal),
        );
        expect(workspaceBusyReason("restore-local")).toBeNull();

        approve(true);
        await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
        const reservation = run.mock.calls[0]?.[2];
        expect(reservation).toEqual(expect.any(String));
        expect(job.workspace.checkPendingEdits).toHaveBeenLastCalledWith(
          target,
          job.database,
          expect.any(AbortSignal),
          reservation,
        );
        expect(workspaceBusyReason("restore-local")).toBe(RESTORE_BUSY_REASON);
        expect(workspaceBusyReason("restore-remote")).toBeNull();
        expect(workspaceBusyReason("unrelated")).toBeNull();
        expect(release).not.toHaveBeenCalled();

        finish();
        if (outcome === "canceled") await expect(pending).resolves.toBeNull();
        else await expect(pending).resolves.toMatchObject({ errors: 0 });
        expect(release).toHaveBeenCalledExactlyOnceWith(reservation);
        expect(workspaceBusyReason("restore-local")).toBeNull();
      } finally {
        approve(false);
        finish();
        await pending;
      }
    },
  );

  it("waits for the local Quick Look reply before starting the reserved restore", async () => {
    const job = await restoreJob();
    open("editable-target", job.profile.id, job.profile.driver, job.database);
    vi.spyOn(ipc.backup, "restoreConnections").mockResolvedValue(["editable-target"]);
    let reply!: (tables: string[]) => void;
    const ack = new Promise<string[]>((resolve) => (reply = resolve));
    const checkEditor = vi.spyOn(quickLook, "checkQuickLookRestoreEdits").mockReturnValue(ack);
    const run = vi.spyOn(ipc.backup, "runPreparedRestore");
    const release = vi.spyOn(ipc.backup, "releaseRestore");
    const start = startJob({ ...job, workspace: undefined });
    try {
      await vi.waitFor(() => expect(checkEditor).toHaveBeenCalledOnce());
      expect(workspaceBusyReason("editable-target")).toBe(RESTORE_BUSY_REASON);
      expect(run).not.toHaveBeenCalled();
      expect(release).not.toHaveBeenCalled();
      reply(["customers"]);
      await expect(start).resolves.toBeNull();
      expect(run).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("Could not start Restore", {
        description: expect.stringContaining("customers"),
      });
      expect(release).toHaveBeenCalledExactlyOnceWith(checkEditor.mock.calls[0]?.[0]);
      expect(workspaceBusyReason("editable-target")).toBeNull();
    } finally {
      reply([]);
      await start;
    }
  });

  it.each([
    ["plain SQL", "app.sql", []],
    ["archive with --create", "app.dump", ["--create"]],
  ] as const)(
    "stops %s when another database on the same server has a late draft",
    async (_mode, file, flags) => {
      const job = await restoreJob();
      open("initial", job.profile.id, "postgres", "analytics");
      open("alias", "same-endpoint", "postgres", "warehouse");
      const ids = ["initial", "alias"];
      vi.spyOn(ipc.backup, "restoreConnections").mockResolvedValue(ids);
      let dirty = false;
      const unregister = registerWindowWork(() =>
        dirty
          ? [
              {
                id: "warehouse-draft",
                title: "Warehouse order draft",
                count: 1,
                tableTarget: {
                  connectionId: "alias",
                  database: "warehouse",
                  table: { name: "orders", schema: "public" },
                },
              },
            ]
          : [],
      );
      vi.spyOn(backupGuard, "guardJob").mockImplementationOnce(async () => {
        dirty = true;
        return true;
      });
      const askPeers = vi.spyOn(ipc.windows, "requestRestoreWorkspacePeers");
      const run = vi.spyOn(ipc.backup, "runPreparedRestore");
      const release = vi.spyOn(ipc.backup, "releaseRestore");
      try {
        const source = await ipc.backup.inspectFile(`/x/${file}`);
        await expect(
          startJob({ ...job, source, flags: [...flags], workspace: undefined }),
        ).resolves.toBeNull();
        expect(askPeers).toHaveBeenCalledExactlyOnceWith({
          op: "pending-edits",
          profileId: job.profile.id,
          database: "analytics",
          connectionIds: ids,
          reservationId: expect.any(String),
          wholeProfile: true,
        });
        expect(run).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledWith("Could not start Restore", {
          description: expect.stringContaining("warehouse.public.orders"),
        });
        expect(release).toHaveBeenCalledOnce();
      } finally {
        unregister();
      }
    },
  );

  it.each([
    ["SQL", "sql", [], true],
    ["regular archive", "tar", ["--clean", '--role="archive role"'], false],
    ["archive create", "dump", ["--create"], true],
    ["quoted abbreviation", "dump", ['--verbose "--cre"'], true],
    ["grouped short option", "dump", ["-vC"], true],
  ] as const)(
    "chooses the appropriate reservation for %s",
    async (_case, extension, flags, whole) => {
      const job = await restoreJob();
      const reserve = vi.spyOn(ipc.backup, "reserveRestore");
      vi.spyOn(backupGuard, "guardJob").mockResolvedValueOnce(false);

      const source = await ipc.backup.inspectFile(`/x/app.${extension}`);
      await expect(startJob({ ...job, source, flags: [...flags] })).resolves.toBeNull();
      expect(reserve).toHaveBeenCalledExactlyOnceWith(
        job.profile.id,
        job.database,
        whole,
        job.profile.updatedAt,
      );
    },
  );

  it("reloads the restored database's schema after a successful restore only", async () => {
    const profile = await ipc.profiles.get("p-local-pg");
    const approvedStamp = await ipc.backup.syncProfileStamp(profile.id, profile.updatedAt);
    open("c-a", "target-alias", "postgres", "analytics");
    const resolve = vi.spyOn(ipc.backup, "restoreConnections").mockResolvedValue(["c-a"]);
    const checkPeers = vi.spyOn(ipc.windows, "requestRestoreWorkspacePeers");
    const qc = new QueryClient();
    const calls = track(qc);
    const run = vi
      .spyOn(ipc.backup, "run")
      .mockResolvedValue({ path: "/x/app.dump", bytes: 10, durationMs: 5, errors: 0 });
    const restore = vi
      .spyOn(ipc.backup, "runPreparedRestore")
      .mockResolvedValue({ path: "/x/app.dump", bytes: 10, durationMs: 5, errors: 0 });
    const reserve = vi.spyOn(ipc.backup, "reserveRestore");
    const job = {
      profile,
      database: "analytics",
      binaryPath: "/opt/homebrew/opt/postgresql@17/bin/pg_restore",
      flags: [],
      gzip: false,
      path: "/x/app.dump",
      queryClient: qc,
    };
    const workspace = {
      checkPendingEdits: vi.fn().mockRejectedValue(new Error("The workspace closed")),
      refreshRestoredDatabase: vi.fn(),
    };
    await startJob({ ...job, mode: "backup", workspace });
    expect(reserve).not.toHaveBeenCalled();
    expect(resolve).not.toHaveBeenCalled();
    expect(run.mock.calls[0]).toEqual([
      expect.objectContaining({ kind: "backup", profileId: profile.id }),
      expect.any(Function),
      undefined,
      approvedStamp,
    ]);
    expect(calls).toEqual([]);
    expect(workspace.checkPendingEdits).not.toHaveBeenCalled();
    expect(workspace.refreshRestoredDatabase).not.toHaveBeenCalled();
    await startJob({ ...job, mode: "restore", source: await ipc.backup.inspectFile(job.path) });
    expect(run).toHaveBeenCalledOnce();
    expect(restore).toHaveBeenCalledOnce();
    const reservation = restore.mock.calls[0]?.[2];
    expect(reservation).toEqual(expect.any(String));
    expect(checkPeers).toHaveBeenCalledExactlyOnceWith({
      op: "pending-edits",
      profileId: profile.id,
      database: "analytics",
      connectionIds: ["c-a"],
      reservationId: reservation,
    });
    expect(resolve).toHaveBeenLastCalledWith(profile.id, "analytics", reservation);
    expect(calls).toEqual(["backend c-a", "tables c-a"]);
  });
});
