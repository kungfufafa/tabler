import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowRight, CalendarClock, DatabaseBackup, FileUp, RefreshCw, X } from "lucide-react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { releaseRestoreEdits } from "@/features/commit/store";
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
import { useConnect, useProfiles, withHostKeyTrust } from "@/features/connections/useConnections";
import { openConnectionOf } from "@/features/connections/openProfile";
import { runAdminDdl } from "@/features/admin/run";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import { guardJob } from "@/features/backup/guard";
import {
  backupExtension,
  backupTool,
  dirname,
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
  type DumpBinary,
  type RestoreFileInfo,
  type SyncRestoreSource,
  type TableSummary,
} from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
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
  SYNC_CONNECTION_CHANGED,
  SYNC_MAPPED_REVIEW_REQUIRED,
  type ApprovedSyncConnections,
  type ApprovedSyncRow,
  type ScheduledSyncOutcome,
  type ScheduledSyncRequest,
  type ApprovedTargetInventory,
  type SyncSchedule,
} from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";
import {
  checkLocalRestoreEdits,
  pendingRestoreEdits,
  resolveRestoreTarget,
  verifyRestoreConnections,
} from "./restoreWorkspaceState";
import {
  otherRestoreWorkspaces,
  type RestoreTargetProfile,
  type RestoreWorkspace,
} from "./restoreWorkspaceBridge";
import { describeBackupSourceError, restoreSourceProblem } from "./sourceError";

type ConflictPolicy = "skip" | "override" | "keepBoth";
type SyncAction = "Copy" | "Create" | "Replace" | "Kept" | "Skip";
type DatabaseSyncRow = { source: string | null; target: string | null; action: SyncAction };
type SyncWorkRow = { source: string; target: string; action: "Copy" | "Create" | "Replace" };
type ExplicitDestination = { database: string; context: string | null; needsReview: boolean };
type RemainingSync = {
  profileKey: string;
  connections: ApprovedSyncConnections;
  rows: SyncWorkRow[];
};
type ManualSyncResult = {
  status: ScheduledSyncOutcome["status"];
  details: string;
  changes: string;
  requiresReview: boolean;
  remaining: RemainingSync | null;
  reviewing: boolean;
};
type RestoreSelection = { file: RestoreFileInfo; database: string };
type RemainingRestore = {
  selections: RestoreSelection[];
  planKey: string;
};
type ManualRestoreResult = Omit<ManualSyncResult, "remaining"> & {
  remaining: RemainingRestore | null;
};
type SyncRestoreProfile = ConnectionProfile & RestoreTargetProfile;
type Progress = { stage: string; bytes: number; total: number | null };
type SyncPicker = "recovery-folder" | "source-dump" | "restore-files" | "restore-inspection";
type SyncOperation = {
  controller: AbortController;
  jobId: string | null;
  cancelRequested: boolean;
  finishing: boolean;
  interruptedRestore: { profile: RestoreTargetProfile; database: string } | null;
  warnings: string[];
};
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
const PG_PLAIN_RESTORE_FLAGS = ["--single-transaction", "-v ON_ERROR_STOP=1"];
const SYNC_SAME_DATABASE =
  "A database cannot replace itself on the same server. Choose Skip or Keep Both.";

function restoreProfile(profile: ConnectionProfile, wholeProfile: boolean): SyncRestoreProfile {
  return wholeProfile ? { ...profile, wholeProfile: true } : profile;
}

function checkSyncConnections(
  source: ConnectionProfile,
  target: ConnectionProfile,
  approved?: ApprovedSyncConnections,
) {
  return ipc.backup.syncConnections({
    sourceProfileId: source.id,
    targetProfileId: target.id,
    ...(approved
      ? { approvedSourceStamp: approved.source, approvedTargetStamp: approved.target }
      : { sourceUpdatedAt: source.updatedAt, targetUpdatedAt: target.updatedAt }),
  });
}

const keyOfDatabase = (driver: DumpDriver, value: string) =>
  driver === "mysql" ? value.toLowerCase() : value;
const tableKeyOf = (table: Pick<TableSummary, "schema" | "name">) =>
  (table.schema ?? "") + "\u0000" + table.name;
const dependencyTableKey = (schema: string, name: string) => schema + "\u0000" + name;

function selectedDependencyKey(dependencies: readonly SyncTableDependency[], keys: Set<string>) {
  return JSON.stringify(
    dependencies
      .filter(
        ([fromSchema, fromName, toSchema, toName, kind]) =>
          kind === "viewUnsupported" ||
          keys.has(dependencyTableKey(fromSchema, fromName)) ||
          (kind === "partition" && keys.has(dependencyTableKey(toSchema, toName))),
      )
      .map((edge) => JSON.stringify(edge))
      .sort(),
  );
}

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
const quoteFlagWord = (word: string) => '"' + word.replace(/["\\]/g, "\\$&") + '"';

function targetHasDatabase(
  driver: DumpDriver,
  databases: readonly string[],
  name: string,
): boolean {
  return databases.some(
    (database) => keyOfDatabase(driver, database) === keyOfDatabase(driver, name),
  );
}

function restoreSelectionKey({ file, database }: RestoreSelection): string {
  return JSON.stringify([
    file.path,
    file.size,
    file.kind,
    file.gzip,
    file.revision,
    database.trim(),
  ]);
}

function restorePlanIdentity(
  target: ConnectionProfile,
  driver: DumpDriver,
  inventory: readonly string[],
  selections: readonly RestoreSelection[],
): string {
  return JSON.stringify([
    target.id,
    target.updatedAt,
    selections.map((selection) => [
      restoreSelectionKey(selection),
      targetHasDatabase(driver, inventory, selection.database.trim()),
    ]),
  ]);
}

function tableSignatures(tables: readonly TableSummary[]): string[] {
  return tables.map((table) => JSON.stringify([table.schema ?? "", table.name, table.kind])).sort();
}

function planDatabaseSync(
  driver: DumpDriver,
  sourceDatabases: readonly string[],
  targetDatabases: readonly string[],
  policy: ConflictPolicy,
): ApprovedSyncRow[] {
  const targetByKey = new Map(targetDatabases.map((name) => [keyOfDatabase(driver, name), name]));
  const used = new Set([
    ...targetByKey.keys(),
    ...sourceDatabases.map((name) => keyOfDatabase(driver, name)),
  ]);
  const rows: ApprovedSyncRow[] = [];
  const matched = new Set<string>();
  for (const source of sourceDatabases) {
    const key = keyOfDatabase(driver, source);
    const existing = targetByKey.get(key);
    if (!existing) {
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

function isSyncWorkRow(row: DatabaseSyncRow): row is SyncWorkRow {
  return (
    row.source !== null &&
    row.target !== null &&
    (row.action === "Copy" || row.action === "Create" || row.action === "Replace")
  );
}

function syncBackupFlags(
  driver: DumpDriver,
  tables: readonly TableSummary[] | null,
  replace = true,
): string[] {
  if (driver === "postgres") {
    const flags = ["--format=plain", "--no-owner", "--no-privileges"];
    if (replace) flags.push("--clean", "--if-exists");
    if (tables) {
      for (const table of tables) {
        const pattern = table.schema
          ? pgPatternName(table.schema) + "." + pgPatternName(table.name)
          : pgPatternName(table.name);
        flags.push(quoteFlagWord("--table=" + pattern));
      }
    }
    return flags;
  }
  const flags = ["--single-transaction", replace ? "--add-drop-table" : "--skip-add-drop-table"];
  if (!replace) flags.push("--skip-add-drop-trigger");
  if (!tables) flags.push("--routines", "--events", "--triggers");
  return flags;
}

function dumpName(database: string, extension: string): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return sanitizeValue(database) + "_" + stamp + extension;
}

function profileLabel(profile: ConnectionProfile): string {
  return profile.name + " · " + profile.driver;
}

class OperationCancelled extends Error {
  constructor() {
    super("The operation was canceled.");
  }
}

class SyncTargetReviewRequired extends Error {}

function isOperationCancelled(error: unknown): boolean {
  return error instanceof OperationCancelled || toIpcError(error).code === "CANCELLED";
}

function operationDetails(
  completed: string[],
  created: string[],
  recoveryPaths: string[],
  interruptedRestore: string | undefined,
): string {
  return [
    completed.length ? "Restored: " + completed.join(", ") : null,
    created.length ? "Databases created: " + created.join(", ") : null,
    recoveryPaths.length ? "Recovery backups: " + recoveryPaths.join(", ") : null,
    interruptedRestore
      ? "Check the target for partial changes in " + interruptedRestore + "."
      : null,
  ]
    .filter(Boolean)
    .join("\n");
}

function inventoryError(error: unknown): string | null {
  return error ? toIpcError(error).message : null;
}

async function inspectForReplacement<T>(
  read: () => Promise<T>,
  failure: string,
  signal: AbortSignal,
): Promise<T> {
  let result: T;
  try {
    result = await read();
  } catch (error) {
    signal.throwIfAborted();
    const message = toIpcError(error).message;
    if (isOperationCancelled(error) || message === SYNC_CONNECTION_CHANGED) throw error;
    throw new SyncTargetReviewRequired(failure + "\n" + message, { cause: error });
  }
  signal.throwIfAborted();
  return result;
}

async function checkScheduledTargetInventory(
  driver: DumpDriver,
  schedule: SyncSchedule,
  profile: ConnectionProfile,
  database: string,
  stamp: string,
  signal: AbortSignal,
) {
  const expected = schedule.approvedTargetTables.find(
    (entry) => keyOfDatabase(driver, entry.database) === keyOfDatabase(driver, database),
  );
  if (!expected)
    throw new SyncTargetReviewRequired(
      "The saved plan does not include the tables in target database " +
        database +
        ". Review the schedule before syncing.",
    );

  const tables = await inspectForReplacement(
    () => inspectBackupTableInventory(profile, database, stamp),
    "Could not inspect the tables in target database " +
      database +
      ". Review the schedule before syncing.",
    signal,
  );
  const problem = scheduledTargetInventoryProblem(
    driver,
    [expected],
    [{ database, tables: tableSignatures(tables) }],
  );
  if (problem) throw new SyncTargetReviewRequired(problem);
}

async function checkMysqlReplaceForeignKeys(
  target: ConnectionProfile,
  database: string,
  incomingTables: string[],
  stamp: string,
  signal: AbortSignal,
) {
  const blocked = await inspectForReplacement(
    () =>
      withHostKeyTrust(target.id, "connect", target.name, () =>
        ipc.backup.checkMysqlReplaceForeignKeys(target.id, database, incomingTables, stamp),
      ),
    "Could not check retained MySQL foreign keys in " + database + ".",
    signal,
  );
  if (blocked.length === 0) return;
  const examples = blocked
    .slice(0, 4)
    .map(
      ([schema, child, parentSchema, parent]) =>
        schema + "." + child + " references " + parentSchema + "." + parent,
    );
  if (blocked.length > examples.length)
    examples.push("and " + (blocked.length - examples.length) + " more");
  throw new SyncTargetReviewRequired(
    "Sync cannot replace tables that retained MySQL tables reference.\n" + examples.join("\n"),
  );
}

function needsConnectionReview(details: string): ScheduledSyncOutcome {
  return {
    status: "skipped",
    details,
    pauseSchedule: true,
    connectionReviewRequired: true,
  };
}

export function SyncDialog({
  open,
  onOpenChange,
  initialProfileId,
  initialSourceDatabase = null,
  workspace,
  scheduledSync = null,
  reviewSchedule = null,
  onScheduledComplete,
  onRunNowSchedule,
  onReviewSchedule,
  windowed = false,
  onNativeReady,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  initialProfileId: string | null;
  initialSourceDatabase?: string | null;
  workspace?: RestoreWorkspace;
  scheduledSync?: ScheduledSyncRequest | null;
  reviewSchedule?: SyncSchedule | null;
  onScheduledComplete?: (request: ScheduledSyncRequest, outcome: ScheduledSyncOutcome) => void;
  onRunNowSchedule?: (schedule: SyncSchedule) => void;
  onReviewSchedule?: (schedule: SyncSchedule) => void;
  windowed?: boolean;
  onNativeReady?: (requestClose: NativeFeatureClose) => void;
}) {
  const qc = useQueryClient();
  const connect = useConnect({ foreground: false });
  const profilesQuery = useProfiles();
  const addSchedule = useSyncScheduleStore((state) => state.add);
  const profiles = useMemo(
    () => (profilesQuery.data ?? []).filter((profile) => isDumpDriver(profile.driver)),
    [profilesQuery.data],
  );
  const initialSchedule = scheduledSync?.schedule ?? reviewSchedule;
  const initialMappedScope = initialSchedule?.mappedScope;
  const scheduledMappedScope = scheduledSync?.schedule.mappedScope;
  const [sourceId, setSourceId] = useState(
    initialSchedule?.sourceProfileId ?? (initialSourceDatabase ? (initialProfileId ?? "") : ""),
  );
  const [targetId, setTargetId] = useState(initialSchedule?.targetProfileId ?? "");
  const [selectedDatabases, setSelectedDatabases] = useState<string[] | null>(
    initialSchedule ? [...initialSchedule.sourceDatabases] : null,
  );
  const [policy, setPolicy] = useState<ConflictPolicy>(initialSchedule?.conflictPolicy ?? "skip");
  const [explicitDestination, setExplicitDestination] = useState<ExplicitDestination | null>(
    initialMappedScope
      ? { database: initialMappedScope.destination, context: null, needsReview: false }
      : null,
  );
  const [scope, setScope] = useState<"database" | "tables">(
    initialMappedScope ? "tables" : "database",
  );
  const [selectedTableKeys, setSelectedTableKeys] = useState<string[] | null>(
    () =>
      initialMappedScope?.tables.map((signature) => {
        const [schema, name] = JSON.parse(signature) as [string, string, string];
        return dependencyTableKey(schema, name);
      }) ?? null,
  );
  const [restoreMode, setRestoreMode] = useState(false);
  const [restoreFiles, setRestoreFiles] = useState<RestoreSelection[]>([]);
  const [restoreSourceError, setRestoreSourceError] = useState<string | null>(null);
  const [restoreApproval, setRestoreApproval] = useState<string | null>(null);
  const [recoveryFolder, setRecoveryFolder] = useState<string | null>(
    initialSchedule?.recoveryFolder ?? null,
  );
  const [restoreFolder, setRestoreFolder] = useState<string | null>(null);
  const [syncApproval, setSyncApproval] = useState<string | null>(null);
  const [manualSyncResult, setManualSyncResult] = useState<ManualSyncResult | null>(null);
  const [manualRestoreResult, setManualRestoreResult] = useState<ManualRestoreResult | null>(null);
  const planHeading = useRef<HTMLSpanElement>(null);
  const restorePlanHeading = useRef<HTMLParagraphElement>(null);
  const restoreDumpsButton = useRef<HTMLButtonElement>(null);
  const previousRestoreMode = useRef(restoreMode);
  const [sourceBinaryPath, setSourceBinaryPath] = useState<string | null>(null);
  const [targetBinaryPath, setTargetBinaryPath] = useState<string | null>(null);
  const [runningJob, setRunningJob] = useState(false);
  const [picker, setPicker] = useState<SyncPicker | null>(null);
  const pickerRequest = useRef<(() => void) | null>(null);
  const pickerReturnFocus = useRef<(() => void) | null>(null);
  const restoreInspection = useRef<AbortController | null>(null);
  const inspectingRestore = picker === "restore-inspection";
  const closingBlocked = runningJob || picker === "source-dump" || picker === "restore-files";
  const busy = closingBlocked || inspectingRestore;
  const [progress, setProgress] = useState<Progress | null>(null);
  const [jobControl, setJobControl] = useState<"running" | "stopping" | "finishing" | null>(null);
  const operationRef = useRef<SyncOperation | null>(null);
  const resultHeading = useRef<HTMLParagraphElement>(null);
  const focusResultOnFinish = useRef(false);
  const [scheduleFormOpen, setScheduleFormOpen] = useState(false);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const finishPicker = (request: () => void, returnFocus = true) => {
    if (pickerRequest.current !== request) return;
    pickerRequest.current = null;
    pickerReturnFocus.current = returnFocus && restoreInspection.current ? request : null;
    restoreInspection.current?.abort();
    restoreInspection.current = null;
    setPicker(null);
    if (returnFocus) request();
  };
  const changeOpen = (next: boolean) => {
    if (!next && pickerRequest.current) finishPicker(pickerRequest.current, false);
    onOpenChange(next);
  };
  const closeGuardRef = useRef({ closingBlocked, scheduledSync, changeOpen });
  closeGuardRef.current = { closingBlocked, scheduledSync, changeOpen };
  const scheduledRunStarted = useRef<string | null>(null);
  const scheduledRunReported = useRef<string | null>(null);
  const scheduledStart = useRef<() => void>(() => undefined);
  const scheduledCompletion = useRef<(outcome: ScheduledSyncOutcome) => void>(() => undefined);

  useLayoutEffect(() => {
    if (!open) {
      setPicker(null);
      setManualSyncResult(null);
      setManualRestoreResult(null);
    }
    return () => {
      pickerRequest.current = null;
      pickerReturnFocus.current = null;
      restoreInspection.current?.abort();
      restoreInspection.current = null;
    };
  }, [open]);

  useLayoutEffect(() => {
    if (picker !== null) return;
    const restoreFocus = pickerReturnFocus.current;
    pickerReturnFocus.current = null;
    restoreFocus?.();
  }, [picker]);

  useLayoutEffect(() => {
    const changed = previousRestoreMode.current !== restoreMode;
    previousRestoreMode.current = restoreMode;
    if (!open || !changed) return;
    const target = restoreMode ? restorePlanHeading.current : restoreDumpsButton.current;
    if (target) capturePickerFocus(target, target.closest('[role="dialog"]'))();
  }, [open, restoreMode]);

  useLayoutEffect(() => {
    if (runningJob || !focusResultOnFinish.current) return;
    focusResultOnFinish.current = false;
    const heading = resultHeading.current;
    if (open && heading) capturePickerFocus(heading, heading.closest('[role="dialog"]'))();
  }, [open, runningJob]);

  useEffect(() => {
    if (!windowed) return;
    let gone = false;
    let unlisten: (() => void) | undefined;
    const requestClose: NativeFeatureClose = (onVeto) => {
      if (gone) return;
      if (
        operationRef.current ||
        closeGuardRef.current.closingBlocked ||
        closeGuardRef.current.scheduledSync !== null
      ) {
        toast.warning("Sync is still active", {
          description: "Wait for Sync to finish before closing this window.",
        });
        onVeto?.();
        return;
      }
      closeGuardRef.current.changeOpen(false);
    };
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const stop = await getCurrentWindow().onCloseRequested((event) => {
        event.preventDefault();
        requestClose();
      });
      if (gone) stop();
      else {
        unlisten = stop;
        onNativeReady?.(requestClose);
      }
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [windowed, onNativeReady]);

  const source =
    initialSchedule || sourceId !== ""
      ? (profiles.find((profile) => profile.id === sourceId) ?? null)
      : (profiles.find((profile) => profile.id === initialProfileId) ?? profiles[0] ?? null);
  const target =
    initialSchedule || targetId !== ""
      ? (profiles.find((profile) => profile.id === targetId) ?? null)
      : (profiles.find((profile) => profile.id !== source?.id) ?? profiles[0] ?? null);
  const missingSource = profilesQuery.isSuccess && sourceId !== "" && source === null;
  const missingTarget = profilesQuery.isSuccess && targetId !== "" && target === null;
  useLayoutEffect(() => {
    if (!open) return;
    // Keep the displayed connections when the saved profile list changes elsewhere.
    if (sourceId === "" && source) setSourceId(source.id);
    if (targetId === "" && target) setTargetId(target.id);
    if (!scheduledSync && (missingSource || missingTarget)) setSyncApproval(null);
  }, [missingSource, missingTarget, open, scheduledSync, source, sourceId, target, targetId]);
  const approvedConnections = scheduledSync?.schedule.approvedConnections;
  const connectionCheck = useQuery({
    queryKey: [
      "backup",
      "scheduled-connections",
      scheduledSync?.runId,
      source?.id,
      source?.updatedAt,
      target?.id,
      target?.updatedAt,
      approvedConnections?.source,
      approvedConnections?.target,
    ],
    enabled:
      open &&
      scheduledSync !== null &&
      !scheduledSync.schedule.connectionReviewRequired &&
      approvedConnections !== undefined &&
      source !== null &&
      target !== null &&
      source.driver === target.driver,
    staleTime: Infinity,
    retry: false,
    queryFn: async () => {
      const [sourceStamp, targetStamp] = await Promise.all([
        ipc.backup.syncProfileStamp(source!.id),
        ipc.backup.syncProfileStamp(target!.id),
      ]);
      if (sourceStamp !== approvedConnections?.source)
        throw new Error(
          "The scheduled source connection changed. Review the Sync plan before running it again.",
        );
      if (targetStamp !== approvedConnections?.target)
        throw new Error(
          "The scheduled target connection changed. Review the Sync plan before running it again.",
        );
      return true;
    },
  });
  const connectionsReady = scheduledSync === null || connectionCheck.isSuccess;
  const compareConnections =
    open &&
    !restoreMode &&
    connectionsReady &&
    source !== null &&
    target !== null &&
    source.driver === target.driver;
  const serverComparison = useQuery({
    queryKey: [
      "backup",
      "sync-servers",
      scheduledSync?.runId,
      source?.id,
      source?.updatedAt,
      target?.id,
      target?.updatedAt,
      approvedConnections?.source,
      approvedConnections?.target,
    ],
    enabled: compareConnections,
    retry: false,
    queryFn: () => checkSyncConnections(source!, target!, approvedConnections),
  });
  const retryServerComparison = async () => {
    const refreshed = await profilesQuery.refetch({ cancelRefetch: false });
    if (
      refreshed.isSuccess &&
      refreshed.data.some(
        (profile) => profile.id === source?.id && profile.updatedAt === source.updatedAt,
      ) &&
      refreshed.data.some(
        (profile) => profile.id === target?.id && profile.updatedAt === target.updatedAt,
      )
    )
      void serverComparison.refetch({ cancelRefetch: false });
  };
  const inventorySource = open && connectionsReady ? source : null;
  const inventoryTarget = open && connectionsReady ? target : null;
  const sourceTarget = useBackupTarget(inventorySource, approvedConnections?.source);
  const targetTarget = useBackupTarget(inventoryTarget, approvedConnections?.target);
  const sourceDatabases = sourceTarget.data?.databases ?? EMPTY_DATABASES;
  const targetDatabases = targetTarget.data?.databases ?? EMPTY_DATABASES;
  const workspaceSourceDatabase =
    !initialSchedule && source?.id === initialProfileId ? initialSourceDatabase : null;
  const defaultSourceDatabase =
    workspaceSourceDatabase ??
    (source?.database && sourceDatabases.includes(source.database)
      ? source.database
      : sourceTarget.data?.currentDatabase &&
          sourceDatabases.includes(sourceTarget.data.currentDatabase)
        ? sourceTarget.data.currentDatabase
        : (sourceDatabases[0] ?? null));
  const missingWorkspaceSourceDatabase =
    selectedDatabases === null &&
    workspaceSourceDatabase !== null &&
    sourceTarget.isSuccess &&
    !sourceDatabases.includes(workspaceSourceDatabase);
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
  const usesMysqlDump = driver !== null && backupTool(driver) === "mysqldump";
  const automaticDatabaseRows = useMemo(
    () =>
      driver && !restoreMode
        ? planDatabaseSync(driver, selectedSourceDatabases, targetDatabases, policy)
        : [],
    [driver, restoreMode, selectedSourceDatabases, targetDatabases, policy],
  );
  const scheduleInventoryDatabases = useMemo(
    () =>
      !explicitDestination && (scheduleFormOpen || scheduledSync)
        ? [
            ...new Set(
              automaticDatabaseRows.flatMap((row) =>
                row.action === "Replace" && row.target !== null ? [row.target] : [],
              ),
            ),
          ]
        : [],
    [automaticDatabaseRows, explicitDestination, scheduleFormOpen, scheduledSync],
  );
  const scheduleInventoryQueries = useBackupTableInventories(
    inventoryTarget,
    scheduleInventoryDatabases,
    approvedConnections?.target,
  );
  const scheduleInventoryPending = scheduleInventoryQueries.some(
    (query) => query.isPending || query.isFetching,
  );
  const scheduleInventoryError =
    scheduleInventoryQueries.find((query) => query.error)?.error ?? null;
  const currentApprovedTargetTables: ApprovedTargetInventory[] = scheduleInventoryDatabases.flatMap(
    (database, index) => {
      const tables = scheduleInventoryQueries[index]?.data;
      return tables ? [{ database, tables: tableSignatures(tables) }] : [];
    },
  );
  const sourceDatabase = selectedSourceDatabases.length === 1 ? selectedSourceDatabases[0]! : null;
  const showDestinationPicker =
    !restoreMode && (explicitDestination !== null || (!scheduledSync && sourceDatabase !== null));
  const destinationContext =
    !restoreMode && source && sourceDatabase && target && serverComparison.data
      ? JSON.stringify([
          source.id,
          source.updatedAt,
          sourceDatabase,
          serverComparison.data[1],
          target.id,
          target.updatedAt,
          serverComparison.data[2],
        ])
      : null;
  const destinationOptions = targetDatabases.filter(
    (name) => name === name.trim() && (!usesMysqlDump || !name.startsWith("-")),
  );
  const mappedDestination =
    explicitDestination &&
    !explicitDestination.needsReview &&
    destinationContext &&
    (explicitDestination.context === null || explicitDestination.context === destinationContext) &&
    destinationOptions.includes(explicitDestination.database)
      ? explicitDestination.database
      : null;
  useLayoutEffect(() => {
    if (
      !showDestinationPicker ||
      !explicitDestination ||
      explicitDestination.needsReview ||
      (explicitDestination.context === null && (!destinationContext || !targetTarget.isSuccess)) ||
      profilesQuery.isFetching ||
      sourceTarget.isFetching ||
      targetTarget.isFetching ||
      serverComparison.isFetching
    )
      return;
    if (mappedDestination) {
      if (explicitDestination.context === null && !scheduledSync)
        setExplicitDestination({ ...explicitDestination, context: destinationContext });
      return;
    }
    setExplicitDestination({ ...explicitDestination, needsReview: true });
    setSyncApproval(null);
  }, [
    explicitDestination,
    destinationContext,
    mappedDestination,
    profilesQuery.isFetching,
    serverComparison.isFetching,
    scheduledSync,
    showDestinationPicker,
    sourceTarget.isFetching,
    targetTarget.isFetching,
    targetTarget.isSuccess,
  ]);
  const automaticTarget = sourceDatabase
    ? (automaticDatabaseRows.find((row) => row.source === sourceDatabase)?.target ?? null)
    : null;
  const targetDatabase = explicitDestination ? mappedDestination : automaticTarget;
  const targetDatabaseExists =
    driver !== null &&
    targetDatabase !== null &&
    targetHasDatabase(driver, targetDatabases, targetDatabase);
  const sourceTablesQuery = useBackupTables(
    inventorySource,
    sourceDatabase,
    approvedConnections?.source,
  );
  const targetTablesQuery = useBackupTables(
    inventoryTarget,
    targetDatabaseExists ? targetDatabase : null,
    approvedConnections?.target,
  );
  const sourceDependenciesQuery = useBackupTableDependencies(
    inventorySource,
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
  const mappedMysqlTableNames =
    explicitDestination && usesMysqlDump
      ? new Set(selectedTables.map((table) => table.name.toLowerCase()))
      : null;
  const matchingTargetTables = targetTables.filter((candidate) =>
    mappedMysqlTableNames
      ? mappedMysqlTableNames.has(candidate.name.toLowerCase())
      : selectedTableKeySet.has(tableKeyOf(candidate)) &&
        sourceTableByKey.has(tableKeyOf(candidate)),
  );
  const mappedTargetTableSignatures = mappedDestination ? tableSignatures(targetTables) : null;
  const tableHasReplacement = matchingTargetTables.length > 0;
  const mappedMysqlViews =
    Boolean(mappedDestination) &&
    usesMysqlDump &&
    scope === "tables" &&
    selectedTables.some((table) => table.kind !== "table");
  const mappedAction: SyncAction =
    scope === "tables" &&
    targetTablesQuery.data !== undefined &&
    !tableHasReplacement &&
    !mappedMysqlViews
      ? "Copy"
      : policy === "override"
        ? "Replace"
        : "Skip";
  const databaseRows: DatabaseSyncRow[] = explicitDestination
    ? mappedDestination && sourceDatabase && policy !== "keepBoth"
      ? [{ source: sourceDatabase, target: mappedDestination, action: mappedAction }]
      : []
    : automaticDatabaseRows;
  const workRows = databaseRows.filter(isSyncWorkRow);
  const syncProfileKey =
    source && target
      ? JSON.stringify([source.id, source.updatedAt, target.id, target.updatedAt, policy])
      : null;
  const remainingSync = manualSyncResult?.remaining;
  // Review can narrow the selection only while the remaining mappings still match the original plan.
  const canReviewRemaining = Boolean(
    !explicitDestination &&
    remainingSync &&
    driver &&
    remainingSync.profileKey === syncProfileKey &&
    remainingSync.connections.source === serverComparison.data?.[1] &&
    remainingSync.connections.target === serverComparison.data?.[2] &&
    remainingSync.rows.every(({ source: name }) => sourceDatabases.includes(name)) &&
    approvedSyncPlanKey(
      planDatabaseSync(
        driver,
        remainingSync.rows.map(({ source }) => source),
        targetDatabases,
        policy,
      ).filter(isSyncWorkRow),
    ) === approvedSyncPlanKey(remainingSync.rows),
  );
  const needsSyncResultReview = Boolean(
    manualSyncResult?.requiresReview &&
    !(
      manualSyncResult.reviewing &&
      canReviewRemaining &&
      remainingSync &&
      scope === "database" &&
      approvedSyncPlanKey(workRows) === approvedSyncPlanKey(remainingSync.rows)
    ),
  );
  const syncApprovalKey =
    !restoreMode && source && target
      ? JSON.stringify([
          source.id,
          source.updatedAt,
          target.id,
          target.updatedAt,
          approvedSyncPlanKey(databaseRows),
          scope === "tables"
            ? [tableSignatures(selectedTables), tableSignatures(matchingTargetTables)]
            : null,
          mappedTargetTableSignatures,
        ])
      : null;
  const acknowledged =
    scheduledSync !== null || (syncApproval !== null && syncApproval === syncApprovalKey);
  useLayoutEffect(() => {
    // An inventory refresh can change the plan without changing the selected controls.
    if (syncApproval !== null && syncApproval !== syncApprovalKey) setSyncApproval(null);
  }, [syncApproval, syncApprovalKey]);
  const binariesQuery = useDumpBinaries(open ? driver : null);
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
  const restoreReplacements =
    restoreMode && driver !== null
      ? restoreFiles
          .map(({ database }) => database.trim())
          .filter((database) => targetHasDatabase(driver, targetDatabases, database))
      : EMPTY_DATABASES;
  const restoreNeedsRecovery = restoreReplacements.length > 0;
  const currentRestorePlan =
    restoreMode && driver && target && targetTarget.data
      ? restorePlanIdentity(target, driver, targetDatabases, restoreFiles)
      : null;
  const restorePlanKey = restoreNeedsRecovery ? currentRestorePlan : null;
  const restoreApproved = restoreApproval !== null && restoreApproval === restorePlanKey;
  const remainingRestore = manualRestoreResult?.remaining;
  const canReviewRemainingRestore = Boolean(
    restoreMode &&
    remainingRestore &&
    driver &&
    target &&
    targetTarget.data &&
    !restoreSourceError &&
    remainingRestore.planKey ===
      restorePlanIdentity(target, driver, targetDatabases, remainingRestore.selections) &&
    remainingRestore.selections.every((selection) =>
      restoreFiles.some((file) => restoreSelectionKey(file) === restoreSelectionKey(selection)),
    ),
  );
  const needsRestoreResultReview = Boolean(
    manualRestoreResult?.requiresReview &&
    !(
      manualRestoreResult.reviewing &&
      canReviewRemainingRestore &&
      remainingRestore?.planKey === currentRestorePlan
    ),
  );
  useLayoutEffect(() => {
    // A prior check must not become active again when a newer inventory changes the plan back.
    if (restoreApproval !== null && restoreApproval !== restorePlanKey) setRestoreApproval(null);
  }, [restoreApproval, restorePlanKey]);
  const needsRecovery = restoreMode ? restoreNeedsRecovery : planNeedsRecovery;
  const needsAcknowledgement = restoreMode
    ? restoreNeedsRecovery
    : reviewSchedule !== null || planNeedsRecovery || (scope === "tables" && tableHasReplacement);
  const sourceError = sourceTarget.error ? inventoryError(sourceTarget.error) : null;
  const targetError = targetTarget.error ? inventoryError(targetTarget.error) : null;
  const targetReadOnly = target?.options.readOnly === true;
  const scheduledMappedPending = Boolean(
    scheduledMappedScope &&
    ((compareConnections && (serverComparison.isPending || serverComparison.isFetching)) ||
      (sourceDatabase !== null &&
        (sourceTablesQuery.isPending ||
          sourceTablesQuery.isFetching ||
          sourceDependenciesQuery.isPending ||
          sourceDependenciesQuery.isFetching)) ||
      (targetDatabaseExists && (targetTablesQuery.isPending || targetTablesQuery.isFetching))),
  );
  const isLoading =
    profilesQuery.isPending ||
    !connectionsReady ||
    (compareConnections && (serverComparison.isPending || serverComparison.isFetching)) ||
    (source !== null && sourceTarget.isPending) ||
    (target !== null && targetTarget.isPending) ||
    (scheduledSync !== null && scheduleInventoryPending) ||
    scheduledMappedPending ||
    (!restoreMode && sourceDatabase !== null && sourceTablesQuery.isPending) ||
    (!restoreMode &&
      scope === "tables" &&
      sourceDatabase !== null &&
      sourceDependenciesQuery.isPending) ||
    (!restoreMode && targetDatabaseExists && targetTablesQuery.isPending) ||
    (driver !== null && binariesQuery.isPending);
  const repeatsSourceDatabase =
    driver !== null &&
    workRows.some(
      (row) =>
        row.source !== null &&
        row.target !== null &&
        keyOfDatabase(driver, row.source.trim()) === keyOfDatabase(driver, row.target.trim()),
    );
  const databaseSelfSyncProblem =
    !restoreMode && repeatsSourceDatabase && serverComparison.data?.[0] ? SYNC_SAME_DATABASE : null;
  const mysqlTableNameProblem =
    usesMysqlDump && scope === "tables" && selectedTables.some((table) => table.name.includes("."));
  const canSaveSourceDump =
    sourceDumpBinary !== null &&
    (scope !== "tables" || (selectedTables.length > 0 && !mysqlTableNameProblem));
  const tableScopeReady =
    scope !== "tables" ||
    (!multiDatabase &&
      selectedTables.length > 0 &&
      !mysqlTableNameProblem &&
      sourceTablesQuery.data !== undefined &&
      !sourceTablesQuery.error &&
      sourceDependenciesQuery.data !== undefined &&
      !sourceDependenciesQuery.error &&
      missingDependencyKeys.length === 0 &&
      (!targetDatabaseExists ||
        (targetTablesQuery.data !== undefined && !targetTablesQuery.error)));
  const mappedTargetReady =
    !explicitDestination ||
    (mappedDestination !== null &&
      targetTablesQuery.data !== undefined &&
      !targetTablesQuery.error &&
      !profilesQuery.isFetching &&
      !targetTarget.isFetching &&
      !targetTablesQuery.isFetching);
  const scheduledSourceProblem =
    scheduledMappedScope &&
    (sourceTablesQuery.error ||
      sourceDependenciesQuery.error ||
      missingDependencyKeys.length > 0 ||
      JSON.stringify(tableSignatures(selectedTables)) !==
        JSON.stringify([...scheduledMappedScope.tables].sort()))
      ? "The scheduled source tables or their dependencies changed. Review the Sync plan."
      : null;
  const scheduledTargetInventoryError = scheduledMappedScope
    ? targetTablesQuery.error
    : scheduleInventoryError;
  const scheduledInventoryProblem =
    scheduledSync && driver && !scheduleInventoryPending && !scheduledMappedPending
      ? scheduledTargetInventoryError
        ? "Could not inspect target tables: " +
          (inventoryError(scheduledTargetInventoryError) ?? "Unknown error")
        : scheduledTargetInventoryProblem(
            driver,
            scheduledSync.schedule.approvedTargetTables,
            scheduledMappedScope
              ? mappedDestination && mappedTargetTableSignatures
                ? [{ database: mappedDestination, tables: mappedTargetTableSignatures }]
                : []
              : currentApprovedTargetTables,
          )
      : null;
  const scheduledPlanProblem =
    scheduledSync && driver && sourceTarget.data && targetTarget.data && !scheduledMappedPending
      ? (scheduledSyncPlanProblem(
          driver,
          scheduledSync.schedule,
          sourceTarget.data.databases,
          targetTarget.data.databases,
        ) ??
        scheduledSourceProblem ??
        scheduledInventoryProblem ??
        (approvedSyncPlanKey(databaseRows) === scheduledApprovedSyncPlanKey(scheduledSync.schedule)
          ? null
          : "The approved database plan changed. Review and approve this schedule again."))
      : null;
  const scheduledInventoryConnectionChanged =
    scheduledSync !== null &&
    [
      sourceTarget.error,
      targetTarget.error,
      sourceTablesQuery.error,
      targetTablesQuery.error,
      scheduleInventoryError,
    ].some((error) => inventoryError(error) === SYNC_CONNECTION_CHANGED);

  const canSync =
    !restoreMode &&
    !targetReadOnly &&
    !needsSyncResultReview &&
    serverComparison.isSuccess &&
    reviewSchedule === null &&
    connectionsReady &&
    !scheduledInventoryConnectionChanged &&
    driver !== null &&
    source !== null &&
    target !== null &&
    selectedSourceDatabases.length > 0 &&
    sourceTarget.data !== undefined &&
    targetTarget.data !== undefined &&
    !isLoading &&
    !sourceError &&
    !targetError &&
    mappedTargetReady &&
    (!manualSyncResult?.reviewing ||
      (!profilesQuery.isFetching && !sourceTarget.isFetching && !targetTarget.isFetching)) &&
    sourceDumpBinary !== null &&
    syncRestoreBinary !== null &&
    (!needsRecovery || targetRecoveryBinary !== null) &&
    workRows.length > 0 &&
    scheduledPlanProblem === null &&
    !databaseSelfSyncProblem &&
    tableScopeReady &&
    (!needsRecovery || recoveryFolder !== null) &&
    (!needsAcknowledgement || acknowledged) &&
    picker === null &&
    !busy;
  const schedulingMappedScope = mappedDestination !== null && scope === "tables";
  const canSchedule =
    !scheduledSync &&
    !restoreMode &&
    !targetReadOnly &&
    serverComparison.isSuccess &&
    (schedulingMappedScope ||
      (!explicitDestination && scope === "database" && policy === "override")) &&
    driver !== null &&
    source !== null &&
    target !== null &&
    sourceTarget.data !== undefined &&
    targetTarget.data !== undefined &&
    !isLoading &&
    !sourceError &&
    !targetError &&
    mappedTargetReady &&
    tableScopeReady &&
    sourceDumpBinary !== null &&
    syncRestoreBinary !== null &&
    (!planNeedsRecovery || targetRecoveryBinary !== null) &&
    (!planNeedsRecovery || recoveryFolder !== null) &&
    workRows.length === selectedSourceDatabases.length &&
    workRows.length > 0 &&
    workRows.every((row) => row.action !== "Copy" || schedulingMappedScope) &&
    (!needsAcknowledgement || acknowledged) &&
    scheduledPlanProblem === null &&
    !databaseSelfSyncProblem &&
    picker === null &&
    !busy;
  const canRestore =
    restoreMode &&
    !targetReadOnly &&
    !needsRestoreResultReview &&
    driver !== null &&
    target !== null &&
    targetTarget.data !== undefined &&
    !isLoading &&
    !profilesQuery.isFetching &&
    !targetTarget.isFetching &&
    !targetError &&
    (!needsRecovery || targetRecoveryBinary !== null) &&
    restoreFiles.length > 0 &&
    restoreSourceError === null &&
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
    (!restoreNeedsRecovery || restoreApproved) &&
    picker === null &&
    !busy;

  const setSource = (id: string) => {
    setSourceId(id);
    setSelectedDatabases(null);
    setSelectedTableKeys(null);
    setSyncApproval(null);
  };
  const setTarget = (id: string) => {
    setTargetId(id);
    setSyncApproval(null);
  };
  const toggleDatabase = (database: string, checked: boolean) => {
    const current = new Set(selectedSourceDatabases);
    if (checked) current.add(database);
    else current.delete(database);
    setSelectedDatabases([...current]);
    setScope("database");
    setSelectedTableKeys(null);
    setSyncApproval(null);
  };
  const toggleTable = (table: TableSummary, checked: boolean) => {
    const current = new Set(selectedTableKeySet);
    const family = partitionFamily(tableKeyOf(table), dependencyGraph.partitionNeighbors);
    for (const key of family) {
      if (checked) current.add(key);
      else current.delete(key);
    }
    setSelectedTableKeys([...current]);
    setSyncApproval(null);
  };
  const addMissingDependencies = () => {
    setSelectedTableKeys([...dependencyClosureKeys]);
    setSyncApproval(null);
  };

  const beginOperation = (): SyncOperation | null => {
    if (operationRef.current || pickerRequest.current) return null;
    const operation = {
      controller: new AbortController(),
      jobId: null,
      cancelRequested: false,
      finishing: false,
      interruptedRestore: null,
      warnings: [],
    };
    operationRef.current = operation;
    setRunningJob(true);
    setJobControl("running");
    return operation;
  };

  const endOperation = () => {
    operationRef.current = null;
    setJobControl(null);
    setProgress(null);
    setRunningJob(false);
  };

  const runCommand = async (
    operation: SyncOperation,
    {
      mode,
      profile,
      database,
      binary,
      flags,
      path,
      label,
      reservationId,
      approvedConnectionStamp,
      verifyReplacement,
      mysqlTableNames,
      restorePreparationId,
    }: (
      | {
          mode: "backup";
          reservationId?: string;
          approvedConnectionStamp?: string;
          mysqlTableNames?: string[];
          restorePreparationId?: never;
        }
      | {
          mode: "restore";
          reservationId: string;
          approvedConnectionStamp?: never;
          mysqlTableNames?: never;
          restorePreparationId?: string;
        }
    ) & {
      profile: SyncRestoreProfile;
      database: string;
      binary: DumpBinary;
      flags: string[];
      path: string;
      label: string;
      verifyReplacement?: () => Promise<void>;
    },
  ): Promise<BackupJobResult> => {
    const signal = operation.controller.signal;
    signal.throwIfAborted();
    const allowed = await guardJob(
      profile,
      { kind: "operation", label, write: mode === "restore" },
      signal,
    );
    if (!allowed) throw new OperationCancelled();
    signal.throwIfAborted();
    if (mode === "restore") {
      await confirmNoStagedEdits(profile, database, signal, { reservationId, hold: true });
      signal.throwIfAborted();
    }
    if (verifyReplacement) {
      setProgress({ stage: "Checking tables in " + database, bytes: 0, total: null });
      await verifyReplacement();
      signal.throwIfAborted();
    }
    const currentJobId = crypto.randomUUID();
    operation.jobId = currentJobId;
    setProgress({ stage: label, bytes: 0, total: null });
    const request: BackupJobRequest = {
      jobId: currentJobId,
      kind: mode,
      profileId: profile.id,
      database,
      binaryPath: binary.path,
      flags:
        mode === "backup" && binary.tool === "mysqldump" && binary.version?.flavor === "mysql"
          ? [...flags, "--set-gtid-purged=OFF"]
          : flags,
      gzip: false,
      path,
    };
    try {
      const onEvent = (event: BackupEvent) => {
        if (operation.jobId !== currentJobId) return;
        if (event.event === "started" && mode === "restore")
          operation.interruptedRestore = { profile, database };
        if (event.event === "progress")
          setProgress((current) =>
            current ? { ...current, bytes: event.data.bytes, total: event.data.total } : current,
          );
      };
      // A lost IPC response can leave a manual restore's outcome unknown before any event arrives.
      if (mode === "restore" && !scheduledSync)
        operation.interruptedRestore = { profile, database };
      const result = await (restorePreparationId !== undefined
        ? ipc.backup.runPreparedRestore(request, onEvent, reservationId, restorePreparationId)
        : mysqlTableNames !== undefined
          ? ipc.backup.run(
              request,
              onEvent,
              reservationId,
              approvedConnectionStamp,
              mysqlTableNames,
            )
          : approvedConnectionStamp !== undefined
            ? ipc.backup.run(request, onEvent, reservationId, approvedConnectionStamp)
            : reservationId === undefined
              ? ipc.backup.run(request, onEvent)
              : ipc.backup.run(request, onEvent, reservationId));
      if (result.errors > 0)
        throw new Error(label + " finished with " + result.errors + " reported error(s).");
      operation.interruptedRestore = null;
      return result;
    } catch (error) {
      if (toIpcError(error).code === "SYNC_RESTORE_SCOPE") operation.interruptedRestore = null;
      throw error;
    } finally {
      operation.jobId = null;
    }
  };

  const ensureTargetConnection = async (profile: ConnectionProfile): Promise<string> => {
    const existing =
      openConnectionOf(profile.id, profile.database, true) ?? openConnectionOf(profile.id);
    if (existing) return existing;
    const connected = await connect.mutateAsync(profile.id);
    return connected.connectionId;
  };

  const createTargetDatabase = async (
    profile: SyncRestoreProfile,
    database: string,
    signal: AbortSignal,
    reservationId: string,
  ) => {
    if (windowed || workspace)
      await confirmNoStagedEdits(profile, database, signal, { reservationId, step: "creating" });
    signal.throwIfAborted();
    setProgress({ stage: "Creating " + database, bytes: 0, total: null });
    const connectionId = await ensureTargetConnection(profile);
    const result = await runAdminDdl(
      qc,
      connectionId,
      { op: "createDatabase", name: database, encoding: null, collation: null, template: null },
      signal,
      async () => {
        await confirmNoStagedEdits(profile, database, signal, {
          reservationId,
          step: "creating",
          hold: true,
        });
        setProgress({ stage: "Creating " + database, bytes: 0, total: null });
      },
      reservationId,
    );
    if (result.status === "done") return;
    if (result.status === "failed") throw new Error(result.error.message);
    throw new OperationCancelled();
  };

  const confirmNoStagedEdits = async (
    profile: RestoreTargetProfile,
    database: string,
    signal: AbortSignal,
    {
      reservationId,
      step = "restoring",
      hold = false,
    }: { reservationId?: string; step?: "restoring" | "creating"; hold?: boolean } = {},
  ) => {
    signal.throwIfAborted();
    if (windowed && !workspace) throw new Error("The owning workspace is unavailable.");
    const holdId = hold ? reservationId : undefined;
    // A native Sync window asks for the final hold with its own reservation. The owner is one of its peers.
    const coordinator =
      holdId !== undefined && (windowed || !workspace) ? otherRestoreWorkspaces : workspace;
    const location = profile.wholeProfile ? "on the target server" : "in " + database;
    if (coordinator)
      setProgress({ stage: "Checking pending edits " + location, bytes: 0, total: null });
    let held: string[];
    try {
      const target = await resolveRestoreTarget(profile, database, reservationId, signal);
      const remote = !coordinator
        ? []
        : holdId === undefined
          ? await coordinator.checkPendingEdits(target, database, signal)
          : await coordinator.checkPendingEdits(target, database, signal, holdId);
      signal.throwIfAborted();
      if (coordinator && reservationId !== undefined && remote.length === 0)
        await verifyRestoreConnections(target, database, reservationId, signal);
      signal.throwIfAborted();
      const local =
        holdId !== undefined && remote.length === 0
          ? await checkLocalRestoreEdits(target, database, holdId, signal)
          : pendingRestoreEdits(target, database);
      held = [...new Set([...local, ...remote])];
    } catch (error) {
      signal.throwIfAborted();
      throw new Error(
        "Could not check pending edits " + location + " (" + toIpcError(error).message + ").",
        { cause: error },
      );
    }
    if (held.length > 0)
      throw new Error(
        "Commit or discard pending edits in " +
          held.slice(0, 6).join(", ") +
          " before " +
          step +
          " " +
          (profile.wholeProfile && step === "restoring" ? location : database) +
          ".",
      );
  };

  const refreshTarget = async (
    operation: SyncOperation,
    profile: RestoreTargetProfile,
    database: string,
    reservationId: string,
    finalWriteCompleted = false,
  ) => {
    if (finalWriteCompleted) {
      operation.finishing = true;
      setJobControl("finishing");
    }
    setProgress({ stage: "Refreshing target workspaces…", bytes: 0, total: null });
    try {
      const target = await resolveRestoreTarget(profile, database, reservationId);
      const outcomes = await Promise.allSettled([
        refreshRestoredDatabase(qc, target, database),
        Promise.resolve().then(() => workspace?.refreshRestoredDatabase(target, database)),
      ]);
      const failure = outcomes.find((outcome) => outcome.status === "rejected");
      if (failure) throw failure.reason;
    } catch (error) {
      const title = profile.wholeProfile
        ? "Could not refresh workspaces on the target server"
        : "Could not refresh the workspace for " + database;
      const description = toIpcError(error).message;
      operation.warnings.push(title + " (" + description + ").");
      toast.warning(title, { description });
    }
  };

  const withRestoreReservation = async (
    operation: SyncOperation,
    profile: SyncRestoreProfile,
    database: string,
    run: (reservationId: string) => Promise<void>,
    approvedConnectionStamp?: string,
    syncSource?: SyncRestoreSource,
  ) => {
    const signal = operation.controller.signal;
    signal.throwIfAborted();
    setProgress({ stage: "Reserving " + database + " for restore", bytes: 0, total: null });
    const wholeProfile = profile.wholeProfile === true;
    const reservationId = await (
      approvedConnectionStamp === undefined
        ? ipc.backup.reserveRestore(profile.id, database, wholeProfile, profile.updatedAt)
        : ipc.backup.reserveRestore(
            profile.id,
            database,
            wholeProfile,
            undefined,
            approvedConnectionStamp,
            syncSource,
          )
    ).catch((error) => {
      signal.throwIfAborted();
      throw error;
    });
    try {
      signal.throwIfAborted();
      await run(reservationId);
    } catch (error) {
      const interrupted = operation.interruptedRestore;
      if (interrupted)
        await refreshTarget(operation, interrupted.profile, interrupted.database, reservationId);
      throw error;
    } finally {
      try {
        await ipc.backup.releaseRestore(reservationId);
      } catch (error) {
        const title = "Could not release the restore reservation for " + database;
        const description = toIpcError(error).message;
        operation.warnings.push(title + " (" + description + ").");
        toast.warning(title, { description });
      } finally {
        releaseRestoreEdits(reservationId);
      }
    }
  };

  const sync = async () => {
    if (!canSync || !driver || !source || !target || !sourceDumpBinary || !syncRestoreBinary)
      return;
    if (scheduledSync && scheduledRunStarted.current === scheduledSync.runId) return;
    const operation = beginOperation();
    if (!operation) return;
    if (scheduledSync) scheduledRunStarted.current = scheduledSync.runId;
    const signal = operation.controller.signal;
    const previousResult = manualSyncResult?.reviewing ? manualSyncResult : null;
    const previousReview = previousResult?.remaining;
    let reviewedConnections = previousReview?.connections;
    const synced: string[] = [];
    const created: string[] = [];
    const recoveryPaths: string[] = [];
    const leftoverDumpPaths: string[] = [];
    const approvedTargetTables: ApprovedTargetInventory[] = [];
    let activeRow: SyncWorkRow | null = null;
    let verifyingTargetInventory = false;
    let outcome: ScheduledSyncOutcome = { status: "cancelled", details: "The sync was cancelled." };
    try {
      const mappedConnections =
        explicitDestination && serverComparison.data
          ? { source: serverComparison.data[1], target: serverComparison.data[2] }
          : undefined;
      const [sameServer, sourceStamp, targetStamp] = await checkSyncConnections(
        source,
        target,
        approvedConnections ?? reviewedConnections ?? mappedConnections,
      );
      signal.throwIfAborted();
      reviewedConnections = { source: sourceStamp, target: targetStamp };
      if (sameServer && repeatsSourceDatabase) throw new Error(SYNC_SAME_DATABASE);
      const tablesToCopy = scope === "tables" ? selectedTables : null;
      // A client option file must not redirect a mapped dump or restore to another database.
      const mysqlMappedFlags = mappedDestination && usesMysqlDump ? ["--no-defaults"] : [];
      for (const row of workRows) {
        signal.throwIfAborted();
        const { source: sourceName, target: targetName } = row;
        if (!sourceName || !targetName) continue;
        activeRow = row;
        const replacing = row.action === "Replace";
        const writingExisting = row.action !== "Create";
        const preflightTarget = restoreProfile(target, usesMysqlDump);
        if (writingExisting) await confirmNoStagedEdits(preflightTarget, targetName, signal);
        const verifyDestination = mappedTargetTableSignatures
          ? async () => {
              const failure = "Could not verify destination database " + targetName + ".";
              const inventory = await inspectForReplacement(
                () =>
                  withHostKeyTrust(target.id, "connect", target.name, () =>
                    ipc.backup.inspectTarget(target.id, targetStamp),
                  ),
                failure,
                signal,
              );
              if (!inventory.databases.includes(targetName))
                throw new SyncTargetReviewRequired(
                  "Destination database " +
                    targetName +
                    " is no longer available. Choose a destination again.",
                );
              const tables = await inspectForReplacement(
                () => inspectBackupTableInventory(target, targetName, targetStamp),
                failure,
                signal,
              );
              if (
                JSON.stringify(tableSignatures(tables)) !==
                JSON.stringify(mappedTargetTableSignatures)
              )
                throw new SyncTargetReviewRequired(
                  "Tables in destination database " +
                    targetName +
                    " changed. Review the Sync plan and choose the destination again.",
                );
            }
          : undefined;
        await verifyDestination?.();
        const readSourceTables = () =>
          inspectForReplacement(
            () => inspectBackupTableInventory(source, sourceName, sourceStamp),
            "Could not check the tables to copy from " + sourceName + ".",
            signal,
          );
        const mysqlSourceTables =
          usesMysqlDump && (replacing || tablesToCopy !== null) ? await readSourceTables() : null;
        const mappedDependencyKey = scheduledMappedScope
          ? selectedDependencyKey(sourceDependencies, selectedTableKeySet)
          : null;
        const verifyMappedSource = async (inventory?: TableSummary[]) => {
          if (!scheduledMappedScope) return;
          const currentTables = new Set(tableSignatures(inventory ?? (await readSourceTables())));
          if (scheduledMappedScope.tables.some((signature) => !currentTables.has(signature)))
            throw new SyncTargetReviewRequired(
              "The scheduled source tables changed. Review the Sync plan.",
            );
          const dependencies = await inspectForReplacement(
            () => ipc.backup.inspectDatabaseDependencies(source.id, sourceName),
            "Could not verify the scheduled source dependencies.",
            signal,
          );
          if (selectedDependencyKey(dependencies, selectedTableKeySet) !== mappedDependencyKey)
            throw new SyncTargetReviewRequired(
              "The scheduled source dependencies changed. Review the Sync plan.",
            );
        };
        await verifyMappedSource(mysqlSourceTables ?? undefined);
        if (mysqlSourceTables && tablesToCopy) {
          const currentTables = new Set(tableSignatures(mysqlSourceTables));
          if (tableSignatures(tablesToCopy).some((signature) => !currentTables.has(signature))) {
            void qc.invalidateQueries({ queryKey: backupKeys.tables(source.id, sourceName) });
            throw new SyncTargetReviewRequired(
              "A selected source table in " +
                sourceName +
                " changed or is no longer available. Review the Sync plan.",
            );
          }
        }
        const mysqlIncomingTables =
          replacing && mysqlSourceTables
            ? (tablesToCopy ?? mysqlSourceTables).map(({ name }) => name)
            : null;
        const tempPath = await ipc.backup.syncTempPath(driver);
        try {
          await runCommand(operation, {
            mode: "backup",
            profile: source,
            database: sourceName,
            binary: sourceDumpBinary,
            flags: [
              ...mysqlMappedFlags,
              ...syncBackupFlags(driver, tablesToCopy, row.action !== "Copy"),
            ],
            path: tempPath,
            label: "Dumping " + sourceName,
            approvedConnectionStamp: sourceStamp,
            mysqlTableNames: usesMysqlDump ? tablesToCopy?.map(({ name }) => name) : undefined,
          });
          signal.throwIfAborted();
          if (
            mysqlSourceTables &&
            JSON.stringify(tableSignatures(mysqlSourceTables)) !==
              JSON.stringify(tableSignatures(await readSourceTables()))
          )
            throw new SyncTargetReviewRequired(
              "The MySQL table list in " +
                sourceName +
                " changed during export. Review the Sync plan before running it again.",
            );
          setProgress({ stage: "Inspecting the source dump", bytes: 0, total: null });
          const file = await ipc.backup.inspectSyncDump(tempPath);
          signal.throwIfAborted();
          const restoreBinary = pickBinary(
            binaries,
            restoreTool(driver, file.kind),
            targetTarget.data?.server ?? null,
            targetBinaryPath,
          );
          if (!restoreBinary) throw new Error("The required restore tool is not installed.");
          const restoreTarget = restoreProfile(target, file.kind === "sql");
          await withRestoreReservation(
            operation,
            restoreTarget,
            targetName,
            async (reservationId) => {
              if (writingExisting && restoreTarget.wholeProfile !== preflightTarget.wholeProfile)
                await confirmNoStagedEdits(restoreTarget, targetName, signal, { reservationId });
              const verifyReplacement =
                verifyDestination || (replacing && (scheduledSync || mysqlIncomingTables !== null))
                  ? async () => {
                      await verifyMappedSource();
                      await verifyDestination?.();
                      if (scheduledSync)
                        await checkScheduledTargetInventory(
                          driver,
                          scheduledSync.schedule,
                          target,
                          targetName,
                          targetStamp,
                          signal,
                        );
                      if (mysqlIncomingTables !== null)
                        await checkMysqlReplaceForeignKeys(
                          target,
                          targetName,
                          mysqlIncomingTables,
                          targetStamp,
                          signal,
                        );
                    }
                  : undefined;
              if (row.action === "Replace" && recoveryFolder) {
                const recoveryFlags =
                  driver === "postgres"
                    ? ["--format=custom", "--no-owner", "--no-privileges"]
                    : ["--single-transaction", "--routines", "--events", "--triggers"];
                const recoveryPath = joinPath(
                  recoveryFolder,
                  dumpName(targetName, driver === "postgres" ? ".dump" : ".sql"),
                );
                const backup = await runCommand(operation, {
                  mode: "backup",
                  reservationId,
                  profile: target,
                  database: targetName,
                  binary: targetRecoveryBinary!,
                  flags: [...mysqlMappedFlags, ...recoveryFlags],
                  path: recoveryPath,
                  label: "Backing up target " + targetName,
                  verifyReplacement,
                });
                recoveryPaths.push(backup.path);
              } else if (row.action === "Create") {
                await createTargetDatabase(restoreTarget, targetName, signal, reservationId);
                created.push(targetName);
                void qc.invalidateQueries({ queryKey: backupKeys.target(target.id) });
              }
              await runCommand(operation, {
                mode: "restore",
                reservationId,
                profile: restoreTarget,
                database: targetName,
                binary: restoreBinary,
                flags: driver === "postgres" ? PG_PLAIN_RESTORE_FLAGS : mysqlMappedFlags,
                path: file.path,
                label:
                  "Restoring " +
                  (restoreTarget.wholeProfile && !explicitDestination
                    ? "on " + restoreTarget.name
                    : targetName),
                verifyReplacement,
              });
              synced.push(sourceName + " → " + targetName);
              await refreshTarget(
                operation,
                restoreTarget,
                targetName,
                reservationId,
                synced.length === workRows.length,
              );
              if (scheduledSync) {
                verifyingTargetInventory = true;
                const tables = await inspectBackupTableInventory(
                  target,
                  targetName,
                  approvedConnections?.target,
                );
                approvedTargetTables.push({
                  database: targetName,
                  tables: tableSignatures(tables),
                });
                verifyingTargetInventory = false;
              }
            },
            targetStamp,
            { profileId: source.id, database: sourceName, approvedConnectionStamp: sourceStamp },
          );
        } finally {
          await ipc.backup.cleanupSyncDump(tempPath).catch((error) => {
            leftoverDumpPaths.push(tempPath + " (" + toIpcError(error).message + ")");
          });
        }
        activeRow = null;
      }
      if (mappedDestination)
        void qc.invalidateQueries({
          queryKey: backupKeys.tables(target.id, mappedDestination, target.updatedAt),
        });
      setSyncApproval(null);
      const reviewCompletedCopy =
        scheduledMappedScope && workRows.some(({ action }) => action === "Copy");
      outcome = {
        status: "success",
        details: reviewCompletedCopy
          ? "The selected tables were copied. The schedule was paused for review before replacing them."
          : "",
        ...(scheduledSync ? { approvedTargetTables } : {}),
        ...(reviewCompletedCopy ? { pauseSchedule: true, mappedReviewRequired: true } : {}),
      };
    } catch (error) {
      const cancelled = isOperationCancelled(error);
      const message = toIpcError(error).message;
      const interrupted = operation.interruptedRestore;
      if (
        explicitDestination &&
        (error instanceof SyncTargetReviewRequired ||
          message === SYNC_CONNECTION_CHANGED ||
          message === SYNC_SAME_DATABASE)
      ) {
        setExplicitDestination({ ...explicitDestination, needsReview: true });
        setSyncApproval(null);
        void qc.invalidateQueries({ queryKey: backupKeys.target(target.id) });
        if (mappedDestination)
          void qc.invalidateQueries({ queryKey: backupKeys.tables(target.id, mappedDestination) });
      }
      if (
        scheduledSync &&
        (message === SYNC_CONNECTION_CHANGED || message === SYNC_SAME_DATABASE)
      ) {
        outcome = {
          ...needsConnectionReview(message),
          status: created.length || synced.length || interrupted ? "failed" : "skipped",
        };
      } else if (
        scheduledSync &&
        (error instanceof SyncTargetReviewRequired ||
          (scheduledMappedScope && toIpcError(error).code === "SYNC_RESTORE_SCOPE"))
      ) {
        outcome = {
          status: created.length || synced.length || interrupted ? "failed" : "skipped",
          details: message,
          pauseSchedule: true,
          ...(scheduledMappedScope ? { mappedReviewRequired: true } : {}),
        };
      } else if (scheduledSync && verifyingTargetInventory) {
        const details =
          (synced.length === workRows.length
            ? "Sync completed"
            : "Sync stopped after partial progress") +
          ", but the target table inventory could not be verified. The schedule was paused.\n" +
          message;
        outcome = {
          status: "failed",
          details,
          pauseSchedule: true,
          ...(scheduledMappedScope ? { mappedReviewRequired: true } : {}),
        };
      } else {
        const pauseSchedule =
          scheduledSync !== null && Boolean(created.length || synced.length || interrupted);
        outcome = {
          status: cancelled ? "cancelled" : "failed",
          details: [
            cancelled ? "The sync was canceled." : message,
            pauseSchedule ? "The schedule was paused for review." : null,
          ]
            .filter(Boolean)
            .join("\n"),
          ...(pauseSchedule ? { pauseSchedule: true } : {}),
          ...(pauseSchedule && scheduledMappedScope ? { mappedReviewRequired: true } : {}),
        };
      }
    } finally {
      const changes = operationDetails(
        synced,
        created,
        recoveryPaths,
        operation.interruptedRestore?.database,
      );
      const allChanges = [
        previousResult?.changes,
        changes,
        ...operation.warnings,
        leftoverDumpPaths.length
          ? "Temporary source dumps remain: " + leftoverDumpPaths.join(", ")
          : null,
      ]
        .filter(Boolean)
        .join("\n");
      const stoppedAt =
        !scheduledSync && activeRow && `Stopped at: ${activeRow.source} → ${activeRow.target}`;
      outcome.details = [outcome.details, stoppedAt, allChanges].filter(Boolean).join("\n");
      if (!scheduledSync) {
        const completed = outcome.status === "success";
        const targetMayHaveChanged = Boolean(
          created.length || synced.length || operation.interruptedRestore,
        );
        const requiresReview = !completed && (previousResult !== null || targetMayHaveChanged);
        const pendingRows = workRows.slice(synced.length);
        const remaining =
          requiresReview &&
          !explicitDestination &&
          scope === "database" &&
          syncProfileKey &&
          reviewedConnections &&
          pendingRows.length > 0 &&
          !operation.interruptedRestore &&
          !pendingRows.some(({ target }) => created.includes(target))
            ? { profileKey: syncProfileKey, connections: reviewedConnections, rows: pendingRows }
            : null;
        if (requiresReview) setSyncApproval(null);
        setManualSyncResult({
          status: outcome.status,
          details: outcome.details,
          changes: allChanges,
          requiresReview,
          remaining,
          reviewing: false,
        });
        focusResultOnFinish.current = true;
      }
      endOperation();
      if (scheduledSync) completeScheduled(outcome);
    }
  };

  const restore = async () => {
    if (!canRestore || !driver || !target) return;
    const operation = beginOperation();
    if (!operation) return;
    const signal = operation.controller.signal;
    const preparationId = crypto.randomUUID();
    const previousResult = manualRestoreResult?.reviewing ? manualRestoreResult : null;
    const restored: string[] = [];
    const created: string[] = [];
    const recoveryPaths: string[] = [];
    let activeSelection: RestoreSelection | null = null;
    let status: ManualRestoreResult["status"] = "success";
    let failure: string | null = null;
    try {
      setProgress({ stage: "Checking selected dump files…", bytes: 0, total: null });
      await ipc.backup.prepareRestoreSources(
        preparationId,
        restoreFiles.map(({ file }) => file),
        signal,
      );
      for (const selection of restoreFiles) {
        signal.throwIfAborted();
        activeSelection = selection;
        const database = selection.database.trim();
        const exists = targetHasDatabase(driver, targetDatabases, database);
        const tool = restoreTool(driver, selection.file.kind);
        const binary = pickBinary(
          binaries,
          tool,
          targetTarget.data?.server ?? null,
          targetBinaryPath,
        );
        if (!binary) throw new Error("The required restore tool is not installed: " + tool);
        const restoreTarget = restoreProfile(target, selection.file.kind === "sql");
        await withRestoreReservation(operation, restoreTarget, database, async (reservationId) => {
          if (exists) {
            await confirmNoStagedEdits(restoreTarget, database, signal, { reservationId });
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
            const backup = await runCommand(operation, {
              mode: "backup",
              reservationId,
              profile: target,
              database,
              binary: backupToolBinary,
              flags,
              path,
              label: "Backing up " + database + " before restore",
            });
            recoveryPaths.push(backup.path);
          } else {
            await createTargetDatabase(restoreTarget, database, signal, reservationId);
            created.push(database);
            void qc.invalidateQueries({ queryKey: backupKeys.target(target.id) });
          }
          await runCommand(operation, {
            mode: "restore",
            reservationId,
            restorePreparationId: preparationId,
            profile: restoreTarget,
            database,
            binary,
            flags:
              driver === "postgres"
                ? selection.file.kind === "sql"
                  ? PG_PLAIN_RESTORE_FLAGS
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
            label:
              "Restoring " + (restoreTarget.wholeProfile ? "on " + restoreTarget.name : database),
          });
          restored.push(`${selection.file.name} → ${database}`);
          await refreshTarget(
            operation,
            restoreTarget,
            database,
            reservationId,
            restored.length === restoreFiles.length,
          );
        });
        activeSelection = null;
      }
    } catch (error) {
      const cancelled = signal.aborted || isOperationCancelled(error);
      const ipcError = toIpcError(error);
      const sourceProblem = cancelled ? null : restoreSourceProblem(ipcError);
      if (sourceProblem) setRestoreSourceError(sourceProblem);
      status = cancelled ? "cancelled" : "failed";
      failure = cancelled ? null : (sourceProblem ?? ipcError.message);
    } finally {
      try {
        await ipc.backup.releaseRestoreSources(preparationId);
      } catch (error) {
        operation.warnings.push(
          `Could not release the prepared restore files (${toIpcError(error).message}).`,
        );
      }
      const interrupted = operation.interruptedRestore;
      const changes = [
        previousResult?.changes,
        operationDetails(restored, created, recoveryPaths, interrupted?.database),
        ...operation.warnings,
      ]
        .filter(Boolean)
        .join("\n");
      const stoppedAt =
        activeSelection &&
        `Stopped at: ${activeSelection.file.name} → ${activeSelection.database.trim()}`;
      const details = [failure, stoppedAt, changes].filter(Boolean).join("\n");
      const targetMayHaveChanged = Boolean(created.length || restored.length || interrupted);
      const requiresReview =
        status !== "success" && (previousResult !== null || targetMayHaveChanged);
      const pending = restoreFiles.slice(restored.length);
      const remaining =
        requiresReview &&
        pending.length &&
        !interrupted &&
        !pending.some(({ database }) => created.includes(database.trim()))
          ? {
              selections: pending,
              planKey: restorePlanIdentity(target, driver, targetDatabases, pending),
            }
          : null;
      if (targetMayHaveChanged || requiresReview) setRestoreApproval(null);
      setManualRestoreResult({
        status,
        details,
        changes,
        requiresReview,
        remaining,
        reviewing: false,
      });
      focusResultOnFinish.current = true;
      endOperation();
    }
  };

  const beginPicker = (kind: SyncPicker, opener: HTMLButtonElement) => {
    if (pickerRequest.current || operationRef.current || busy || !open || scheduledSync !== null)
      return null;
    const request = capturePickerFocus(opener);
    pickerRequest.current = request;
    setPicker(kind);
    return request;
  };

  const saveSourceDump = async (opener: HTMLButtonElement) => {
    if (!canSaveSourceDump || !driver || !source || !sourceDatabase || !sourceDumpBinary) return;
    const tables = scope === "tables" ? selectedTables : null;
    const request = beginPicker("source-dump", opener);
    if (!request) return;
    let operation: SyncOperation | null = null;
    try {
      const folder = await pickBackupFolder(loadLastDir());
      if (pickerRequest.current !== request || !folder) return;
      const sourceStamp = await ipc.backup.syncProfileStamp(source.id, source.updatedAt);
      if (pickerRequest.current !== request) return;
      finishPicker(request, false);
      operation = beginOperation();
      if (!operation) return;
      saveLastDir(folder);
      const path = joinPath(folder, dumpName(sourceDatabase, backupExtension(driver, [], false)));
      const flags = syncBackupFlags(driver, tables).filter(
        (flag) => !["--clean", "--if-exists", "--add-drop-table"].includes(flag),
      );
      const result = await runCommand(operation, {
        mode: "backup",
        profile: source,
        database: sourceDatabase,
        binary: sourceDumpBinary,
        flags,
        path,
        label: "Saving source dump",
        approvedConnectionStamp: sourceStamp,
        mysqlTableNames: usesMysqlDump ? tables?.map(({ name }) => name) : undefined,
      });
      toast.success("Source dump saved", { description: result.path });
    } catch (error) {
      if (!operation && pickerRequest.current !== request) return;
      if (!isOperationCancelled(error))
        toast.error("Could not save the source dump", {
          description: describeBackupSourceError(error, "sync"),
        });
      else if (operation?.controller.signal.aborted) toast.message("Source dump canceled");
    } finally {
      if (operation) endOperation();
      else finishPicker(request);
    }
  };

  const chooseRestoreFiles = async (opener: HTMLButtonElement) => {
    const request = beginPicker("restore-files", opener);
    if (!request) return;
    const reviewedTargetId = target?.id;
    try {
      const paths = await pickRestoreFiles(loadLastDir());
      if (pickerRequest.current !== request || !paths?.length) return;
      const controller = new AbortController();
      restoreInspection.current = controller;
      setPicker("restore-inspection");
      const files: RestoreFileInfo[] = [];
      for (const path of paths) {
        controller.signal.throwIfAborted();
        files.push(await ipc.backup.inspectFile(path, controller.signal));
      }
      if (pickerRequest.current !== request) return;
      const mappedDatabases = new Map(
        restoreFiles.map(({ file, database }) => [file.path, database]),
      );
      const reviewingSameFiles =
        restoreSourceError !== null &&
        files.length === mappedDatabases.size &&
        files.every((file) => mappedDatabases.has(file.path));
      setRestoreFiles(
        files.map((file) => {
          const previousDatabase = reviewingSameFiles ? mappedDatabases.get(file.path) : undefined;
          return {
            file,
            database:
              previousDatabase ??
              file.name.replace(/(\.sql\.gz|\.sql|\.dump|\.backup|\.tar)$/i, ""),
          };
        }),
      );
      if (reviewedTargetId) setTargetId((previous) => previous || reviewedTargetId);
      setRestoreMode(true);
      setRestoreSourceError(null);
      if (!reviewingSameFiles) setRestoreFolder(null);
      setRestoreApproval(null);
      setSyncApproval(null);
      const first = paths[0];
      const folder = first ? dirname(first) : null;
      if (folder) saveLastDir(folder);
      if (!restoreMode) finishPicker(request, false);
    } catch (error) {
      if (pickerRequest.current === request)
        toast.error("Could not inspect dump files", { description: toIpcError(error).message });
    } finally {
      finishPicker(request);
    }
  };

  const chooseFolder = async (opener: HTMLButtonElement) => {
    const request = beginPicker("recovery-folder", opener);
    if (!request) return;
    try {
      const previous = restoreMode ? restoreFolder : recoveryFolder;
      const folder = await pickBackupFolder(previous ?? loadLastDir());
      if (pickerRequest.current !== request || !folder) return;
      if (restoreMode) setRestoreFolder(folder);
      else setRecoveryFolder(folder);
      saveLastDir(folder);
    } catch (error) {
      if (pickerRequest.current === request) {
        toast.error("Could not choose a folder", { description: toIpcError(error).message });
      }
    } finally {
      finishPicker(request);
    }
  };

  const cancel = async () => {
    const operation = operationRef.current;
    if (!operation || operation.cancelRequested || operation.finishing) return;
    operation.controller.abort(new OperationCancelled());
    setJobControl("stopping");
    const current = operation.jobId;
    if (current === null) return;
    operation.cancelRequested = true;
    try {
      await ipc.backup.cancel(current, true);
    } catch (error) {
      if (operationRef.current === operation && operation.jobId === current) {
        operation.cancelRequested = false;
        setJobControl("running");
        toast.error("Could not cancel the running job", { description: toIpcError(error).message });
      }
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
    if (
      !open ||
      !scheduledSync ||
      scheduledRunStarted.current === scheduledSync.runId ||
      scheduledRunReported.current === scheduledSync.runId
    )
      return;
    if (profilesQuery.isPending) return;
    if (scheduledSync.schedule.mappedReviewRequired) {
      scheduledCompletion.current({
        status: "skipped",
        details: SYNC_MAPPED_REVIEW_REQUIRED,
        pauseSchedule: true,
        mappedReviewRequired: true,
      });
      return;
    }
    if (targetReadOnly) {
      scheduledCompletion.current(
        needsConnectionReview(
          "The scheduled target connection is read-only. Choose a writable target connection and review the Sync plan.",
        ),
      );
      return;
    }
    if (!approvedConnections) {
      scheduledCompletion.current(
        needsConnectionReview(
          "This schedule predates connection approval. Review the Sync plan before running it.",
        ),
      );
      return;
    }
    if (scheduledSync.schedule.connectionReviewRequired) {
      scheduledCompletion.current(needsConnectionReview(SYNC_CONNECTION_CHANGED));
      return;
    }
    if (
      source?.id !== scheduledSync.schedule.sourceProfileId ||
      target?.id !== scheduledSync.schedule.targetProfileId ||
      !driver
    ) {
      scheduledCompletion.current(
        needsConnectionReview(
          "A scheduled connection is missing or uses a different database engine. Review the Sync plan before running it.",
        ),
      );
      return;
    }
    if (connectionCheck.error) {
      scheduledCompletion.current(
        needsConnectionReview(
          "Could not verify the scheduled connections. " +
            toIpcError(connectionCheck.error).message,
        ),
      );
      return;
    }
    if (!connectionsReady) return;
    if (scheduledInventoryConnectionChanged) {
      scheduledCompletion.current(needsConnectionReview(SYNC_CONNECTION_CHANGED));
      return;
    }
    if (sourceTarget.isPending || targetTarget.isPending || binariesQuery.isPending) return;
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
    if (serverComparison.error) {
      scheduledCompletion.current(
        needsConnectionReview(
          "Could not verify the scheduled connections. " +
            toIpcError(serverComparison.error).message,
        ),
      );
      return;
    }
    if (scheduledPlanProblem) {
      scheduledCompletion.current({
        status: "skipped",
        details: scheduledPlanProblem,
        pauseSchedule: true,
        ...(scheduledMappedScope ? { mappedReviewRequired: true } : {}),
      });
      return;
    }
    if (databaseSelfSyncProblem) {
      scheduledCompletion.current(needsConnectionReview(databaseSelfSyncProblem));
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
    approvedConnections,
    connectionCheck.error,
    connectionsReady,
    scheduledInventoryConnectionChanged,
    profilesQuery.isPending,
    targetReadOnly,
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
    scheduledMappedScope,
    serverComparison.error,
    databaseSelfSyncProblem,
    canSync,
    isLoading,
  ]);
  scheduledStart.current = () => void sync();

  const createSchedule = async (draft: SyncScheduleDraft) => {
    if (!source || !target || !driver)
      throw new Error("Choose a matching source and target first.");
    if (targetReadOnly) throw new Error("Choose a writable target connection before saving.");
    if (!canSchedule)
      throw new Error("Review the approved database plan and its recovery requirements first.");
    const mappedScope =
      schedulingMappedScope && mappedDestination && mappedTargetTableSignatures && sourceDatabase
        ? { destination: mappedDestination, tables: tableSignatures(selectedTables) }
        : null;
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
    const approvedTargetTables: ApprovedTargetInventory[] =
      mappedScope && mappedTargetTableSignatures
        ? [{ database: mappedScope.destination, tables: mappedTargetTableSignatures }]
        : workRows.flatMap((row) => {
            if (row.action !== "Replace" || row.target === null) return [];
            const index = scheduleInventoryDatabases.indexOf(row.target);
            const tables = index >= 0 ? scheduleInventoryQueries[index]?.data : undefined;
            if (!tables) throw new Error("Could not inspect target database " + row.target + ".");
            return [{ database: row.target, tables: tableSignatures(tables) }];
          });
    const { allowCreatedTargetReplacement, ...scheduleDraft } = draft;
    const mappedConnections =
      mappedScope && serverComparison.data
        ? { source: serverComparison.data[1], target: serverComparison.data[2] }
        : undefined;
    const [sameServer, sourceApproval, targetApproval] = await checkSyncConnections(
      source,
      target,
      mappedConnections,
    );
    if (sameServer && repeatsSourceDatabase) throw new Error(SYNC_SAME_DATABASE);
    if (mappedScope && sourceDatabase) {
      const [sourceInventory, destinationInventory] = await Promise.all([
        inspectBackupTableInventory(source, sourceDatabase, sourceApproval),
        inspectBackupTableInventory(target, mappedScope.destination, targetApproval),
      ]);
      const actualSource = new Set(tableSignatures(sourceInventory));
      if (mappedScope.tables.some((signature) => !actualSource.has(signature)))
        throw new Error("The selected source tables changed. Review the Sync plan before saving.");
      const destinationProblem = scheduledTargetInventoryProblem(driver, approvedTargetTables, [
        { database: mappedScope.destination, tables: tableSignatures(destinationInventory) },
      ]);
      if (destinationProblem) throw new Error(destinationProblem);
    }
    const schedule: SyncSchedule = {
      ...scheduleDraft,
      id: reviewSchedule?.id ?? crypto.randomUUID(),
      sourceProfileId: source.id,
      targetProfileId: target.id,
      approvedConnections: { source: sourceApproval, target: targetApproval },
      sourceDatabases: [...selectedSourceDatabases],
      conflictPolicy: policy,
      approvedPlan: mappedScope ? databaseRows : automaticDatabaseRows,
      ...(mappedScope ? { mappedScope } : {}),
      replaceCreatedTargets: !mappedScope && allowCreatedTargetReplacement,
      createdTargets: [],
      approvedTargetTables,
      enabled: false,
      nextRunAt: null,
      createdAt: reviewSchedule?.createdAt ?? new Date().toISOString(),
      lastRunAt: reviewSchedule?.lastRunAt ?? null,
    };
    if (reviewSchedule) await addSchedule(schedule, reviewSchedule);
    else await addSchedule(schedule);
    toast.success(reviewSchedule ? "Paused schedule updated" : "Paused schedule created", {
      description: "Review and approve it in Schedules.",
    });
    setSchedulesOpen(true);
  };

  const loadingText = isLoading
    ? connectionCheck.isFetching
      ? "Verifying scheduled connections…"
      : "Loading connection details…"
    : driver === null && !missingTarget && (restoreMode || !missingSource)
      ? restoreMode
        ? "Choose a PostgreSQL or MySQL target connection."
        : "Choose connections that use the same database engine."
      : null;

  const operationResult = restoreMode ? manualRestoreResult : manualSyncResult;
  const canReviewResult = restoreMode ? canReviewRemainingRestore : canReviewRemaining;
  const needsResultReview = restoreMode ? needsRestoreResultReview : needsSyncResultReview;
  const reviewRemaining = () => {
    if (restoreMode) {
      if (!manualRestoreResult || !remainingRestore || !canReviewRemainingRestore) return;
      setRestoreFiles(remainingRestore.selections);
      setRestoreApproval(null);
      setManualRestoreResult({ ...manualRestoreResult, reviewing: true });
      restorePlanHeading.current?.focus();
    } else {
      if (!manualSyncResult || !remainingSync || !canReviewRemaining) return;
      setSelectedDatabases(remainingSync.rows.map(({ source }) => source));
      setScope("database");
      setSelectedTableKeys(null);
      setSyncApproval(null);
      setManualSyncResult({ ...manualSyncResult, reviewing: true });
      planHeading.current?.focus();
    }
  };
  const startNew = () => {
    if (restoreMode) {
      setRestoreApproval(null);
      setManualRestoreResult(null);
      restorePlanHeading.current?.focus();
    } else {
      setSyncApproval(null);
      setManualSyncResult(null);
      planHeading.current?.focus();
    }
  };

  return (
    <>
      <Dialog
        open={open}
        onOpenChange={(next) =>
          !operationRef.current && !closingBlocked && scheduledSync === null && changeOpen(next)
        }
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
                <FileUp className="text-brand-foreground size-4" />
              ) : (
                <DatabaseBackup className="text-brand-foreground size-4" />
              )}
              {restoreMode
                ? "Restore dump files"
                : reviewSchedule
                  ? "Review Sync Schedule"
                  : "Sync Database"}
            </DialogTitle>
            <DialogDescription className="text-muted-foreground text-xs">
              {restoreMode
                ? "Restore one or more PostgreSQL or MySQL dump files into mapped databases."
                : reviewSchedule
                  ? "Review the saved connections and database plan before approving the schedule again."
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
                {missingSource && !restoreMode && (
                  <FormError className="mt-2">
                    The selected source connection is no longer available. Choose a connection.
                  </FormError>
                )}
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
                      setSyncApproval(null);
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
                      setSyncApproval(null);
                    }}
                  >
                    None
                  </Button>
                </div>
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {source && sourceTarget.isPending && (
                  <QuietStatus delay={350} className="block px-3 py-2">
                    Loading databases
                  </QuietStatus>
                )}
                {sourceError && !restoreMode && (
                  <FormError className="mx-3 my-2">{sourceError}</FormError>
                )}
                {missingWorkspaceSourceDatabase && !restoreMode && (
                  <FormError className="mx-3 my-2">
                    The workspace database {workspaceSourceDatabase} is unavailable. Choose a source
                    database.
                  </FormError>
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
                {missingTarget && (
                  <FormError className="mt-2">
                    The selected target connection is no longer available. Choose a connection.
                  </FormError>
                )}
                {targetReadOnly && (
                  <p className="text-destructive mt-2 text-[10px]">
                    This target connection is read-only.
                  </p>
                )}
              </div>
              {showDestinationPicker && (
                <div className="border-border border-b px-3 py-2">
                  <p className="text-xs font-medium">Destination database</p>
                  <Select
                    value={
                      mappedDestination
                        ? "database:" + mappedDestination
                        : explicitDestination
                          ? "review"
                          : "automatic"
                    }
                    onValueChange={(value) => {
                      if (value === "automatic") setExplicitDestination(null);
                      else if (destinationContext && value.startsWith("database:"))
                        setExplicitDestination({
                          database: value.slice("database:".length),
                          context: destinationContext,
                          needsReview: false,
                        });
                      setSyncApproval(null);
                    }}
                    disabled={
                      busy ||
                      scheduledSync !== null ||
                      (!destinationContext && !explicitDestination)
                    }
                  >
                    <SelectTrigger
                      aria-label="Destination database"
                      className="mt-1 h-7 w-full text-xs"
                    >
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="automatic">Automatic</SelectItem>
                      {explicitDestination && !mappedDestination && (
                        <SelectItem value="review" disabled>
                          {explicitDestination.database} (choose again)
                        </SelectItem>
                      )}
                      {destinationOptions.map((database) => (
                        <SelectItem
                          key={database}
                          value={"database:" + database}
                          disabled={
                            !destinationContext ||
                            (serverComparison.data?.[0] === true &&
                              driver !== null &&
                              sourceDatabase !== null &&
                              keyOfDatabase(driver, database) ===
                                keyOfDatabase(driver, sourceDatabase))
                          }
                        >
                          {database}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                  {explicitDestination && !mappedDestination && (
                    <FormError className="mt-2">
                      Review the source and choose the destination database again.
                    </FormError>
                  )}
                  {mappedDestination && policy === "keepBoth" && (
                    <FormError className="mt-2">
                      Choose Automatic to use Keep both, or choose a conflict policy for this
                      destination.
                    </FormError>
                  )}
                  {mappedDestination && policy === "skip" && mappedMysqlViews && (
                    <FormError className="mt-2">
                      Copying MySQL views into an existing destination requires Replace duplicates
                      and a recovery backup.
                    </FormError>
                  )}
                  {mappedDestination &&
                    policy === "skip" &&
                    scope === "tables" &&
                    tableHasReplacement &&
                    !mappedMysqlViews && (
                      <p className="text-muted-foreground mt-2 text-xs">
                        Some selected tables already exist. Uncheck those tables or choose Replace
                        duplicates.
                      </p>
                    )}
                </div>
              )}
              <div className="text-muted-foreground border-border border-b px-3 py-2 text-xs">
                Target databases · {targetDatabases.length}
              </div>
              <div className="min-h-0 flex-1 overflow-y-auto py-1">
                {target && targetTarget.isPending && (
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
                <span ref={planHeading} tabIndex={-1} className="text-xs font-medium">
                  Plan
                </span>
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
                        setSyncApproval(null);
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
                    <p ref={restorePlanHeading} tabIndex={-1} className="text-xs font-medium">
                      Dump files
                    </p>
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      disabled={
                        runningJob ||
                        (picker !== null && picker !== "restore-files") ||
                        scheduledSync !== null
                      }
                      aria-disabled={picker === "restore-files" || undefined}
                      className="aria-disabled:opacity-50"
                      onClick={(event) => void chooseRestoreFiles(event.currentTarget)}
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
                          setRestoreApproval(null);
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
                  {restoreSourceError && <FormError>{restoreSourceError}</FormError>}
                  {duplicateRestoreTarget && (
                    <FormError>Each dump must map to a different target database.</FormError>
                  )}
                  {needsRecovery && (
                    <div className="flex items-center gap-2">
                      <Button
                        type="button"
                        variant="outline"
                        size="xs"
                        onClick={(event) => void chooseFolder(event.currentTarget)}
                        disabled={busy || scheduledSync !== null}
                        aria-disabled={picker === "recovery-folder" || undefined}
                        className="aria-disabled:opacity-50"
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
                        checked={restoreApproved}
                        onCheckedChange={(value) =>
                          setRestoreApproval(value === true ? restorePlanKey : null)
                        }
                        disabled={
                          busy ||
                          scheduledSync !== null ||
                          profilesQuery.isFetching ||
                          targetTarget.isFetching
                        }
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
                            setSyncApproval(null);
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
                            setSyncApproval(null);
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
                                  (row.action === "Create" || row.action === "Copy") &&
                                    "bg-success/10 text-success",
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
                                setSyncApproval(null);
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
                            aria-disabled={picker === "recovery-folder" || undefined}
                            className="aria-disabled:opacity-50"
                            onClick={(event) => void chooseFolder(event.currentTarget)}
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
                            onCheckedChange={(value) =>
                              setSyncApproval(value === true ? syncApprovalKey : null)
                            }
                            disabled={
                              busy ||
                              scheduledSync !== null ||
                              (mappedDestination !== null && targetTablesQuery.isFetching)
                            }
                          />
                          <span>
                            {reviewSchedule && !planNeedsRecovery
                              ? "I reviewed the source, target and database plan."
                              : "Replace the selected target database or tables after creating a recovery backup."}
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
          {!restoreMode && compareConnections && serverComparison.error && (
            <div className="mx-4 mb-2 flex items-center gap-2">
              <FormError className="flex-1">
                Could not verify the Sync connections. {toIpcError(serverComparison.error).message}
              </FormError>
              {!scheduledSync && (
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={profilesQuery.isFetching || serverComparison.isFetching}
                  onClick={() => void retryServerComparison()}
                >
                  Retry
                </Button>
              )}
            </div>
          )}
          {targetError && restoreMode && <FormError className="mx-4 mb-2">{targetError}</FormError>}
          {!runningJob && operationResult && (
            <div className="border-border shrink-0 border-t px-4 py-2 text-xs">
              <div
                className="max-h-24 overflow-y-auto"
                role="status"
                aria-label={restoreMode ? "Restore result" : "Sync result"}
              >
                <p ref={resultHeading} tabIndex={-1} className="font-medium">
                  {restoreMode ? "Dump restore" : "Database sync"}{" "}
                  {operationResult.status === "success"
                    ? "completed"
                    : operationResult.status === "cancelled"
                      ? "canceled"
                      : "did not complete"}
                </p>
                <p className="text-muted-foreground selectable break-words whitespace-pre-wrap">
                  {operationResult.details}
                </p>
              </div>
              {operationResult.requiresReview && (
                <div className="mt-2 flex flex-wrap items-center gap-2">
                  {canReviewResult && needsResultReview && (
                    <Button
                      type="button"
                      variant="outline"
                      size="xs"
                      disabled={
                        picker !== null ||
                        profilesQuery.isFetching ||
                        sourceTarget.isFetching ||
                        targetTarget.isFetching
                      }
                      onClick={reviewRemaining}
                    >
                      Review remaining
                    </Button>
                  )}
                  {operationResult.reviewing && !needsResultReview && (
                    <span className="text-muted-foreground">
                      {restoreMode
                        ? "Review the remaining dump files and target databases before restoring."
                        : "Review the remaining mappings before syncing."}
                    </span>
                  )}
                  {operationResult.remaining && !canReviewResult && !isLoading && (
                    <FormError>
                      {restoreMode
                        ? "The remaining Restore plan changed. Review the files and targets before starting a new restore."
                        : "The remaining plan changed. Review the target before starting a new sync."}
                    </FormError>
                  )}
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={picker !== null}
                    onClick={startNew}
                  >
                    {restoreMode ? "Start new restore" : "Start new sync"}
                  </Button>
                </div>
              )}
            </div>
          )}
          {busy && (
            <div className="border-border flex items-center gap-3 border-t px-4 py-2 text-xs">
              <RefreshCw aria-hidden className="size-3.5 animate-spin" />
              <span role="status" className="min-w-0 flex-1 truncate">
                {inspectingRestore ? "Checking dump files…" : (progress?.stage ?? "Working…")}
              </span>
              {!inspectingRestore && (
                <span className="text-muted-foreground tabular-nums">
                  {progress?.total
                    ? `${Math.round((progress.bytes / progress.total) * 100)}%`
                    : formatBytes(progress?.bytes ?? 0)}
                </span>
              )}
            </div>
          )}
          <DialogFooter className="border-border flex-wrap border-t px-4 py-3">
            {!restoreMode && (
              <span className="text-muted-foreground mr-auto self-center text-[10px]">
                {selectedSourceDatabases.length} source database(s) · {workRows.length} operation(s)
              </span>
            )}
            {inspectingRestore && (
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => {
                  if (pickerRequest.current) finishPicker(pickerRequest.current);
                }}
              >
                Cancel file check
              </Button>
            )}
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => changeOpen(false)}
              disabled={closingBlocked || scheduledSync !== null}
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
                  onClick={() => {
                    if (pickerRequest.current) finishPicker(pickerRequest.current, false);
                    setRestoreMode(false);
                    setSyncApproval(null);
                  }}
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
                {!reviewSchedule && (
                  <>
                    <Button
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        runningJob ||
                        (picker !== null && picker !== "source-dump") ||
                        scheduledSync !== null ||
                        !sourceDatabase ||
                        !canSaveSourceDump
                      }
                      aria-disabled={picker === "source-dump" || undefined}
                      className="aria-disabled:opacity-50"
                      onClick={(event) => void saveSourceDump(event.currentTarget)}
                    >
                      Save source dump…
                    </Button>
                    <Button
                      ref={restoreDumpsButton}
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={
                        runningJob ||
                        (picker !== null && picker !== "restore-files") ||
                        scheduledSync !== null
                      }
                      aria-disabled={picker === "restore-files" || undefined}
                      className="aria-disabled:opacity-50"
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && event.repeat) event.preventDefault();
                      }}
                      onClick={(event) => void chooseRestoreFiles(event.currentTarget)}
                    >
                      <FileUp /> Restore dumps…
                    </Button>
                  </>
                )}
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!canSchedule}
                  title="Save a paused schedule for this database plan."
                  onClick={() => setScheduleFormOpen(true)}
                >
                  <CalendarClock /> {reviewSchedule ? "Review Schedule…" : "Schedule…"}
                </Button>
                {!reviewSchedule && (
                  <Button type="button" size="sm" disabled={!canSync} onClick={() => void sync()}>
                    Sync
                  </Button>
                )}
              </>
            )}
            {jobControl && (
              <Button
                type="button"
                variant="destructive"
                size="sm"
                disabled={jobControl !== "running"}
                onClick={() => void cancel()}
              >
                {jobControl === "finishing"
                  ? "Finishing…"
                  : jobControl === "stopping"
                    ? "Canceling…"
                    : "Cancel job"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
      <SyncScheduleForm
        open={scheduleFormOpen}
        windowed={windowed}
        onOpenChange={setScheduleFormOpen}
        initialSchedule={reviewSchedule}
        defaultName={(source?.name ?? "Source") + " to " + (target?.name ?? "Target")}
        initialRecoveryFolder={recoveryFolder}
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
        onReview={
          onReviewSchedule &&
          ((schedule) => {
            setSchedulesOpen(false);
            onReviewSchedule(schedule);
          })
        }
      />
    </>
  );
}
