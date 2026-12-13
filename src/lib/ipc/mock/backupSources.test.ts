import { expect, it, vi } from "vitest";
import { ipc, type BackupEvent, type BackupJobRequest } from "..";
import { mockInvoke } from ".";

function restore(path: string): BackupJobRequest {
  return {
    jobId: crypto.randomUUID(),
    kind: "restore",
    profileId: "p-local-pg",
    database: "tabler_dev",
    binaryPath: "/bin/pg_restore",
    path,
    flags: [],
    gzip: false,
  };
}

function overwrite(path: string) {
  return ipc.backup.run({ ...restore(path), kind: "backup", binaryPath: "/bin/pg_dump" }, vi.fn());
}

it("refuses a changed dump before Restore and uses the pinned files after preparation", async () => {
  const path = `/tmp/${crypto.randomUUID()}.dump`;
  const secondPath = `/tmp/${crypto.randomUUID()}.dump`;
  const old = await ipc.backup.inspectFile(path);
  await overwrite(path);
  const latest = await ipc.backup.inspectFile(path);
  const second = await ipc.backup.inspectFile(secondPath);
  expect(latest).not.toEqual(old);
  const preparationId = crypto.randomUUID();
  const onEvent = vi.fn();

  await expect(
    ipc.backup.prepareRestoreSources(preparationId, [old, second]),
  ).rejects.toMatchObject({
    code: "RESTORE_SOURCE_CHANGED",
  });
  await expect(
    ipc.backup.runPreparedRestore(restore(secondPath), onEvent, undefined, preparationId),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  expect(onEvent).not.toHaveBeenCalled();

  await ipc.backup.prepareRestoreSources(preparationId, [latest, second]);
  try {
    await overwrite(path);
    expect(await ipc.backup.inspectFile(path)).not.toEqual(latest);
    await expect(
      ipc.backup.runPreparedRestore(restore(path), onEvent, undefined, preparationId),
    ).resolves.toMatchObject({ path, bytes: latest.size });
    expect(onEvent).toHaveBeenCalledWith({
      event: "started",
      data: { command: expect.any(String), path },
    });
    await expect(
      ipc.backup.runPreparedRestore(restore(secondPath), onEvent, undefined, preparationId),
    ).resolves.toMatchObject({ path: secondPath, bytes: second.size });
  } finally {
    await ipc.backup.releaseRestoreSources(preparationId);
  }
});

it("retires a prepared source without interrupting the Restore already using it", async () => {
  const path = `/tmp/${crypto.randomUUID()}.dump`;
  const preparationId = crypto.randomUUID();
  const source = await ipc.backup.inspectFile(path);
  await ipc.backup.prepareRestoreSources(preparationId, [source]);
  let onStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    onStarted = resolve;
  });
  const onEvent = (event: BackupEvent) => {
    if (event.event === "started") onStarted();
  };
  const running = ipc.backup.runPreparedRestore(restore(path), onEvent, undefined, preparationId);

  await started;
  await ipc.backup.releaseRestoreSources(preparationId);
  await expect(
    ipc.backup.runPreparedRestore(restore(path), vi.fn(), undefined, preparationId),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  await expect(running).resolves.toMatchObject({ path });
});

it("honors a cancellation that reaches the mock before the preparation starts", async () => {
  const preparationId = crypto.randomUUID();
  const source = await ipc.backup.inspectFile(`/tmp/${crypto.randomUUID()}.dump`);
  await mockInvoke("backup_release_restore_sources", { preparationId, beforeStart: true });

  await expect(ipc.backup.prepareRestoreSources(preparationId, [source])).rejects.toMatchObject({
    code: "CANCELLED",
  });
});

it("honors early cancellation for a picker inspection in the mock", async () => {
  const inspectionId = crypto.randomUUID();
  const path = `/tmp/${crypto.randomUUID()}.dump`;
  await mockInvoke("backup_release_restore_sources", {
    preparationId: inspectionId,
    beforeStart: true,
  });

  await expect(
    mockInvoke("backup_inspect_restore_source", { path, inspectionId }),
  ).rejects.toMatchObject({ code: "CANCELLED" });
  expect(await ipc.backup.inspectSyncDump(path)).not.toHaveProperty("revision");
  expect(await ipc.backup.inspectFile(path)).toHaveProperty("revision");
});

it("rejects a duplicate exact path without publishing any prepared Restore source", async () => {
  const preparationId = crypto.randomUUID();
  const source = await ipc.backup.inspectFile(`/tmp/${crypto.randomUUID()}.dump`);

  await expect(
    ipc.backup.prepareRestoreSources(preparationId, [source, source]),
  ).rejects.toMatchObject({
    code: "INVALID_INPUT",
    message: "Choose each dump only once in the same Restore.",
  });
  await expect(
    ipc.backup.runPreparedRestore(restore(source.path), vi.fn(), undefined, preparationId),
  ).rejects.toMatchObject({ code: "INVALID_INPUT" });
});
