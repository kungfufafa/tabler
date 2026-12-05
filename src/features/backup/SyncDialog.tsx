import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CalendarClock, DatabaseBackup, FileUp, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { useConnect, useProfiles } from "@/features/connections/useConnections";
import { openConnectionOf } from "@/features/connections/openProfile";
import { runAdminDdl } from "@/features/admin/run";
import { tablesWithPendingEdits } from "@/features/structure/invalidate";
import { guardJob } from "@/features/backup/guard";
import {
  backupExtension,
  backupTool,
  fileKindLabel,
  formatBytes,
  isDumpDriver,
  loadLastDir,
  pickBinary,
  restoreFileProblem,
  restoreTool,
  saveLastDir,
  type DumpDriver,
} from "@/features/backup/options";
import { pickBackupFolder, pickRestoreFiles } from "@/features/backup/pickers";
import { sanitizeValue } from "@/features/backup/pattern";
import {
  backupKeys,
  inspectBackupTableInventory,
  useBackupTableInventories,
  useBackupTableDependencies,
  useBackupTables,
  useBackupTarget,
  useDumpBinaries,
} from "@/features/backup/useBackupData";
import { refreshRestoredDatabase } from "@/features/backup/store";
import {
  ipc,
  toIpcError,
  type BackupEvent,
  type BackupJobRequest,
  type BackupJobResult,
  type ConnectionProfile,
  type RestoreFileInfo,
  type TableSummary,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { cn } from "@/lib/utils";
import { VersionPicker } from "@/features/backup/VersionPicker";
import {
  SyncScheduleForm,
  SyncSchedulesDialog,
  type SyncScheduleDraft,
} from "./SyncScheduleDialogs";
import {
  scheduledTargetInventoryProblem,
  approvedSyncPlanKey,
  scheduledApprovedSyncPlanKey,
  scheduledSyncPlanProblem,
  type ScheduledSyncOutcome,
  type ScheduledSyncRequest,
  type ApprovedTargetInventory,
  type SyncSchedule,
} from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

type ConflictPolicy = "skip" | "override" | "keepBoth";
type SyncAction = "Create" | "Replace" | "Kept" | "Skip";
type DatabaseSyncRow = { source: string | null; target: string | null; action: SyncAction };
type RestoreSelection = { file: RestoreFileInfo; database: string };
type Progress = { stage: string; bytes: number; total: number | null };
type SyncTableDependency = [
  string,
  string,
  string,
  string,
  "requires" | "partition" | "viewUnsupported",
];
const EMPTY_DATABASES: string[] = [];
const EMPTY_TABLES: TableSummary[] = [];
const EMPTY_DEPENDENCIES: SyncTableDependency[] = [];

const keyOfDatabase = (driver: DumpDriver, value: string) =>
  driver === "mysql" ? value.toLowerCase() : value;
const tableKeyOf = (table: Pick<TableSummary, "schema" | "name">) =>
  (table.schema ?? "") + "\u0000" + table.name;
const dependencyTableKey = (schema: string, name: string) => schema + "\u0000" + name;

function partitionFamily(
  key: string,
  neighbors: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const family = new Set([key]);
  const queue = [key];
  while (queue.length) {
    const current = queue.pop()!;
    for (const neighbor of neighbors.get(current) ?? []) {
      if (family.has(neighbor)) continue;
      family.add(neighbor);
      queue.push(neighbor);
    }
  }
  return family;
}

function addPartitionFamilies(
  keys: Iterable<string>,
  neighbors: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const expanded = new Set<string>();
  for (const key of keys) {
    for (const member of partitionFamily(key, neighbors)) expanded.add(member);
  }
  return expanded;
}

function requiredTableClosure(
  selected: Iterable<string>,
  required: ReadonlyMap<string, readonly string[]>,
  partitionNeighbors: ReadonlyMap<string, readonly string[]>,
): Set<string> {
  const closure = addPartitionFamilies(selected, partitionNeighbors);
  const queue = [...closure];
  while (queue.length) {
    const current = queue.pop()!;
    for (const dependency of required.get(current) ?? []) {
      for (const member of partitionFamily(dependency, partitionNeighbors)) {
        if (closure.has(member)) continue;
        closure.add(member);
        queue.push(member);
      }
    }
  }
  return closure;
}
const sameTable = (a: TableSummary, b: TableSummary) => tableKeyOf(a) === tableKeyOf(b);
const displayTable = (table: TableSummary) =>
  table.schema ? table.schema + "." + table.name : table.name;
const joinPath = (dir: string, file: string) =>
  dir.replace(/[\\/]+$/, "") + (dir.includes("\\") && !dir.includes("/") ? "\\" : "/") + file;
const pgPatternName = (value: string) => '"' + value.replace(/"/g, '""') + '"';

function targetHasDatabase(
  driver: DumpDriver,
  databases: readonly string[],
  name: string,
): boolean {
  return databases.some(
    (database) => keyOfDatabase(driver, database) === keyOfDatabase(driver, name),
  );
}

function targetTableSignatures(tables: readonly TableSummary[]): string[] {
  return tables.map((table) => JSON.stringify([table.schema ?? "", table.name, table.kind])).sort();
}

function planDatabaseSync(
  driver: DumpDriver,
  sourceDatabases: readonly string[],
  targetDatabases: readonly string[],
  policy: ConflictPolicy,
): DatabaseSyncRow[] {
  const targetByKey = new Map(targetDatabases.map((name) => [keyOfDatabase(driver, name), name]));
  const used = new Set(targetByKey.keys());
  const rows: DatabaseSyncRow[] = [];
  const matched = new Set<string>();
  for (const source of sourceDatabases) {
    const key = keyOfDatabase(driver, source);
    const existing = targetByKey.get(key);
    if (!existing) {
      used.add(key);
      rows.push({ source, target: source, action: "Create" });
    } else {
      matched.add(key);
      if (policy === "skip") rows.push({ source, target: existing, action: "Skip" });
      else if (policy === "override") rows.push({ source, target: existing, action: "Replace" });
      else {
        let name = source + "_copy";
        let suffix = 2;
        while (used.has(keyOfDatabase(driver, name))) name = source + "_copy" + suffix++;
        used.add(keyOfDatabase(driver, name));
        rows.push({ source, target: name, action: "Create" });
        rows.push({ source: null, target: existing, action: "Kept" });
      }
    }
  }
  for (const target of targetDatabases) {
    const key = keyOfDatabase(driver, target);
    if (
      !matched.has(key) &&
      !rows.some((row) => row.target !== null && keyOfDatabase(driver, row.target) === key)
    )
      rows.push({ source: null, target, action: "Kept" });
  }
  return rows;
}

function syncBackupFlags(
  driver: DumpDriver,
  database: string,
  tables: readonly TableSummary[] | null,
  allTables: readonly TableSummary[],
): string[] {
  if (driver === "postgres") {
    const flags = ["--format=plain", "--no-owner", "--no-privileges", "--clean", "--if-exists"];
    if (tables) {
      for (const table of tables) {
        const pattern = table.schema
          ? pgPatternName(table.schema) + "." + pgPatternName(table.name)
          : pgPatternName(table.name);
        flags.push("--table=" + pattern);
      }
    }
    return flags;
  }
  const flags = ["--single-transaction", "--add-drop-table"];
  if (!tables) flags.push("--routines", "--events", "--triggers");
  else {
    const selected = new Set(tables.map(tableKeyOf));
    for (const table of allTables) {
      if (!selected.has(tableKeyOf(table)))
        flags.push("--ignore-table=" + database + "." + table.name);
    }
  }
  return flags;
}

function dumpName(database: string, extension: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return sanitizeValue(database) + "_" + stamp + extension;
}

function profileLabel(profile: ConnectionProfile): string {
  return profile.name + " · " + profile.driver;
}

class OperationCancelled extends Error {}

function isOperationCancelled(error: unknown): boolean {
  return error instanceof OperationCancelled || toIpcError(error).code === "CANCELLED";
}

function inventoryError(error: unknown): string | null {
  return error ? toIpcError(error).message : null;
}

export function SyncDialog({
  open,
  onOpenChange,
  initialProfileId,
  scheduledSync = null,
  onScheduledComplete,
  onRunNowSchedule,
  windowed = false,
  onNativeReady,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialProfileId: string | null;
  scheduledSync?: ScheduledSyncRequest | null;
  onScheduledComplete?: (request: ScheduledSyncRequest, outcome: ScheduledSyncOutcome) => void;
  onRunNowSchedule?: (schedule: SyncSchedule) => void;
  windowed?: boolean;
  onNativeReady?: () => void;
}) {
  const qc = useQueryClient();
  const connect = useConnect();
  const profilesQuery = useProfiles();
  const addSchedule = useSyncScheduleStore((state) => state.add);
  const profiles = useMemo(
    () => (profilesQuery.data ?? []).filter((profile) => isDumpDriver(profile.driver)),
    [profilesQuery.data],
  );
  const [sourceId, setSourceId] = useState(
    scheduledSync?.schedule.sourceProfileId ?? initialProfileId ?? "",
  );
  const [targetId, setTargetId] = useState(scheduledSync?.schedule.targetProfileId ?? "");
  const [selectedDatabases, setSelectedDatabases] = useState<string[] | null>(
    scheduledSync ? [...scheduledSync.schedule.sourceDatabases] : null,
  );
  const [policy, setPolicy] = useState<ConflictPolicy>(
    scheduledSync?.schedule.conflictPolicy ?? "skip",
  );
  const [scope, setScope] = useState<"database" | "tables">("database");
  const [selectedTableKeys, setSelectedTableKeys] = useState<string[] | null>(null);
  const [restoreMode, setRestoreMode] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState<RestoreSelection[]>([]);
  const [recoveryFolder, setRecoveryFolder] = useState<string | null>(
    scheduledSync?.schedule.recoveryFolder ?? null,
  );
  const [restoreFolder, setRestoreFolder] = useState<string | null>(null);
  const [acknowledged, setAcknowledged] = useState(scheduledSync !== null);
  const [sourceBinaryPath, setSourceBinaryPath] = useState<string | null>(null);
  const [targetBinaryPath, setTargetBinaryPath] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState<Progress | null>(null);
  const [activeJobId, setActiveJobId] = useState<string | null>(null);
  const [scheduleFormOpen, setScheduleFormOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const closeGuardRef = useRef({ busy, scheduledSync, onOpenChange });
  closeGuardRef.current = { busy, scheduledSync, onOpenChange };
  const jobId = useRef<string | null>(null);
  const scheduledRunReported = useRef<string | null>(null);
  const scheduledStart = useRef<() => void>(() => undefined);
  const scheduledCompletion = useRef<(outcome: ScheduledSyncOutcome) => void>(() => undefined);

  useEffect(() => {
    if (!windowed) return;
    let gone = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const stop = await getCurrentWindow().onCloseRequested((event) => {
        event.preventDefault();
        if (closeGuardRef.current.busy || closeGuardRef.current.scheduledSync !== null) {
          toast.warning("Sync is still active", {
            description: "Wait for Sync to finish before closing this window.",
          });
          return;
        }
        closeGuardRef.current.onOpenChange(false);
      });
      if (gone) stop();
      else {
        unlisten = stop;
        onNativeReady?.();
      }
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [windowed, onNativeReady]);

  const source = scheduledSync
    ? (profiles.find((profile) => profile.id === sourceId) ?? null)
    : (profiles.find((profile) => profile.id === sourceId) ?? profiles[0] ?? null);
  const target = scheduledSync
    ? (profiles.find((profile) => profile.id === targetId) ?? null)
    : (profiles.find((profile) => profile.id === targetId) ??
      profiles.find((profile) => profile.id !== source?.id) ??
      profiles[0] ??
      null);
  const sourceTarget = useBackupTarget(source);
  const targetTarget = useBackupTarget(target);
  const sourceDatabases = sourceTarget.data?.databases ?? EMPTY_DATABASES;
  const targetDatabases = targetTarget.data?.databases ?? EMPTY_DATABASES;
  const defaultSourceDatabase =
    source?.database && sourceDatabases.includes(source.database)
      ? source.database
      : sourceTarget.data?.currentDatabase &&
          sourceDatabases.includes(sourceTarget.data.currentDatabase)
        ? sourceTarget.data.currentDatabase
        : (sourceDatabases[0] ?? null);
  const selectedSourceDatabases = (
    selectedDatabases ?? (defaultSourceDatabase ? [defaultSourceDatabase] : [])
  ).filter((name) => sourceDatabases.includes(name));
  const multiDatabase = selectedSourceDatabases.length > 1;
  const driver: DumpDriver | null = restoreMode
    ? target && isDumpDriver(target.driver)
      ? target.driver
      : null
    : source && target && source.driver === target.driver && isDumpDriver(source.driver)
      ? source.driver
      : null;
  const databaseRows = useMemo(
    () =>
      driver && !restoreMode
        ? planDatabaseSync(driver, selectedSourceDatabases, targetDatabases, policy)
        : [],
    [driver, restoreMode, selectedSourceDatabases, targetDatabases, policy],
  );
  const scheduleInventoryDatabases = useMemo(
    () =>
      scheduleFormOpen || scheduledSync
        ? [
            ...new Set(
              databaseRows.flatMap((row) =>
                row.action === "Replace" && row.target !== null ? [row.target] : [],
              ),
            ),
          ]
        : [],
    [databaseRows, scheduleFormOpen, scheduledSync],
  );
  const scheduleInventoryQueries = useBackupTableInventories(target, scheduleInventoryDatabases);
  const scheduleInventoryPending = scheduleInventoryQueries.some(
    (query) => query.isPending || query.isFetching,
  );
  const scheduleInventoryError =
    scheduleInventoryQueries.find((query) => query.error)?.error ?? null;
  const currentApprovedTargetTables: ApprovedTargetInventory[] = scheduleInventoryDatabases.flatMap(
    (database, index) => {
      const tables = scheduleInventoryQueries[index]?.data;
      return tables ? [{ database, tables: targetTableSignatures(tables) }] : [];
    },
  );
  const workRows = databaseRows.filter(
    (row) =>
      row.source !== null &&
      row.target !== null &&
      (row.action === "Create" || row.action === "Replace"),
  );
  const singleSyncRow =
    selectedSourceDatabases.length === 1
      ? (databaseRows.find((row) => row.source === selectedSourceDatabases[0]) ?? null)
      : null;
  const sourceDatabase = selectedSourceDatabases.length === 1 ? selectedSourceDatabases[0]! : null;
  const targetDatabase = singleSyncRow?.target ?? null;
  const targetDatabaseExists =
    driver !== null &&
    targetDatabase !== null &&
    targetHasDatabase(driver, targetDatabases, targetDatabase);
  const sourceTablesQuery = useBackupTables(source, sourceDatabase);
  const targetTablesQuery = useBackupTables(target, targetDatabaseExists ? targetDatabase : null);
  const sourceDependenciesQuery = useBackupTableDependencies(
    source,
    sourceDatabase,
    !restoreMode && scope === "tables",
  );
  const sourceTables = sourceTablesQuery.data ?? EMPTY_TABLES;
  const targetTables = targetTablesQuery.data ?? EMPTY_TABLES;
  const sourceDependencies = sourceDependenciesQuery.data ?? EMPTY_DEPENDENCIES;
  const dependencyGraph = useMemo(() => {
    const partitionNeighbors = new Map<string, string[]>();
    const requiredNeighbors = new Map<string, string[]>();
    for (const [fromSchema, fromName, toSchema, toName, kind] of sourceDependencies) {
      if (kind === "viewUnsupported") continue;
      const from = dependencyTableKey(fromSchema, fromName);
      const to = dependencyTableKey(toSchema, toName);
      const graph = kind === "partition" ? partitionNeighbors : requiredNeighbors;
      const neighbors = graph.get(from) ?? [];
      neighbors.push(to);
      graph.set(from, neighbors);
      if (kind === "partition") {
        const reverse = partitionNeighbors.get(to) ?? [];
        reverse.push(from);
        partitionNeighbors.set(to, reverse);
      }
    }
    return { partitionNeighbors, requiredNeighbors };
  }, [sourceDependencies]);
  const selectedTableKeySet = addPartitionFamilies(
    selectedTableKeys ?? sourceTables.map(tableKeyOf),
    dependencyGraph.partitionNeighbors,
  );
  const selectedTables = sourceTables.filter((table) => selectedTableKeySet.has(tableKeyOf(table)));
  const sourceTableByKey = new Map(sourceTables.map((table) => [tableKeyOf(table), table]));
  const dependencyClosureKeys = requiredTableClosure(
    selectedTableKeySet,
    dependencyGraph.requiredNeighbors,
    dependencyGraph.partitionNeighbors,
  );
  const missingDependencyKeys = [...dependencyClosureKeys].filter(
    (key) => !selectedTableKeySet.has(key),
  );
  const missingDependencyTables = missingDependencyKeys.flatMap((key) => {
    const table = sourceTableByKey.get(key);
    return table ? [table] : [];
  });
  const unavailableDependencyNames = missingDependencyKeys
    .filter((key) => !sourceTableByKey.has(key))
    .map((key) => key.replace("\u0000", "."));
  const selectedViewDependenciesUnverified =
    sourceDependencies.some(([, , , , kind]) => kind === "viewUnsupported") &&
    selectedTables.some((table) => table.kind === "view" || table.kind === "materializedView");
  const tableHasReplacement = selectedTables.some((table) =>
    targetTables.some((candidate) => sameTable(table, candidate)),
  );
  const binariesQuery = useDumpBinaries(driver);
  const binaries = binariesQuery.data ?? [];
  const sourceDumpBinary =
    !restoreMode && driver && source && source.driver === driver
      ? pickBinary(
          binaries,
          backupTool(driver),
          sourceTarget.data?.server ?? null,
          sourceBinaryPath,
        )
      : null;
  const syncRestoreBinary =
    driver && target
      ? pickBinary(
          binaries,
          restoreTool(driver, "sql"),
          targetTarget.data?.server ?? null,
          targetBinaryPath,
        )
      : null;
  const targetRecoveryBinary =
    driver && target
      ? pickBinary(binaries, backupTool(driver), targetTarget.data?.server ?? null, null)
      : null;
  const restoreProblem = restoreMode
    ? (restoreFiles.find(
        (selection) =>
          !selection.database.trim() ||
          !driver ||
          restoreFileProblem(driver, selection.file) !== null,
      ) ?? null)
    : null;
  const duplicateRestoreTarget = (() => {
    if (!driver) return false;
    const names = restoreFiles.map((selection) => keyOfDatabase(driver, selection.database.trim()));
    return new Set(names).size !== names.length;
  })();
  const planNeedsRecovery = workRows.some((row) => row.action === "Replace");
  const scheduleHasCreate = workRows.some((row) => row.action === "Create");
  const restoreNeedsRecovery =
    driver !== null &&
    restoreFiles.some((selection) =>
      targetHasDatabase(driver, targetDatabases, selection.database.trim()),
    );
  const needsRecovery = restoreMode ? restoreNeedsRecovery : planNeedsRecovery;
  const needsAcknowledgement = restoreMode
    ? restoreNeedsRecovery
    : planNeedsRecovery || (scope === "tables" && tableHasReplacement);
  const sourceError = sourceTarget.error ? inventoryError(sourceTarget.error) : null;
  const targetError = targetTarget.error ? inventoryError(targetTarget.error) : null;
  const isLoading =
    profilesQuery.isPending ||
    (source !== null && sourceTarget.isPending) ||
    (target !== null && targetTarget.isPending) ||
    (scheduledSync !== null && scheduleInventoryPending) ||
    (!restoreMode && sourceDatabase !== null && sourceTablesQuery.isPending) ||
    (!restoreMode &&
      scope === "tables" &&
      sourceDatabase !== null &&
      sourceDependenciesQuery.isPending) ||
    (!restoreMode && targetDatabaseExists && targetTablesQuery.isPending) ||
    (driver !== null && binariesQuery.isPending);
  const databaseSelfSyncProblem =
    driver &&
    !restoreMode &&
    source?.id === target?.id &&
    workRows.some(
      (row) =>
        row.source !== null &&
        row.target !== null &&
        keyOfDatabase(driver, row.source) === keyOfDatabase(driver, row.target),
    )
      ? "A database cannot replace itself on the same connection. Choose Skip or Keep Both."
      : null;
  const mysqlTableNameProblem =
    driver === "mysql" &&
    scope === "tables" &&
    selectedTables.some((table) => table.name.includes("."));
  const scheduledInventoryProblem =
    scheduledSync && driver && !scheduleInventoryPending
      ? scheduleInventoryError
        ? "Could not inspect target tables: " +
          (inventoryError(scheduleInventoryError) ?? "Unknown error")
        : scheduledTargetInventoryProblem(
            driver,
            scheduledSync.schedule,
            currentApprovedTargetTables,
          )
      : null;
  const scheduledPlanProblem =
    scheduledSync && driver && sourceTarget.data && targetTarget.data
      ? (scheduledSyncPlanProblem(
          driver,
          scheduledSync.schedule,
          sourceTarget.data.databases,
          targetTarget.data.databases,
        ) ??
        scheduledInventoryProblem ??
        (approvedSyncPlanKey(databaseRows) === scheduledApprovedSyncPlanKey(scheduledSync.schedule)
          ? null
          : "The approved database plan changed. Review and approve this schedule again."))
      : null;

  const canSync =
    !restoreMode &&
    driver !== null &&
    source !== null &&
    target !== null &&
    selectedSourceDatabases.length > 0 &&
    sourceTarget.data !== undefined &&
    targetTarget.data !== undefined &&
    !isLoading &&
    !sourceError &&
    !targetError &&
    sourceDumpBinary !== null &&
    syncRestoreBinary !== null &&
    (!needsRecovery || targetRecoveryBinary !== null) &&
    workRows.length > 0 &&
    scheduledPlanProblem === null &&
    !(scope === "tables" && (multiDatabase || selectedTables.length === 0)) &&
    !mysqlTableNameProblem &&
    !databaseSelfSyncProblem &&
    (scope !== "tables" ||
      (sourceTablesQuery.data !== undefined &&
        !sourceTablesQuery.error &&
        sourceDependenciesQuery.data !== undefined &&
        !sourceDependenciesQuery.error &&
        missingDependencyKeys.length === 0 &&
        (!targetDatabaseExists ||
          (targetTablesQuery.data !== undefined && !targetTablesQuery.error)))) &&
    (!needsRecovery || recoveryFolder !== null) &&
    (!needsAcknowledgement || acknowledged) &&
    !busy;
  const canSchedule =
    !scheduledSync &&
    !restoreMode &&
    scope === "database" &&
    driver !== null &&
    source !== null &&
    target !== null &&
    sourceTarget.data !== undefined &&
    targetTarget.data !== undefined &&
    !isLoading &&
    !sourceError &&
    !targetError &&
    sourceDumpBinary !== null &&
    syncRestoreBinary !== null &&
    (!planNeedsRecovery || targetRecoveryBinary !== null) &&
    (!planNeedsRecovery || recoveryFolder !== null) &&
    policy === "override" &&
    workRows.length === selectedSourceDatabases.length &&
    workRows.length > 0 &&
    workRows.every((row) => row.action === "Create" || row.action === "Replace") &&
    (!planNeedsRecovery || acknowledged) &&
    scheduledPlanProblem === null &&
    !databaseSelfSyncProblem &&
    !busy;
  const canRestore =
    restoreMode &&
    driver !== null &&
    target !== null &&
    targetTarget.data !== undefined &&
    !isLoading &&
    !targetError &&
    (!needsRecovery || targetRecoveryBinary !== null) &&
    restoreFiles.length > 0 &&
    restoreProblem === null &&
    restoreFiles.every(
      (selection) =>
        driver !== null &&
        pickBinary(
          binaries,
          restoreTool(driver, selection.file.kind),
          targetTarget.data?.server ?? null,
          targetBinaryPath,
        ) !== null,
    ) &&
    !duplicateRestoreTarget &&
    (!needsRecovery || restoreFolder !== null) &&
    (!needsAcknowledgement || acknowledged) &&
    !busy;

  const setSource = (id: string) => {
    setSourceId(id);
    setSelectedDatabases(null);
    setSelectedTableKeys(null);
    setAcknowledged(false);
  };
  const setTarget = (id: string) => {
    setTargetId(id);
    setAcknowledged(false);
  };
  const toggleDatabase = (database: string, checked: boolean) => {
    const current = new Set(selectedSourceDatabases);
    if (checked) current.add(database);
    else current.delete(database);
    setSelectedDatabases([...current]);
    setScope("database");
    setSelectedTableKeys(null);
    setAcknowledged(false);
  };
  const toggleTable = (table: TableSummary, checked: boolean) => {
    const current = new Set(selectedTableKeySet);
    const family = partitionFamily(tableKeyOf(table), dependencyGraph.partitionNeighbors);
    for (const key of family) {
      if (checked) current.add(key);
      else current.delete(key);
    }
    setSelectedTableKeys([...current]);
    setAcknowledged(false);
  };
  const addMissingDependencies = () => {
    setSelectedTableKeys([...dependencyClosureKeys]);
    setAcknowledged(false);
  };

  const runCommand = async ({
    mode,
    profile,
    database,
    binaryPath,
    flags,
    path,
    label,
  }: {
    mode: "backup" | "restore";
    profile: ConnectionProfile;
    database: string;
    binaryPath: string;
    flags: string[];
    path: string;
    label: string;
  }): Promise<BackupJobResult> => {
    const allowed = await guardJob(profile, {
      kind: "operation",
      label,
      write: mode === "restore",
    });
    if (!allowed) throw new OperationCancelled();
    const currentJobId = crypto.randomUUID();
    jobId.current = currentJobId;
    setActiveJobId(currentJobId);
    setProgress({ stage: label, bytes: 0, total: null });
    const request: BackupJobRequest = {
      jobId: currentJobId,
      kind: mode,
      profileId: profile.id,
      database,
      binaryPath,
      flags,
      gzip: false,
      path,
    };
    try {
      const result = await ipc.backup.run(request, (event: BackupEvent) => {
        if (event.event === "progress")
          setProgress((current) =>
            current ? { ...current, bytes: event.data.bytes, total: event.data.total } : current,
          );
      });
      if (result.errors > 0)
        throw new Error(label + " finished with " + result.errors + " reported error(s).");
      return result;
    } finally {
      jobId.current = null;
      setActiveJobId(null);
    }
  };

  const ensureTargetConnection = async (profile: ConnectionProfile): Promise<string> => {
    const existing =
      openConnectionOf(profile.id, profile.database, true) ?? openConnectionOf(profile.id);
    if (existing) return existing;
    const previous = useConnectionsStore.getState().activeId;
    try {
      const connected = await connect.mutateAsync(profile.id);
      return connected.connectionId;
    } finally {
      useConnectionsStore.getState().setActive(previous);
    }
  };

  const createTargetDatabase = async (profile: ConnectionProfile, database: string) => {
    const connectionId = await ensureTargetConnection(profile);
    const result = await runAdminDdl(qc, connectionId, {
      op: "createDatabase",
      name: database,
      encoding: null,
      collation: null,
      template: null,
    });
    if (result.status === "done") return;
    if (result.status === "failed") throw new Error(result.error.message);
    throw new OperationCancelled();
  };

  const checkPendingEdits = (profile: ConnectionProfile, database: string) => {
    const connections = Object.values(useConnectionsStore.getState().byId).filter(
      (connection) =>
        connection.info.profileId === profile.id && connection.info.currentDatabase === database,
    );
    return connections.flatMap((connection) =>
      tablesWithPendingEdits(connection.info.connectionId),
    );
  };

  const sync = async () => {
    if (!canSync || !driver || !source || !target || !sourceDumpBinary || !syncRestoreBinary)
      return;
    setBusy(true);
    const synced: string[] = [];
    const recoveryPaths: string[] = [];
    const leftoverDumpPaths: string[] = [];
    const approvedTargetTables: ApprovedTargetInventory[] = [];
    let verifyingTargetInventory = false;
    let outcome: ScheduledSyncOutcome = { status: "cancelled", details: "The sync was cancelled." };
    try {
      const tablesToCopy = scope === "tables" ? selectedTables : null;
      for (const row of workRows) {
        if (!row.source || !row.target) continue;
        if (row.action === "Replace") {
          const pending = checkPendingEdits(target, row.target);
          if (pending.length) {
            const names = [...new Set(pending.map((table) => table.name))];
            throw new Error(
              "Commit or discard staged edits in target " +
                names.slice(0, 6).join(", ") +
                " before syncing.",
            );
          }
        }
        const tempPath = await ipc.backup.syncTempPath(driver);
        try {
          const dumpFlags = syncBackupFlags(driver, row.source, tablesToCopy, sourceTables);
          await runCommand({
            mode: "backup",
            profile: source,
            database: row.source,
            binaryPath: sourceDumpBinary.path,
            flags: dumpFlags,
            path: tempPath,
            label: "Dumping " + row.source,
          });
          const file = await ipc.backup.inspectFile(tempPath);
          if (row.action === "Replace" && recoveryFolder) {
            const recoveryFlags =
              driver === "postgres"
                ? ["--format=custom", "--no-owner", "--no-privileges"]
                : ["--single-transaction", "--routines", "--events", "--triggers"];
            const recoveryPath = joinPath(
              recoveryFolder,
              dumpName(row.target, driver === "postgres" ? ".dump" : ".sql"),
            );
            const backup = await runCommand({
              mode: "backup",
              profile: target,
              database: row.target,
              binaryPath: targetRecoveryBinary!.path,
              flags: recoveryFlags,
              path: recoveryPath,
              label: "Backing up target " + row.target,
            });
            recoveryPaths.push(backup.path);
          } else if (row.action === "Create") {
            await createTargetDatabase(target, row.target);
            void qc.invalidateQueries({ queryKey: backupKeys.target(target.id) });
          }
          const restoreBinary = pickBinary(
            binaries,
            restoreTool(driver, file.kind),
            targetTarget.data?.server ?? null,
            targetBinaryPath,
          );
          if (!restoreBinary) throw new Error("The required restore tool is not installed.");
          await runCommand({
            mode: "restore",
            profile: target,
            database: row.target,
            binaryPath: restoreBinary.path,
            flags: driver === "postgres" ? ["--single-transaction", "-v", "ON_ERROR_STOP=1"] : [],
            path: file.path,
            label: "Restoring " + row.target,
          });
          synced.push(row.source + " → " + row.target);
          await refreshRestoredDatabase(qc, target, row.target);
          if (scheduledSync) {
            verifyingTargetInventory = true;
            const tables = await inspectBackupTableInventory(target, row.target);
            approvedTargetTables.push({
              database: row.target,
              tables: targetTableSignatures(tables),
            });
            verifyingTargetInventory = false;
          }
        } finally {
          await ipc.backup.cleanupSyncDump(tempPath).catch((error) => {
            leftoverDumpPaths.push(tempPath + " (" + toIpcError(error).message + ")");
          });
        }
      }
      const details = [
        synced.join(", "),
        recoveryPaths.length ? "Recovery backups: " + recoveryPaths.join(", ") : null,
      ]
        .filter(Boolean)
        .join("\n");
      toast.success("Database sync completed", { description: details });
      setAcknowledged(false);
      outcome = {
        status: "success",
        details,
        ...(scheduledSync ? { approvedTargetTables } : {}),
      };
    } catch (error) {
      const cancelled = isOperationCancelled(error);
      const message = toIpcError(error).message;
      if (scheduledSync && verifyingTargetInventory) {
        const details =
          (synced.length === workRows.length
            ? "Sync completed"
            : "Sync stopped after partial progress") +
          ", but the target table inventory could not be verified. The schedule was paused.\n" +
          message;
        toast.warning("Sync result needs review", { description: details });
        outcome = { status: "failed", details, pauseSchedule: true };
      } else {
        if (!cancelled) toast.error("Database sync did not complete", { description: message });
        outcome = { status: cancelled ? "cancelled" : "failed", details: message };
      }
    } finally {
      if (leftoverDumpPaths.length)
        outcome.details += "\nTemporary source dumps remain: " + leftoverDumpPaths.join(", ");
      jobId.current = null;
      setActiveJobId(null);
      setProgress(null);
      setBusy(false);
      completeScheduled(outcome);
    }
  };

  const restore = async () => {
    if (!canRestore || !driver || !target) return;
    setBusy(true);
    const restored: string[] = [];
    const recoveryPaths: string[] = [];
    try {
      for (const selection of restoreFiles) {
        const database = selection.database.trim();
        const exists = targetHasDatabase(driver, targetDatabases, database);
        if (exists) {
          const pending = checkPendingEdits(target, database);
          if (pending.length)
            throw new Error("Commit or discard staged edits in " + database + " before restoring.");
          const backupToolBinary = pickBinary(
            binaries,
            backupTool(driver),
            targetTarget.data?.server ?? null,
            null,
          );
          if (!backupToolBinary)
            throw new Error("The target recovery backup tool is not installed.");
          const flags =
            driver === "postgres"
              ? ["--format=custom", "--no-owner", "--no-privileges"]
              : ["--single-transaction", "--routines", "--events", "--triggers"];
          const path = joinPath(
            restoreFolder!,
            dumpName(database, driver === "postgres" ? ".dump" : ".sql"),
          );
          const backup = await runCommand({
            mode: "backup",
            profile: target,
            database,
            binaryPath: backupToolBinary.path,
            flags,
            path,
            label: "Backing up " + database + " before restore",
          });
          recoveryPaths.push(backup.path);
        } else {
          await createTargetDatabase(target, database);
          void qc.invalidateQueries({ queryKey: backupKeys.target(target.id) });
        }
        const tool = restoreTool(driver, selection.file.kind);
        const binary = pickBinary(
          binaries,
          tool,
          targetTarget.data?.server ?? null,
          targetBinaryPath,
        );
        if (!binary) throw new Error("The required restore tool is not installed: " + tool);
        await runCommand({
          mode: "restore",
          profile: target,
          database,
          binaryPath: binary.path,
          flags:
            driver === "postgres"
              ? selection.file.kind === "sql"
                ? ["--single-transaction", "-v", "ON_ERROR_STOP=1"]
                : [
                    "--clean",
                    "--if-exists",
                    "--single-transaction",
                    "--exit-on-error",
                    "--no-owner",
                    "--no-privileges",
                  ]
              : [],
          path: selection.file.path,
          label: "Restoring " + database,
        });
        restored.push(database);
        await refreshRestoredDatabase(qc, target, database);
      }
      const details = [
        "Restored: " + restored.join(", "),
        recoveryPaths.length ? "Recovery backups: " + recoveryPaths.join(", ") : null,
      ]
        .filter(Boolean)
        .join("\n");
      toast.success("Dump restore completed", { description: details });
    } catch (error) {
      const cancelled = isOperationCancelled(error);
      const details = toIpcError(error).message;
      if (!cancelled) toast.error("Dump restore did not complete", { description: details });
    } finally {
      jobId.current = null;
      setActiveJobId(null);
      setProgress(null);
      setBusy(false);
    }
  };

  const saveSourceDump = async () => {
    if (!driver || !source || !sourceDumpBinary || selectedSourceDatabases.length !== 1) return;
    setBusy(true);
    try {
      const folder = await pickBackupFolder(loadLastDir());
      if (!folder) return;
      saveLastDir(folder);
      const tables = scope === "tables" ? selectedTables : null;
      if (scope === "tables" && selectedTables.length === 0) return;
      const path = joinPath(folder, dumpName(sourceDatabase!, backupExtension(driver, [], false)));
      const flags = syncBackupFlags(driver, sourceDatabase!, tables, sourceTables).filter(
        (flag) => !["--clean", "--if-exists", "--add-drop-table"].includes(flag),
      );
      const result = await runCommand({
        mode: "backup",
        profile: source,
        database: sourceDatabase!,
        binaryPath: sourceDumpBinary.path,
        flags,
        path,
        label: "Saving source dump",
      });
      toast.success("Source dump saved", { description: result.path });
    } catch (error) {
      if (!isOperationCancelled(error))
        toast.error("Could not save the source dump", { description: toIpcError(error).message });
    } finally {
      jobId.current = null;
      setActiveJobId(null);
      setProgress(null);
      setBusy(false);
    }
  };

  const chooseRestoreFiles = async () => {
    setBusy(true);
    try {
      const paths = await pickRestoreFiles(loadLastDir());
      if (!paths?.length) return;
      const files = await Promise.all(paths.map((path) => ipc.backup.inspectFile(path)));
      setRestoreFiles(
        files.map((file) => ({
          file,
          database: file.name.replace(/(\.sql\.gz|\.sql|\.dump|\.backup|\.tar)$/i, ""),
        })),
      );
      setRestoreMode(true);
      setScope("database");
      setRestoreFolder(null);
      setAcknowledged(false);
      const first = paths[0];
      if (first)
        saveLastDir(first.slice(0, Math.max(first.lastIndexOf("/"), first.lastIndexOf("\\"))));
    } catch (error) {
      toast.error("Could not inspect dump files", { description: toIpcError(error).message });
    } finally {
      setBusy(false);
    }
  };

  const chooseFolder = async (forRestore: boolean) => {
    try {
      const previous = forRestore ? restoreFolder : recoveryFolder;
      const folder = await pickBackupFolder(previous ?? loadLastDir());
      if (!folder) return;
      if (forRestore) setRestoreFolder(folder);
      else setRecoveryFolder(folder);
      saveLastDir(folder);
    } catch (error) {
      toast.error("Could not choose a folder", { description: toIpcError(error).message });
    }
  };

  const cancel = async () => {
    const current = jobId.current;
    if (!current) return;
    try {
      await ipc.backup.cancel(current);
    } catch (error) {
      toast.error("Could not cancel the running job", { description: toIpcError(error).message });
    }
  };

  const completeScheduled = (outcome: ScheduledSyncOutcome) => {
    if (
      !scheduledSync ||
      !onScheduledComplete ||
      scheduledRunReported.current === scheduledSync.runId
    )
      return;
    scheduledRunReported.current = scheduledSync.runId;
    onScheduledComplete(scheduledSync, outcome);
  };
  scheduledCompletion.current = completeScheduled;

  useEffect(() => {
    if (!open || !scheduledSync || scheduledRunReported.current === scheduledSync.runId) return;
    if (
      profilesQuery.isPending ||
      sourceTarget.isPending ||
      targetTarget.isPending ||
      binariesQuery.isPending
    )
      return;
    if (
      source?.id !== scheduledSync.schedule.sourceProfileId ||
      target?.id !== scheduledSync.schedule.targetProfileId ||
      !driver
    ) {
      scheduledCompletion.current({
        status: "skipped",
        details: "A scheduled connection is missing or uses a different database engine.",
        pauseSchedule: true,
      });
      return;
    }
    if (sourceTarget.error || targetTarget.error) {
      scheduledCompletion.current({
        status: "failed",
        details: toIpcError(sourceTarget.error ?? targetTarget.error).message,
      });
      return;
    }
    if (!sourceTarget.data || !targetTarget.data) {
      scheduledCompletion.current({
        status: "skipped",
        details: "A scheduled connection could not provide its database list.",
        pauseSchedule: true,
      });
      return;
    }
    if (scheduledPlanProblem) {
      scheduledCompletion.current({
        status: "skipped",
        details: scheduledPlanProblem,
        pauseSchedule: true,
      });
      return;
    }
    if (canSync) {
      scheduledStart.current();
      return;
    }
    if (!isLoading) {
      scheduledCompletion.current({
        status: "failed",
        details: "The required dump tools are unavailable or the approved plan has no work.",
      });
    }
  }, [
    open,
    scheduledSync,
    profilesQuery.isPending,
    sourceTarget.isPending,
    sourceTarget.data,
    sourceTarget.error,
    targetTarget.isPending,
    targetTarget.data,
    targetTarget.error,
    binariesQuery.isPending,
    source?.id,
    target?.id,
    driver,
    scheduledPlanProblem,
    canSync,
    isLoading,
  ]);
  scheduledStart.current = () => void sync();

  const createSchedule = async (draft: SyncScheduleDraft) => {
    if (!source || !target || !driver)
      throw new Error("Choose a matching source and target first.");
    if (
      policy !== "override" ||
      workRows.length !== selectedSourceDatabases.length ||
      workRows.length === 0 ||
      workRows.some((row) => row.action !== "Create" && row.action !== "Replace") ||
      (planNeedsRecovery && (recoveryFolder === null || !acknowledged))
    )
      throw new Error("Review the approved database plan and its recovery requirements first.");
    const repeatsCreatedTargets = scheduleHasCreate && draft.frequency !== "once";
    if (
      repeatsCreatedTargets &&
      (!draft.allowCreatedTargetReplacement ||
        draft.recoveryFolder === null ||
        targetRecoveryBinary === null)
    )
      throw new Error(
        "Recurring Create plans need explicit replacement approval, a recovery folder, and the target backup tool.",
      );
    if (scheduleInventoryPending)
      throw new Error("Wait for the target table inventory to finish loading.");
    if (scheduleInventoryError)
      throw new Error(
        "Could not inspect the target tables: " +
          (inventoryError(scheduleInventoryError) ?? "Unknown error"),
      );
    const approvedTargetTables: ApprovedTargetInventory[] = workRows.flatMap((row) => {
      if (row.action !== "Replace" || row.target === null) return [];
      const index = scheduleInventoryDatabases.indexOf(row.target);
      const tables = index >= 0 ? scheduleInventoryQueries[index]?.data : undefined;
      if (!tables) throw new Error("Could not inspect target database " + row.target + ".");
      return [{ database: row.target, tables: targetTableSignatures(tables) }];
    });
    const { allowCreatedTargetReplacement, ...scheduleDraft } = draft;
    const schedule: SyncSchedule = {
      ...scheduleDraft,
      id: crypto.randomUUID(),
      sourceProfileId: source.id,
      targetProfileId: target.id,
      sourceDatabases: [...selectedSourceDatabases],
      conflictPolicy: policy,
      approvedPlan: databaseRows.map(({ source: sourceName, target: targetName, action }) => ({
        source: sourceName,
        target: targetName,
        action,
      })),
      replaceCreatedTargets: allowCreatedTargetReplacement,
      createdTargets: [],
      approvedTargetTables,
      enabled: false,
      nextRunAt: null,
      createdAt: new Date().toISOString(),
      lastRunAt: null,
    };
    await addSchedule(schedule);
    toast.success("Paused schedule created", {
      description: "Review and approve it in Schedules.",
    });
    setSchedulesOpen(true);
  };

  const loadingText = isLoading
    ? "Loading connection details…"
    : driver === null
      ? restoreMode
        ? "Choose a PostgreSQL or MySQL target connection."
        : "Choose connections that use the same database engine."
      : null;

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) => !busy && scheduledSync === null && onOpenChange(next)}
      >
        <DialogContent
          showCloseButton={!windowed}
          className={cn(
            "flex h-[min(44rem,calc(100dvh-3rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1040px,calc(100%-2rem))]",
            windowed && "h-dvh max-h-dvh w-dvw max-w-none rounded-none border-0 sm:max-w-none",
          )}
        >
          <DialogHeader className="shrink-0 gap-1 border-b px-4 py-3 pr-12">
            <DialogTitle className="flex items-center gap-2 text-sm">
              {restoreMode ? (
                <FileUp className="text-brand size-4" />
              ) : (
                <DatabaseBackup className="text-brand size-4" />
              )}
              {restoreMode ? "Restore dump files" : "Sync Database"}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground text-xs">
              {restoreMode
                ? "Restore one or more PostgreSQL or MySQL dump files into mapped databases."
                : "Compare saved connections, review the database plan, then copy selected databases or tables."}
            </DialogDescription>
          </DialogHeader>

          <div className="grid min-h-0 flex-1 grid-cols-[minmax(180px,0.9fr)_minmax(180px,0.9fr)_minmax(320px,1.5fr)]">
            <section className="border-border flex min-h-0 flex-col border-r">
              <div className="border-border border-b px-3 py-2">
                <p className="text-xs font-medium">Source connection</p>
                <Select
                  value={source?.id ?? ""}
                  onValueChange={setSource}
                  disabled={busy || restoreMode || scheduledSync !== null}
                >
                  <SelectTrigger className="mt-1 h-7 text-xs">
                    <SelectValue placeholder="Choose source" />
                  </SelectTrigger>
                  <SelectContent>
                    {profiles.map((profile) => (
                      <SelectItem key={profile.id} value={profile.id}>
                        {profileLabel(profile)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
              <div className="text-muted-foreground border-border flex items-center justify-between border-b px-3 py-2 text-xs">
                <span>Source databases</span>
                <div className="flex gap-1">
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={
                      busy || restoreMode || scheduledSync !== null || !sourceDatabases.length
                    }
                    onClick={() => {
                      setSelectedDatabases([...sourceDatabases]);
                      setScope("database");
                      setAcknowledged(false);
                    }}
                  >
                    All
                  </Button>
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    disabled={
                      busy ||
                      restoreMode ||
                      scheduledSync !== null ||
                      !selectedSourceDatabases.length
                    }
                    onClick={() => {
                      setSelectedDatabases([]);
                      setScope("database");
                      setAcknowledged(false);
                    }}
                  >
                    None
                  </Button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {sourceTarget.isPending && (
                  <QuietStatus delay={350} className="block px-3 py-2">
                    Loading databases
                  </QuietStatus>
                )}
                {sourceError && !restoreMode && (
                  <FormError className="mx-3 my-2">{sourceError}</FormError>
                )}
                {!sourceTarget.isPending &&
                  !sourceError &&
                  sourceDatabases.map((database) => (
                    <label
                      key={database}
                      className="hover:bg-muted/40 flex cursor-pointer items-center gap-2 px-3 py-1.5 text-xs"
                    >
                      <Checkbox
                        checked={selectedSourceDatabases.includes(database)}
                        disabled={busy || restoreMode || scheduledSync !== null}
                        onCheckedChange={(value) => toggleDatabase(database, value === true)}
                      />
                      <span className="truncate font-mono">{database}</span>
                    </label>
                  ))}
                {!sourceTarget.isPending && !sourceError && sourceDatabases.length === 0 && (
                  <p className="text-muted-foreground px-3 py-2 text-xs">No databases found.</p>
                )}
              </div>
              {sourceTarget.data?.server && driver && !restoreMode && (
                <div className="border-border border-t px-3 py-2">
                  <VersionPicker
                    tool={backupTool(driver)}
                    binaries={binaries}
                    selected={sourceDumpBinary}
                    server={sourceTarget.data.server}
                    loading={binariesQuery.isFetching}
                    onSelect={setSourceBinaryPath}
                    onRescan={() => void binariesQuery.refetch()}
                    disabled={busy || scheduledSync !== null}
                  />
                </div>
              )}
            </section>

            <section className="border-border flex min-h-0 flex-col border-r">
              <div className="border-border border-b px-3 py-2">
                <p className="text-xs font-medium">Target connection</p>
                <Select
                  value={target?.id ?? ""}
                  onValueChange={setTarget}
                  disabled={busy || scheduledSync !== null}
                >
                  <SelectTrigger className="mt-1 h-7 text-xs">
                    <SelectValue placeholder="Choose target" />
                  </SelectTrigger>
                  <SelectContent>
                    {profiles.map((profile) => (
                      <SelectItem key={profile.id} value={profile.id}>
                        {profileLabel(profile)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {target?.options.readOnly && (
                  <p className="text-destructive mt-2 text-[10px]">
                    This target connection is read-only.
                  </p>
                )}
              </div>
              <div className="text-muted-foreground border-border border-b px-3 py-2 text-xs">
                Target databases · {targetDatabases.length}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {targetTarget.isPending && (
                  <QuietStatus delay={350} className="block px-3 py-2">
                    Loading databases
                  </QuietStatus>
                )}
                {targetError && <FormError className="mx-3 my-2">{targetError}</FormError>}
                {!targetTarget.isPending &&
                  !targetError &&
                  targetDatabases.map((database) => (
                    <div
                      key={database}
                      className={cn(
                        "px-3 py-1.5 font-mono text-xs",
                        database === targetDatabase && "bg-muted/50",
                      )}
                    >
                      {database}
                    </div>
                  ))}
                {!targetTarget.isPending && !targetError && targetDatabases.length === 0 && (
                  <p className="text-muted-foreground px-3 py-2 text-xs">No databases found.</p>
                )}
              </div>
              {targetTarget.data?.server && driver && (
                <div className="border-border border-t px-3 py-2">
                  <VersionPicker
                    tool={restoreTool(driver, "sql")}
                    binaries={binaries}
                    selected={syncRestoreBinary}
                    server={targetTarget.data.server}
                    loading={binariesQuery.isFetching}
                    onSelect={setTargetBinaryPath}
                    onRescan={() => void binariesQuery.refetch()}
                    disabled={busy || scheduledSync !== null}
                  />
                </div>
              )}
            </section>

            <section className="flex min-h-0 flex-col">
              <div className="border-border flex items-center gap-2 border-b px-3 py-2">
                <span className="text-xs font-medium">Plan</span>
                {!restoreMode && (
                  <>
                    <span className="flex-1" />
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={busy || scheduledSync !== null}
                      onClick={() => setSchedulesOpen(true)}
                    >
                      Schedules…
                    </Button>
                    <Select
                      value={policy}
                      onValueChange={(value) => {
                        setPolicy(value as ConflictPolicy);
                        setAcknowledged(false);
                        setRecoveryFolder(null);
                      }}
                      disabled={busy || scheduledSync !== null}
                    >
                      <SelectTrigger
                        aria-label="Database conflict policy"
                        className="h-7 w-[150px] text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="skip">Skip duplicates</SelectItem>
                        <SelectItem value="override">Replace duplicates</SelectItem>
                        <SelectItem value="keepBoth">Keep both</SelectItem>
                      </SelectContent>
                    </Select>
                  </>
                )}
              </div>

              {restoreMode ? (
                <div className="min-h-0 flex-1 space-y-2 overflow-y-auto px-3 py-3">
                  <div className="flex items-center justify-between">
                    <p className="text-xs font-medium">Dump files</p>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={busy || scheduledSync !== null}
                      onClick={() => void chooseRestoreFiles()}
                    >
                      <FileUp /> Choose files…
                    </Button>
                  </div>
                  {!restoreFiles.length && (
                    <p className="text-muted-foreground text-xs">Choose one or more dump files.</p>
                  )}
                  {restoreFiles.map((selection, index) => (
                    <div key={selection.file.path} className="space-y-1.5 rounded-md border p-2">
                      <div className="flex min-w-0 items-center justify-between gap-2">
                        <span
                          className="min-w-0 truncate font-mono text-xs"
                          title={selection.file.path}
                        >
                          {selection.file.name}
                        </span>
                        <span className="text-muted-foreground shrink-0 text-[10px]">
                          {fileKindLabel(selection.file)} · {formatBytes(selection.file.size)}
                        </span>
                      </div>
                      <Input
                        aria-label={"Target database for " + selection.file.name}
                        value={selection.database}
                        onChange={(event) => {
                          const next = [...restoreFiles];
                          next[index] = { ...selection, database: event.target.value };
                          setRestoreFiles(next);
                          setAcknowledged(false);
                        }}
                        disabled={busy || scheduledSync !== null}
                        spellCheck={false}
                        className="h-7 font-mono text-xs"
                      />
                    </div>
                  ))}
                  {restoreProblem && (
                    <FormError>
                      {!restoreProblem.database.trim()
                        ? "Enter a target database for every dump."
                        : driver
                          ? restoreFileProblem(driver, restoreProblem.file)
                          : "Choose a compatible target connection."}
                    </FormError>
                  )}
                  {duplicateRestoreTarget && (
                    <FormError>Each dump must map to a different target database.</FormError>
                  )}
                  {needsRecovery && (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={() => void chooseFolder(true)}
                        disabled={busy || scheduledSync !== null}
                      >
                        Choose recovery folder…
                      </Button>
                      <span
                        className="text-muted-foreground min-w-0 truncate text-[10px]"
                        title={restoreFolder ?? undefined}
                      >
                        {restoreFolder ?? "A backup is made before each replacement."}
                      </span>
                    </div>
                  )}
                  {needsAcknowledgement && (
                    <label className="border-destructive/30 bg-destructive/5 flex items-start gap-2 rounded-md border px-2 py-2 text-xs">
                      <Checkbox
                        checked={acknowledged}
                        onCheckedChange={(value) => setAcknowledged(value === true)}
                        disabled={busy || scheduledSync !== null}
                      />
                      <span>
                        Replace existing target databases after creating the recovery backup.
                      </span>
                    </label>
                  )}
                </div>
              ) : (
                <div className="min-h-0 flex-1 overflow-y-auto px-3 py-3">
                  {loadingText && <p className="text-muted-foreground text-xs">{loadingText}</p>}
                  {!loadingText && (
                    <>
                      <div className="mb-3 flex items-center gap-2">
                        <Button
                          type="button"
                          size="xs"
                          variant={scope === "database" ? "default" : "outline"}
                          disabled={busy || multiDatabase || scheduledSync !== null}
                          onClick={() => {
                            setScope("database");
                            setAcknowledged(false);
                          }}
                        >
                          Whole database
                        </Button>
                        <Button
                          type="button"
                          size="xs"
                          variant={scope === "tables" ? "default" : "outline"}
                          disabled={
                            busy ||
                            multiDatabase ||
                            selectedSourceDatabases.length !== 1 ||
                            scheduledSync !== null
                          }
                          onClick={() => {
                            setScope("tables");
                            setAcknowledged(false);
                          }}
                        >
                          Selected tables
                        </Button>
                        {multiDatabase && (
                          <span className="text-muted-foreground text-[10px]">
                            Choose one database for table sync.
                          </span>
                        )}
                      </div>
                      {databaseRows.length > 0 && (
                        <div className="mb-3 space-y-1">
                          <p className="text-muted-foreground text-[10px] font-medium tracking-wide uppercase">
                            Database mapping
                          </p>
                          {databaseRows.map((row, index) => (
                            <div
                              key={(row.source ?? "target") + ":" + (row.target ?? index)}
                              className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)_auto] items-center gap-1 rounded border px-2 py-1 text-[10px]"
                            >
                              <span className="truncate font-mono">{row.source ?? "—"}</span>
                              <ArrowRight className="text-muted-foreground size-3" />
                              <span className="truncate font-mono">{row.target ?? "—"}</span>
                              <span
                                className={cn(
                                  "shrink-0 rounded px-1 py-0.5",
                                  row.action === "Replace" && "bg-destructive/10 text-destructive",
                                  row.action === "Create" && "bg-success/10 text-success",
                                  (row.action === "Skip" || row.action === "Kept") &&
                                    "bg-muted text-muted-foreground",
                                )}
                              >
                                {row.action}
                              </span>
                            </div>
                          ))}
                        </div>
                      )}
                      {scope === "tables" && (
                        <div className="space-y-1">
                          <div className="text-muted-foreground flex items-center justify-between text-[10px]">
                            <span>Tables and views in {sourceDatabase}</span>
                            <Button
                              type="button"
                              size="xs"
                              variant="ghost"
                              disabled={busy || sourceTables.length === 0 || scheduledSync !== null}
                              onClick={() => {
                                setSelectedTableKeys(
                                  selectedTables.length === sourceTables.length ? [] : null,
                                );
                                setAcknowledged(false);
                              }}
                            >
                              {selectedTables.length === sourceTables.length
                                ? "Select none"
                                : "Select all"}
                            </Button>
                          </div>
                          {sourceTablesQuery.isPending && (
                            <QuietStatus delay={350} className="block py-2">
                              Loading tables
                            </QuietStatus>
                          )}
                          {sourceTablesQuery.error && (
                            <FormError>{inventoryError(sourceTablesQuery.error)}</FormError>
                          )}
                          {targetTablesQuery.error && (
                            <FormError>{inventoryError(targetTablesQuery.error)}</FormError>
                          )}
                          {sourceDependenciesQuery.error && (
                            <FormError>
                              Could not inspect table dependencies:{" "}
                              {inventoryError(sourceDependenciesQuery.error)}
                            </FormError>
                          )}
                          {selectedViewDependenciesUnverified && (
                            <p className="bg-warning/5 border-warning/30 rounded border px-2 py-2 text-xs">
                              This MySQL/MariaDB server cannot list view dependencies. Make sure the
                              tables used by selected views already exist on the target.
                            </p>
                          )}
                          {!sourceTablesQuery.isPending &&
                            !sourceTablesQuery.error &&
                            sourceTables.map((table) => (
                              <label
                                key={tableKeyOf(table)}
                                className="hover:bg-muted/40 flex cursor-pointer items-center gap-2 rounded px-1 py-1 text-xs"
                              >
                                <Checkbox
                                  checked={selectedTables.some((candidate) =>
                                    sameTable(candidate, table),
                                  )}
                                  onCheckedChange={(value) => toggleTable(table, value === true)}
                                  disabled={busy || scheduledSync !== null}
                                />
                                <span className="truncate font-mono">{displayTable(table)}</span>
                                <span className="text-muted-foreground ml-auto">{table.kind}</span>
                              </label>
                            ))}
                          {!sourceTablesQuery.isPending &&
                            !sourceTablesQuery.error &&
                            sourceTables.length === 0 && (
                              <p className="text-muted-foreground py-2 text-xs">
                                No tables or views found.
                              </p>
                            )}
                          {missingDependencyTables.length > 0 && (
                            <div className="bg-warning/5 border-warning/30 flex items-center gap-2 rounded border px-2 py-2 text-xs">
                              <p className="min-w-0 flex-1">
                                Dependencies not selected:{" "}
                                {missingDependencyTables.slice(0, 3).map(displayTable).join(", ")}
                                {missingDependencyTables.length > 3 ? ", and more" : ""}.
                              </p>
                              <Button
                                type="button"
                                size="xs"
                                variant="outline"
                                disabled={busy || scheduledSync !== null}
                                onClick={addMissingDependencies}
                              >
                                Add dependencies
                              </Button>
                            </div>
                          )}
                          {unavailableDependencyNames.length > 0 && (
                            <FormError>
                              Required source objects are outside this database or are not visible:{" "}
                              {unavailableDependencyNames.slice(0, 4).join(", ")}
                              {unavailableDependencyNames.length > 4 ? ", and more" : ""}.
                            </FormError>
                          )}
                          {mysqlTableNameProblem && (
                            <FormError>
                              MySQL table-only sync cannot safely filter a table name containing a
                              period. Select all tables for a whole-database sync.
                            </FormError>
                          )}
                        </div>
                      )}
                      {needsRecovery && (
                        <div className="mt-3 flex items-center gap-2 border-t pt-3">
                          <Button
                            type="button"
                            variant="outline"
                            size="xs"
                            disabled={busy || scheduledSync !== null}
                            onClick={() => void chooseFolder(false)}
                          >
                            Choose recovery folder…
                          </Button>
                          <span
                            className="text-muted-foreground min-w-0 truncate text-[10px]"
                            title={recoveryFolder ?? undefined}
                          >
                            {recoveryFolder ?? "Target backups are saved before replacement."}
                          </span>
                        </div>
                      )}
                      {needsAcknowledgement && (
                        <label className="border-destructive/30 bg-destructive/5 mt-3 flex items-start gap-2 rounded-md border px-2 py-2 text-xs">
                          <Checkbox
                            checked={acknowledged}
                            onCheckedChange={(value) => setAcknowledged(value === true)}
                            disabled={busy || scheduledSync !== null}
                          />
                          <span>
                            Replace the selected target database or tables after creating a recovery
                            backup.
                          </span>
                        </label>
                      )}
                    </>
                  )}
                </div>
              )}
            </section>
          </div>

          {scheduledPlanProblem && (
            <FormError className="mx-4 mb-2">{scheduledPlanProblem}</FormError>
          )}
          {databaseSelfSyncProblem && (
            <FormError className="mx-4 mb-2">{databaseSelfSyncProblem}</FormError>
          )}
          {targetError && restoreMode && <FormError className="mx-4 mb-2">{targetError}</FormError>}
          {busy && (
            <div className="border-border flex items-center gap-3 border-t px-4 py-2 text-xs">
              <RefreshCw aria-hidden className="size-3.5 animate-spin" />
              <span className="min-w-0 flex-1 truncate">{progress?.stage ?? "Working…"}</span>
              <span className="text-muted-foreground tabular-nums">
                {progress?.total
                  ? `${Math.round((progress.bytes / progress.total) * 100)}%`
                  : formatBytes(progress?.bytes ?? 0)}
              </span>
            </div>
          )}
          <DialogFooter className="border-border flex-wrap border-t px-4 py-3">
            {!restoreMode && (
              <span className="text-muted-foreground mr-auto self-center text-[10px]">
                {selectedSourceDatabases.length} source database(s) · {workRows.length} operation(s)
              </span>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => onOpenChange(false)}
              disabled={busy || scheduledSync !== null}
            >
              <X /> Close
            </Button>
            {restoreMode ? (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || scheduledSync !== null}
                  onClick={() => setRestoreMode(false)}
                >
                  Back to Sync
                </Button>
                <Button
                  type="button"
                  size="sm"
                  disabled={!canRestore}
                  onClick={() => void restore()}
                >
                  Restore files
                </Button>
              </>
            ) : (
              <>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || scheduledSync !== null || !source || !sourceDatabase || !driver}
                  onClick={() => void saveSourceDump()}
                >
                  Save source dump…
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={busy || scheduledSync !== null}
                  onClick={() => void chooseRestoreFiles()}
                >
                  <FileUp /> Restore dumps…
                </Button>
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canSchedule}
                  title="Approve the exact database plan. Replace needs a recovery folder; Create plans run once."
                  onClick={() => setScheduleFormOpen(true)}
                >
                  <CalendarClock /> Schedule…
                </Button>
                <Button type="button" size="sm" disabled={!canSync} onClick={() => void sync()}>
                  Sync
                </Button>
              </>
            )}
            {busy && (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={!activeJobId}
                onClick={() => void cancel()}
              >
                Cancel job
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <SyncScheduleForm
        open={scheduleFormOpen}
        windowed={windowed}
        onOpenChange={setScheduleFormOpen}
        defaultName={(source?.name ?? "Source") + " to " + (target?.name ?? "Target")}
        needsRecovery={planNeedsRecovery}
        hasCreate={scheduleHasCreate}
        canReplaceCreatedTargets={targetRecoveryBinary !== null}
        inventoryLoading={scheduleInventoryPending}
        inventoryError={scheduleInventoryError ? inventoryError(scheduleInventoryError) : null}
        onSave={createSchedule}
      />
      <SyncSchedulesDialog
        open={schedulesOpen}
        onOpenChange={setSchedulesOpen}
        windowed={windowed}
        onRunNow={(schedule) => {
          setSchedulesOpen(false);
          onRunNowSchedule?.(schedule);
        }}
      />
    </>
  );
}
