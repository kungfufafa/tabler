import { beforeEach, expect, it, vi } from "vitest";
import { ipc, type BackupJobRequest } from "./index";
import { IpcError, invoke } from "./transport";

vi.mock("./transport", async (original) => ({
  ...(await original<typeof import("./transport")>()),
  invoke: vi.fn(),
}));

const request: BackupJobRequest = {
  jobId: "backup-job",
  kind: "backup",
  profileId: "p-shop-mysql",
  database: "sales",
  binaryPath: "/opt/homebrew/bin/mysqldump",
  flags: ["--single-transaction"],
  gzip: false,
  path: "/tmp/sales.sql",
};
const output = { path: request.path, bytes: 12, durationMs: 4, errors: 0 };
const restoreRequest: BackupJobRequest = { ...request, kind: "restore", binaryPath: "/bin/mysql" };
const source = {
  path: restoreRequest.path,
  name: "sales.sql",
  kind: "sql" as const,
  size: 12,
  gzip: false,
  revision: "reviewed-source",
};

beforeEach(() => {
  vi.mocked(invoke).mockReset();
});

it("stops a selected MySQL backup when the running backend supports only whole-database backup", async () => {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "backup_run") return output;
    throw new IpcError({ code: "INTERNAL", message: `Command ${command} not found` });
  });
  const onEvent = vi.fn();

  await expect(
    ipc.backup.run(request, onEvent, undefined, "approved-route", ["--picked table"]),
  ).rejects.toMatchObject({
    code: "UNSUPPORTED",
    message: "Restart Tabler with the latest build before backing up selected MySQL tables.",
  });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("backup_run_mysql_tables", {
    req: request,
    onEvent: { send: onEvent },
    approvedConnectionStamp: "approved-route",
    mysqlTableNames: ["--picked table"],
  });

  vi.mocked(invoke).mockClear();
  await expect(ipc.backup.run(request, onEvent)).resolves.toEqual(output);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("backup_run", {
    req: request,
    onEvent: { send: onEvent },
  });
});

it("inspects, prepares, runs and releases a Restore through the strict commands", async () => {
  vi.mocked(invoke)
    .mockResolvedValueOnce(source)
    .mockResolvedValueOnce(undefined)
    .mockResolvedValueOnce(output)
    .mockResolvedValueOnce(undefined);
  const onEvent = vi.fn();
  const preparationId = crypto.randomUUID();
  const controller = new AbortController();
  const reviewed = await ipc.backup.inspectFile(source.path);
  await ipc.backup.prepareRestoreSources(preparationId, [reviewed], controller.signal);
  controller.abort();
  await expect(
    ipc.backup.runPreparedRestore(restoreRequest, onEvent, "reservation", preparationId),
  ).resolves.toEqual(output);
  await ipc.backup.releaseRestoreSources(preparationId);

  expect(vi.mocked(invoke).mock.calls).toEqual([
    ["backup_inspect_restore_source", { path: source.path }],
    ["backup_prepare_restore_sources", { preparationId, sources: [source] }],
    [
      "backup_run_prepared_restore",
      {
        req: restoreRequest,
        onEvent: { send: onEvent },
        reservationId: "reservation",
        preparationId,
      },
    ],
    ["backup_release_restore_sources", { preparationId }],
  ]);
});

it("refuses to fall back to legacy Restore when the prepared command is missing", async () => {
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "backup_run") return output;
    throw new IpcError({ code: "INTERNAL", message: `Command ${command} not found` });
  });
  const preparationId = crypto.randomUUID();
  const onEvent = vi.fn();

  await expect(
    ipc.backup.runPreparedRestore(restoreRequest, onEvent, undefined, preparationId),
  ).rejects.toMatchObject({
    code: "UNSUPPORTED",
    message: "Restart Tabler with the latest build before restoring a dump.",
  });
  expect(invoke).toHaveBeenCalledExactlyOnceWith("backup_run_prepared_restore", {
    req: restoreRequest,
    onEvent: { send: onEvent },
    preparationId,
  });
});

it("releases a pending preparation on abort and cleans up any late success", async () => {
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => {
    finish = resolve;
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "backup_prepare_restore_sources") await pending;
  });
  const preparationId = crypto.randomUUID();
  const controller = new AbortController();
  const preparing = ipc.backup.prepareRestoreSources(preparationId, [source], controller.signal);

  controller.abort();
  await expect(preparing).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenNthCalledWith(2, "backup_release_restore_sources", {
    preparationId,
    beforeStart: true,
  });

  finish();
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  expect(invoke).toHaveBeenNthCalledWith(3, "backup_release_restore_sources", { preparationId });
});

it("does not send IPC for a preparation already aborted by the caller", async () => {
  await expect(
    ipc.backup.prepareRestoreSources(crypto.randomUUID(), [source], AbortSignal.abort()),
  ).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).not.toHaveBeenCalled();
});

it("cancels a picker inspection through the same owner lease and drops the late result", async () => {
  let finish!: (result: typeof source) => void;
  const pending = new Promise<typeof source>((resolve) => {
    finish = resolve;
  });
  vi.mocked(invoke).mockImplementation(async (command) => {
    if (command === "backup_inspect_restore_source") return pending;
  });
  const controller = new AbortController();
  const inspection = ipc.backup.inspectFile(source.path, controller.signal);
  const inspectionId = vi.mocked(invoke).mock.calls[0]?.[1]?.inspectionId;
  expect(inspectionId).toEqual(expect.any(String));
  expect(invoke).toHaveBeenNthCalledWith(1, "backup_inspect_restore_source", {
    path: source.path,
    inspectionId,
  });

  controller.abort();
  await expect(inspection).rejects.toMatchObject({ name: "AbortError" });
  expect(invoke).toHaveBeenNthCalledWith(2, "backup_release_restore_sources", {
    preparationId: inspectionId,
    beforeStart: true,
  });

  finish(source);
  await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
  expect(invoke).toHaveBeenNthCalledWith(3, "backup_release_restore_sources", {
    preparationId: inspectionId,
  });
});

it("inspects an internal Sync dump without requesting a Restore revision", async () => {
  const { path, name, size, kind, gzip } = source;
  const lightweight = { path, name, size, kind, gzip };
  vi.mocked(invoke).mockResolvedValueOnce(lightweight);

  await expect(ipc.backup.inspectSyncDump(path)).resolves.toEqual(lightweight);
  expect(invoke).toHaveBeenCalledExactlyOnceWith("backup_inspect_file", { path });
});
