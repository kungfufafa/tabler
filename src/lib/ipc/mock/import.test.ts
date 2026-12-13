import { expect, it, vi } from "vitest";
import type { CsvImportReport } from "../bindings/CsvImportReport";
import type { CsvImportRequest } from "../bindings/CsvImportRequest";
import type { CsvPreview } from "../bindings/CsvPreview";
import type { JsonPreview } from "../bindings/JsonPreview";
import type { JsonScanRequest } from "../bindings/JsonScanRequest";
import { ipc } from "../index";
import "./import";
import { mockInvoke } from "./transport";

it("validates the decoded CSV header order before starting the mock import", async () => {
  const path = "/tmp/users.tsv";
  const format = { delimiter: "\t", quote: '"', encoding: "utf8", header: true } as const;
  const preview = await mockInvoke<CsvPreview>("preview_csv_import", { req: { path, format } });
  const sourceHeader = ["id", "email", "name", "role", "is_active", "balance", "created_at"];
  expect(preview.sourceHeader).toEqual(sourceHeader);
  const req: CsvImportRequest = {
    importId: crypto.randomUUID(),
    path,
    format,
    target: { kind: "existing", table: { schema: "public", name: "users" } },
    mapping: sourceHeader,
    emptyAsNull: true,
    mode: "stopOnError",
  };
  const send = vi.fn();
  await expect(
    mockInvoke("import_csv", {
      req: { ...req, expectedHeader: ["email", "id", ...sourceHeader.slice(2)] },
      onProgress: { send },
    }),
  ).rejects.toMatchObject({ code: "CSV_HEADER_CHANGED" });
  expect(send).not.toHaveBeenCalled();

  const report = await mockInvoke<CsvImportReport>("import_csv", {
    req: { ...req, expectedHeader: sourceHeader },
    onProgress: { send },
  });
  expect(report.rowsImported).toBeGreaterThan(0);
  expect(send).toHaveBeenCalled();
});

it.each(["csv", "json"] as const)(
  "checks the preview revision before mock %s import",
  async (kind) => {
    const path = `/tmp/products.${kind}`;
    const format = { delimiter: ",", quote: '"', encoding: "utf8", header: false } as const;
    const preview = await mockInvoke<CsvPreview | JsonPreview>(`preview_${kind}_import`, {
      req: { path, format, encoding: "utf8" },
    });
    const req = {
      importId: crypto.randomUUID(),
      path,
      format,
      encoding: "utf8",
      ...("keys" in preview ? { keys: preview.keys } : {}),
      target: { kind: "existing", table: { schema: "public", name: "products" } },
      mapping: ["sku"],
      emptyAsNull: true,
      mode: "stopOnError",
    };
    const send = vi.fn();
    expect(preview.sourceRevision).toBeDefined();
    await expect(
      mockInvoke(`import_${kind}`, {
        req: { ...req, sourceRevision: "stale" },
        onProgress: { send },
      }),
    ).rejects.toMatchObject({ code: "IMPORT_SOURCE_CHANGED" });
    expect(send).not.toHaveBeenCalled();

    const report = await mockInvoke<CsvImportReport>(`import_${kind}`, {
      req: { ...req, sourceRevision: preview.sourceRevision },
      onProgress: { send },
    });
    expect(report.rowsImported).toBeGreaterThan(0);
  },
);

it.each(["csv", "json"] as const)(
  "rejects a stale reviewed primary key before mock %s upsert progress",
  async (kind) => {
    const { connectionId, currentDatabase } = await ipc.connections.connect("p-local-pg");
    try {
      const req = {
        importId: crypto.randomUUID(),
        path: `/tmp/users.${kind}`,
        format: { delimiter: ",", quote: '"', encoding: "utf8", header: true },
        encoding: "utf8",
        keys: ["id", "email"],
        target: { kind: "existing", table: { schema: "public", name: "users" } },
        mapping: ["id", "email"],
        emptyAsNull: true,
        mode: "updateOnDuplicate",
      };
      const send = vi.fn();
      const expectedTarget = { database: currentDatabase, upsertPrimaryKey: ["email"] };
      await expect(
        mockInvoke(`import_${kind}`, { connectionId, req, expectedTarget, onProgress: { send } }),
      ).rejects.toMatchObject({ code: "IMPORT_UPSERT_KEY_CHANGED" });
      expect(send).not.toHaveBeenCalled();

      const approved = await mockInvoke<CsvImportReport>(`import_${kind}`, {
        connectionId,
        req,
        expectedTarget: { ...expectedTarget, upsertPrimaryKey: ["id"] },
        onProgress: { send },
      });
      expect(approved.rowsImported).toBeGreaterThan(0);
    } finally {
      await ipc.connections.disconnect(connectionId);
    }
  },
);

it.each(["json", "jsonl"])(
  "scans keys beyond the sample in mock %s and accepts the full revision",
  async (extension) => {
    const path = `/tmp/late-keys.${extension}`;
    const preview = await mockInvoke<JsonPreview>("preview_json_import", {
      req: { path, encoding: null },
    });
    expect(preview).toMatchObject({ keys: ["id"], sampledRows: 1_000, keysComplete: false });

    const req: JsonScanRequest = {
      importId: crypto.randomUUID(),
      path,
      encoding: preview.encoding,
    };
    const send = vi.fn();
    await expect(
      mockInvoke("scan_json_import", {
        req: { ...req, sourceRevision: "stale" },
        onProgress: { send },
      }),
    ).rejects.toMatchObject({ code: "IMPORT_SOURCE_CHANGED" });
    expect(send).not.toHaveBeenCalled();

    const scanned = await mockInvoke<JsonPreview>("scan_json_import", {
      req: { ...req, sourceRevision: preview.sourceRevision },
      onProgress: { send },
    });
    expect(scanned).toMatchObject({
      keys: ["id", "memo"],
      sampledRows: 1_002,
      keysComplete: true,
      keyExamples: [{ key: "memo", row: 1_001, value: "Note 1001" }],
    });
    expect(scanned.rows[0]).toEqual(["1", null]);
    expect(scanned.sourceRevision).not.toEqual(preview.sourceRevision);
    expect(send).toHaveBeenLastCalledWith({
      bytes: scanned.size,
      totalBytes: scanned.size,
      rowsRead: 1_002,
    });

    const imported = await mockInvoke<CsvImportReport>("import_json", {
      req: {
        ...req,
        importId: crypto.randomUUID(),
        sourceRevision: scanned.sourceRevision,
        keys: scanned.keys,
        mapping: scanned.keys,
        mode: "stopOnError",
        target: {
          kind: "create",
          table: { schema: "public", name: "late" },
          columns: scanned.columns.map((column) => column.detected),
        },
      },
    });
    expect(imported).toMatchObject({ rowsImported: 1_002, failure: null, notes: [] });
  },
);

it("cancels a mock JSON scan before registration and during progress", async () => {
  const req: JsonScanRequest = {
    importId: crypto.randomUUID(),
    path: "/tmp/late-keys.jsonl",
    encoding: null,
  };
  await mockInvoke("cancel_import", { importId: req.importId, beforeStart: true });
  const send = vi.fn();
  await expect(mockInvoke("scan_json_import", { req, onProgress: { send } })).rejects.toMatchObject(
    { code: "CANCELLED" },
  );
  expect(send).not.toHaveBeenCalled();

  send.mockImplementationOnce(() => void mockInvoke("cancel_import", { importId: req.importId }));
  await expect(mockInvoke("scan_json_import", { req, onProgress: { send } })).rejects.toMatchObject(
    { code: "CANCELLED" },
  );
  expect(send).toHaveBeenCalledOnce();
});
