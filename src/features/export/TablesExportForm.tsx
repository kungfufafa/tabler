import { hashKey, useQueries, type Query, type UseQueryResult } from "@tanstack/react-query";
import { ChevronRight, Database, Eye, FileDown, Search, Table2 } from "lucide-react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { useProfiles } from "@/features/connections/useConnections";
import { useCurrentSchema, useDatabases, useSchemas } from "@/features/sidebar/useSchemaTree";
import { Segmented } from "@/features/settings/controls";
import { connectionCaps, useCaps } from "@/lib/caps";
import { useUiText } from "@/lib/i18n/messages";
import {
  ipc,
  toIpcError,
  type ExportTablesRequest,
  type TableRef,
  type TableScriptFlags,
  type TableSummary,
} from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import { Progress } from "./ExportDialog";
import { pickExportDestination, pickExportFolder, pickExportPath } from "./destination";
import { ExportRunError, FormatOptions, Row } from "./formParts";
import {
  BATCH_SIZE_RANGE,
  EXPORT_NAME_PATTERN_TOKENS,
  basename,
  buildExportTablesRequest,
  clampBatchSize,
  csvProblem,
  dirname,
  encodingForCharset,
  expandExportNamePattern,
  fileExtension,
  fileFilter,
  formatCount,
  formatsFor,
  loadExportNamePattern,
  loadExportOptions,
  loadLastDir,
  multiLayout,
  safeFileBase,
  saveExportNamePattern,
  saveExportOptions,
  saveLastDir,
  timestamp,
  withOfferedFormat,
  type ExportOptions,
  type FormatKind,
} from "./options";
import {
  cancelExport,
  closeExport,
  currentExportSelection,
  dismissTablesExportError,
  openExport,
  retryRemainingTables,
  runExportTables,
  saveTablesExportDraft,
  useExportStore,
  type ExportSourceSpec,
  type OpenExportArgs,
  type TablesGroupLabel,
} from "./store";
import { useConnectionCharset } from "./useConnectionCharset";
import { useExportButtonFocus } from "./useExportButtonFocus";
import { useExportPatternTokens } from "./useExportPatternTokens";
import { editExportNamePattern } from "./patternWindow";
import {
  databaseFileBase,
  databaseState,
  groupChosen,
  hasSeveralSchemas,
  matchTables,
  tableKey,
  tableKeyDatabase,
  tableLabel,
  treeTables,
  uniqueDatabaseBases,
  type TreeTable,
} from "./tablesTree";

type TablesSource = Extract<ExportSourceSpec, { kind: "tables" }>;
/** A database of the list; null = the connection has no database level (SQLite). */
type Db = string | null;
const DATABASE_LIST = Symbol("database list");
type InventoryTarget = Db | typeof DATABASE_LIST;
type RefetchInventory = (options: { cancelRefetch: boolean }) => Promise<unknown>;

/** What to check in a database once its tables are loaded. */
type Pending =
  | { kind: "all" }
  /** Every table of `schema` (all of them when null). */
  | { kind: "schema"; schema: string | null }
  | { kind: "tables"; tables: TableRef[] };

const isView = (t: TableSummary) =>
  t.kind === "view" || t.kind === "materializedView" || t.kind === "systemView";

const NO_TABLES: TreeTable[] = [];

/** Show enough of each saved path to distinguish files from different database folders. */
function savedExportNames(paths: readonly string[]): string[] {
  const parts = paths.map((path) => path.replaceAll("\\", "/").split("/"));
  const first = parts[0] ?? [];
  let shared = 0;
  while (
    shared < first.length - 1 &&
    parts.every((path) => shared < path.length - 1 && path[shared] === first[shared])
  )
    shared++;
  return parts.map((path) => path.slice(shared).join("/"));
}

/** Serializable form choices for this export session; never includes a destination picker. */
export interface TablesExportDraft {
  options: ExportOptions;
  rememberedEncoding: ExportOptions["encoding"];
  encodingTouched: boolean;
  batchText: string;
  search: string;
  expanded: Db[];
  searchExpansion?: [Db, boolean][];
  opened: Db[];
  checked: string[];
  pending: [Db, Pending][];
  namePattern: string;
  /** The chosen file or folder for retrying the same export selection. */
  fileDestination?: { choice: string; path: string };
  scriptOverrides?: [string, TableScriptFlags][];
}

/** The part of each database's query the dialog uses (stable while nothing changes). */
function combineTables(results: ReadonlyArray<UseQueryResult<TableSummary[]>>) {
  return results.map((r) => ({
    data: r.data,
    isPending: r.isPending,
    isFetching: r.isFetching,
    isError: r.isError,
    isSuccess: r.isSuccess,
    error: r.error,
    refetch: r.refetch,
  }));
}

function matchesRequestedTable(requested: TableRef, table: TableRef): boolean {
  return (
    requested.name === table.name &&
    (requested.schema === null || requested.schema === table.schema)
  );
}

function resolvePending(
  pending: Pending,
  tables: readonly TreeTable[],
  defaultSchema: string | null,
): { keys: string[]; remaining: Pending | null } {
  switch (pending.kind) {
    case "all":
      return { keys: tables.map((t) => t.key), remaining: null };
    case "schema": {
      const schema = pending.schema ?? defaultSchema;
      return {
        keys: tables.filter((t) => schema === null || t.table.schema === schema).map((t) => t.key),
        remaining: null,
      };
    }
    case "tables": {
      const remaining = pending.tables.filter(
        (requested) => !tables.some(({ table }) => matchesRequestedTable(requested, table)),
      );
      return {
        keys: tables
          .filter(({ table }) =>
            pending.tables.some((requested) => matchesRequestedTable(requested, table)),
          )
          .map(({ key }) => key),
        remaining: remaining.length > 0 ? { kind: "tables", tables: remaining } : null,
      };
    }
  }
}

/**
 * The export dialog for several tables: every database of the connection (PostgreSQL, MySQL)
 * with its tables (loaded when it is opened; the current one is open), checkboxes per table and
 * per database, a search, the format and its options, and where the files go. Tables of several
 * databases go into one folder, a file or folder per database. "Export Single Table…" switches to
 * the single-table export of the one table checked.
 */
export interface TablesExportActions {
  run: (
    connectionId: string,
    reqs: ExportTablesRequest[],
    labels: TablesGroupLabel[],
    review: string,
  ) => void;
  retry: (recoveryId: string) => void;
  cancel: (jobId: string) => void;
  close: () => void;
  dismissError: (error: string) => void;
  single: (connectionId: string, table: TableRef) => void;
}

export function TablesExportForm({
  target,
  actions,
  onDraftChange = saveTablesExportDraft,
}: {
  target: OpenExportArgs;
  actions?: TablesExportActions;
  onDraftChange?: (session: number, draft: TablesExportDraft) => void;
}) {
  const text = useUiText();
  const source = target.source as TablesSource;
  const { connectionId } = target;
  const run = useExportStore((s) => s.run);
  const error = useExportStore((s) => s.error);
  const tablesRecovery = useExportStore((s) => s.tablesRecovery);
  const session = useExportStore((s) => s.session);
  const [draft] = useState(() => useExportStore.getState().tablesDraft);
  const driver = useConnectionsStore((s) => s.byId[connectionId]?.info.driver ?? null);
  const connectionName = useConnectionsStore((s) => s.byId[connectionId]?.info.name ?? "");
  const profileId = useConnectionsStore((s) => s.byId[connectionId]?.info.profileId ?? null);
  const profiles = useProfiles();
  const connectionTag =
    profiles.data?.find((profile) => profile.id === profileId)?.options.tag ?? "";
  const sessionDb = useConnectionsStore(
    (s) => s.byId[connectionId]?.info.currentDatabase ?? s.byId[connectionId]?.info.name ?? null,
  );
  const currentSchema = useCurrentSchema(connectionId);
  const schema = source.schema ?? currentSchema;
  const hasSeparateSchemas = driver === "postgres";
  const databaseIsSchema = driver === "mysql";
  const leveled = hasSeparateSchemas || databaseIsSchema;
  const defaultSchema = hasSeparateSchemas ? schema : null;
  // MySQL: a database is a schema; the current one is the sidebar's.
  const currentDb: Db = !leveled
    ? null
    : databaseIsSchema
      ? (source.schema ?? source.tables[0]?.schema ?? currentSchema ?? sessionDb)
      : sessionDb;
  const dbList = useDatabases(leveled ? connectionId : null);
  const databases: Db[] = useMemo(() => {
    if (!leveled) return [null];
    const names = (dbList.data ?? []).map((d) => d.name);
    const ordered =
      currentDb === null ? names : [currentDb, ...names.filter((n) => n !== currentDb)];
    return ordered;
  }, [leveled, dbList.data, currentDb]);

  const [options, setOptions] = useState<ExportOptions>(() =>
    withOfferedFormat(
      draft?.options ?? loadExportOptions(),
      formatsFor(connectionCaps(connectionId)),
    ),
  );
  // Only the formats the session writes (no SQL script without SQL export).
  const caps = useCaps(connectionId);
  const formats = useMemo(() => formatsFor(caps), [caps]);
  useEffect(() => setOptions((o) => withOfferedFormat(o, formats)), [formats]);
  // Each global script option changes its own flag for every table.
  const [scriptOverrides, setScriptOverrides] = useState<Map<string, TableScriptFlags>>(
    () => new Map(draft?.scriptOverrides),
  );
  const defaultFlags: TableScriptFlags = {
    dropTable: options.sql.dropTable,
    structure: options.sql.structure,
    content: options.sql.content,
  };
  const flagsOf = (key: string): TableScriptFlags => scriptOverrides.get(key) ?? defaultFlags;
  const setFlag = (key: string, patch: Partial<TableScriptFlags>) =>
    setScriptOverrides((m) => new Map(m).set(key, { ...(m.get(key) ?? defaultFlags), ...patch }));
  const setFlagForAllTables = (field: keyof TableScriptFlags, value: boolean) =>
    setScriptOverrides((m) =>
      m.size === 0 ? m : new Map([...m].map(([key, flags]) => [key, { ...flags, [field]: value }])),
    );
  // Connection ▸ View Using Encoding: the files follow it until the encoding is chosen here (and
  // the remembered choice is not overwritten by it).
  const rememberedEncoding = useRef(draft?.rememberedEncoding ?? options.encoding);
  const charset = useConnectionCharset(connectionId);
  const followed = encodingForCharset(charset);
  const [encodingTouched, setEncodingTouched] = useState(draft?.encodingTouched ?? false);
  useEffect(() => {
    if (followed && !encodingTouched)
      setOptions((o) => (o.encoding === followed ? o : { ...o, encoding: followed }));
  }, [followed, encodingTouched]);
  const following = followed !== null && !encodingTouched && options.encoding === followed;
  const [batchText, setBatchText] = useState(
    () => draft?.batchText ?? String(options.sql.batchSize),
  );
  const [search, setSearch] = useState(draft?.search ?? "");
  const [expanded, setExpanded] = useState<Set<Db>>(() => new Set(draft?.expanded ?? [currentDb]));
  const [searchExpansion, setSearchExpansion] = useState(() => new Map(draft?.searchExpansion));
  // Every database ever opened: their tables stay loaded (and checked) when they are closed.
  const [opened, setOpened] = useState<Db[]>(() => draft?.opened ?? [currentDb]);
  const [{ checked, pending }, setSelection] = useState(() => ({
    checked: new Set(draft?.checked),
    pending: new Map<Db, Pending>(
      draft?.pending ?? [
        [
          currentDb,
          source.all
            ? { kind: "schema", schema: defaultSchema }
            : { kind: "tables", tables: source.tables },
        ],
      ],
    ),
  }));
  const waitingForSchema =
    hasSeparateSchemas &&
    defaultSchema === null &&
    [...pending.values()].some((choice) => choice.kind === "schema" && choice.schema === null);
  const schemaList = useSchemas(waitingForSchema ? connectionId : null);
  const [namePattern, setNamePattern] = useState(draft?.namePattern ?? loadExportNamePattern());
  const [patternOpen, setPatternOpen] = useState(false);
  const patternButton = useRef<HTMLButtonElement>(null);
  const [editingPattern, setEditingPattern] = useState(namePattern);
  const { patternRef, insertToken } = useExportPatternTokens(editingPattern, setEditingPattern);
  const [patternOpening, setPatternOpening] = useState(false);
  const [picking, setPicking] = useState(false);
  const [fileDestination, setFileDestination] = useState(draft?.fileDestination);
  const [inventoryRetries, setInventoryRetries] = useState<InventoryTarget[]>([]);
  const searchInput = useRef<HTMLInputElement>(null);
  const inventoryRetryFocus = useRef<{
    target: InventoryTarget;
    opener: HTMLButtonElement;
    isCurrent: () => boolean;
  }>(null);

  useLayoutEffect(() => {
    onDraftChange(session, {
      options,
      rememberedEncoding: rememberedEncoding.current,
      encodingTouched,
      batchText,
      search,
      expanded: [...expanded],
      searchExpansion: [...searchExpansion],
      opened,
      checked: [...checked],
      pending: [...pending],
      namePattern,
      fileDestination,
      scriptOverrides: [...scriptOverrides],
    });
  }, [
    onDraftChange,
    session,
    options,
    encodingTouched,
    batchText,
    search,
    expanded,
    searchExpansion,
    opened,
    checked,
    pending,
    namePattern,
    fileDestination,
    scriptOverrides,
  ]);

  const queries = useQueries({
    queries: opened.map((db) => ({
      queryKey: ["export", "databaseTables", connectionId, db] as const,
      queryFn: () => ipc.exports.databaseTables(connectionId, db),
      refetchOnMount: (query: Query<TableSummary[]>) => {
        const choice = pending.get(db);
        const cached = query.state.data;
        // A newly selected sidebar table may be newer than this previously opened inventory.
        return choice?.kind === "tables" &&
          cached !== undefined &&
          choice.tables.some(
            (requested) => !cached.some((table) => matchesRequestedTable(requested, table)),
          )
          ? "always"
          : true;
      },
      staleTime: 60_000,
      retry: false,
    })),
    combine: combineTables,
  });
  const loaded = useMemo(() => {
    const map = new Map<Db, TreeTable[]>();
    opened.forEach((db, i) => {
      const data = queries[i]?.data;
      if (data) map.set(db, treeTables(db, data));
    });
    return map;
  }, [opened, queries]);

  // An unresolved PostgreSQL schema still needs to be looked up before preselecting its tables.
  const readySelections = useMemo(
    () =>
      [...pending].flatMap(([db, choice]) => {
        const tables = loaded.get(db);
        if (!tables || (waitingForSchema && choice.kind === "schema" && choice.schema === null))
          return [];
        const resolved = resolvePending(choice, tables, defaultSchema);
        return resolved.remaining && resolved.keys.length === 0
          ? []
          : [{ db, choice, ...resolved }];
      }),
    [loaded, pending, waitingForSchema, defaultSchema],
  );
  useEffect(() => {
    if (readySelections.length === 0) return;
    setSelection((previous) => {
      const checked = new Set(previous.checked);
      const pending = new Map(previous.pending);
      let changed = false;
      for (const { db, choice, keys, remaining } of readySelections) {
        if (pending.get(db) !== choice) continue;
        for (const key of keys) checked.add(key);
        if (remaining) pending.set(db, remaining);
        else pending.delete(db);
        changed = true;
      }
      return changed ? { checked, pending } : previous;
    });
  }, [readySelections]);

  const searchQuery = search.trim().toLowerCase();
  const searching = searchQuery !== "";
  const shownOf = (db: Db) => matchTables(loaded.get(db) ?? NO_TABLES, search);
  // A search reveals matches by default. Explicit toggles stay with that search and its draft.
  const isDatabaseOpen = (db: Db) =>
    searching
      ? (searchExpansion.get(db) ?? (expanded.has(db) || shownOf(db).length > 0))
      : expanded.has(db);
  const setDatabaseOpen = (db: Db, open: boolean) => {
    if (searching) setSearchExpansion((previous) => new Map(previous).set(db, open));
    else
      setExpanded((previous) => {
        const next = new Set(previous);
        if (open) next.add(db);
        else next.delete(db);
        return next;
      });
    if (open) setOpened((previous) => (previous.includes(db) ? previous : [...previous, db]));
  };
  const toggleOpen = (db: Db) => setDatabaseOpen(db, !isDatabaseOpen(db));

  const shownDbs = databases.filter(
    (db) => !searching || (db ?? "").toLowerCase().includes(searchQuery) || shownOf(db).length > 0,
  );
  const shownTables = shownDbs.flatMap((db) => (isDatabaseOpen(db) ? shownOf(db) : NO_TABLES));
  const shownChecked = shownTables.filter((t) => checked.has(t.key)).length;
  const allState: boolean | "indeterminate" =
    shownTables.length > 0 && shownChecked === shownTables.length
      ? true
      : shownChecked > 0
        ? "indeterminate"
        : false;

  const selectTables = (tables: readonly TreeTable[], on: boolean, wholeDatabase?: Db) =>
    setSelection((previous) => {
      const checked = new Set(previous.checked);
      const pending = new Map(previous.pending);
      if (wholeDatabase !== undefined) pending.delete(wholeDatabase);
      for (const { database, key, table } of tables) {
        // Explicit changes supersede an initial automatic preset. Keep other explicit choices.
        const choice = pending.get(database);
        if (choice?.kind === "tables") {
          const remaining = choice.tables.filter(
            (requested) => !matchesRequestedTable(requested, table),
          );
          if (remaining.length === 0) pending.delete(database);
          else if (remaining.length < choice.tables.length)
            pending.set(database, { kind: "tables", tables: remaining });
        } else pending.delete(database);
        if (on) checked.add(key);
        else checked.delete(key);
      }
      return { checked, pending };
    });
  const toggleDatabase = (db: Db, on: boolean) => {
    const tables = loaded.get(db);
    if (tables) {
      selectTables(tables, on, db);
      return;
    }
    setSelection((previous) => {
      const pending = new Map(previous.pending);
      if (on) pending.set(db, { kind: "all" });
      else pending.delete(db);
      return { ...previous, pending };
    });
    if (on) setDatabaseOpen(db, true);
  };

  const groups = groupChosen(databases, loaded, checked, currentDb);
  const chosen = groups.flatMap((g) => g.tables);
  const incompleteSelection = pending.size > 0 || chosen.length !== checked.size;
  const chosenKeys = incompleteSelection
    ? new Set(groups.flatMap((g) => g.tables.map((t) => tableKey(g.database, t))))
    : checked;
  const missingDbs = new Set(
    [...checked].filter((key) => !chosenKeys.has(key)).map(tableKeyDatabase),
  );
  const loadingSelection =
    (waitingForSchema && (schemaList.isPending || schemaList.isFetching)) ||
    (missingDbs.size > 0 && leveled && dbList.isPending) ||
    readySelections.length > 0 ||
    opened.some(
      (db, i) =>
        (queries[i]?.isPending || queries[i]?.isFetching) &&
        (pending.has(db) || missingDbs.has(db)),
    );
  const severalDbs = groups.length > 1;
  const loadedCount = [...loaded.values()].reduce((n, l) => n + l.length, 0);

  const running = run !== null;
  const layout = multiLayout(options);
  const singleFileGroup = layout === "singleFile" && groups.length === 1 ? groups[0] : undefined;
  const extension = fileExtension(options);
  // Native snapshots may reorder JSON properties. Compare the selected values, preserving array order.
  const destinationChoice = singleFileGroup
    ? hashKey([options.format, extension, schema, singleFileGroup])
    : hashKey([
        options.format,
        extension,
        schema,
        layout,
        groups,
        layout === "filePerTable" ? namePattern : null,
      ]);
  useEffect(() => {
    if (!incompleteSelection && fileDestination && fileDestination.choice !== destinationChoice)
      setFileDestination(undefined);
  }, [incompleteSelection, fileDestination, destinationChoice]);
  const nothing =
    options.format === "sqlInsert" &&
    (scriptOverrides.size > 0
      ? ![...chosenKeys].some((k) => {
          const f = flagsOf(k);
          return f.content || f.structure || f.dropTable;
        })
      : !options.sql.content && !options.sql.structure && !options.sql.dropTable);
  const csvIssue = options.format === "csv" ? csvProblem(options.csv) : null;
  const canSubmit =
    !running &&
    !patternOpening &&
    !patternOpen &&
    !incompleteSelection &&
    chosen.length > 0 &&
    !nothing &&
    csvIssue === null &&
    (layout !== "filePerTable" || namePattern.trim().length > 0);
  const batchSize = clampBatchSize(Number.parseInt(batchText, 10));
  const review = canSubmit
    ? hashKey([
        destinationChoice,
        options,
        options.format === "sqlInsert" ? [batchSize, [...scriptOverrides]] : null,
        layout === "filePerTable" ? [connectionName, connectionTag, currentDb] : null,
      ])
    : null;
  const matchingRecovery = tablesRecovery?.review === review ? tablesRecovery : null;
  const savedNames = tablesRecovery ? savedExportNames(tablesRecovery.paths) : [];
  const currentReview = useRef(review);
  useLayoutEffect(() => {
    currentReview.current = review;
  }, [review]);
  const { exportButton, cancelExportButton } = useExportButtonFocus(canSubmit && !picking);
  useLayoutEffect(() => {
    const retry = inventoryRetryFocus.current;
    if (!retry || retry.opener.isConnected || inventoryRetries.includes(retry.target)) return;
    const databaseList = retry.target === DATABASE_LIST;
    if (!databaseList && loadingSelection) return;
    inventoryRetryFocus.current = null;
    if (!retry.isCurrent() || running) return;
    const next =
      !databaseList && canSubmit && !picking ? exportButton.current : searchInput.current;
    if (next) capturePickerFocus(next, next.closest('[role="dialog"]'))();
  });

  const retryInventory = async (
    target: InventoryTarget,
    refetch: RefetchInventory,
    opener: HTMLButtonElement,
  ) => {
    if (opener.ownerDocument.activeElement === opener)
      inventoryRetryFocus.current = { target, opener, isCurrent: currentExportSelection() };
    setInventoryRetries((current) => [...current, target]);
    try {
      await refetch({ cancelRefetch: false });
    } finally {
      setInventoryRetries((current) => current.filter((entry) => entry !== target));
    }
  };

  const inventoryRetryRow = (
    target: InventoryTarget,
    label: string,
    query: { error: Error | null; isFetching: boolean; refetch: RefetchInventory },
  ) => {
    const waiting = inventoryRetries.includes(target) || query.isFetching;
    return (
      <li
        className={cn(
          "flex items-start justify-between gap-2 py-2 pr-3",
          target !== DATABASE_LIST && leveled ? "pl-8" : "pl-3",
        )}
      >
        {query.error && <FormError>{toIpcError(query.error).message}</FormError>}
        <Button
          type="button"
          variant="outline"
          size="xs"
          aria-label={label}
          aria-disabled={waiting || undefined}
          className="aria-disabled:opacity-50"
          onClick={(event) => {
            if (!waiting) void retryInventory(target, query.refetch, event.currentTarget);
          }}
        >
          {text("Retry")}
        </Button>
      </li>
    );
  };

  // Another PostgreSQL database than the session's: read through a session of its own.
  const dbParam = (db: Db) => (db === currentDb ? null : db);
  const single = groups.length === 1 && groups[0]!.tables.length === 1 ? groups[0]! : null;
  const singleTable =
    !incompleteSelection && single && single.database === currentDb ? single.tables[0]! : null;

  const nameContext = (
    table: TableRef,
    database: Db,
  ): Parameters<typeof expandExportNamePattern>[1] => ({
    connection: connectionName,
    database: database ?? "",
    schema: table.schema ?? "",
    table: table.name,
    tag: connectionTag,
  });
  const sampleTable = chosen[0] ?? source.tables[0] ?? { schema, name: "table" };
  const sampleDatabase = groups[0]?.database ?? currentDb;
  const patternPreview = expandExportNamePattern(
    namePattern,
    nameContext(sampleTable, sampleDatabase),
    new Date(),
  );
  const editingPreview = expandExportNamePattern(
    editingPattern,
    nameContext(sampleTable, sampleDatabase),
    new Date(),
  );
  const patternProblem = namePattern.trim() ? null : "Enter a file name pattern.";
  const applyNamePattern = (pattern: string) => {
    setNamePattern(pattern);
    saveExportNamePattern(pattern);
  };
  const acceptNamePattern = () => {
    if (!editingPattern.trim()) return;
    applyNamePattern(editingPattern);
    setPatternOpen(false);
  };
  const openNamePattern = async () => {
    // Keep the opener focusable while the native child is open so Windows can return to it.
    if (patternOpening) return;
    const isCurrent = currentExportSelection();
    if (!isCurrent()) return;
    setEditingPattern(namePattern);
    setPatternOpening(true);
    try {
      const result = await editExportNamePattern(
        namePattern,
        nameContext(sampleTable, sampleDatabase),
      );
      if (!isCurrent()) return;
      if (result.kind === "applied") applyNamePattern(result.pattern);
      else if (result.kind === "unavailable") setPatternOpen(true);
    } finally {
      setPatternOpening(false);
    }
  };

  const fileBase = (db: Db) =>
    db !== null && db !== currentDb
      ? databaseFileBase(db)
      : safeFileBase(schema && schema !== "public" ? schema : (currentDb ?? sessionDb ?? "export"));

  const submitNew = async () => {
    if (picking || review === null) return;
    const isCurrent = currentExportSelection();
    if (!isCurrent()) return;
    const finalOptions: ExportOptions = {
      ...options,
      sql: { ...options.sql, batchSize },
    };
    const oneFile = layout === "singleFile";
    const retryPath = fileDestination?.choice === destinationChoice ? fileDestination.path : null;
    const button = exportButton.current;
    const restoreFocus = capturePickerFocus(button, button?.closest('[role="dialog"]'));
    setPicking(true);
    let destination: string | null;
    try {
      destination = await pickExportDestination(
        () =>
          singleFileGroup
            ? pickExportPath(
                retryPath
                  ? basename(retryPath)
                  : `${fileBase(singleFileGroup.database)}_${timestamp(new Date())}.${extension}`,
                fileFilter(finalOptions),
                (retryPath && dirname(retryPath)) || loadLastDir(),
              )
            : pickExportFolder(retryPath ?? loadLastDir()),
        isCurrent,
        exportButton.current,
      );
    } catch (e) {
      if (isCurrent())
        toast.error("Could not open the dialog", { description: toIpcError(e).message });
      return;
    } finally {
      setPicking(false);
    }
    if (!destination || !isCurrent()) return;
    if (currentReview.current !== review) {
      useExportStore.setState({
        error:
          "The export changed while choosing a destination. Review the settings and choose again.",
      });
      restoreFocus();
      return;
    }
    setFileDestination({ choice: destinationChoice, path: destination });
    saveExportOptions(
      following ? { ...finalOptions, encoding: rememberedEncoding.current } : finalOptions,
    );
    const dir = singleFileGroup ? dirname(destination) : destination;
    if (dir) saveLastDir(dir);
    const exportedAt = new Date();
    const stamp = timestamp(exportedAt);
    // One distinct name per database: names that reduce to the same file name (`my db` / `my_db`,
    // `Sales` / `sales`) must not write over each other.
    const bases = uniqueDatabaseBases(groups.map((g) => g.database ?? "export"));
    let reqs;
    try {
      reqs = groups.map((g, i) =>
        buildExportTablesRequest({
          exportId: crypto.randomUUID(),
          tables: g.tables,
          options: finalOptions,
          // Several databases: a file (or a folder of files) per database in the chosen folder.
          target: !severalDbs
            ? destination
            : oneFile
              ? `${destination}/${bases[i]}_${stamp}.${extension}`
              : `${destination}/${bases[i]}`,
          database: dbParam(g.database),
          createFolder: severalDbs && !oneFile,
          preserveExisting: !singleFileGroup,
          tableScripts:
            finalOptions.format === "sqlInsert" && scriptOverrides.size > 0
              ? g.tables.map((table) => flagsOf(tableKey(g.database, table)))
              : undefined,
          fileNames: oneFile
            ? undefined
            : g.tables.map((table) =>
                expandExportNamePattern(
                  namePattern,
                  nameContext(table, g.database ?? currentDb),
                  exportedAt,
                ),
              ),
        }),
      );
    } catch (e) {
      useExportStore.setState({ error: toIpcError(e).message });
      return;
    }
    const labels = groups.map((g) => ({ database: g.database }));
    if (actions) actions.run(connectionId, reqs, labels, review);
    else void runExportTables(connectionId, reqs, { labels, review });
  };

  const submit = () => {
    if (picking || review === null) return;
    if (!matchingRecovery) {
      void submitNew();
    } else if (currentExportSelection()()) {
      if (actions) actions.retry(matchingRecovery.id);
      else void retryRemainingTables(matchingRecovery.id);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit();
  };

  const layoutRow = (options.format === "sqlInsert" ||
    options.format === "xlsx" ||
    options.format === "html") && (
    <Row
      id="export-layout"
      label="Files"
      hint={
        layout === "singleFile"
          ? options.format === "xlsx"
            ? severalDbs
              ? text("One workbook per database, with a sheet per table")
              : text("One workbook with a sheet per table")
            : options.format === "html"
              ? severalDbs
                ? text("One page per database, with an HTML table for each database table")
                : text("One page with a table per table")
              : severalDbs
                ? text("One script per database, with referenced tables first")
                : text("One script with every table, parents before the tables that reference them")
          : severalDbs
            ? text("One .{extension} file per table in a folder for each database", { extension })
            : text("One .{extension} file per table in the folder you choose", { extension })
      }
    >
      <Segmented<"one" | "each">
        id="export-layout"
        value={layout === "singleFile" ? "one" : "each"}
        className={
          severalDbs ? "h-auto min-h-7 max-w-full flex-wrap [&_button]:h-[22px]" : undefined
        }
        onChange={(v) =>
          setOptions((o) => ({
            ...o,
            multi:
              o.format === "xlsx"
                ? { ...o.multi, xlsxSingleFile: v === "one" }
                : o.format === "html"
                  ? { ...o.multi, htmlSingleFile: v === "one" }
                  : { ...o.multi, sqlSingleFile: v === "one" },
          }))
        }
        options={[
          { value: "one", label: text(severalDbs ? "One file per database" : "One file") },
          { value: "each", label: text("One file per table") },
        ]}
      />
    </Row>
  );

  const tableRow = (t: TreeTable, multiSchema: boolean) => {
    const Icon = isView(t.summary) ? Eye : Table2;
    const label = tableLabel(t, multiSchema);
    return (
      <li key={t.key} className="flex items-center">
        <label
          className={cn(
            "hover:bg-row-hover flex h-7 min-w-0 flex-1 cursor-default items-center gap-2 pr-2 text-xs",
            leveled ? "pl-8" : "pl-2",
          )}
        >
          <Checkbox
            checked={checked.has(t.key)}
            onCheckedChange={(v) => selectTables([t], v === true)}
          />
          <Icon aria-hidden className="text-muted-foreground size-3.5 shrink-0" />
          <span className="truncate font-mono" title={label}>
            {label}
          </span>
          {t.summary.rowEstimate !== null && options.format !== "sqlInsert" && (
            <span className="text-muted-foreground ml-auto shrink-0 tabular-nums">
              ~{formatCount(t.summary.rowEstimate)}
            </span>
          )}
        </label>
        {options.format === "sqlInsert" && (
          <div
            role="group"
            aria-label={text("Script parts of {table}", { table: label })}
            className="flex shrink-0 pr-1"
          >
            {SCRIPT_PARTS.map(([field, name]) => (
              <span key={field} className="flex w-9 justify-center">
                {checked.has(t.key) && !isView(t.summary) && (
                  <Checkbox
                    aria-label={text("{part} of {table}", { part: text(name), table: label })}
                    title={text(name)}
                    checked={flagsOf(t.key)[field]}
                    onCheckedChange={(v) => setFlag(t.key, { [field]: v === true })}
                  />
                )}
              </span>
            ))}
          </div>
        )}
      </li>
    );
  };

  /** The table tree's columns of a SQL script. */
  const SCRIPT_PARTS = [
    ["structure", "Structure"],
    ["dropTable", "Drop"],
    ["content", "Data"],
  ] as const;

  const tablesOf = (db: Db) => {
    const i = opened.indexOf(db);
    const q = i >= 0 ? queries[i] : undefined;
    const all = loaded.get(db) ?? NO_TABLES;
    const shown = matchTables(all, search);
    const multiSchema = hasSeveralSchemas(all);
    const shownCount = (list: readonly TreeTable[], q: string) => matchTables(list, q).length;
    return (
      <ul
        className={leveled ? undefined : "py-0.5"}
        aria-label={leveled ? text("Tables of {database}", { database: db ?? "" }) : text("Tables")}
      >
        {options.format === "sqlInsert" && shownCount(all, search) > 0 && (
          <li
            aria-hidden
            className="text-muted-foreground flex justify-end pr-3 pb-0.5 text-[10px] leading-none"
          >
            {SCRIPT_PARTS.map(([field, name]) => (
              <span key={field} className="w-9 text-center">
                {text(name)}
              </span>
            ))}
          </li>
        )}
        {q?.isPending && (
          <li>
            <QuietStatus delay={400} className={cn("block", leveled ? "pl-8" : "pl-3")}>
              {text("Loading tables")}
            </QuietStatus>
          </li>
        )}
        {q &&
          (inventoryRetries.includes(db) ||
            q.isError ||
            (q.isSuccess && pending.get(db)?.kind === "tables")) &&
          inventoryRetryRow(
            db,
            db === null
              ? text("Retry tables")
              : text("Retry tables for {database}", { database: db }),
            q,
          )}
        {q?.isSuccess && shown.length === 0 && (
          <li className={cn("text-muted-foreground py-2 pr-3 text-xs", leveled ? "pl-8" : "pl-3")}>
            {text(all.length === 0 ? "No tables" : "No matches")}
          </li>
        )}
        {shown.map((t) => tableRow(t, multiSchema))}
      </ul>
    );
  };

  const title = severalDbs
    ? text("{count} databases", { count: formatCount(groups.length) })
    : leveled
      ? (groups[0]?.database ?? currentDb ?? "—")
      : (schema ?? "—");

  return (
    <form
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        if (
          e.repeat &&
          (e.target === cancelExportButton.current ||
            e.target === exportButton.current ||
            e.target === searchInput.current)
        ) {
          e.preventDefault();
          return;
        }
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault();
          if (!e.repeat) void submit();
        }
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* The dialog's close button sits at the right; the window has its title bar's. */}
      <DialogHeader
        className={cn("border-border shrink-0 gap-1 border-b px-4 py-3", !actions && "pr-12")}
      >
        <DialogTitle className="flex items-center gap-2 text-sm">
          <FileDown aria-hidden className="text-brand-foreground size-4 shrink-0" />
          {text("Export")}
        </DialogTitle>
        <DialogDescription className="flex min-w-0 items-center gap-1.5 text-xs">
          <span className="text-foreground truncate font-mono">{title}</span>
          <span className="shrink-0">
            ·{" "}
            {text(
              loadedCount === 1 ? "{selected} of {total} table" : "{selected} of {total} tables",
              {
                selected: formatCount(chosen.length),
                total: formatCount(loadedCount),
              },
            )}
          </span>
        </DialogDescription>
      </DialogHeader>

      {/* The wrapper scrolls: a fieldset does not clip its own overflow in every engine. From
          sm up the tables and the options sit side by side like TablePlus's Export window, and
          each column scrolls on its own. */}
      <div className="min-h-0 flex-1 overflow-y-auto sm:overflow-hidden">
        <fieldset
          disabled={running}
          className="flex min-w-0 flex-col gap-3 p-4 sm:grid sm:h-full sm:grid-cols-[minmax(0,11fr)_minmax(19rem,9fr)] sm:gap-4"
        >
          <div className="border-border flex flex-col overflow-hidden rounded-md border sm:min-h-0">
            <div className="border-border bg-surface-2 flex items-center gap-2 border-b px-2 py-1">
              <Checkbox
                aria-label={text("Select all tables")}
                checked={allState}
                onCheckedChange={(v) => selectTables(shownTables, v === true)}
              />
              <div className="relative min-w-0 flex-1">
                <Search
                  aria-hidden
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-1.5 size-3.5 -translate-y-1/2"
                />
                <Input
                  ref={searchInput}
                  aria-label={text("Search tables")}
                  value={search}
                  onChange={(e) => {
                    const next = e.target.value;
                    if (next.trim().toLowerCase() !== searchQuery) setSearchExpansion(new Map());
                    setSearch(next);
                  }}
                  placeholder={text(leveled ? "Search tables and databases" : "Search tables")}
                  spellCheck={false}
                  className="focus-visible:ring-ring h-6 rounded-md border-0 bg-transparent pl-6 text-xs shadow-none focus-visible:ring-1 focus-visible:ring-inset md:text-xs"
                />
              </div>
            </div>
            <div className="max-h-56 min-h-16 overflow-y-auto py-0.5 sm:max-h-none sm:flex-1">
              {leveled ? (
                <ul aria-label={text("Databases")}>
                  {(dbList.isError || inventoryRetries.includes(DATABASE_LIST)) &&
                    inventoryRetryRow(DATABASE_LIST, text("Retry databases"), dbList)}
                  {shownDbs.map((db) => {
                    const isOpen = isDatabaseOpen(db);
                    const tables = loaded.get(db);
                    const n = tables?.filter((t) => checked.has(t.key)).length ?? 0;
                    return (
                      <li key={db ?? ""}>
                        <div className="hover:bg-row-hover flex h-7 items-center gap-1 pr-2 text-xs">
                          <button
                            type="button"
                            aria-label={text(isOpen ? "Close {database}" : "Open {database}", {
                              database: db ?? "",
                            })}
                            aria-expanded={isOpen}
                            onClick={() => toggleOpen(db)}
                            className="text-muted-foreground hover:text-foreground focus-visible:ring-ring/50 flex size-6 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-inset"
                          >
                            <ChevronRight
                              aria-hidden
                              className={cn(
                                "size-3.5 transition-transform duration-150 motion-reduce:transition-none",
                                isOpen && "rotate-90",
                              )}
                            />
                          </button>
                          <Checkbox
                            aria-label={text("Select all tables of {database}", {
                              database: db ?? "",
                            })}
                            checked={databaseState(
                              tables,
                              checked,
                              pending.get(db)?.kind === "all",
                            )}
                            onCheckedChange={(v) => toggleDatabase(db, v === true)}
                          />
                          <Database
                            aria-hidden
                            className="text-muted-foreground ml-1 size-3.5 shrink-0"
                          />
                          <span
                            className="min-w-0 cursor-default truncate font-mono"
                            onDoubleClick={() => toggleOpen(db)}
                          >
                            {db}
                          </span>
                          {db === currentDb && (
                            <span className="border-border text-muted-foreground inline-flex h-4 shrink-0 items-center rounded-sm border px-1 text-[10px] leading-none font-medium">
                              {text("Current")}
                            </span>
                          )}
                          {tables && (
                            <span className="text-muted-foreground ml-auto shrink-0 font-normal tabular-nums">
                              {n > 0 ? `${formatCount(n)} / ` : ""}
                              {formatCount(tables.length)}
                            </span>
                          )}
                        </div>
                        {isOpen && tablesOf(db)}
                      </li>
                    );
                  })}
                </ul>
              ) : (
                tablesOf(null)
              )}
            </div>
          </div>

          <div className="flex min-w-0 flex-col gap-3 sm:min-h-0 sm:pr-1">
            <div className="flex min-w-0 flex-col gap-3 sm:min-h-0 sm:flex-1 sm:overflow-y-auto">
              <span id="export-format-label" className="sr-only">
                {text("Format")}
              </span>
              <Segmented<FormatKind>
                id="export-format"
                value={options.format}
                onChange={(format) => {
                  if (format === options.format) return;
                  setOptions((o) => ({ ...o, format }));
                  if (!error) return;
                  if (actions) actions.dismissError(error);
                  else dismissTablesExportError(session, error);
                }}
                options={formats.map((format) => ({ ...format, title: text(format.title) }))}
                variant="tabs"
              />
              {layoutRow}
              <FormatOptions
                options={options}
                setOptions={setOptions}
                tableSource
                onScriptFlagChange={setFlagForAllTables}
                encodingFollows={
                  following
                    ? text("Follows View Using Encoding ({charset})", { charset: charset ?? "" })
                    : undefined
                }
                onEncodingChange={() => setEncodingTouched(true)}
                sqlExtra={
                  options.sql.content && (
                    <Row id="export-batch" label="Batch size" hint="Rows per INSERT statement">
                      <Input
                        id="export-batch"
                        type="number"
                        inputMode="numeric"
                        min={BATCH_SIZE_RANGE.min}
                        max={BATCH_SIZE_RANGE.max}
                        value={batchText}
                        onChange={(e) => setBatchText(e.target.value)}
                        onBlur={() =>
                          setBatchText(String(clampBatchSize(Number.parseInt(batchText, 10))))
                        }
                        className="h-7 w-24 rounded-md font-mono text-xs tabular-nums md:text-xs"
                      />
                    </Row>
                  )
                }
              />
              {nothing && (
                <div className="text-warning text-xs leading-4">
                  {text("Nothing to export: include the table structure or its content.")}
                </div>
              )}
            </div>
            {layout === "filePerTable" && (
              <div className="shrink-0 pt-2">
                <Row
                  id="export-file-name-preview"
                  label="File name"
                  hint={
                    patternProblem
                      ? text(patternProblem)
                      : text("One file per table · .{extension} is added", {
                          extension: fileExtension(options),
                        })
                  }
                >
                  <div className="flex w-full min-w-0 gap-2">
                    <Input
                      id="export-file-name-preview"
                      aria-label={text("File name preview")}
                      readOnly
                      value={patternPreview ? `${patternPreview}.${fileExtension(options)}` : ""}
                      placeholder={text("Preview")}
                      className="h-7 min-w-0 flex-1 rounded-md font-mono text-xs md:text-xs"
                    />
                    <Button
                      ref={patternButton}
                      type="button"
                      variant="outline"
                      size="sm"
                      aria-disabled={patternOpening || undefined}
                      className="aria-disabled:opacity-50"
                      onClick={() => void openNamePattern()}
                    >
                      {text("Customize")}
                    </Button>
                  </div>
                </Row>
              </div>
            )}
          </div>
        </fieldset>
      </div>

      {!run && tablesRecovery && (
        <section
          aria-label={text("Files already saved")}
          className="border-border shrink-0 border-t px-4 py-2"
        >
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground text-xs">{text("Files already saved")}</span>
            {matchingRecovery && (
              <Button
                type="button"
                variant="link"
                size="xs"
                className="h-auto p-0 aria-disabled:opacity-50"
                aria-disabled={picking || undefined}
                onClick={() => void submitNew()}
              >
                {text("Start new export…")}
              </Button>
            )}
          </div>
          <ul className="mt-1 max-h-16 overflow-y-auto font-mono text-xs">
            {tablesRecovery.paths.map((path, i) => (
              <li key={path} className="truncate" title={path}>
                {savedNames[i]}
              </li>
            ))}
          </ul>
        </section>
      )}
      <DialogFooter className="m-0 shrink-0 flex-row items-center">
        <div className="min-w-0 flex-1">
          {run ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              {run.table && (
                <span className="text-muted-foreground truncate text-xs">
                  {text("Table {index} of {count}:", {
                    index: String(run.table.index + 1),
                    count: String(run.table.count),
                  })}{" "}
                  <span className="text-foreground font-mono">
                    {run.table.database ? `${run.table.database} · ` : ""}
                    {run.table.name}
                  </span>
                </span>
              )}
              <Progress run={run} />
            </div>
          ) : incompleteSelection ? (
            loadingSelection ? (
              <QuietStatus delay={400}>{text("Loading selected tables")}</QuietStatus>
            ) : (
              <div className="flex flex-col items-start gap-0.5">
                <FormError>
                  {text(
                    waitingForSchema
                      ? "Could not determine the current schema."
                      : "Some selected tables are unavailable.",
                  )}
                </FormError>
                {waitingForSchema && (
                  <Button
                    type="button"
                    variant="link"
                    size="xs"
                    className="h-auto px-0"
                    onClick={() => void schemaList.refetch({ cancelRefetch: false })}
                  >
                    {text("Retry schema lookup")}
                  </Button>
                )}
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="h-auto px-0"
                  onClick={() => setSelection({ checked: chosenKeys, pending: new Map() })}
                >
                  {text("Clear unavailable selections")}
                </Button>
              </div>
            )
          ) : error ? (
            <ExportRunError message={error} />
          ) : singleTable ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto px-0"
              title={text("Export this table with a filter, a column choice or the current page")}
              onClick={() =>
                actions
                  ? actions.single(connectionId, singleTable)
                  : openExport({ connectionId, source: { kind: "table", table: singleTable } })
              }
            >
              {text("Export Single Table…")}
            </Button>
          ) : (
            <span className="text-muted-foreground block truncate text-xs">
              {chosen.length === 0
                ? text("Choose the tables to export")
                : severalDbs
                  ? text(
                      layout === "singleFile"
                        ? "{tables} tables of {databases} databases into a folder, a file per database"
                        : "{tables} tables of {databases} databases into a folder, a folder per database",
                      { tables: formatCount(chosen.length), databases: formatCount(groups.length) },
                    )
                  : layout === "singleFile"
                    ? text("{count} tables into one .{extension} file", {
                        count: formatCount(chosen.length),
                        extension: fileExtension(options),
                      })
                    : text("{count} files into a folder", { count: formatCount(chosen.length) })}
            </span>
          )}
        </div>
        {run ? (
          <Button
            ref={cancelExportButton}
            type="button"
            variant="outline"
            size="sm"
            onClick={() =>
              actions ? actions.cancel(run.jobId ?? run.exportId) : void cancelExport()
            }
            disabled={run.cancelling}
          >
            {text("Cancel Export")}
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={actions?.close ?? closeExport}
            >
              {text("Cancel")}
            </Button>
            <Button
              ref={exportButton}
              type="submit"
              size="sm"
              disabled={!canSubmit}
              aria-label={matchingRecovery ? text("Retry remaining") : undefined}
              aria-disabled={picking || undefined}
              className="aria-disabled:opacity-50"
            >
              {text(matchingRecovery ? "Retry remaining" : "Export…")}
              <KbdHint combo="Mod+Enter" />
            </Button>
          </>
        )}
      </DialogFooter>
      <Dialog modal={false} open={patternOpen} onOpenChange={setPatternOpen}>
        <DialogContent
          className="sm:max-w-xl"
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            patternRef.current?.focus();
            patternRef.current?.select();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (useExportStore.getState().open && document.activeElement === document.body)
              patternButton.current?.focus({ preventScroll: true });
          }}
          onEscapeKeyDown={(event) => {
            if (event.isComposing || event.repeat) event.preventDefault();
          }}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || (!event.ctrlKey && !event.metaKey)) return;
            event.stopPropagation();
            if (event.nativeEvent.isComposing) return;
            event.preventDefault();
            if (!event.repeat) acceptNamePattern();
          }}
        >
          <DialogHeader>
            <DialogTitle>{text("Customize file name")}</DialogTitle>
          </DialogHeader>
          <div className="flex min-w-0 items-center gap-3 text-xs">
            <span className="text-muted-foreground shrink-0">{text("File name:")}</span>
            <code
              aria-label={text("File name preview")}
              className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1 font-mono"
            >
              {editingPreview || "—"}
            </code>
          </div>
          <div className="flex min-h-0 flex-col gap-2">
            <label htmlFor="export-file-name-pattern" className="text-xs font-medium">
              {text("Patterns")}
            </label>
            <textarea
              ref={patternRef}
              id="export-file-name-pattern"
              aria-label={text("Patterns")}
              value={editingPattern}
              onChange={(event) => setEditingPattern(event.target.value)}
              spellCheck={false}
              rows={5}
              className="border-input bg-background placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 min-h-28 w-full resize-none rounded-md border px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-3"
            />
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="text-xs font-medium">{text("Available patterns")}</h3>
            <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
              {EXPORT_NAME_PATTERN_TOKENS.map((token) => (
                <Button
                  key={token.key}
                  type="button"
                  variant="outline"
                  size="xs"
                  onMouseDown={(event) => event.preventDefault()}
                  onClick={() => insertToken(token.key)}
                >
                  {text(token.label)}
                </Button>
              ))}
            </div>
          </div>
          <DialogFooter className="justify-center">
            <Button type="button" disabled={!editingPattern.trim()} onClick={acceptNamePattern}>
              {text("OK")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}
