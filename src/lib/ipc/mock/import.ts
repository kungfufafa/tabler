// Mock handlers for File ▸ Import. The "files" are generated from their names, so the browser
// mock shows a realistic wizard: `users.csv` matches the seeded users table, anything else is a
// small product list; a name containing `bad` fails partway, `latin` is detected as Windows-1252.
import type { InvokeArgs } from "../transport";
import type { CsvImportProgress } from "../bindings/CsvImportProgress";
import type { CsvImportReport } from "../bindings/CsvImportReport";
import type { CsvImportRequest } from "../bindings/CsvImportRequest";
import type { CsvPreview } from "../bindings/CsvPreview";
import type { CsvPreviewRequest } from "../bindings/CsvPreviewRequest";
import type { ConnectionInfo } from "../bindings/ConnectionInfo";
import type { ImportColumnDef } from "../bindings/ImportColumnDef";
import type { ImportExpectedTarget } from "../bindings/ImportExpectedTarget";
import type { ImportType } from "../bindings/ImportType";
import type { JsonImportRequest } from "../bindings/JsonImportRequest";
import type { JsonPreview } from "../bindings/JsonPreview";
import type { JsonPreviewRequest } from "../bindings/JsonPreviewRequest";
import type { JsonScanProgress } from "../bindings/JsonScanProgress";
import type { JsonScanRequest } from "../bindings/JsonScanRequest";
import type { SqlDumpPreview } from "../bindings/SqlDumpPreview";
import type { SqlImportProgress } from "../bindings/SqlImportProgress";
import type { SqlImportReport } from "../bindings/SqlImportReport";
import type { SqlImportRequest } from "../bindings/SqlImportRequest";
import type { TableMeta } from "../bindings/TableMeta";
import type { TextEncoding } from "../bindings/TextEncoding";
import { mockError, mockInvoke, mockLatency, registerMock } from "./transport";
import { mockTransferJobs, type MockTransferJob } from "./transferJobs";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const imports = mockTransferJobs("importId");

async function verifyExpectedTarget(connectionId: unknown, expectedTarget: unknown) {
  const live = (await mockInvoke<ConnectionInfo[]>("list_connections", {})).find(
    (info) => info.connectionId === connectionId,
  );
  if (!live) mockError("NOT_CONNECTED", "not connected");
  const { database } = expectedTarget as ImportExpectedTarget;
  if (live.currentDatabase !== database)
    mockError(
      "INVALID_INPUT",
      "The import target changed. Review the current database and approve the import again.",
    );
}

const baseName = (path: string) =>
  path.slice(Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\")) + 1);

interface MockCsv {
  header: string[];
  types: ImportType[];
  rows: string[][];
}

/** The rows of a generated CSV file, from its name. */
function csvFile(path: string): MockCsv {
  const name = baseName(path).toLowerCase();
  if (!path.startsWith("/")) mockError("INVALID_INPUT", "the file path must be absolute");
  if (name.includes("missing")) mockError("IO", `cannot open "${path}": No such file or directory`);
  if (name.includes("users")) {
    const roles = ["admin", "editor", "viewer"];
    return {
      header: ["id", "email", "name", "role", "is_active", "balance", "created_at"],
      types: ["integer", "text", "text", "text", "boolean", "numeric", "timestamp"],
      rows: Array.from({ length: 240 }, (_, i) => [
        String(1000 + i),
        `user${i}@example.com`,
        i % 7 === 0 ? `"Doe, Jane ${i}"` : `User ${i}`,
        roles[i % 3]!,
        i % 4 === 0 ? "false" : "true",
        (i * 13.37).toFixed(2),
        `2026-0${(i % 9) + 1}-1${i % 9} 10:${String(i % 60).padStart(2, "0")}:00`,
      ]),
    };
  }
  return {
    header: ["sku", "Product Name", "price", "in_stock", "added"],
    types: ["text", "text", "numeric", "integer", "date"],
    rows: Array.from({ length: 64 }, (_, i) => [
      `SKU-${String(i).padStart(4, "0")}`,
      i % 5 === 0 ? "" : `Product ${i}`,
      (4.5 + i * 1.25).toFixed(2),
      String((i * 7) % 40),
      `2026-02-${String((i % 27) + 1).padStart(2, "0")}`,
    ]),
  };
}

function column(name: string, ty: ImportType): ImportColumnDef {
  return {
    name,
    ty,
    precision: ty === "numeric" ? 8 : null,
    scale: ty === "numeric" ? 2 : null,
  };
}

/** A field of the generated file: `"…"` is quoted, an empty string is an unquoted empty field. */
const cell = (raw: string): string | null =>
  raw === "" ? null : raw.startsWith('"') ? raw.slice(1, -1) : raw;

const csvFileDelimiter = (path: string) => (path.endsWith(".tsv") ? "\t" : ",");

// Generated tabular sources are fixed for each path.
const tabularSourceRevision = (path: string) => `mock-tabular:${path}`;

/** Another delimiter than the file uses reads the whole line as one field. */
const csvFields = (record: string[], delimiter: string, fileDelimiter: string) =>
  delimiter === fileDelimiter ? record : [record.join(fileDelimiter)];

registerMock("preview_csv_import", async ({ req }) => {
  const r = req as CsvPreviewRequest;
  const file = csvFile(r.path);
  const name = baseName(r.path);
  await sleep(mockLatency === 0 ? 0 : 120);
  const fileDelimiter = csvFileDelimiter(r.path);
  const delimiter = r.format.delimiter ?? fileDelimiter;
  const encoding =
    r.format.encoding ?? (name.toLowerCase().includes("latin") ? "windows1252" : "utf8");
  const lines = [file.header, ...file.rows];
  const head = r.format.header ? csvFields(file.header, delimiter, fileDelimiter) : null;
  const data = (r.format.header ? file.rows : lines).map((line) =>
    csvFields(line, delimiter, fileDelimiter),
  );
  const width = Math.max(head?.length ?? 0, ...data.map((d) => d.length));
  const columns = Array.from({ length: width }, (_, i) => {
    const colName = head?.[i]?.trim() || `column_${i + 1}`;
    const ty: ImportType =
      delimiter === fileDelimiter && r.format.header ? (file.types[i] ?? "text") : "text";
    return { name: colName, detected: column(colName, ty) };
  });
  return {
    path: r.path,
    fileName: name,
    size: lines.reduce((n, l) => n + l.join(",").length + 1, 0),
    sourceRevision: tabularSourceRevision(r.path),
    delimiter,
    encoding,
    ...(head !== null ? { sourceHeader: head } : {}),
    columns,
    rows: data.slice(0, 100).map((row) => row.map(cell)),
    sampledRows: Math.min(1000, data.length),
    more: data.length > 100,
  } satisfies CsvPreview;
});

async function runCsvImport(
  { req, onProgress, connectionId, expectedTarget }: InvokeArgs,
  job: MockTransferJob,
  source?: MockCsv,
): Promise<CsvImportReport> {
  if (expectedTarget != null) await verifyExpectedTarget(connectionId, expectedTarget);
  const r = req as CsvImportRequest;
  const key = (expectedTarget as ImportExpectedTarget | null | undefined)?.upsertPrimaryKey;
  if (key != null && r.target.kind === "existing" && r.mode === "updateOnDuplicate") {
    const { primaryKey } = await mockInvoke<TableMeta>("get_table", {
      connectionId,
      table: r.target.table,
      refresh: true,
    });
    if (
      key.length !== primaryKey.length ||
      key.some((column, index) => column !== primaryKey[index])
    )
      mockError(
        "IMPORT_UPSERT_KEY_CHANGED",
        "The destination primary key changed. Review the table and approve the import again.",
      );
  }
  const channel = onProgress as { send?: (p: CsvImportProgress) => void } | undefined;
  if (!r.mapping.some((m) => m !== null))
    mockError("INVALID_INPUT", "no CSV column is imported into a table column");
  if (r.sourceRevision != null && r.sourceRevision !== tabularSourceRevision(r.path))
    mockError(
      "IMPORT_SOURCE_CHANGED",
      "The source file changed since the preview. Refresh the preview before importing.",
    );
  const file = source ?? csvFile(r.path);
  const { expectedHeader } = r;
  if (expectedHeader !== undefined) {
    const fileDelimiter = csvFileDelimiter(r.path);
    const actualHeader = csvFields(file.header, r.format.delimiter ?? fileDelimiter, fileDelimiter);
    if (
      !r.format.header ||
      actualHeader.length !== expectedHeader.length ||
      actualHeader.some((field, i) => field !== expectedHeader[i])
    ) {
      mockError(
        "CSV_HEADER_CHANGED",
        "The CSV header changed since the preview. Review a fresh preview before importing.",
      );
    }
  }
  const total = r.format.header ? file.rows.length : file.rows.length + 1;
  const bad = baseName(r.path).toLowerCase().includes("bad");
  const failAt = bad ? Math.min(total, 42) : null;
  const totalBytes = total * 70;
  const started = performance.now();
  const steps = 8;
  let read = 0;
  for (let i = 1; i <= steps; i++) {
    await sleep(mockLatency === 0 ? 1 : 90);
    if (job.cancelled) {
      return {
        rowsImported: 0,
        rowsRead: read,
        singleTransaction: true,
        createdTable: false,
        cancelled: true,
        failure: null,
        rowsSkipped: 0,
        skipped: [],
        notes: [],
        durationMs: Math.round(performance.now() - started),
      } satisfies CsvImportReport;
    }
    read = Math.round((total * i) / steps);
    channel?.send?.({
      phase: i < steps ? "reading" : "writing",
      rowsRead: read,
      rowsImported: 0,
      bytes: Math.round((totalBytes * i) / steps),
      totalBytes,
    });
  }
  await sleep(mockLatency === 0 ? 1 : 150);
  const failure =
    failAt === null
      ? null
      : {
          message:
            r.target.kind === "existing"
              ? `null value in column "${r.mapping.find((m) => m !== null)}" violates not-null constraint`
              : 'invalid input syntax for type integer: "n/a"',
          detail: null,
          firstRow: 1,
          lastRow: total,
          line: r.format.header ? 2 : 1,
        };
  const imported = failure ? 0 : total;
  channel?.send?.({
    phase: "writing",
    rowsRead: total,
    rowsImported: imported,
    bytes: totalBytes,
    totalBytes,
  });
  return {
    rowsImported: imported,
    rowsRead: total,
    singleTransaction: true,
    createdTable: r.target.kind === "create" && !failure,
    cancelled: false,
    failure,
    rowsSkipped: 0,
    skipped: [],
    notes: [],
    durationMs: Math.max(1, Math.round(performance.now() - started)),
  } satisfies CsvImportReport;
}

registerMock("import_csv", imports.track(runCsvImport));

// --- JSON: the same generated rows, as objects (`.ndjson` / `.jsonl`: one per line) -----------

const JSON_SAMPLE_ROWS = 1_000;
const JSON_DISPLAY_ROWS = 100;
const fullJsonRevision = (path: string) => `${tabularSourceRevision(path)}:all`;

function jsonFile(path: string): MockCsv {
  const file = csvFile(path);
  const name = baseName(path).toLowerCase();
  if (name.includes("notjson"))
    mockError(
      "INVALID_INPUT",
      "item 1 (line 1) is a number, not an object: the file must hold an array of objects or one object per line",
    );
  if (!name.includes("late-keys")) return file;
  return {
    header: ["id", "memo"],
    types: ["integer", "text"],
    rows: Array.from({ length: 1_002 }, (_, index) =>
      index < JSON_SAMPLE_ROWS ? [String(index + 1)] : [String(index + 1), `Note ${index + 1}`],
    ),
  };
}

/** A JSON value's text as the backend previews it: strings unquoted, null for empty. */
function jsonCell(raw: string, ty: ImportType): string | null {
  const v = cell(raw);
  if (v === null) return null;
  if (ty === "boolean") return v === "true" ? "true" : "false";
  return v;
}

function jsonPreview(r: JsonPreviewRequest, file: MockCsv, full: boolean): JsonPreview {
  const name = baseName(r.path);
  const layout = /\.(ndjson|jsonl)$/i.test(name) ? "lines" : "array";
  const sampledRows = full ? file.rows.length : Math.min(JSON_SAMPLE_ROWS, file.rows.length);
  const width = file.rows.slice(0, sampledRows).reduce((n, row) => Math.max(n, row.length), 0);
  const keys = file.header.slice(0, width);
  return {
    path: r.path,
    fileName: name,
    size: file.rows.length * 120,
    sourceRevision: full ? fullJsonRevision(r.path) : tabularSourceRevision(r.path),
    encoding: r.encoding ?? "utf8",
    layout,
    keys,
    columns: keys.map((key, i) => ({
      name: key,
      detected: column(key, file.types[i] ?? "text"),
    })),
    rows: file.rows
      .slice(0, JSON_DISPLAY_ROWS)
      .map((row) => keys.map((_, i) => jsonCell(row[i] ?? "", file.types[i] ?? "text"))),
    sampledRows,
    more: file.rows.length > JSON_DISPLAY_ROWS,
    keysComplete: sampledRows === file.rows.length,
    ...(full && {
      keyExamples: keys.flatMap((key, index) => {
        const first = file.rows.findIndex((row) => row[index] !== undefined);
        return first < JSON_DISPLAY_ROWS
          ? []
          : [
              {
                key,
                row: first + 1,
                line: first + (layout === "lines" ? 1 : 2),
                value: jsonCell(file.rows[first]![index]!, file.types[index] ?? "text"),
              },
            ];
      }),
    }),
  };
}

registerMock("preview_json_import", async ({ req }) => {
  const r = req as JsonPreviewRequest;
  await sleep(mockLatency === 0 ? 0 : 120);
  return jsonPreview(r, jsonFile(r.path), false);
});

function checkJsonRevision(path: string, revision: string | undefined) {
  if (
    revision !== undefined &&
    ![tabularSourceRevision(path), fullJsonRevision(path)].includes(revision)
  )
    mockError(
      "IMPORT_SOURCE_CHANGED",
      "The source file changed since the preview. Refresh the preview before importing.",
    );
}

registerMock(
  "scan_json_import",
  imports.track(async ({ req, onProgress }, job) => {
    const r = req as JsonScanRequest;
    checkJsonRevision(r.path, r.sourceRevision);
    const file = jsonFile(r.path);
    const totalBytes = file.rows.length * 120;
    const channel = onProgress as { send?: (p: JsonScanProgress) => void } | undefined;
    for (let step = 1; step <= 5; step++) {
      await sleep(mockLatency === 0 ? 1 : 95);
      if (job.cancelled) mockError("CANCELLED", "query cancelled");
      channel?.send?.({
        bytes: Math.round((totalBytes * step) / 5),
        totalBytes,
        rowsRead: Math.round((file.rows.length * step) / 5),
      });
    }
    if (job.cancelled) mockError("CANCELLED", "query cancelled");
    return jsonPreview(r, file, true);
  }),
);

async function runJsonImport(
  { req, onProgress, connectionId, expectedTarget }: InvokeArgs,
  job: MockTransferJob,
) {
  const r = req as JsonImportRequest;
  if (r.keys.length === 0) mockError("INVALID_INPUT", "the JSON file has no keys to import");
  checkJsonRevision(r.path, r.sourceRevision);
  const file = jsonFile(r.path);
  // The objects go through the CSV wizard's machinery in the backend too.
  if (mockLatency > 0) await sleep(mockLatency);
  const report = await runCsvImport(
    {
      onProgress,
      connectionId,
      expectedTarget,
      req: {
        importId: r.importId,
        path: r.path,
        format: { delimiter: ",", quote: '"', encoding: r.encoding, header: true },
        target: r.target,
        mapping: r.mapping,
        emptyAsNull: true,
        mode: r.mode,
      } satisfies CsvImportRequest,
    },
    job,
    file,
  );
  const missing = file.header.filter((key) => !r.keys.includes(key));
  if (report.rowsRead > JSON_SAMPLE_ROWS && missing.length > 0) {
    const names = missing.map((key) => `"${key}"`).join(", ");
    report.notes.push(`Keys that were not in the previewed objects were not imported: ${names}.`);
  }
  return report;
}

registerMock("import_json", imports.track(runJsonImport));

/** A dump "file" with a few bytes that are not UTF-8 (decoded as Windows-1252). */
const latinDump = (path: string) => baseName(path).toLowerCase().includes("latin");

// Generated mock dumps are fixed for each path.
const dumpSourceRevision = (path: string) => `mock-dump:${path}`;

/** The statements of a generated dump. */
function dumpStatements(path: string): string[] {
  const name = baseName(path).toLowerCase();
  if (!path.startsWith("/")) mockError("INVALID_INPUT", "the file path must be absolute");
  const out = [
    "SET NAMES utf8mb4",
    "DROP TABLE IF EXISTS `demo_items`",
    "CREATE TABLE `demo_items` (\n  `id` int NOT NULL,\n  `name` varchar(80) DEFAULT NULL,\n  PRIMARY KEY (`id`)\n)",
  ];
  for (let i = 0; i < 60; i++) {
    out.push(
      `INSERT INTO \`demo_items\` VALUES ${Array.from({ length: 5 }, (_, j) => `(${i * 5 + j}, 'Item ${i * 5 + j}')`).join(", ")}`,
    );
  }
  if (name.includes("bad")) out.splice(10, 0, "INSERT INTO `missing_table` VALUES (1)");
  return out;
}

registerMock("preview_sql_dump", async ({ req, encoding }) => {
  const { path } = req as { path: string };
  const selected = (encoding as TextEncoding | null | undefined) ?? null;
  const statements = dumpStatements(path);
  const preview = statements.join(";\n\n");
  const previewText = Array.from(preview).slice(0, 100_000).join("");
  const autoEncoding: TextEncoding = latinDump(path) ? "windows1252" : "utf8";
  const resolvedEncoding = selected ?? autoEncoding;
  const invalidUtf8 = selected === null && latinDump(path) ? 3 : 0;
  await sleep(mockLatency === 0 ? 0 : 100);
  return {
    path,
    fileName: baseName(path),
    sourceRevision: dumpSourceRevision(path),
    size: statements.join(";\n").length / (path.endsWith(".gz") ? 6 : 1),
    compressed: path.endsWith(".gz"),
    encoding: resolvedEncoding,
    preview: previewText,
    statements: statements.slice(0, 20),
    more: preview.length > 100_000 || statements.length > 20,
    previewMore: Array.from(preview).length > 100_000,
    invalidUtf8,
    firstInvalidLine: invalidUtf8 > 0 ? 12 : null,
  } satisfies SqlDumpPreview;
});

async function runSqlImport(
  { req, encoding, onProgress, connectionId, expectedTarget }: InvokeArgs,
  job: MockTransferJob,
) {
  if (expectedTarget != null) await verifyExpectedTarget(connectionId, expectedTarget);
  const r = req as SqlImportRequest;
  if (r.sourceRevision != null && r.sourceRevision !== dumpSourceRevision(r.path))
    mockError("SQL_FILE_CHANGED", "The SQL dump changed on disk.");
  const selected = (encoding as TextEncoding | null | undefined) ?? null;
  const autoEncoding: TextEncoding = latinDump(r.path) ? "windows1252" : "utf8";
  const resolvedEncoding = selected ?? autoEncoding;
  const invalidUtf8 = selected === null && latinDump(r.path) ? 3 : 0;
  const channel = onProgress as { send?: (p: SqlImportProgress) => void } | undefined;
  const statements = dumpStatements(r.path);
  const totalBytes = statements.join(";\n").length;
  const report: SqlImportReport = {
    executed: 0,
    failed: 0,
    skipped: 0,
    errors: [],
    stopped: false,
    cancelled: false,
    encoding: resolvedEncoding,
    invalidUtf8,
    firstInvalidLine: invalidUtf8 > 0 ? 12 : null,
    rolledBack: null,
    notes:
      invalidUtf8 > 0
        ? ["3 byte sequences were not UTF-8 (the first on line 12): decoded as Windows-1252."]
        : [],
    durationMs: 0,
  };
  const started = performance.now();
  for (const [index, sql] of statements.entries()) {
    if (index % 8 === 0) await sleep(mockLatency === 0 ? 0 : 40);
    if (job.cancelled) {
      report.cancelled = true;
      break;
    }
    if (sql.includes("missing_table")) {
      report.failed++;
      report.errors.push({
        index,
        line: index * 2 + 1,
        sql,
        message: "Table 'tabler_dev.missing_table' doesn't exist",
      });
      if (r.stopOnError) {
        report.stopped = true;
        break;
      }
    } else {
      report.executed++;
    }
    channel?.send?.({
      statements: report.executed + report.failed,
      failed: report.failed,
      bytes: Math.round((totalBytes * (index + 1)) / statements.length),
      totalBytes,
    });
  }
  report.durationMs = Math.max(1, Math.round(performance.now() - started));
  return report;
}

registerMock("import_sql_dump", imports.track(runSqlImport));

registerMock("cancel_import", ({ importId, beforeStart }) => imports.cancel(importId, beforeStart));
