import { useQueries, type UseQueryResult } from "@tanstack/react-query";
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
import { useCurrentSchema, useDatabases } from "@/features/sidebar/useSchemaTree";
import { Segmented } from "@/features/settings/controls";
import { connectionCaps, useCaps } from "@/lib/caps";
import {
  ipc,
  toIpcError,
  type ExportTablesRequest,
  type TableRef,
  type TableScriptFlags,
  type TableSummary,
} from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import { Progress } from "./ExportDialog";
import { pickExportFolder, pickExportPath } from "./destination";
import { FormatOptions, Row } from "./formParts";
import {
  BATCH_SIZE_RANGE,
  EXPORT_NAME_PATTERN_TOKENS,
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
  openExport,
  runExportTables,
  saveTablesExportDraft,
  useExportStore,
  type ExportSourceSpec,
  type OpenExportArgs,
  type TablesGroupLabel,
} from "./store";
import { useConnectionCharset } from "./useConnectionCharset";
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

/** What to check in a database once its tables are loaded. */
type Pending =
  | { kind: "all" }
  /** Every table of `schema` (all of them when null). */
  | { kind: "schema"; schema: string | null }
  | { kind: "tables"; tables: TableRef[] };

const isView = (t: TableSummary) =>
  t.kind === "view" || t.kind === "materializedView" || t.kind === "systemView";

const NO_TABLES: TreeTable[] = [];

/** Serializable form choices for this export session; never includes a destination picker. */
export interface TablesExportDraft {
  options: ExportOptions;
  rememberedEncoding: ExportOptions["encoding"];
  encodingTouched: boolean;
  batchText: string;
  search: string;
  expanded: Db[];
  opened: Db[];
  checked: string[];
  pending: [Db, Pending][];
  namePattern: string;
}

/** The part of each database's query the dialog uses (stable while nothing changes). */
function combineTables(results: ReadonlyArray<UseQueryResult<TableSummary[]>>) {
  return results.map((r) => ({
    data: r.data,
    isPending: r.isPending,
    isError: r.isError,
    isSuccess: r.isSuccess,
    error: r.error,
  }));
}

function pendingKeys(pending: Pending, tables: readonly TreeTable[]): string[] {
  switch (pending.kind) {
    case "all":
      return tables.map((t) => t.key);
    case "schema":
      return tables
        .filter((t) => pending.schema === null || t.table.schema === pending.schema)
        .map((t) => t.key);
    case "tables":
      return tables
        .filter((t) =>
          pending.tables.some(
            (r) => r.name === t.table.name && (r.schema === null || r.schema === t.table.schema),
          ),
        )
        .map((t) => t.key);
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
  run: (connectionId: string, reqs: ExportTablesRequest[], labels: TablesGroupLabel[]) => void;
  cancel: () => void;
  close: () => void;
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
  const source = target.source as TablesSource;
  const { connectionId } = target;
  const run = useExportStore((s) => s.run);
  const error = useExportStore((s) => s.error);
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
  const leveled = driver === "postgres" || driver === "mysql";
  // MySQL: a database is a schema; the current one is the sidebar's.
  const currentDb: Db = !leveled
    ? null
    : driver === "mysql"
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
  // SQL scripts: a table's own Structure / Drop / Data choices; the options below set every table.
  const [scriptOverrides, setScriptOverrides] = useState<Map<string, TableScriptFlags>>(
    () => new Map(),
  );
  useEffect(
    () => setScriptOverrides(new Map()),
    [options.sql.dropTable, options.sql.structure, options.sql.content],
  );
  const flagsOf = (key: string): TableScriptFlags =>
    scriptOverrides.get(key) ?? {
      dropTable: options.sql.dropTable,
      structure: options.sql.structure,
      content: options.sql.content,
    };
  const setFlag = (key: string, patch: Partial<TableScriptFlags>) =>
    setScriptOverrides((m) => new Map(m).set(key, { ...flagsOf(key), ...patch }));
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
  // Every database ever opened: their tables stay loaded (and checked) when they are closed.
  const [opened, setOpened] = useState<Db[]>(() => draft?.opened ?? [currentDb]);
  const [checked, setChecked] = useState<Set<string>>(() => new Set(draft?.checked));
  const [pending, setPending] = useState<Map<Db, Pending>>(
    () =>
      new Map(
        draft?.pending ?? [
          [
            currentDb,
            source.all
              ? { kind: "schema", schema: driver === "postgres" ? schema : null }
              : { kind: "tables", tables: source.tables },
          ],
        ],
      ),
  );
  const [namePattern, setNamePattern] = useState(draft?.namePattern ?? loadExportNamePattern());
  const [patternOpen, setPatternOpen] = useState(false);
  const [editingPattern, setEditingPattern] = useState(namePattern);
  const [patternOpening, setPatternOpening] = useState(false);
  const [picking, setPicking] = useState(false);

  useLayoutEffect(() => {
    onDraftChange(session, {
      options,
      rememberedEncoding: rememberedEncoding.current,
      encodingTouched,
      batchText,
      search,
      expanded: [...expanded],
      opened,
      checked: [...checked],
      pending: [...pending],
      namePattern,
    });
  }, [
    onDraftChange,
    session,
    options,
    encodingTouched,
    batchText,
    search,
    expanded,
    opened,
    checked,
    pending,
    namePattern,
  ]);

  const queries = useQueries({
    queries: opened.map((db) => ({
      queryKey: ["export", "databaseTables", connectionId, db] as const,
      queryFn: () => ipc.exports.databaseTables(connectionId, db),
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

  // Check what was asked for once a database's tables are in.
  useEffect(() => {
    if (pending.size === 0) return;
    const ready = [...pending].filter(([db]) => loaded.has(db));
    if (ready.length === 0) return;
    setChecked((c) => {
      const next = new Set(c);
      for (const [db, p] of ready)
        for (const k of pendingKeys(p, loaded.get(db) ?? [])) next.add(k);
      return next;
    });
    setPending((p) => {
      const next = new Map(p);
      for (const [db] of ready) next.delete(db);
      return next;
    });
  }, [pending, loaded]);

  const open = (db: Db) => {
    setExpanded((e) => new Set(e).add(db));
    setOpened((o) => (o.includes(db) ? o : [...o, db]));
  };
  const toggleOpen = (db: Db) =>
    expanded.has(db)
      ? setExpanded((e) => {
          const next = new Set(e);
          next.delete(db);
          return next;
        })
      : open(db);

  const searching = search.trim() !== "";
  const shownOf = (db: Db) => matchTables(loaded.get(db) ?? NO_TABLES, search);
  const shownDbs = databases.filter(
    (db) =>
      !searching ||
      (db ?? "").toLowerCase().includes(search.trim().toLowerCase()) ||
      shownOf(db).length > 0,
  );
  const shownTables = shownDbs.flatMap((db) =>
    expanded.has(db) || searching ? shownOf(db) : NO_TABLES,
  );
  const shownChecked = shownTables.filter((t) => checked.has(t.key)).length;
  const allState: boolean | "indeterminate" =
    shownTables.length > 0 && shownChecked === shownTables.length
      ? true
      : shownChecked > 0
        ? "indeterminate"
        : false;

  const setKeys = (keys: readonly string[], on: boolean) =>
    setChecked((c) => {
      const next = new Set(c);
      for (const k of keys) {
        if (on) next.add(k);
        else next.delete(k);
      }
      return next;
    });
  const toggleDatabase = (db: Db, on: boolean) => {
    const tables = loaded.get(db);
    if (tables) {
      setKeys(
        tables.map((t) => t.key),
        on,
      );
      return;
    }
    setPending((p) => {
      const next = new Map(p);
      if (on) next.set(db, { kind: "all" });
      else next.delete(db);
      return next;
    });
    if (on) open(db);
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
    (missingDbs.size > 0 && leveled && dbList.isPending) ||
    opened.some(
      (db, i) =>
        (queries[i]?.isPending && (pending.has(db) || missingDbs.has(db))) ||
        (pending.has(db) && loaded.has(db)),
    );
  const severalDbs = groups.length > 1;
  const loadedCount = [...loaded.values()].reduce((n, l) => n + l.length, 0);

  const running = run !== null;
  const layout = multiLayout(options);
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
    !picking &&
    !incompleteSelection &&
    chosen.length > 0 &&
    !nothing &&
    csvIssue === null &&
    (layout !== "filePerTable" || namePattern.trim().length > 0);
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
  const openNamePattern = async () => {
    if (patternOpening) return;
    setEditingPattern(namePattern);
    setPatternOpening(true);
    try {
      const result = await editExportNamePattern(
        namePattern,
        nameContext(sampleTable, sampleDatabase),
      );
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

  const submit = async () => {
    if (!canSubmit) return;
    const isCurrent = currentExportSelection();
    if (!isCurrent()) return;
    const finalOptions: ExportOptions = {
      ...options,
      sql: { ...options.sql, batchSize: clampBatchSize(Number.parseInt(batchText, 10)) },
    };
    const oneFile = multiLayout(finalOptions) === "singleFile";
    const ext = fileExtension(finalOptions);
    setPicking(true);
    let destination: string | null;
    try {
      destination =
        oneFile && !severalDbs
          ? await pickExportPath(
              `${fileBase(groups[0]!.database)}_${timestamp(new Date())}.${ext}`,
              fileFilter(finalOptions),
              loadLastDir(),
            )
          : await pickExportFolder(loadLastDir());
    } catch (e) {
      if (isCurrent())
        toast.error("Could not open the dialog", { description: toIpcError(e).message });
      return;
    } finally {
      setPicking(false);
    }
    if (!destination || !isCurrent()) return;
    saveExportOptions(
      following ? { ...finalOptions, encoding: rememberedEncoding.current } : finalOptions,
    );
    const dir = oneFile && !severalDbs ? dirname(destination) : destination;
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
              ? `${destination}/${bases[i]}_${stamp}.${ext}`
              : `${destination}/${bases[i]}`,
          database: dbParam(g.database),
          createFolder: severalDbs && !oneFile,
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
    if (actions) actions.run(connectionId, reqs, labels);
    else void runExportTables(connectionId, reqs, { labels });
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
            ? "One workbook with a sheet per table"
            : options.format === "html"
              ? "One page with a table per table"
              : "One script with every table, parents before the tables that reference them"
          : `One .${fileExtension(options)} file per table in the folder you choose`
      }
    >
      <Segmented<"one" | "each">
        id="export-layout"
        value={layout === "singleFile" ? "one" : "each"}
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
          { value: "one", label: "One file" },
          { value: "each", label: "One file per table" },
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
            onCheckedChange={(v) => setKeys([t.key], v === true)}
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
          <div role="group" aria-label={`Script parts of ${label}`} className="flex shrink-0 pr-1">
            {SCRIPT_PARTS.map(([field, name]) => (
              <span key={field} className="flex w-9 justify-center">
                {checked.has(t.key) && !isView(t.summary) && (
                  <Checkbox
                    aria-label={`${name} of ${label}`}
                    title={name}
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
        aria-label={leveled ? `Tables of ${db}` : "Tables"}
      >
        {options.format === "sqlInsert" && shownCount(all, search) > 0 && (
          <li
            aria-hidden
            className="text-muted-foreground flex justify-end pr-3 pb-0.5 text-[10px] leading-none"
          >
            {SCRIPT_PARTS.map(([field, name]) => (
              <span key={field} className="w-9 text-center">
                {name}
              </span>
            ))}
          </li>
        )}
        {q?.isPending && (
          <li>
            <QuietStatus delay={400} className={cn("block", leveled ? "pl-8" : "pl-3")}>
              Loading tables
            </QuietStatus>
          </li>
        )}
        {q?.isError && (
          <li className={cn("text-error py-2 pr-3 text-xs", leveled ? "pl-8" : "pl-3")}>
            {toIpcError(q.error).message}
          </li>
        )}
        {q?.isSuccess && shown.length === 0 && (
          <li className={cn("text-muted-foreground py-2 pr-3 text-xs", leveled ? "pl-8" : "pl-3")}>
            {all.length === 0 ? "No tables" : "No matches"}
          </li>
        )}
        {shown.map((t) => tableRow(t, multiSchema))}
      </ul>
    );
  };

  const title = severalDbs
    ? `${formatCount(groups.length)} databases`
    : leveled
      ? (groups[0]?.database ?? currentDb ?? "—")
      : (schema ?? "—");

  return (
    <form
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
          e.preventDefault();
          void submit();
        }
      }}
      className="flex min-h-0 flex-1 flex-col"
    >
      {/* The dialog's close button sits at the right; the window has its title bar's. */}
      <DialogHeader
        className={cn("border-border shrink-0 gap-1 border-b px-4 py-3", !actions && "pr-12")}
      >
        <DialogTitle className="flex items-center gap-2 text-sm">
          <FileDown aria-hidden className="text-brand size-4 shrink-0" />
          Export
        </DialogTitle>
        <DialogDescription className="flex min-w-0 items-center gap-1.5 text-xs">
          <span className="text-foreground truncate font-mono">{title}</span>
          <span className="shrink-0">
            · {formatCount(chosen.length)} of {formatCount(loadedCount)} table
            {loadedCount === 1 ? "" : "s"}
          </span>
        </DialogDescription>
      </DialogHeader>

      {/* The wrapper scrolls: a fieldset does not clip its own overflow in every engine. From
          sm up the tables and the options sit side by side like TablePlus's Export window, and
          each column scrolls on its own. */}
      <div className="min-h-0 flex-1 overflow-y-auto sm:overflow-hidden">
        <fieldset
          disabled={running}
          className="flex min-w-0 flex-col gap-3 p-4 sm:grid sm:h-full sm:grid-cols-[minmax(0,18rem)_minmax(0,1fr)] sm:gap-4"
        >
          <div className="border-border flex flex-col overflow-hidden rounded-md border sm:min-h-0">
            <div className="border-border bg-surface-2 flex items-center gap-2 border-b px-2 py-1">
              <Checkbox
                aria-label="Select all tables"
                checked={allState}
                onCheckedChange={(v) =>
                  setKeys(
                    shownTables.map((t) => t.key),
                    v === true,
                  )
                }
              />
              <div className="relative min-w-0 flex-1">
                <Search
                  aria-hidden
                  className="text-muted-foreground pointer-events-none absolute top-1/2 left-1.5 size-3.5 -translate-y-1/2"
                />
                <Input
                  aria-label="Search tables"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder={leveled ? "Search tables and databases" : "Search tables"}
                  spellCheck={false}
                  className="focus-visible:ring-ring h-6 rounded-md border-0 bg-transparent pl-6 text-xs shadow-none focus-visible:ring-1 focus-visible:ring-inset md:text-xs"
                />
              </div>
            </div>
            <div className="max-h-56 min-h-16 overflow-y-auto py-0.5 sm:max-h-none sm:flex-1">
              {leveled ? (
                <ul aria-label="Databases">
                  {dbList.isError && (
                    <li className="text-error px-3 py-2 text-xs">
                      {toIpcError(dbList.error).message}
                    </li>
                  )}
                  {shownDbs.map((db) => {
                    const isOpen = expanded.has(db) || (searching && shownOf(db).length > 0);
                    const tables = loaded.get(db);
                    const n = tables?.filter((t) => checked.has(t.key)).length ?? 0;
                    return (
                      <li key={db ?? ""}>
                        <div className="hover:bg-row-hover flex h-7 items-center gap-1 pr-2 text-xs">
                          <button
                            type="button"
                            aria-label={`${isOpen ? "Close" : "Open"} ${db}`}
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
                            aria-label={`Select all tables of ${db}`}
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
                              Current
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

          <div className="flex min-w-0 flex-col gap-3 sm:min-h-0 sm:overflow-y-auto sm:pr-1">
            {layout === "filePerTable" && (
              <Row
                id="export-file-name-preview"
                label="File name"
                hint={patternProblem ?? `One file per table · .${fileExtension(options)} is added`}
              >
                <div className="flex w-full min-w-0 gap-2">
                  <Input
                    id="export-file-name-preview"
                    aria-label="File name preview"
                    readOnly
                    value={patternPreview ? `${patternPreview}.${fileExtension(options)}` : ""}
                    placeholder="Preview"
                    className="h-7 min-w-0 flex-1 rounded-md font-mono text-xs md:text-xs"
                  />
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={patternOpening}
                    onClick={() => void openNamePattern()}
                  >
                    Customize
                  </Button>
                </div>
              </Row>
            )}
            <span id="export-format-label" className="sr-only">
              Format
            </span>
            <Segmented<FormatKind>
              id="export-format"
              value={options.format}
              onChange={(format) => setOptions((o) => ({ ...o, format }))}
              options={formats}
              variant="tabs"
            />
            {layoutRow}
            <FormatOptions
              options={options}
              setOptions={setOptions}
              tableSource
              encodingFollows={following ? `Follows View Using Encoding (${charset})` : undefined}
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
                Nothing to export: include the table structure or its content.
              </div>
            )}
          </div>
        </fieldset>
      </div>

      <DialogFooter className="m-0 shrink-0 flex-row items-center">
        <div className="min-w-0 flex-1">
          {run ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              {run.table && (
                <span className="text-muted-foreground truncate text-xs">
                  Table {run.table.index + 1} of {run.table.count}:{" "}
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
              <QuietStatus delay={400}>Loading selected tables</QuietStatus>
            ) : (
              <div className="flex flex-col items-start gap-0.5">
                <FormError>Some selected tables are unavailable.</FormError>
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  className="h-auto px-0"
                  onClick={() => {
                    setChecked(chosenKeys);
                    setPending(new Map());
                  }}
                >
                  Clear unavailable selections
                </Button>
              </div>
            )
          ) : error ? (
            <FormError clamp title={error}>
              {error}
            </FormError>
          ) : singleTable ? (
            <Button
              type="button"
              variant="link"
              size="xs"
              className="h-auto px-0"
              title="Export this table with a filter, a column choice or the current page"
              onClick={() =>
                actions
                  ? actions.single(connectionId, singleTable)
                  : openExport({ connectionId, source: { kind: "table", table: singleTable } })
              }
            >
              Export Single Table…
            </Button>
          ) : (
            <span className="text-muted-foreground block truncate text-xs">
              {chosen.length === 0
                ? "Choose the tables to export"
                : severalDbs
                  ? `${formatCount(chosen.length)} tables of ${formatCount(groups.length)} databases into a folder, ${layout === "singleFile" ? "a file" : "a folder"} per database`
                  : layout === "singleFile"
                    ? `${formatCount(chosen.length)} tables into one .${fileExtension(options)} file`
                    : `${formatCount(chosen.length)} files into a folder`}
            </span>
          )}
        </div>
        {run ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => (actions ? actions.cancel() : void cancelExport())}
            disabled={run.cancelling}
          >
            Cancel Export
          </Button>
        ) : (
          <>
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={actions?.close ?? closeExport}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={!canSubmit}>
              Export…
              <KbdHint combo="Mod+Enter" />
            </Button>
          </>
        )}
      </DialogFooter>
      <Dialog modal={false} open={patternOpen} onOpenChange={setPatternOpen}>
        <DialogContent className="sm:max-w-xl">
          <DialogHeader>
            <DialogTitle>Customize file name</DialogTitle>
          </DialogHeader>
          <div className="flex min-w-0 items-center gap-3 text-xs">
            <span className="text-muted-foreground shrink-0">File name:</span>
            <code
              aria-label="File name preview"
              className="bg-muted min-w-0 flex-1 truncate rounded px-2 py-1 font-mono"
            >
              {editingPreview || "—"}
            </code>
          </div>
          <div className="flex min-h-0 flex-col gap-2">
            <label htmlFor="export-file-name-pattern" className="text-xs font-medium">
              Patterns
            </label>
            <textarea
              id="export-file-name-pattern"
              aria-label="Patterns"
              value={editingPattern}
              onChange={(event) => setEditingPattern(event.target.value)}
              spellCheck={false}
              rows={5}
              className="border-input bg-background placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 min-h-28 w-full resize-none rounded-md border px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-3"
            />
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="text-xs font-medium">Available patterns</h3>
            <div className="flex max-h-40 flex-wrap gap-1.5 overflow-y-auto">
              {EXPORT_NAME_PATTERN_TOKENS.map((token) => (
                <Button
                  key={token.key}
                  type="button"
                  variant="outline"
                  size="xs"
                  onClick={() => setEditingPattern((pattern) => `${pattern}{${token.key}}`)}
                >
                  {token.label}
                </Button>
              ))}
            </div>
          </div>
          <DialogFooter className="justify-center">
            <Button
              type="button"
              disabled={!editingPattern.trim()}
              onClick={() => {
                applyNamePattern(editingPattern);
                setPatternOpen(false);
              }}
            >
              OK
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}
