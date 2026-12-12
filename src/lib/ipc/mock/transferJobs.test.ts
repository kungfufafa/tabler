import { describe, expect, it, vi } from "vitest";
import { ipc } from "..";
import { mockInvoke } from "./transport";

describe("transfer command cancellation before registration", () => {
  it.each([
    ["export_data", ipc.exports.cancel, "exportId", { path: "relative" }],
    ["export_tables", ipc.exports.cancel, "exportId", { tables: [] }],
    ["export_results", ipc.exports.cancel, "exportId", { results: [] }],
    ["import_csv", ipc.imports.cancel, "importId", { mapping: [] }],
    ["import_json", ipc.imports.cancel, "importId", { keys: [] }],
    ["import_sql_dump", ipc.imports.cancel, "importId", { path: "relative" }],
    ["backup_run", ipc.backup.cancel, "jobId", { profileId: "p-local-pg", path: "relative" }],
  ] as const)(
    "consumes the exact cancellation once at %s before it validates the request",
    async (command, cancel, field, request) => {
      const id = crypto.randomUUID();
      const send = vi.fn();
      const start = () =>
        mockInvoke(command, {
          req: { ...request, [field]: id },
          onProgress: { send },
          onEvent: { send },
        });
      await cancel(id, true);

      await expect(start()).rejects.toMatchObject({ code: "CANCELLED" });
      expect(send).not.toHaveBeenCalled();
      await expect(start()).rejects.toMatchObject({ code: "INVALID_INPUT" });
    },
  );

  it("preserves exact export/import keys and trims backup IDs", async () => {
    const id = "abcdefab-cdef-4abc-8def-abcdefabcdef";
    await ipc.exports.cancel(id, true);
    await expect(
      mockInvoke("export_data", {
        req: { exportId: id.toUpperCase(), path: "relative" },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      mockInvoke("import_csv", {
        req: { importId: id, mapping: [] },
      }),
    ).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(
      mockInvoke("export_data", {
        req: { exportId: id, path: "relative" },
      }),
    ).rejects.toMatchObject({ code: "CANCELLED" });

    await ipc.backup.cancel(` ${id} `, true);
    await expect(
      mockInvoke("backup_run", {
        req: { jobId: ` ${id}\n`, profileId: "p-local-pg", path: "relative" },
      }),
    ).rejects.toMatchObject({ code: "CANCELLED" });
  });

  it("keeps unknown legacy and unflagged IDs as no-ops", async () => {
    const id = crypto.randomUUID();
    await ipc.imports.cancel(id);
    await ipc.imports.cancel("legacy-job", true);
    for (const importId of [id, "legacy-job"])
      await expect(
        mockInvoke("import_csv", { req: { importId, mapping: [] } }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("continues to cancel a started backup with an unflagged legacy ID", async () => {
    let started!: () => void;
    const registered = new Promise<void>((resolve) => (started = resolve));
    const run = ipc.backup.run(
      {
        jobId: " legacy-backup ",
        kind: "backup",
        profileId: "p-local-pg",
        database: "tabler_dev",
        binaryPath: "/bin/pg_dump",
        path: "/tmp/legacy-backup.sql",
        flags: [],
        gzip: false,
      },
      (event) => {
        if (event.event === "started") started();
      },
    );
    const cancellation = expect(run).rejects.toMatchObject({ code: "CANCELLED" });
    await registered;
    await ipc.backup.cancel("legacy-backup");
    await cancellation;
  });

  it("bounds each transfer domain and expires a pending request after one minute", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = Date.now();
    const ids = Array.from({ length: 256 }, () => crypto.randomUUID());
    const first = ids[0]!;
    const extra = crypto.randomUUID();
    try {
      for (const id of ids) await ipc.exports.cancel(id, true);
      vi.setSystemTime(start + 59_999);
      await ipc.exports.cancel(first, true);
      await expect(ipc.exports.cancel(extra, true)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: "Too many pending transfer cancellations. Try again shortly.",
      });
      await ipc.imports.cancel(extra, true);
      await expect(
        mockInvoke("import_csv", { req: { importId: extra, mapping: [] } }),
      ).rejects.toMatchObject({ code: "CANCELLED" });
      vi.setSystemTime(start + 60_000);
      await expect(
        mockInvoke("export_data", { req: { exportId: first, path: "relative" } }),
      ).rejects.toMatchObject({ code: "INVALID_INPUT" });
      await ipc.exports.cancel(extra, true);
      await expect(
        mockInvoke("export_data", { req: { exportId: extra, path: "relative" } }),
      ).rejects.toMatchObject({ code: "CANCELLED" });
    } finally {
      vi.useRealTimers();
    }
  });
});
