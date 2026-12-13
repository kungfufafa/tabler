// Mock handlers for backup / restore (backup_*): a few installed binaries per driver, the
// servers' databases, restore files detected by name, and jobs that log and count bytes over ~2 s.
import type { InvokeArgs } from "../transport";
import type { BackupEvent } from "../bindings/BackupEvent";
import type { BackupJobRequest } from "../bindings/BackupJobRequest";
import type { BackupJobResult } from "../bindings/BackupJobResult";
import type { BackupLogLine } from "../bindings/BackupLogLine";
import type { BackupTarget } from "../bindings/BackupTarget";
import type { ConnectionInfo } from "../bindings/ConnectionInfo";
import type { ConnectionProfile } from "../bindings/ConnectionProfile";
import type { DumpBinary } from "../bindings/DumpBinary";
import type { DumpTool } from "../bindings/DumpTool";
import type { ParsedVersion } from "../bindings/ParsedVersion";
import type { RestoreFileInfo } from "../bindings/RestoreFileInfo";
import type { SyncRestoreSource } from "../bindings/SyncRestoreSource";
import type { TableSummary } from "../bindings/TableSummary";
import { mockCheckHostKey } from "./export";
import { mockConnectedProfiles } from "./handlers";
import {
  beginMockRestore,
  matchingMockRestoreConnections,
  mockRestoreTarget,
  mockSyncProfileStamp,
  mockSyncSharesServer,
  pinnedMockRestoreTarget,
  releaseMockRestore,
  reserveMockRestore,
  verifyMockSyncProfileStamp,
} from "./restoreReservations";
import { mockError, mockInvoke, mockLatency, registerMock } from "./transport";
import { mockTransferJobs, type MockTransferJob } from "./transferJobs";
import { mockWindowLabel } from "./windows";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function bin(tool: DumpTool, path: string, version: ParsedVersion, output: string): DumpBinary {
  return { tool, path, version, versionOutput: output };
}

const pg = (text: string): ParsedVersion => {
  const [major = 0, minor = 0] = text.split(".").map(Number);
  return { flavor: "postgres", text, major, minor };
};
const my = (flavor: "mysql" | "mariadb", text: string): ParsedVersion => {
  const [major = 0, minor = 0] = text.split(".").map(Number);
  return { flavor, text, major, minor };
};

/** What `backup_list_binaries` "finds", newest first per tool (like the backend sorts). */
export const MOCK_BINARIES: Record<"postgres" | "mysql", DumpBinary[]> = {
  postgres: [
    bin("pg_dump", "/opt/homebrew/opt/libpq/bin/pg_dump", pg("18.2"), "pg_dump (PostgreSQL) 18.2"),
    bin(
      "pg_dump",
      "/opt/homebrew/opt/postgresql@17/bin/pg_dump",
      pg("17.6"),
      "pg_dump (PostgreSQL) 17.6 (Homebrew)",
    ),
    bin(
      "pg_dump",
      "/Applications/Postgres.app/Contents/Versions/15/bin/pg_dump",
      pg("15.8"),
      "pg_dump (PostgreSQL) 15.8",
    ),
    bin(
      "pg_restore",
      "/opt/homebrew/opt/libpq/bin/pg_restore",
      pg("18.2"),
      "pg_restore (PostgreSQL) 18.2",
    ),
    bin(
      "pg_restore",
      "/opt/homebrew/opt/postgresql@17/bin/pg_restore",
      pg("17.6"),
      "pg_restore (PostgreSQL) 17.6 (Homebrew)",
    ),
    bin("psql", "/opt/homebrew/opt/libpq/bin/psql", pg("18.2"), "psql (PostgreSQL) 18.2"),
    bin(
      "psql",
      "/opt/homebrew/opt/postgresql@17/bin/psql",
      pg("17.6"),
      "psql (PostgreSQL) 17.6 (Homebrew)",
    ),
  ],
  mysql: [
    bin(
      "mysqldump",
      "/opt/homebrew/opt/mariadb@11.8/bin/mariadb-dump",
      my("mariadb", "11.8.9"),
      "mariadb-dump from 11.8.9-MariaDB, client 10.20 for osx10.21 (arm64)",
    ),
    bin(
      "mysqldump",
      "/opt/homebrew/bin/mysqldump",
      my("mysql", "9.6.0"),
      "mysqldump  Ver 9.6.0 for macos26.4 on arm64 (Homebrew)",
    ),
    bin(
      "mysqldump",
      "/opt/homebrew/opt/mysql-client@8.0/bin/mysqldump",
      my("mysql", "8.0.36"),
      "mysqldump  Ver 8.0.36 for macos14.2 on arm64 (Homebrew)",
    ),
    bin(
      "mysql",
      "/opt/homebrew/bin/mysql",
      my("mysql", "9.6.0"),
      "mysql  Ver 9.6.0 for macos26.4 on arm64 (Homebrew)",
    ),
  ],
};

/** The dump tools by driver id (SQLite and the other drivers have none). */
const BINARIES_BY_DRIVER = new Map<unknown, DumpBinary[]>(Object.entries(MOCK_BINARIES));

registerMock("backup_list_binaries", ({ driver }) => BINARIES_BY_DRIVER.get(driver) ?? []);

async function profileOf(profileId: unknown): Promise<ConnectionProfile> {
  return mockInvoke<ConnectionProfile>("get_profile", { id: profileId });
}

function verifyProfileRevision(profile: ConnectionProfile, expectedUpdatedAt: unknown): void {
  if (expectedUpdatedAt != null && profile.updatedAt !== expectedUpdatedAt)
    mockError(
      "INVALID_INPUT",
      "The saved connection changed. Reload the Restore or Sync plan and try again.",
    );
}

function serverOf(p: ConnectionProfile): { version: string; parsed: ParsedVersion } {
  return p.driver === "postgres"
    ? {
        version: "PostgreSQL 17.6 (Homebrew) on aarch64-apple-darwin",
        parsed: pg("17.6"),
      }
    : { version: "MySQL 9.6.0", parsed: my("mysql", "9.6.0") };
}

function databasesOf(p: ConnectionProfile): string[] {
  const names =
    p.driver === "postgres"
      ? ["tabler_dev", "postgres", "ecommerce_sales", "analytics", "app_staging"]
      : ["tabler_dev", "tabler_inv", "shop", "information_schema", "mysql", "sys"];
  const db = p.database ?? (p.driver === "postgres" ? "postgres" : null);
  if (db && !names.includes(db)) names.unshift(db);
  return names;
}

registerMock("backup_inspect_target", async ({ profileId, approvedConnectionStamp }) => {
  const p = await profileOf(profileId);
  if (p.driver === "sqlite")
    mockError("UNSUPPORTED", "SQLite databases are backed up by copying the database file");
  if (approvedConnectionStamp != null) await verifyMockSyncProfileStamp(p, approvedConnectionStamp);
  const live = (await mockInvoke<ConnectionInfo[]>("list_connections", {})).find(
    (c) => c.profileId === p.id,
  );
  if (!live) {
    await sleep(mockLatency === 0 ? 0 : 300);
    mockCheckHostKey(p.id, p.ssh);
    if ((p.host ?? "").includes("bad"))
      mockError("CONNECT_FAILED", `could not connect to ${p.host}:${p.port}: connection refused`);
  }
  const server = serverOf(p);
  return {
    profileId: p.id,
    driver: p.driver,
    serverVersion: server.version,
    server: server.parsed,
    databases: databasesOf(p),
    currentDatabase:
      live?.currentDatabase ?? p.database ?? (p.driver === "postgres" ? "postgres" : null),
    live: live !== undefined,
  } satisfies BackupTarget;
});

registerMock(
  "backup_inspect_database_tables",
  async ({ profileId, database, approvedConnectionStamp }) => {
    const p = await profileOf(profileId);
    if (p.driver === "sqlite")
      mockError("UNSUPPORTED", "Sync Database supports PostgreSQL and MySQL connections");
    if (approvedConnectionStamp != null)
      await verifyMockSyncProfileStamp(p, approvedConnectionStamp);
    const name = String(database ?? "").trim();
    if (!name) mockError("INVALID_INPUT", "choose a database");
    if (
      p.driver === "mysql" &&
      ["information_schema", "mysql", "performance_schema", "sys"].includes(name.toLowerCase())
    )
      mockError("UNSUPPORTED", `Sync Database does not copy the MySQL system database ${name}`);
    if (!databasesOf(p).includes(name)) mockError("NOT_FOUND", `database ${name}`);
    await sleep(mockLatency === 0 ? 0 : 300);
    mockCheckHostKey(p.id, p.ssh);
    if ((p.host ?? "").includes("bad"))
      mockError("CONNECT_FAILED", `could not connect to ${p.host}:${p.port}: connection refused`);
    const schema = p.driver === "postgres" ? "public" : name;
    const tables: TableSummary[] = [
      { name: "users", schema, kind: "table", rowEstimate: 1000, sizeBytes: 65536, comment: null },
      {
        name: "orders",
        schema,
        kind: "table",
        rowEstimate: 3500,
        sizeBytes: 131072,
        comment: null,
      },
      {
        name: "order_items",
        schema,
        kind: "table",
        rowEstimate: 8200,
        sizeBytes: 262144,
        comment: null,
      },
      {
        name: "active_users",
        schema,
        kind: "view",
        rowEstimate: null,
        sizeBytes: null,
        comment: null,
      },
    ];
    return tables;
  },
);

registerMock("backup_inspect_database_dependencies", async ({ profileId, database }) => {
  const p = await profileOf(profileId);
  const schema = p.driver === "postgres" ? "public" : String(database ?? "").trim();
  return [
    [schema, "orders", schema, "users", "requires"],
    [schema, "order_items", schema, "orders", "requires"],
    [schema, "active_users", schema, "users", "requires"],
  ] satisfies [string, string, string, string, string][];
});

registerMock(
  "backup_check_mysql_replace_foreign_keys",
  async ({ profileId, database, incomingTables, approvedConnectionStamp }) => {
    const p = await profileOf(profileId);
    await verifyMockSyncProfileStamp(p, approvedConnectionStamp);
    const schema = String(database ?? "").trim();
    if (!databasesOf(p).includes(schema)) mockError("NOT_FOUND", `database ${schema}`);
    mockCheckHostKey(p.id, p.ssh);
    const incoming = new Set((incomingTables as string[]).map((name) => name.toLowerCase()));
    const references = [
      [schema, "orders", schema, "users", "requires"],
      [schema, "order_items", schema, "orders", "requires"],
    ] satisfies [string, string, string, string, string][];
    return references.filter(([, child, , parent]) => incoming.has(parent) && !incoming.has(child));
  },
);

registerMock(
  "backup_sync_temp_path",
  async ({ driver }) => `/Users/me/Tabler/Sync/sync-mock.${driver === "postgres" ? "dump" : "sql"}`,
);
registerMock("backup_cleanup_sync_dump", async () => undefined);

/** Pretend detection: by name (the backend reads the file's first bytes). */
export function mockFileInfo(path: string): RestoreFileInfo {
  const name = path.split("/").pop() ?? path;
  const lower = name.toLowerCase();
  const gzip = lower.endsWith(".gz");
  const base = gzip ? lower.slice(0, -3) : lower;
  const kind =
    base.endsWith(".dump") || base.endsWith(".backup")
      ? "pgCustom"
      : base.endsWith(".tar")
        ? "pgTar"
        : "sql";
  let h = 0;
  for (const ch of name) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return { path, name, size: 200_000 + (h % 40_000_000), kind, gzip };
}

function inspectMockFile(path: unknown): RestoreFileInfo {
  const p = String(path ?? "");
  if (!p.startsWith("/")) mockError("INVALID_INPUT", "the restore file path must be absolute");
  if (p.includes("missing")) mockError("IO", `cannot read ${p}: No such file or directory`);
  return mockFileInfo(p);
}

type MockRestoreSource = RestoreFileInfo & { revision: string };
const sourceRevisions = new Map<string, string>();
const preparedSources = new Map<string, Map<string, MockRestoreSource>>();
const pendingSourceReleases = new Map<string, number>();
const SOURCE_RELEASE_TTL_MS = 60_000;

function restoreSourceInfo(path: unknown): MockRestoreSource {
  const file = inspectMockFile(path);
  return {
    ...file,
    revision: `mock:${JSON.stringify([file.path, sourceRevisions.get(file.path) ?? "original"])}`,
  };
}

function sourcePreparationKey(id: unknown): string {
  if (typeof id !== "string" || id.length === 0)
    mockError("INVALID_INPUT", "A Restore preparation ID is required.");
  return `${mockWindowLabel()}\0${id}`;
}

function checkSourcePreparation(key: string): void {
  const release = pendingSourceReleases.get(key);
  pendingSourceReleases.delete(key);
  if (release !== undefined && release > Date.now()) mockError("CANCELLED", "query cancelled");
  if (preparedSources.has(key)) mockError("INVALID_INPUT", "This Restore is already prepared.");
}

function restoreSourceChanged(): never {
  return mockError(
    "RESTORE_SOURCE_CHANGED",
    "The restore file changed. Select the file again and review the Restore plan.",
  );
}

function verifyMockRestoreSource(source: Partial<MockRestoreSource> | null): MockRestoreSource {
  if (!source || typeof source.path !== "string" || typeof source.revision !== "string")
    restoreSourceChanged();
  let current: MockRestoreSource;
  try {
    current = restoreSourceInfo(source.path);
  } catch {
    restoreSourceChanged();
  }
  if (
    current.revision !== source.revision ||
    current.kind !== source.kind ||
    current.gzip !== source.gzip ||
    current.size !== source.size
  )
    restoreSourceChanged();
  return current;
}

registerMock("backup_inspect_file", ({ path }) => inspectMockFile(path));
registerMock("backup_inspect_restore_source", ({ path, inspectionId }) => {
  if (inspectionId != null) checkSourcePreparation(sourcePreparationKey(inspectionId));
  return restoreSourceInfo(path);
});

registerMock("backup_prepare_restore_sources", ({ preparationId, sources }) => {
  const key = sourcePreparationKey(preparationId);
  checkSourcePreparation(key);
  if (!Array.isArray(sources) || sources.length === 0)
    mockError("INVALID_INPUT", "Choose at least one file to restore.");
  const reviewed = new Map<string, MockRestoreSource>();
  for (const source of sources as (Partial<MockRestoreSource> | null)[]) {
    if (typeof source?.path === "string" && reviewed.has(source.path))
      mockError("INVALID_INPUT", "Choose each dump only once in the same Restore.");
    const current = verifyMockRestoreSource(source);
    reviewed.set(current.path, current);
  }
  preparedSources.set(key, reviewed);
});

registerMock("backup_release_restore_sources", ({ preparationId, beforeStart }) => {
  const key = sourcePreparationKey(preparationId);
  if (preparedSources.delete(key) || beforeStart !== true) return;
  const now = Date.now();
  for (const [pending, expiry] of pendingSourceReleases) {
    if (expiry <= now) pendingSourceReleases.delete(pending);
  }
  pendingSourceReleases.set(key, now + SOURCE_RELEASE_TTL_MS);
});

const backups = mockTransferJobs("jobId");

registerMock("backup_sync_profile_stamp", async ({ profileId, expectedUpdatedAt }) => {
  const profile = await profileOf(profileId);
  verifyProfileRevision(profile, expectedUpdatedAt);
  return mockSyncProfileStamp(profile);
});

registerMock(
  "backup_sync_connections",
  async ({
    sourceProfileId,
    targetProfileId,
    sourceUpdatedAt,
    targetUpdatedAt,
    approvedSourceStamp,
    approvedTargetStamp,
  }) => {
    if (
      (sourceUpdatedAt == null && approvedSourceStamp == null) ||
      (targetUpdatedAt == null && approvedTargetStamp == null)
    )
      mockError("INVALID_INPUT", "Review the Sync plan before checking its connections.");
    const [source, target] = await Promise.all([
      profileOf(sourceProfileId),
      profileOf(targetProfileId),
    ]);
    await Promise.all([
      verifyMockSyncProfileStamp(source, approvedSourceStamp),
      verifyMockSyncProfileStamp(target, approvedTargetStamp),
    ]);
    verifyProfileRevision(source, sourceUpdatedAt);
    verifyProfileRevision(target, targetUpdatedAt);
    return [
      mockSyncSharesServer(source, target),
      await mockSyncProfileStamp(source),
      await mockSyncProfileStamp(target),
    ];
  },
);

registerMock(
  "backup_reserve_restore",
  async ({
    profileId,
    database,
    wholeProfile,
    expectedUpdatedAt,
    approvedConnectionStamp,
    syncSource,
  }) => {
    const p = await profileOf(profileId);
    if (approvedConnectionStamp != null)
      await verifyMockSyncProfileStamp(p, approvedConnectionStamp);
    verifyProfileRevision(p, expectedUpdatedAt);
    if (p.options.readOnly) mockError("INVALID_INPUT", "This connection is read-only");
    const target = mockRestoreTarget(p, database, wholeProfile === true);
    if (syncSource != null) {
      const source = syncSource as SyncRestoreSource;
      if (approvedConnectionStamp == null || typeof source.approvedConnectionStamp !== "string")
        mockError("INVALID_INPUT", "Review the Sync plan before reserving its target.");
      const sourceProfile = await profileOf(source.profileId);
      await verifyMockSyncProfileStamp(sourceProfile, source.approvedConnectionStamp);
      if (
        mockSyncSharesServer(sourceProfile, p) &&
        mockRestoreTarget(sourceProfile, source.database).database === target.database
      )
        mockError(
          "INVALID_INPUT",
          "A database cannot replace itself on the same server. Choose Skip or Keep Both.",
        );
    }
    return reserveMockRestore(
      target,
      typeof approvedConnectionStamp === "string" ? approvedConnectionStamp : undefined,
    );
  },
);

registerMock("backup_release_restore", ({ reservationId }) => releaseMockRestore(reservationId));

registerMock("backup_restore_connections", async ({ profileId, database, reservationId }) => {
  const target =
    reservationId == null
      ? mockRestoreTarget(await profileOf(profileId), database)
      : pinnedMockRestoreTarget(profileId, database, reservationId);
  return matchingMockRestoreConnections(target, mockConnectedProfiles());
});

const info = (text: string): BackupLogLine => ({ stream: "info", text });
const err = (text: string): BackupLogLine => ({ stream: "stderr", text });

function commandLine(
  req: BackupJobRequest,
  p: ConnectionProfile,
  mysqlTableNames: string[] | undefined,
): string {
  const host = p.ssh ? "127.0.0.1" : (p.host ?? "127.0.0.1");
  const port = p.ssh ? 50123 : (p.port ?? (p.driver === "postgres" ? 5432 : 3306));
  const user = p.user
    ? p.driver === "postgres"
      ? ` --username=${p.user}`
      : ` --user=${p.user}`
    : "";
  const flags = req.flags.length ? ` ${req.flags.join(" ")}` : "";
  if (p.driver === "postgres")
    return `${req.binaryPath} --host=${host} --port=${port}${user} --no-password${flags} --dbname=${req.database}`;
  const scope = mysqlTableNames
    ? `--skip-all-databases --tables -- ${[req.database, ...mysqlTableNames].map((name) => JSON.stringify(name)).join(" ")}`
    : req.database;
  return `${req.binaryPath} --host=${host} --port=${port} --protocol=TCP${user} --ssl-mode=PREFERRED${flags} ${scope}`;
}

async function runBackup(
  { req, onEvent, reservationId, approvedConnectionStamp, mysqlTableNames }: InvokeArgs,
  job: MockTransferJob,
  preparedFile?: RestoreFileInfo,
) {
  const r = req as BackupJobRequest;
  const send = (onEvent as { send?: (e: BackupEvent) => void } | undefined)?.send ?? (() => {});
  const p = await profileOf(r.profileId);
  const mysql = p.driver === "mysql";
  if (p.driver === "sqlite")
    mockError("UNSUPPORTED", "SQLite databases are backed up by copying the database file");
  if (approvedConnectionStamp != null) await verifyMockSyncProfileStamp(p, approvedConnectionStamp);
  if (r.kind === "restore" && p.options.readOnly)
    mockError("INVALID_INPUT", "This connection is read-only");
  const tables = mysqlTableNames as string[] | undefined;
  if (tables !== undefined) {
    if (r.kind !== "backup" || !mysql)
      mockError("INVALID_INPUT", "An explicit MySQL table list requires a MySQL backup.");
    if (!tables.length || tables.some((name) => !name || name.includes("\0")))
      mockError("INVALID_INPUT", "Choose at least one valid MySQL table for the backup.");
    if (r.flags.some((flag) => /^(--all-databases|--databases|-A|-B|--)(=|\s|$)/.test(flag)))
      mockError("INVALID_INPUT", "The backup options conflict with the selected MySQL tables.");
  }
  if (!r.path.startsWith("/")) mockError("INVALID_INPUT", "the path must be absolute");
  for (const f of r.flags)
    if (/^(--host|--port|--user|--username|--password|--file|--dbname)(=|$)/.test(f.split(" ")[0]!))
      mockError(
        "INVALID_INPUT",
        `${f.split("=")[0]} is set by Tabler from the connection; remove “${f}”`,
      );
  const file = r.kind === "restore" ? (preparedFile ?? mockFileInfo(r.path)) : null;
  if (file && mysql && file.kind !== "sql")
    mockError("INVALID_INPUT", "this file is a PostgreSQL pg_dump archive, not a MySQL dump");
  const wholeProfile = file !== null && (file.kind === "sql" || createsPostgresDatabase(r.flags));
  const finish =
    file || reservationId != null
      ? await beginMockRestore(mockRestoreTarget(p, r.database, wholeProfile), reservationId, p)
      : null;
  try {
    return await executeBackup(r, p, file, send, job, tables);
  } finally {
    finish?.();
  }
}

function createsPostgresDatabase(flags: readonly string[]): boolean {
  for (const flag of flags) {
    const words = flag.matchAll(/(?:[^\s"'\\]|"(?:[^"\\]|\\.)*"|'[^']*'|\\.)+/gs);
    for (const [word] of words) {
      const arg = word.replace(
        /"((?:[^"\\]|\\.)*)"|'([^']*)'|\\(.)/gs,
        (_, double, single, escaped) => double?.replace(/\\(.)/gs, "$1") ?? single ?? escaped,
      );
      if (arg.startsWith("--")) {
        if (arg.length > 2 && "create".startsWith(arg.slice(2))) return true;
      } else if (arg.startsWith("-") && arg.includes("C")) return true;
    }
  }
  return false;
}

async function executeBackup(
  r: BackupJobRequest,
  p: ConnectionProfile,
  file: RestoreFileInfo | null,
  send: (event: BackupEvent) => void,
  job: MockTransferJob,
  mysqlTableNames: string[] | undefined,
) {
  mockCheckHostKey(p.id, p.ssh);
  const started = performance.now();
  const steps = mockLatency === 0 ? 4 : 12;
  const delay = mockLatency === 0 ? 5 : 160;
  const total = file ? file.size : null;
  const finalBytes = file ? file.size : r.gzip ? 184_320 : 1_258_291;
  const tool = r.binaryPath.split("/").pop() ?? "";
  const path = r.path;
  send({ event: "started", data: { command: commandLine(r, p, mysqlTableNames), path } });
  for (let i = 1; i <= steps; i++) {
    await sleep(delay);
    if (job.cancelled) mockError("CANCELLED", "cancelled");
    const lines: BackupLogLine[] = [];
    if (i === 1 && p.ssh) lines.push(info("Connecting through the SSH tunnel on 127.0.0.1:50123"));
    if (r.flags.some((f) => f === "--verbose" || f === "-v")) {
      lines.push(
        err(
          `${tool}: ${r.kind === "backup" ? "dumping" : "restoring"} contents of table "public.table_${i}"`,
        ),
      );
    }
    if (i === Math.ceil(steps / 2) && file?.name.includes("broken")) {
      lines.push(err(`psql:<stdin>:${i * 40}: ERROR:  relation "users" already exists`));
      if (r.flags.includes("-v ON_ERROR_STOP=1")) {
        send({ event: "log", data: { lines } });
        mockError(
          "DB_ERROR",
          `${tool} failed: psql:<stdin>:${i * 40}: ERROR:  relation "users" already exists`,
        );
      }
    }
    if (lines.length) send({ event: "log", data: { lines } });
    send({ event: "progress", data: { bytes: Math.round((finalBytes * i) / steps), total } });
  }
  if (p.driver === "mysql" && r.database === "sys" && r.kind === "backup") {
    send({
      event: "log",
      data: {
        lines: [
          err(
            "mysqldump: Got error: 1044: Access denied for user 'root'@'%' to database 'sys' when using LOCK TABLES",
          ),
        ],
      },
    });
    mockError(
      "DB_ERROR",
      "mysqldump failed: Got error: 1044: Access denied for user 'root'@'%' to database 'sys' when using LOCK TABLES",
    );
  }
  if (r.kind === "backup") sourceRevisions.set(path, crypto.randomUUID());
  const errors = file?.name.includes("broken") ? 1 : 0;
  return {
    path,
    bytes: finalBytes,
    durationMs: Math.max(1, Math.round(performance.now() - started)),
    errors,
  } satisfies BackupJobResult;
}

const trackedBackupRun = backups.track(runBackup);

registerMock("backup_run", (args) => {
  if (args.mysqlTableNames != null)
    mockError(
      "UNSUPPORTED",
      "Restart Tabler with the latest build before backing up selected MySQL tables.",
    );
  return trackedBackupRun(args);
});

registerMock("backup_run_mysql_tables", (args) => {
  if (
    !Array.isArray(args.mysqlTableNames) ||
    args.mysqlTableNames.some((n) => typeof n !== "string")
  )
    mockError("INVALID_INPUT", "A MySQL table list is required.");
  return trackedBackupRun(args);
});

registerMock(
  "backup_run_prepared_restore",
  backups.track((args, job) => {
    const req = args.req as BackupJobRequest;
    if (req.kind !== "restore")
      mockError("INVALID_INPUT", "A prepared source is only used for Restore.");
    const files = preparedSources.get(sourcePreparationKey(args.preparationId));
    const file = files?.get(req.path);
    if (!file)
      mockError(
        "INVALID_INPUT",
        "The Restore source is outside this preparation. Review it again.",
      );
    return runBackup({ req, onEvent: args.onEvent, reservationId: args.reservationId }, job, file);
  }),
);

registerMock("backup_cancel", ({ jobId, beforeStart }) => backups.cancel(jobId, beforeStart));

registerMock("backup_copy_sqlite", async ({ profileId, path, expectedUpdatedAt }) => {
  const p = await profileOf(profileId);
  if (p.updatedAt !== expectedUpdatedAt)
    mockError(
      "INVALID_INPUT",
      "The saved connection changed. Review the source and start the backup again.",
    );
  if (p.driver !== "sqlite")
    mockError("INVALID_INPUT", "only SQLite databases are copied as a file");
  if (!String(path ?? "").startsWith("/"))
    mockError("INVALID_INPUT", "the destination path must be absolute");
  return 1_064_960;
});

/** Formulae "Install with Homebrew…" may run (the backend's `brew::valid_formula`). */
const BREW_FORMULA =
  /^(libpq|postgresql@\d{1,2}|mysql-client(@\d{1,2}(\.\d{1,2})?)?|mariadb(@\d{1,2}(\.\d{1,2})?)?)$/;

/** Formulae the mock "opened in Terminal" (tests read them). */
export const mockBrewInstalls: string[] = [];

registerMock("backup_install_with_brew", async ({ formula }) => {
  const f = String(formula ?? "").trim();
  if (!BREW_FORMULA.test(f)) mockError("INVALID_INPUT", `"${f}" is not a formula Tabler installs`);
  await sleep(mockLatency === 0 ? 0 : 200);
  mockBrewInstalls.push(f);
  return null;
});
