import { keepPreviousData, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileUp, TriangleAlert } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { DialogConnectionNotice } from "@/features/connections/DialogConnectionNotice";
import { csvDefaults, importDelimiter, importQuote } from "@/features/datagrid/csv";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import { formatBytes, formatCount } from "@/features/export/options";
import { notifyInBackground } from "@/features/notify/notify";
import { guardExecution } from "@/features/safety/guard";
import { useSwitchingDatabase } from "@/features/sidebar/switchDatabase";
import { useCurrentSchema, useTables } from "@/features/sidebar/useSchemaTree";
import { invalidateSchema } from "@/features/structure/invalidate";
import { rowKeys } from "@/features/table-tab/useTableRows";
import { useDirtyDialogGuard } from "@/hooks/useDirtyDialogGuard";
import {
  ipc,
  toIpcError,
  type ConnStatus,
  type CsvFormat,
  type CsvImportFailure,
  type CsvImportProgress,
  type CsvImportReport,
  type Dialect,
  type ImportColumnDef,
  type ImportType,
  type InsertMode,
  type JsonScanProgress,
  type TableMeta,
  type TableRef,
  type TextEncoding,
} from "@/lib/ipc";
import { broadcastEvent } from "@/lib/ipc/events";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { sessionDialect, useCaps } from "@/lib/caps";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import {
  applyOverrides,
  assignColumnTarget,
  COLUMN_TYPES,
  DELIMITERS,
  ENCODINGS,
  fileNameOf,
  INSERT_MODES,
  insertModesFor,
  loadCsvPrefs,
  MATCH_STRATEGIES,
  matchColumns,
  matchedCount,
  QUOTES,
  saveCsvPrefs,
  tableNameFromFile,
  type MatchStrategy,
} from "./mapping";
import { fromCsvPreview, fromJsonPreview, layoutLabel, type WizardPreview } from "./jsonPreview";
import { ImportTarget, importTargetText } from "./ImportTarget";
import { useUiLocale, useUiText } from "@/lib/i18n/messages";
import {
  partialImportKey,
  readPartialImport,
  rememberPartialImport,
  subscribePartialImports,
  type PartialImport,
} from "./partialImports";
import { importDatabase, useImportActive, type ImportRequest } from "./store";

/** "Do not import" in the per-column header menus (Radix Select needs a non-empty value). */
const SKIP = "\u0000skip";
const CUSTOM_CSV_CHARACTER = "__custom_csv_character__";
type ImportEditKey =
  | "newName"
  | "table"
  | "creating"
  | "allText"
  | "strategy"
  | "mode"
  | "header"
  | "emptyAsNull"
  | "blankLines"
  | "delimiter"
  | "quote"
  | "encoding"
  | "skipped"
  | "definitions"
  | "mapping";
// The current backend discovers JSON keys in the first SAMPLE_ROWS objects.
const JSON_KEY_SAMPLE_LIMIT = 1_000;
const CONNECTION_NOTICES: Record<Exclude<ConnStatus, "connected"> | "switching", string> = {
  lost: "Connection lost. Import will be available when the connection is restored.",
  reconnecting: "Reconnecting to the database…",
  disconnected: "This connection is unavailable. Open Import again from a connected workspace.",
  switching: "Switching the destination database…",
};

const isPrintableAscii = (value: string) =>
  value.length === 1 && value.charCodeAt(0) >= 0x20 && value.charCodeAt(0) <= 0x7e;

const isTableKind = (kind: string) =>
  kind === "table" || kind === "partitioned" || kind === "foreignTable";

function Field({ label, children }: { label: string; children: ReactNode }) {
  const t = useUiText();
  return (
    <div className="flex min-w-0 items-center gap-3">
      <span className="text-muted-foreground w-[5.5rem] shrink-0 text-right text-xs">
        {t(label)}
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2">{children}</div>
    </div>
  );
}

function Toggle({
  checked,
  onChange,
  disabled,
  children,
}: {
  checked: boolean;
  onChange: (v: boolean) => void;
  disabled?: boolean;
  children: ReactNode;
}) {
  const t = useUiText();
  return (
    <label
      className={cn(
        "flex h-7 cursor-default items-center gap-2 text-xs whitespace-nowrap",
        disabled && "opacity-50",
      )}
    >
      <Checkbox
        checked={checked}
        disabled={disabled}
        onCheckedChange={(v) => onChange(v === true)}
      />
      {typeof children === "string" ? t(children) : children}
    </label>
  );
}

function Choice<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string; title?: string }>;
  onChange: (v: T) => void;
  disabled?: boolean;
  className?: string;
}) {
  const t = useUiText();
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T)} disabled={disabled}>
      <SelectTrigger
        size="sm"
        aria-label={t(label)}
        className={cn("bg-surface text-xs", className)}
      >
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {options.map((o) => (
          <SelectItem
            key={o.value}
            value={o.value}
            title={o.title && t(o.title)}
            className="text-xs"
          >
            {t(o.label)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

function failureText({ firstRow, lastRow, line, message }: CsvImportFailure): string {
  if (firstRow === null) return message;
  const spansRows = lastRow !== null && lastRow !== firstRow;
  const rows = spansRows
    ? `rows ${formatCount(firstRow)}–${formatCount(lastRow)}`
    : `row ${formatCount(firstRow)}`;
  if (line === null) return `${message} (${rows})`;
  const lineNumber = formatCount(line);
  const location = spansRows ? `starting on line ${lineNumber}` : `line ${lineNumber}`;
  return `${message} (${rows}, ${location})`;
}

/** Rows "Replace" / "Update on duplicate" left out, followed by the import's notes. */
function importWarnings(report: CsvImportReport): string[] {
  const shown = report.skipped
    .slice(0, 3)
    .map((s) => `Row ${formatCount(s.row)} (line ${formatCount(s.line)}): ${s.reason}`);
  const more = report.rowsSkipped - shown.length;
  if (more > 0) shown.push(`…and ${formatCount(more)} more`);
  return [...shown, ...report.notes];
}

interface RunState {
  importId: string;
  progress: CsvImportProgress | null;
  cancelling: boolean;
  refreshingDestination?: true;
}

interface JsonScan {
  importId: string;
  scope: string;
  progress: JsonScanProgress | null;
}

function moveColumnEdits<T>(edits: Record<number, T>, positions: (number | undefined)[]) {
  const moved: Record<number, T> = {};
  positions.forEach((prior, index) => {
    if (prior === undefined) return;
    const edit = edits[prior];
    if (edit !== undefined) moved[index] = edit;
  });
  return moved;
}

function importColumnNameKey(name: string, dialect: Dialect | null): string {
  if (dialect === "sqlite") return name.replace(/[A-Z]+/g, (letters) => letters.toLowerCase());
  if (dialect === "mysql") return name.toLowerCase();
  return name;
}

function stopJsonScan(importId: string) {
  void ipc.imports.cancel(importId, true).catch((error: unknown) => {
    console.warn("[import] could not cancel JSON key discovery", error);
  });
}

interface ImportReview {
  destination: string;
  partial: PartialImport | null;
  knownAttempts: string[];
  preview: WizardPreview;
  updated?: boolean;
}

function latestPartialImport(
  records: PartialImport[],
  knownAttempts: readonly string[] = [],
): PartialImport | null {
  return records.reduce<PartialImport | null>((latest, record) => {
    if (knownAttempts.includes(record.attemptId)) return latest;
    return !latest || record.recordedAt > latest.recordedAt ? record : latest;
  }, null);
}

interface ImportOutcome {
  cancelled: boolean;
  imported: number;
  skipped: number;
  retainedEmptyTable: boolean;
  target: string;
  warnings: string[];
}

/**
 * The Import CSV wizard (File ▸ Import ▸ From CSV…): target table or "Create new table", a
 * preview of the first 100 rows with a column mapping per CSV column, the reading options and
 * the insert option. Mounted by `ImportHost` once a file was picked. A JSON file (From JSON…:
 * an array of objects or NDJSON) goes through the same wizard: its keys are the columns, matched
 * by name; null and missing keys are NULL; only the encoding is a reading option.
 */
export function CsvImportWizard({
  request,
  path,
  session,
  onClose,
  restorePickerFocus,
  windowed = false,
  onNativeReady,
  checkConnection,
}: {
  request: ImportRequest;
  path: string;
  session?: number;
  onClose: () => void;
  restorePickerFocus?: () => void;
  windowed?: boolean;
  onNativeReady?: (requestClose: NativeFeatureClose) => void;
  checkConnection?: () => Promise<boolean>;
}) {
  const locale = useUiLocale();
  const t = useUiText();
  const { connectionId } = request;
  const isActive = useImportActive(session);
  const currentConnectionId = useRef(connectionId);
  useLayoutEffect(() => {
    currentConnectionId.current = connectionId;
  }, [connectionId]);
  const isCurrentConnection = () => isActive() && currentConnectionId.current === connectionId;
  const json = request.kind === "json";
  const kindLabel = json ? "JSON" : "CSV";
  const qc = useQueryClient();
  const connection = useConnectionsStore((s) =>
    s.disconnecting.includes(connectionId) ? undefined : s.byId[connectionId],
  );
  const driver = connection?.info.driver;
  const displayedDatabase = connection?.info.currentDatabase;
  // Keep the cached table columns visible if this session is removed.
  const [metadataDatabase, setMetadataDatabase] = useState(displayedDatabase);
  if (displayedDatabase !== undefined && displayedDatabase !== metadataDatabase)
    setMetadataDatabase(displayedDatabase);
  const switchingDatabase = useSwitchingDatabase(connectionId);
  const connectionStatus =
    switchingDatabase !== null || connection?.switchingDatabase
      ? "switching"
      : (connection?.status ?? "disconnected");
  const destinationNotice =
    connectionStatus === "connected" ? null : CONNECTION_NOTICES[connectionStatus];
  // The backend refuses an upsert where the server has none: the wizard does not offer it.
  const caps = useCaps(connectionId);
  const upsert = caps?.data.upsert ?? true;
  const dialect = caps ? sessionDialect(caps) : null;
  const current = useCurrentSchema(connectionId);
  // An open import keeps the schema it resolved, even if the sidebar selection changes.
  const [schema, setSchema] = useState(request.table?.schema ?? current);
  if (schema === null && current !== null) setSchema(current);
  const tables = useTables(connectionId, schema);
  const [prefs] = useState(loadCsvPrefs);
  // Settings ▸ General ▸ CSV default options: the starting quote, and the delimiter when the
  // detection is not sure.
  const [csvPrefs] = useState(() => csvDefaults());
  const [format, setFormat] = useState<CsvFormat>({
    delimiter: null,
    // The default double quote is not a choice: only another remembered quote beats the preference.
    quote: importQuote(prefs.quote === '"' ? "" : prefs.quote, csvPrefs.quote),
    encoding: null,
    header: prefs.header,
  });
  const [customDelimiter, setCustomDelimiter] = useState(false);
  const [customDelimiterText, setCustomDelimiterText] = useState("");
  // A remembered custom quote character comes back as "Custom…" with its text.
  const [customQuote, setCustomQuote] = useState(
    () => !QUOTES.some((q) => q.value === format.quote),
  );
  const [customQuoteText, setCustomQuoteText] = useState(() =>
    QUOTES.some((q) => q.value === format.quote) ? "" : format.quote,
  );
  const delimiter = customDelimiter ? customDelimiterText : format.delimiter;
  const quote = customQuote ? customQuoteText : format.quote;
  const customDelimiterIssue = customDelimiter
    ? !isPrintableAscii(customDelimiterText)
      ? "Use one printable ASCII character for the delimiter."
      : ['"', "'"].includes(customDelimiterText)
        ? "A quote character cannot also be the delimiter."
        : customDelimiterText === quote
          ? "The delimiter and quote must be different."
          : null
    : null;
  const quoteIssue =
    customQuote && !isPrintableAscii(quote)
      ? "Use one printable ASCII character for the quote."
      : quote === delimiter
        ? "The delimiter and quote must be different."
        : null;
  const csvIssue = customDelimiterIssue ?? quoteIssue;
  // Keep the last valid pair while either custom character is incomplete. Autodetection can
  // temporarily produce a different layout and clear the user's per-column changes.
  const [lastCharacters, setLastCharacters] = useState({ delimiter, quote });
  if (
    !json &&
    csvIssue === null &&
    (delimiter !== lastCharacters.delimiter || quote !== lastCharacters.quote)
  ) {
    setLastCharacters({ delimiter, quote });
  }
  const previewDelimiter = csvIssue === null ? delimiter : lastCharacters.delimiter;
  const previewQuote = csvIssue === null ? quote : lastCharacters.quote;
  const previewFormat = useMemo(
    () => ({ ...format, delimiter: previewDelimiter, quote: previewQuote }),
    [format, previewDelimiter, previewQuote],
  );
  const [emptyAsNull, setEmptyAsNull] = useState(prefs.emptyAsNull);
  const [strategy, setStrategy] = useState<MatchStrategy>(prefs.strategy);
  const [creating, setCreating] = useState(false);
  const [allText, setAllText] = useState(false);
  const [tableName, setTableName] = useState<string | null>(request.table?.name ?? null);
  const [newName, setNewName] = useState(() => tableNameFromFile(fileNameOf(path)));
  const [mode, setMode] = useState<InsertMode>("stopOnError");
  const [overrides, setOverrides] = useState<Record<number, string | null>>({});
  const [definitionEdits, setDefinitionEdits] = useState<
    Record<number, Partial<Pick<ImportColumnDef, "name" | "ty">>>
  >({});
  const [skipped, setSkipped] = useState<Set<number>>(new Set());
  const [run, setRun] = useState<RunState | null>(null);
  const activeImportId = useRef<string | null>(null);
  const [scanJob, setScanJob] = useState<JsonScan | null>(null);
  const activeScan = useRef<JsonScan | null>(null);
  const [scanError, setScanError] = useState<{ scope: string; message: string } | null>(null);
  const scanSummary = useRef<HTMLParagraphElement>(null);
  const focusScanSummary = useRef<{
    preview: WizardPreview;
    opener: HTMLButtonElement;
    dialog: Element | null;
  } | null>(null);
  const [failure, setFailure] = useState<{
    destination: string;
    text: string;
    imported: number;
    cancelled: boolean;
    retainedTable: boolean;
    notes: string[];
  } | null>(null);
  const [partialImports, setPartialImports] = useState<Record<string, PartialImport>>({});
  const [review, setReview] = useState<ImportReview | null>(null);
  const [outcome, setOutcome] = useState<ImportOutcome | null>(null);
  const reviewCancelButton = useRef<HTMLButtonElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const importFailureFocus = useRef<Element | null>(null);
  const [startError, setStartError] = useState<string | null>(null);
  const [sourceChanged, setSourceChanged] = useState(false);
  // Set before the safety guard is awaited: a second ⌘↩ or click meanwhile does not start twice.
  const starting = useRef(false);
  const [guarding, setGuarding] = useState(false);
  // Capture each setting when the user first edits it. Detection and the initial table choice
  // should not make the wizard dirty, and restoring a setting should clear its warning.
  const [initialEdits, setInitialEdits] = useState<Partial<Record<ImportEditKey, string>>>({});
  const edit =
    <A extends unknown[]>(key: ImportEditKey, fn: (...args: A) => void) =>
    (...args: A) => {
      const initial = JSON.stringify(editValues[key]) ?? "";
      setInitialEdits((previous) =>
        Object.hasOwn(previous, key) ? previous : { ...previous, [key]: initial },
      );
      fn(...args);
    };
  const nameInput = useRef<HTMLInputElement>(null);
  // "Create new table" swaps the table menu for the name field: the user types the name next.
  const focusName = useRef(false);
  useEffect(() => {
    if (!creating || !focusName.current) return;
    focusName.current = false;
    nameInput.current?.focus();
    nameInput.current?.select();
  }, [creating]);

  // A new wizard reads its own file preview and destination metadata.
  const [openingId] = useState(() => crypto.randomUUID());
  const [previewId, setPreviewId] = useState(openingId);
  const previewPanel = useRef<HTMLDivElement>(null);
  const retryPreviewButton = useRef<HTMLButtonElement>(null);
  const previewRetryFocus = useRef<{
    scope: string;
    errorUpdates: number;
    opener: HTMLButtonElement;
    dialog: Element | null;
  } | null>(null);
  const filePreviewOptions = json ? format.encoding : previewFormat;
  const previewScope = JSON.stringify([previewId, path, filePreviewOptions]);
  const jsonPreviewKey = ["jsonPreview", previewId, path, format.encoding] as const;
  const preview = useQuery({
    queryKey: json ? jsonPreviewKey : ["csvPreview", previewId, path, previewFormat],
    queryFn: async (): Promise<WizardPreview> =>
      json
        ? fromJsonPreview(await ipc.imports.previewJson({ path, encoding: format.encoding }))
        : fromCsvPreview(await ipc.imports.previewCsv({ path, format: previewFormat })),
    placeholderData: keepPreviousData,
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });
  const data: WizardPreview | undefined = preview.data;
  const sampledKeys =
    json &&
    data !== undefined &&
    (data.keysComplete === false ||
      (data.keysComplete === undefined && data.more && data.sampledRows >= JSON_KEY_SAMPLE_LIMIT));
  const scanScope = JSON.stringify([
    jsonPreviewKey,
    data?.sourceRevision,
    connectionId,
    displayedDatabase,
    connectionStatus,
    schema,
    creating,
    creating ? newName.trim() : tableName,
  ]);
  const scan = scanJob?.scope === scanScope ? scanJob : null;
  if (scanJob && !scan) setScanJob(null);
  if (scanError && scanError.scope !== scanScope) setScanError(null);
  useLayoutEffect(
    () => () => {
      const job = activeScan.current;
      if (!job || job.scope !== scanScope) return;
      activeScan.current = null;
      stopJsonScan(job.importId);
    },
    [scanScope],
  );
  useLayoutEffect(() => {
    const request = focusScanSummary.current;
    if (!request) return;
    focusScanSummary.current = null;
    if (data !== request.preview) return;
    const doc = request.opener.ownerDocument;
    const focused = doc.activeElement;
    if (
      !focused ||
      focused === request.opener ||
      focused === request.dialog ||
      focused === doc.body ||
      focused === doc.documentElement
    )
      scanSummary.current?.focus();
  }, [data]);
  // JSON keys are names: they match like a CSV header.
  const header = json || format.header;

  // The first preview detects the delimiter and encoding: show them as chosen (and reuse the
  // preview for the resolved options instead of reading the file again). A detection that found
  // a single column is not sure of the delimiter: the CSV default option's one is tried instead.
  useEffect(() => {
    if (!data || preview.isPlaceholderData) return;
    if (json) {
      if (format.encoding !== null) return;
      qc.setQueryData(["jsonPreview", previewId, path, data.encoding], data);
      setFormat((f) => ({ ...f, encoding: data.encoding }));
      return;
    }
    if (csvIssue !== null) return;
    if (previewFormat.encoding !== null && previewFormat.delimiter !== null) return;
    const resolved: CsvFormat = {
      ...previewFormat,
      delimiter:
        previewFormat.delimiter ??
        importDelimiter(data.delimiter, data.columns.length, csvPrefs.delimiter),
      encoding: previewFormat.encoding ?? data.encoding,
    };
    if (resolved.delimiter === data.delimiter)
      qc.setQueryData(["csvPreview", previewId, path, resolved], data);
    setFormat((f) => ({
      ...f,
      delimiter: f.delimiter ?? resolved.delimiter,
      encoding: resolved.encoding,
    }));
  }, [
    data,
    format,
    path,
    qc,
    csvPrefs,
    json,
    csvIssue,
    previewFormat,
    previewId,
    preview.isPlaceholderData,
  ]);

  // Table list: tables only (not views); the request's table first selected.
  const tableList = useMemo(
    () => (tables.data ?? []).filter((t) => isTableKind(t.kind)),
    [tables.data],
  );
  const tableListScope = JSON.stringify([connectionId, metadataDatabase, schema]);
  const retryTableListButton = useRef<HTMLButtonElement>(null);
  const tableListRetryFocus = useRef<{
    scope: string;
    dialog: Element | null;
  } | null>(null);
  const [retryingTableListScope, setRetryingTableListScope] = useState<string | null>(null);
  const tableListRetrying = retryingTableListScope === tableListScope;
  useEffect(() => {
    if (tableName === null && !creating && tables.isSuccess) {
      if (tableList.length === 0) setCreating(true);
      else setTableName(tableList[0]!.name);
    }
  }, [tableName, creating, tables.isSuccess, tableList]);

  const target: TableRef | null =
    !creating && tableName !== null ? { schema, name: tableName } : null;
  const metaKey = target
    ? [...rowKeys.meta(connectionId, target), metadataDatabase, openingId]
    : ["import", "no-table"];
  const metadataScope = JSON.stringify(metaKey);
  const tableTrigger = useRef<HTMLButtonElement>(null);
  const retryTableButton = useRef<HTMLButtonElement>(null);
  const tableRetryFocus = useRef<{
    scope: string;
    errorUpdates: number;
    dialog: Element | null;
  } | null>(null);
  const meta = useQuery({
    queryKey: metaKey,
    queryFn: () => ipc.schema.table(connectionId, target!, true),
    enabled: target !== null && destinationNotice === null,
    staleTime: 60_000,
  });
  const refreshTable = (table: TableRef) =>
    qc
      .fetchQuery({
        queryKey: metaKey,
        queryFn: () => ipc.schema.table(connectionId, table, true),
        staleTime: 0,
        retry: false,
      })
      .catch(() => undefined);
  // A verified reconnect changes the query key. Keep the old columns for display while the
  // replacement reads its own table metadata. Those old columns never enable an import.
  const targetKey = target && JSON.stringify([metadataDatabase, target.schema, target.name]);
  const [lastMetadata, setLastMetadata] = useState<{ key: string; data: TableMeta } | null>(null);
  if (
    targetKey &&
    meta.data &&
    (lastMetadata?.key !== targetKey || lastMetadata.data !== meta.data)
  )
    setLastMetadata({ key: targetKey, data: meta.data });
  const displayedMeta = meta.data ?? (lastMetadata?.key === targetKey ? lastMetadata.data : null);
  const tableColumns = useMemo(
    () => (displayedMeta?.columns ?? []).filter((c) => !c.isGenerated).map((c) => c.name),
    [displayedMeta],
  );

  const csvNames = useMemo(() => (data?.columns ?? []).map((c) => c.name), [data]);
  // Keep choices by the original JSON key when a scan expands this same preview. Other
  // previews can change positions or decoding and must start with a fresh mapping.
  const signature = JSON.stringify([header, csvNames, data?.sourceHeader, data?.keys]);
  const [lastLayout, setLastLayout] = useState<{
    signature: string;
    key: string;
    keys: string[] | null;
  } | null>(null);
  const layoutKey = JSON.stringify(jsonPreviewKey);
  if (data && !preview.isPlaceholderData && lastLayout?.signature !== signature) {
    const priorKeys = lastLayout?.key === layoutKey && data.scanBaseKeys ? lastLayout.keys : null;
    const priorIndexes = new Map(priorKeys?.map((key, index) => [key, index] as const));
    const positions = data.keys?.map((key) => priorIndexes.get(key)) ?? [];
    setLastLayout({ signature, key: layoutKey, keys: data.keys });
    setOverrides((previous) => moveColumnEdits(previous, positions));
    setDefinitionEdits((previous) => moveColumnEdits(previous, positions));
    setSkipped(
      (previous) =>
        new Set(
          positions.flatMap((prior, index) =>
            prior !== undefined && previous.has(prior) ? [index] : [],
          ),
        ),
    );
  } else if (json && data && !preview.isPlaceholderData && lastLayout?.key !== layoutKey) {
    setLastLayout({ signature, key: layoutKey, keys: data.keys });
  }

  const jsonExamples = useMemo(
    () => new Map(data?.keyExamples?.map((example) => [example.key, example] as const)),
    [data?.keyExamples],
  );
  const addedKeys = useMemo(() => {
    if (!data?.scanBaseKeys || preview.isPlaceholderData || sourceChanged) return null;
    const known = new Set(data.scanBaseKeys);
    return new Set(data.keys?.filter((key) => !known.has(key)));
  }, [data?.keys, data?.scanBaseKeys, preview.isPlaceholderData, sourceChanged]);

  const { targets: matched, ambiguousIndexes } = useMemo(
    () => matchColumns(csvNames, tableColumns, strategy, header),
    [csvNames, tableColumns, strategy, header],
  );
  const pendingTargetChoices = new Set(
    ambiguousIndexes.filter((index) => !Object.hasOwn(overrides, index)),
  );
  const draftMapping = useMemo(() => applyOverrides(matched, overrides), [matched, overrides]);
  // A manual target can disappear when the selected table's metadata refreshes.
  const missingTargets = draftMapping.map(
    (column) => column !== null && !tableColumns.includes(column),
  );
  const mapping = draftMapping.map((column, index) => (missingTargets[index] ? null : column));
  const createDefs = useMemo<ImportColumnDef[]>(
    () =>
      (data?.columns ?? []).map((column, index) => ({
        ...column.detected,
        name: column.name,
        ...definitionEdits[index],
      })),
    [data?.columns, definitionEdits],
  );
  const createMapping = createDefs.map((d, i) => (skipped.has(i) ? null : d.name.trim() || null));
  const createNameKeys = creating
    ? createMapping.map((name) => (name === null ? null : importColumnNameKey(name, dialect)))
    : [];
  const unnamedColumns = new Set<number>();
  const duplicateNames = new Set<string>();
  const seenNames = new Set<string>();
  for (const [index, key] of createNameKeys.entries()) {
    if (key === null) {
      if (!skipped.has(index)) unnamedColumns.add(index);
      continue;
    }
    if (seenNames.has(key)) duplicateNames.add(key);
    seenNames.add(key);
  }
  const effective = creating ? createMapping : mapping;
  const matchCount = matchedCount(effective);
  const modes = insertModesFor(driver, creating, upsert);
  const effectiveMode = modes.includes(mode) ? mode : "stopOnError";
  const upsertPrimaryKey =
    !creating && effectiveMode === "updateOnDuplicate" ? meta.data?.primaryKey : undefined;
  const effectiveDelimiter = format.delimiter ?? data?.delimiter ?? ",";

  const refreshingDestination = run?.refreshingDestination === true;
  const importRun = refreshingDestination ? null : run;
  const importing = importRun !== null || guarding;
  const running = importing || refreshingDestination || scan !== null;
  const readingPreview = preview.isFetching || preview.isPlaceholderData;
  useLayoutEffect(() => {
    const request = tableListRetryFocus.current;
    if (!request) return;
    if (request.scope !== tableListScope || destinationNotice !== null || running) {
      tableListRetryFocus.current = null;
      return;
    }
    if (tableListRetrying || tables.isFetching) return;
    // When an empty inventory turns on Create new table, focus the resulting name field.
    if (tables.isSuccess && tableName === null && !creating) return;

    tableListRetryFocus.current = null;
    const next = tables.isSuccess
      ? creating
        ? nameInput.current
        : tableTrigger.current
      : retryTableListButton.current;
    capturePickerFocus(next, request.dialog)();
  }, [
    tableListScope,
    destinationNotice,
    running,
    tableListRetrying,
    tables.isFetching,
    tables.isSuccess,
    tableName,
    creating,
  ]);
  useLayoutEffect(() => {
    const request = previewRetryFocus.current;
    if (!request) return;
    if (request.scope !== previewScope) {
      previewRetryFocus.current = null;
      return;
    }
    if (readingPreview || (!preview.isSuccess && !preview.isError)) return;
    if (preview.isError && preview.errorUpdateCount === request.errorUpdates) return;

    previewRetryFocus.current = null;
    const doc = request.opener.ownerDocument;
    const focused = doc.activeElement;
    // Radix can return focus to the dialog when the retry button is removed during the read.
    if (
      focused &&
      focused !== request.opener &&
      focused !== request.dialog &&
      focused !== doc.body &&
      focused !== doc.documentElement
    )
      return;
    (preview.isError ? retryPreviewButton.current : previewPanel.current)?.focus();
  }, [previewScope, readingPreview, preview.isSuccess, preview.isError, preview.errorUpdateCount]);
  // Retrying the first metadata read can unmount the focused button while the query is pending.
  useLayoutEffect(() => {
    const request = tableRetryFocus.current;
    if (!request) return;
    if (request.scope !== metadataScope || destinationNotice !== null || running) {
      tableRetryFocus.current = null;
      return;
    }
    if (meta.isFetching || (!meta.isSuccess && meta.errorUpdateCount === request.errorUpdates))
      return;

    tableRetryFocus.current = null;
    capturePickerFocus(
      meta.isSuccess ? tableTrigger.current : retryTableButton.current,
      request.dialog,
    )();
  }, [
    metadataScope,
    destinationNotice,
    running,
    meta.isFetching,
    meta.isSuccess,
    meta.errorUpdateCount,
  ]);
  const destinationReady = creating || (meta.isSuccess && !meta.isFetching);
  const reviewMappings = !creating && destinationReady && missingTargets.some(Boolean);
  const reviewAmbiguity =
    !creating &&
    destinationReady &&
    !readingPreview &&
    !sourceChanged &&
    pendingTargetChoices.size > 0;
  const mappingDisabled =
    running ||
    readingPreview ||
    sourceChanged ||
    !preview.isSuccess ||
    !destinationReady ||
    (!json && csvIssue !== null);
  const importTable = creating ? { schema, name: newName.trim() } : (meta.data?.table ?? target);
  const profileId = connection?.info.profileId;
  const destinationFor = (source: string, table = importTable) =>
    profileId && displayedDatabase !== undefined && table?.name
      ? partialImportKey(json ? "json" : "csv", source, profileId, displayedDatabase, table)
      : null;
  // The preview can resolve alternate spellings of one file. Keep the picked path for display and
  // import, and look up its earlier records without using a previous file's placeholder preview.
  const sourcePath = !sourceChanged && !preview.isPlaceholderData ? data?.path || path : path;
  const destination = destinationFor(sourcePath);
  const pickedDestination = sourcePath === path ? null : destinationFor(path);
  const readPartialHistory = () => {
    const records = [readPartialImport(destination), readPartialImport(pickedDestination)].filter(
      (record) => record !== null,
    );
    const local = destination === null ? undefined : partialImports[destination];
    return records.length > 0 || !local ? records : [local];
  };
  const partialRows = useSyncExternalStore(
    subscribePartialImports,
    () => latestPartialImport(readPartialHistory())?.rows ?? 0,
  );
  const reviewedRows = review?.partial?.rows ?? 0;
  const canRefreshPreview = partialRows > 0 && preview.isSuccess;
  const canImport =
    destinationNotice === null &&
    outcome === null &&
    !mappingDisabled &&
    !reviewMappings &&
    !reviewAmbiguity &&
    unnamedColumns.size === 0 &&
    duplicateNames.size === 0 &&
    data !== undefined &&
    matchCount > 0 &&
    destination !== null;
  // A failed run can remount its action after Radix has moved focus to the dialog.
  useLayoutEffect(() => {
    const dialog = importFailureFocus.current;
    if (!dialog || running) return;
    if (readingPreview || (!destinationReady && !meta.isError && destinationNotice === null))
      return;
    importFailureFocus.current = null;
    const next = sourceChanged
      ? retryPreviewButton.current
      : meta.isError
        ? retryTableButton.current
        : canImport
          ? importButton.current
          : null;
    if (next && !next.disabled) capturePickerFocus(next, dialog)();
  }, [
    running,
    readingPreview,
    destinationReady,
    meta.isError,
    destinationNotice,
    sourceChanged,
    canImport,
  ]);
  const canScan =
    sampledKeys &&
    !running &&
    !readingPreview &&
    preview.isSuccess &&
    !sourceChanged &&
    review === null &&
    outcome === null &&
    format.encoding !== null;
  const failureMessage =
    failure?.destination === destination
      ? `${failure.text === "Import canceled" ? t("Import canceled") : failure.text}${
          failure.retainedTable
            ? `. ${t("The destination table was created and is selected for retry")}`
            : ""
        }${failure.notes.length ? `. ${failure.notes.join(" ")}` : ""}. ${
          failure.imported > 0
            ? t(
                failure.imported === 1
                  ? "{count} row of earlier chunks stays imported."
                  : "{count} rows of earlier chunks stay imported.",
                { count: formatCount(failure.imported) },
              )
            : partialRows > 0
              ? t(
                  partialRows === 1
                    ? "No rows were imported in the latest attempt. {count} row from a previous attempt stays imported."
                    : "No rows were imported in the latest attempt. {count} rows from a previous attempt stay imported.",
                  { count: formatCount(partialRows) },
                )
              : t("Nothing was imported.")
        }`
      : null;
  const formError = [
    startError && t(startError),
    scanError?.scope === scanScope
      ? t("Could not scan JSON keys. {message}", { message: scanError.message })
      : null,
    failure?.cancelled ? null : failureMessage,
    unnamedColumns.size > 0 && !mappingDisabled
      ? t("Each selected column needs a name. Enter a name or uncheck the marked columns.")
      : null,
    duplicateNames.size > 0 && !mappingDisabled
      ? t("Column names must be unique. Rename or uncheck the marked columns.")
      : null,
  ]
    .filter(Boolean)
    .join(" ");

  const cancelScan = () => {
    const job = activeScan.current;
    if (!job) return;
    activeScan.current = null;
    setScanJob(null);
    stopJsonScan(job.importId);
  };

  const scanJson = async (opener: HTMLButtonElement) => {
    const { encoding } = format;
    if (!canScan || !data || !encoding || starting.current || activeScan.current || !isActive())
      return;
    const job = { importId: crypto.randomUUID(), scope: scanScope, progress: null };
    activeScan.current = job;
    setScanJob(job);
    setScanError(null);
    const isCurrent = () => activeScan.current === job && isActive();
    try {
      const result = await ipc.imports.scanJson(
        {
          importId: job.importId,
          path,
          encoding,
          ...(data.sourceRevision === undefined ? {} : { sourceRevision: data.sourceRevision }),
        },
        (progress) => {
          if (isCurrent()) setScanJob({ ...job, progress });
        },
      );
      if (!isCurrent() || qc.getQueryData(jsonPreviewKey) !== data) return;
      if (result.keysComplete !== true)
        throw new Error("The scan did not finish reading the file.");
      const completed = qc.setQueryData<WizardPreview>(jsonPreviewKey, {
        ...fromJsonPreview(result),
        scanBaseKeys: data.keys ?? [],
      });
      if (completed && opener.ownerDocument.activeElement === opener) {
        focusScanSummary.current = {
          preview: completed,
          opener,
          dialog: opener.closest('[role="dialog"]'),
        };
      }
    } catch (error) {
      if (!isCurrent()) return;
      const { code, message } = toIpcError(error);
      if (code === "CANCELLED") return;
      if (code === "IMPORT_SOURCE_CHANGED") setSourceChanged(true);
      setScanError({ scope: scanScope, message });
    } finally {
      if (activeScan.current === job) {
        activeScan.current = null;
        setScanJob(null);
      }
    }
  };

  const quitVeto = useRef<(() => void) | undefined>(undefined);
  const closeWizard = () => {
    cancelScan();
    quitVeto.current = undefined;
    onClose();
  };
  const close = () => {
    if (!importing) closeWizard();
  };
  const editValues: Record<ImportEditKey, unknown> = {
    newName,
    table: tableName,
    creating,
    allText,
    strategy,
    mode: effectiveMode,
    header: format.header,
    emptyAsNull,
    blankLines: format.includeBlankLines === true,
    delimiter: [customDelimiter, customDelimiter ? customDelimiterText : effectiveDelimiter],
    quote: [customQuote, customQuote ? customQuoteText : format.quote],
    encoding: format.encoding ?? data?.encoding ?? "utf8",
    skipped: [...skipped].sort((a, b) => a - b),
    definitions: createDefs.map(({ name, ty }) => [name, ty]),
    mapping: [mapping, [...pendingTargetChoices]],
  };
  const edited = Object.entries(initialEdits).some(
    ([key, initial]) => JSON.stringify(editValues[key as ImportEditKey]) !== initial,
  );
  // Escape, a click outside and ✕ ask first when settings differ; the Cancel button is an
  // explicit choice and still closes at once.
  const guard = useDirtyDialogGuard({
    dirty: edited && !importing && outcome === null,
    onClose: close,
    onKeepEditing: () => {
      const veto = quitVeto.current;
      quitVeto.current = undefined;
      veto?.();
    },
    what: "the import settings",
  });
  const windowCloseRef = useRef({
    importing,
    refreshingDestination,
    requestClose: guard.requestClose,
  });
  windowCloseRef.current = { importing, refreshingDestination, requestClose: guard.requestClose };

  useEffect(() => {
    if (!windowed) return;
    let gone = false;
    let unlisten: (() => void) | undefined;
    const requestClose: NativeFeatureClose = (onVeto) => {
      if (gone) return;
      const { importing, refreshingDestination, requestClose } = windowCloseRef.current;
      if (importing || (starting.current && !refreshingDestination)) {
        toast.warning("The import is still running", {
          description: "Cancel the import or wait for it to finish before closing this window.",
        });
        onVeto?.();
        return;
      }
      if (onVeto) quitVeto.current = onVeto;
      requestClose();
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

  const start = async (approval?: ImportReview) => {
    if (
      !canImport ||
      !data ||
      !importTable ||
      !destination ||
      starting.current ||
      activeScan.current ||
      !isActive()
    )
      return;
    // A different WebView may have recorded an outcome under either spelling before its event arrives.
    const records = readPartialHistory();
    const unreviewed = latestPartialImport(records, approval?.knownAttempts);
    const partial = unreviewed ?? latestPartialImport(records);
    const approved =
      approval?.destination === destination && approval.preview === data && !unreviewed;
    const knownAttempts = records.map(({ attemptId }) => attemptId);
    if ((partial || sampledKeys) && !approved) {
      setReview({
        destination,
        partial,
        knownAttempts,
        preview: data,
        updated: approval !== undefined,
      });
      if (approval) reviewCancelButton.current?.focus();
      return;
    }
    starting.current = true;
    setReview(null);
    try {
      await runImport(data, importTable, destination, knownAttempts);
    } finally {
      starting.current = false;
    }
  };

  const retryPreview = (opener: HTMLButtonElement) => {
    if (
      running ||
      preview.isFetching ||
      !isActive() ||
      (!sourceChanged && !preview.isError && !canRefreshPreview)
    )
      return;
    const refresh = sourceChanged || canRefreshPreview;
    const nextPreviewId = refresh ? crypto.randomUUID() : previewId;
    previewRetryFocus.current = {
      scope: JSON.stringify([nextPreviewId, path, filePreviewOptions]),
      errorUpdates: refresh ? 0 : preview.errorUpdateCount,
      opener,
      dialog: opener.closest('[role="dialog"]'),
    };
    if (refresh) {
      setPreviewId(nextPreviewId);
      setSourceChanged(false);
      setStartError(null);
      setFailure(null);
      return;
    }
    void preview.refetch({ cancelRefetch: false });
  };

  const retryTableList = async (opener: HTMLButtonElement) => {
    if (
      running ||
      tableListRetrying ||
      tables.isFetching ||
      destinationNotice !== null ||
      !isActive()
    )
      return;
    if (opener.ownerDocument.activeElement === opener) {
      tableListRetryFocus.current = {
        scope: tableListScope,
        dialog: opener.closest('[role="dialog"]'),
      };
    }
    setRetryingTableListScope(tableListScope);
    try {
      await tables.refetch({ cancelRefetch: false });
    } finally {
      setRetryingTableListScope((current) => (current === tableListScope ? null : current));
    }
  };

  const runImport = async (
    data: WizardPreview,
    table: TableRef,
    destination: string,
    knownAttempts: readonly string[],
  ) => {
    const focusedDialog = importButton.current?.closest('[role="dialog"]') ?? null;
    setStartError(null);
    const database = importDatabase(connectionId);
    if (database === undefined || database !== displayedDatabase) {
      setStartError(
        "The import target is unavailable. Wait for the connection to be ready, then try again.",
      );
      return;
    }
    const resolved: CsvFormat = {
      ...previewFormat,
      delimiter: previewFormat.delimiter ?? data.delimiter,
      encoding: previewFormat.encoding ?? data.encoding,
    };
    const columns = createDefs
      .map((d) => ({ ...d, name: d.name.trim(), ty: allText ? ("text" as const) : d.ty }))
      .filter((_, i) => !skipped.has(i));
    setGuarding(true);
    let allowed: boolean;
    try {
      allowed = await guardExecution(connectionId, {
        kind: "operation",
        label: `Import ${kindLabel} into ${table.name}`,
        write: true,
      });
    } catch (e) {
      if (isCurrentConnection()) setStartError(toIpcError(e).message);
      return;
    } finally {
      if (isActive()) setGuarding(false);
    }
    if (!allowed || !isCurrentConnection()) return;
    if (importDatabase(connectionId) !== database) {
      setStartError(
        "The import target changed while waiting for approval. Review the current database and try again.",
      );
      return;
    }
    const records = readPartialHistory();
    const partial = latestPartialImport(records, knownAttempts);
    if (partial) {
      setReview({
        destination,
        partial,
        knownAttempts: records.map(({ attemptId }) => attemptId),
        preview: data,
        updated: true,
      });
      return;
    }
    if (!json)
      saveCsvPrefs({ header: resolved.header, quote: resolved.quote, emptyAsNull, strategy });
    const importId = crypto.randomUUID();
    activeImportId.current = importId;
    setFailure(null);
    setRun({ importId, progress: null, cancelling: false });
    const importTarget = creating
      ? { kind: "create" as const, table, columns }
      : { kind: "existing" as const, table };
    // Keep the conflict and update columns the user saw before Safe Mode opened.
    const expectedTarget = { database, ...(upsertPrimaryKey && { upsertPrimaryKey }) };
    const source = data.sourceRevision === undefined ? {} : { sourceRevision: data.sourceRevision };
    const onProgress = (progress: CsvImportProgress) => {
      if (isCurrentConnection()) setRun((r) => (r?.importId === importId ? { ...r, progress } : r));
    };
    try {
      const report = json
        ? await ipc.imports.json(
            connectionId,
            {
              importId,
              path,
              ...source,
              encoding: resolved.encoding,
              keys: data.keys ?? [],
              target: importTarget,
              mapping: effective,
              mode: effectiveMode,
            },
            onProgress,
            expectedTarget,
          )
        : await ipc.imports.csv(
            connectionId,
            {
              importId,
              path,
              ...source,
              format: resolved,
              ...(resolved.header && data.sourceHeader !== undefined
                ? { expectedHeader: data.sourceHeader }
                : {}),
              target: importTarget,
              mapping: effective,
              emptyAsNull,
              mode: effectiveMode,
            },
            onProgress,
            expectedTarget,
          );
      // The owner refresh can outlast the backend job. It has nothing left to cancel.
      activeImportId.current = null;
      const catalogTable = report.canonicalTarget ?? table;
      const catalogDestination = destinationFor(sourcePath, catalogTable) ?? destination;
      // Record an interrupted import before refreshing the workspace or closing this WebView.
      if ((report.failure || report.cancelled) && report.rowsImported > 0) {
        const partial = rememberPartialImport(
          destination,
          report.rowsImported,
          importId,
          catalogDestination,
        );
        if (isActive())
          setPartialImports((previous) => ({
            ...previous,
            [destination]: partial,
            [catalogDestination]: partial,
          }));
      }
      if (report.rowsImported > 0 || report.createdTable) {
        invalidateSchema(qc, connectionId, catalogTable);
        if (windowed) {
          await broadcastEvent("import:committed", {
            connectionId,
            database,
            table: catalogTable,
          }).catch((error: unknown) =>
            console.warn("[import] could not refresh the workspace", error),
          );
        }
      }
      if (!isCurrentConnection()) return;
      const rows = t(report.rowsImported === 1 ? "{count} row" : "{count} rows", {
        count: formatCount(report.rowsImported),
      });
      const retainedEmptyTable =
        report.cancelled && report.createdTable && report.rowsImported === 0;
      if (!report.cancelled)
        void notifyInBackground(
          report.failure
            ? { title: `Could not import the ${kindLabel} file`, body: report.failure.message }
            : { title: `Imported ${rows}`, body: `${data.fileName} → ${table.name}` },
        );
      if (report.failure || (report.cancelled && report.rowsImported > 0)) {
        importFailureFocus.current = focusedDialog;
        const retainedTable =
          importTarget.kind === "create" &&
          report.createdTable &&
          importDatabase(connectionId) === database;
        if (retainedTable) {
          // A committed chunk can leave the new table behind. Retry with that exact table and
          // mapping, using fresh metadata before allowing another import.
          setCreating(false);
          setSchema(catalogTable.schema);
          setTableName(catalogTable.name);
          setOverrides(Object.fromEntries(effective.entries()));
          setMode(effectiveMode);
        }
        setFailure({
          destination: retainedTable ? catalogDestination : destination,
          text: report.failure ? failureText(report.failure) : "Import canceled",
          imported: report.rowsImported,
          cancelled: !report.failure && report.cancelled,
          retainedTable,
          notes: report.notes,
        });
      } else if (retainedEmptyTable || report.rowsSkipped > 0 || report.notes.length > 0) {
        const warnings = importWarnings(report);
        if (retainedEmptyTable)
          warnings.unshift(
            "The destination table was created and still exists. Select it as an existing table to retry.",
          );
        setOutcome({
          cancelled: report.cancelled,
          imported: report.rowsImported,
          skipped: report.rowsSkipped,
          retainedEmptyTable,
          target: `${data.fileName} → ${table.name} · ${importTargetText(connection?.info, table.schema, null, locale)}`,
          warnings,
        });
      } else if (report.cancelled) {
        toast.message(t("Import canceled"), {
          description:
            report.rowsImported > 0
              ? t("{rows} were already imported into {table}.", { rows, table: table.name })
              : t("Nothing was imported."),
        });
        closeWizard();
      } else {
        toast.success(t("Imported {rows}", { rows }), {
          description: `${data.fileName} → ${table.name}${report.createdTable ? " (new table)" : ""} · ${importTargetText(connection?.info, table.schema, null, locale)}`,
        });
        closeWizard();
      }
    } catch (e) {
      if (!isCurrentConnection()) return;
      const { code, message } = toIpcError(e);
      if (code === "CANCELLED") {
        toast.message(t("Import canceled"), { description: t("Nothing was imported.") });
        closeWizard();
        return;
      }
      importFailureFocus.current = focusedDialog;
      if (code === "CSV_HEADER_CHANGED" || code === "IMPORT_SOURCE_CHANGED") {
        setSourceChanged(true);
      }
      void notifyInBackground({ title: `Could not import the ${kindLabel} file`, body: message });
      setStartError(message);
      const upsertKeyChanged = code === "IMPORT_UPSERT_KEY_CHANGED";
      if ((code === "INVALID_INPUT" || upsertKeyChanged) && importTarget.kind === "existing") {
        const isCurrentDestination = () =>
          isCurrentConnection() &&
          importDatabase(connectionId) === database &&
          qc.getQueryCache().find({ queryKey: metaKey, exact: true, type: "active" }) !== undefined;
        if (isCurrentDestination()) {
          // Hold the reviewed targets through the refresh and any later manual retry. If
          // one vanished, matching by position must not select its replacement for the user.
          setOverrides((previous) => ({ ...Object.fromEntries(effective.entries()), ...previous }));
          activeImportId.current = null;
          setRun((current) =>
            current?.importId === importId ? { ...current, refreshingDestination: true } : current,
          );
          const latest = await refreshTable(importTarget.table);
          if (latest && isCurrentDestination()) {
            const latestColumns = latest.columns
              .filter((column) => !column.isGenerated)
              .map((column) => column.name);
            const missingTarget = effective.some(
              (column) => column !== null && !latestColumns.includes(column),
            );
            if (missingTarget) setStartError(null);
          }
        }
      }
    } finally {
      if (activeImportId.current === importId) activeImportId.current = null;
      if (isActive()) {
        if (currentConnectionId.current !== connectionId)
          setStartError(
            "The session changed during the import. Check the destination for rows already imported before trying again.",
          );
        setRun((r) => (r?.importId === importId ? null : r));
      }
    }
  };

  const cancel = async () => {
    if (!run || run.cancelling || activeImportId.current !== run.importId) return;
    const { importId } = run;
    setRun((r) => (r?.importId === importId ? { ...r, cancelling: true } : r));
    try {
      await ipc.imports.cancel(importId, true);
    } catch (e) {
      if (activeImportId.current !== importId) return;
      setRun((r) => (r?.importId === importId ? { ...r, cancelling: false } : r));
      if (isCurrentConnection())
        toast.error("Could not cancel the import", { description: toIpcError(e).message });
    }
  };

  const progress = importRun?.progress;
  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, (progress.bytes / progress.totalBytes) * 100)
      : null;
  const scanPercent =
    scan?.progress && scan.progress.totalBytes > 0
      ? Math.min(100, Math.round((100 * scan.progress.bytes) / scan.progress.totalBytes))
      : null;
  const width = Math.max(csvNames.length, ...(data?.rows ?? []).map((r) => r.length));
  const countLabel = (count: number, unit: "column" | "key") =>
    t(
      unit === "column"
        ? count === 1
          ? "{count} column"
          : "{count} columns"
        : count === 1
          ? "{count} key"
          : "{count} keys",
      { count: formatCount(count) },
    );
  const mappingStatus = t("{kind} {source}, table {table}, matched {matched}", {
    kind: kindLabel,
    source: countLabel(csvNames.length, json ? "key" : "column"),
    table: countLabel(creating ? createDefs.length : tableColumns.length, "column"),
    matched: countLabel(matchCount, "column"),
  });

  return (
    <Dialog open onOpenChange={guard.onOpenChange}>
      <DialogContent
        className={cn(
          "flex max-h-[min(760px,calc(100dvh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(980px,calc(100%-2rem))]",
          windowed && "h-dvh max-h-dvh w-dvw max-w-none rounded-none border-0 sm:max-w-none",
        )}
        showCloseButton={!windowed && !importing}
        onCloseAutoFocus={(event) => {
          if (!restorePickerFocus) return;
          event.preventDefault();
          restorePickerFocus();
        }}
        onInteractOutside={(e) => (importing || scan !== null) && e.preventDefault()}
        onEscapeKeyDown={(e) => {
          if (scan) {
            e.preventDefault();
            cancelScan();
          } else if (importing) e.preventDefault();
          else guard.contentProps.onEscapeKeyDown(e);
        }}
        onKeyDown={(e) => {
          if (e.defaultPrevented || e.nativeEvent.isComposing) return;
          if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            if (!e.repeat) void start();
          }
        }}
      >
        <DialogHeader className="border-border shrink-0 gap-1 border-b px-4 py-3 pr-12">
          <DialogTitle className="flex items-center gap-2 text-sm">
            <FileUp aria-hidden className="text-brand-foreground size-4 shrink-0" />
            {t("Import {kind}", { kind: kindLabel })}
          </DialogTitle>
          <DialogDescription className="flex min-w-0 items-center gap-1.5 text-xs">
            <span className="text-foreground truncate font-mono" title={path}>
              {data?.fileName ?? fileNameOf(path)}
            </span>
            {data && <span className="shrink-0">· {formatBytes(data.size)}</span>}
            {json && layoutLabel(data?.layout ?? null) && (
              <span className="shrink-0">· {t(layoutLabel(data?.layout ?? null) ?? "")}</span>
            )}
            {data && (
              <span className="shrink-0">
                ·{" "}
                {t(data.more ? "first {count} rows shown" : "{count} rows shown", {
                  count: formatCount(data.rows.length),
                })}
              </span>
            )}
          </DialogDescription>
          <ImportTarget
            info={connection?.info}
            schema={schema}
            table={creating ? newName.trim() || null : tableName}
          />
        </DialogHeader>
        {connectionStatus !== "connected" && (
          <DialogConnectionNotice
            key={connectionId}
            status={connectionStatus}
            message={CONNECTION_NOTICES[connectionStatus]}
            checkConnection={checkConnection}
            actionLabel={windowed && connection?.info.tunnel ? "Check connection" : "Reconnect"}
          />
        )}

        <fieldset
          disabled={running}
          aria-label={t("Import options")}
          className="border-border grid min-h-0 grid-cols-1 gap-3 overflow-y-auto border-b px-4 py-3 md:grid-cols-2"
        >
          <section aria-label={t("Destination")} className="flex min-w-0 flex-col gap-1.5">
            <h3 className="text-muted-foreground text-xs font-medium">{t("Destination")}</h3>
            <Field label="Table">
              {creating ? (
                <Input
                  ref={nameInput}
                  aria-label={t("New table name")}
                  value={newName}
                  onChange={edit("newName", (e) => setNewName(e.target.value))}
                  spellCheck={false}
                  autoComplete="off"
                  className="h-7 min-w-0 flex-1 rounded-md font-mono text-xs md:text-xs"
                />
              ) : (
                <Select
                  value={tableName ?? ""}
                  onValueChange={edit("table", (v) => {
                    setTableName(v);
                    setOverrides({});
                  })}
                >
                  <SelectTrigger
                    ref={tableTrigger}
                    size="sm"
                    aria-label={t("Table")}
                    className="bg-surface min-w-0 flex-1 font-mono text-xs"
                  >
                    <SelectValue placeholder={t("Choose a table")}>{tableName}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {tableList.map((t) => (
                      <SelectItem key={t.name} value={t.name} className="font-mono text-xs">
                        {t.name}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              )}
              <Toggle
                checked={creating}
                onChange={edit("creating", (on: boolean) => {
                  tableListRetryFocus.current = null;
                  focusName.current = on;
                  setCreating(on);
                  if (!on) setAllText(false);
                })}
              >
                Create new table
              </Toggle>
            </Field>
            {!creating && (tables.isError || tableListRetrying) && (
              <div className="flex items-start justify-between gap-2">
                {tables.error && <FormError>{toIpcError(tables.error).message}</FormError>}
                <Button
                  ref={retryTableListButton}
                  type="button"
                  variant="outline"
                  size="xs"
                  aria-disabled={
                    tableListRetrying ||
                    tables.isFetching ||
                    destinationNotice !== null ||
                    undefined
                  }
                  className="aria-disabled:opacity-50"
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && event.repeat) event.preventDefault();
                  }}
                  onClick={(event) => void retryTableList(event.currentTarget)}
                >
                  {t("Retry Table List")}
                </Button>
              </div>
            )}
            {!creating && meta.isError && (
              <div className="flex items-start justify-between gap-2">
                <FormError>{toIpcError(meta.error).message}</FormError>
                <Button
                  ref={retryTableButton}
                  type="button"
                  variant="outline"
                  size="xs"
                  disabled={destinationNotice !== null || meta.isFetching}
                  onClick={(event) => {
                    if (!importTable || running || meta.isFetching || !isActive()) return;
                    const opener = event.currentTarget;
                    if (opener.ownerDocument.activeElement === opener) {
                      tableRetryFocus.current = {
                        scope: metadataScope,
                        errorUpdates: meta.errorUpdateCount,
                        dialog: opener.closest('[role="dialog"]'),
                      };
                    }
                    void refreshTable(importTable);
                  }}
                >
                  {t("Retry Table Details")}
                </Button>
              </div>
            )}
            {creating && (
              <Field label="Types">
                <Toggle checked={allText} onChange={edit("allText", setAllText)}>
                  All columns as text
                </Toggle>
              </Field>
            )}
            <Field label="Matching">
              <Choice
                label="Matching strategy"
                value={strategy}
                options={MATCH_STRATEGIES}
                onChange={edit("strategy", (v: MatchStrategy) => {
                  setStrategy(v);
                  setOverrides({});
                })}
                disabled={creating}
                className="min-w-0 flex-1"
              />
            </Field>
            <Field label="Insert option">
              <Choice
                label="Insert option"
                value={effectiveMode}
                options={INSERT_MODES.filter((m) => modes.includes(m.value))}
                onChange={edit("mode", setMode)}
                disabled={modes.length === 1}
                className="w-52"
              />
            </Field>
            {upsertPrimaryKey !== undefined && (
              <p className="text-muted-foreground text-xs">
                {t("Primary key: {key}", { key: upsertPrimaryKey.join(", ") || t("None") })}
              </p>
            )}
          </section>
          <section aria-label={t("File format")} className="flex min-w-0 flex-col gap-1.5">
            <h3 className="text-muted-foreground text-xs font-medium">{t("File format")}</h3>
            {json ? (
              <p
                className={cn(
                  "flex items-start gap-1.5 text-xs leading-4",
                  sampledKeys ? "text-foreground" : "text-muted-foreground",
                )}
              >
                {sampledKeys && (
                  <TriangleAlert aria-hidden className="text-warning size-4 shrink-0" />
                )}
                <span>
                  {sampledKeys
                    ? t(
                        "Keys are detected in the first {count} objects. Keys that first appear later will be skipped.",
                        { count: formatCount(JSON_KEY_SAMPLE_LIMIT) },
                      )
                    : t("Mapped keys become columns. Null and missing values become SQL NULL.")}
                </span>
              </p>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-x-4">
                  <Toggle
                    checked={format.header}
                    onChange={edit("header", (header: boolean) =>
                      setFormat((f) => ({ ...f, header })),
                    )}
                  >
                    First line is header
                  </Toggle>
                  <Toggle checked={emptyAsNull} onChange={edit("emptyAsNull", setEmptyAsNull)}>
                    Empty unquoted field as NULL
                  </Toggle>
                  <Toggle
                    checked={format.includeBlankLines === true}
                    onChange={edit("blankLines", (includeBlankLines: boolean) =>
                      setFormat((f) => ({
                        ...f,
                        includeBlankLines: includeBlankLines || undefined,
                      })),
                    )}
                  >
                    Include blank lines as rows
                  </Toggle>
                </div>
                {format.includeBlankLines && (
                  <p className="text-muted-foreground text-xs">
                    {t("In a one-column CSV, blank lines count as empty fields.")}
                  </p>
                )}
              </>
            )}
            {!json && (
              <>
                <Field label="Delimiter">
                  <Choice
                    label="Delimiter"
                    value={customDelimiter ? CUSTOM_CSV_CHARACTER : effectiveDelimiter}
                    options={[...DELIMITERS, { value: CUSTOM_CSV_CHARACTER, label: "Custom…" }]}
                    onChange={edit("delimiter", (delimiter: string) => {
                      if (delimiter === CUSTOM_CSV_CHARACTER) {
                        setCustomDelimiter(true);
                        setCustomDelimiterText("");
                      } else {
                        setCustomDelimiter(false);
                        setFormat((f) => ({ ...f, delimiter }));
                      }
                    })}
                    className="w-36"
                  />
                  {customDelimiter && (
                    <Input
                      aria-label={t("Custom delimiter")}
                      aria-invalid={customDelimiterIssue !== null}
                      value={customDelimiterText}
                      maxLength={1}
                      placeholder={t("Character")}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={edit("delimiter", (e) => setCustomDelimiterText(e.target.value))}
                      className="h-7 w-16 rounded-md text-center font-mono text-xs md:text-xs"
                    />
                  )}
                </Field>
                <Field label="Quote">
                  <Choice
                    label="Quote"
                    value={customQuote ? CUSTOM_CSV_CHARACTER : format.quote}
                    options={[...QUOTES, { value: CUSTOM_CSV_CHARACTER, label: "Custom…" }]}
                    onChange={edit("quote", (quote: string) => {
                      if (quote === CUSTOM_CSV_CHARACTER) {
                        setCustomQuote(true);
                        setCustomQuoteText("");
                      } else {
                        setCustomQuote(false);
                        setFormat((f) => ({ ...f, quote }));
                      }
                    })}
                    className="w-40"
                  />
                  {customQuote && (
                    <Input
                      aria-label={t("Custom quote")}
                      aria-invalid={quoteIssue !== null}
                      value={customQuoteText}
                      maxLength={1}
                      placeholder={t("Character")}
                      spellCheck={false}
                      autoComplete="off"
                      onChange={edit("quote", (e) => setCustomQuoteText(e.target.value))}
                      className="h-7 w-16 rounded-md text-center font-mono text-xs md:text-xs"
                    />
                  )}
                </Field>
                {csvIssue && (
                  <p role="status" className="text-warning pl-[6.25rem] text-xs leading-4">
                    {t(csvIssue)}
                  </p>
                )}
              </>
            )}
            <Field label="Encoding">
              <Choice<TextEncoding>
                label="Encoding"
                value={format.encoding ?? data?.encoding ?? "utf8"}
                options={ENCODINGS}
                onChange={edit("encoding", (encoding: TextEncoding) =>
                  setFormat((f) => ({ ...f, encoding })),
                )}
                className="w-48"
              />
            </Field>
            {addedKeys !== null && (
              <p
                ref={scanSummary}
                role="status"
                tabIndex={-1}
                className="text-muted-foreground rounded-sm text-xs leading-4"
              >
                {t("All JSON keys detected. Review the column mapping before importing.")}
                {addedKeys.size > 0 &&
                  ` ${formatCount(addedKeys.size)} new ${addedKeys.size === 1 ? "key" : "keys"} found.`}
              </p>
            )}
          </section>
        </fieldset>

        <div
          ref={previewPanel}
          className="min-h-[min(10rem,25dvh)] flex-1 overflow-auto"
          data-testid="csv-preview"
          role="region"
          aria-label={t("File preview")}
          tabIndex={-1}
          aria-busy={readingPreview}
        >
          {preview.isError ? (
            <FormError className="p-4">{preview.error.message}</FormError>
          ) : !data ? (
            <QuietStatus delay={400}>{t("Reading the file")}</QuietStatus>
          ) : (
            <table className="w-max min-w-full border-separate border-spacing-0 text-xs">
              <thead className="bg-surface sticky top-0 z-10">
                <tr>
                  <th className="border-gridline bg-surface-2 sticky left-0 w-10 border-r border-b" />
                  {Array.from({ length: width }, (_, i) => {
                    const key = data.keys?.[i];
                    const example = key === undefined ? undefined : jsonExamples.get(key);
                    const exampleText =
                      example?.value === "" ? "(empty string)" : (example?.value ?? "NULL");
                    return (
                      <th
                        key={i}
                        className="border-gridline min-w-36 border-r border-b px-1.5 py-1 text-left align-top font-normal"
                      >
                        {creating ? (
                          <div className="flex flex-col gap-1">
                            <div className="flex items-center gap-1">
                              <Checkbox
                                aria-label={t("Import column {column}", { column: String(i + 1) })}
                                checked={!skipped.has(i)}
                                disabled={mappingDisabled || createDefs[i] === undefined}
                                onCheckedChange={edit("skipped", (v: boolean | "indeterminate") =>
                                  setSkipped((s) => {
                                    const next = new Set(s);
                                    if (v === true) next.delete(i);
                                    else next.add(i);
                                    return next;
                                  }),
                                )}
                              />
                              <Input
                                aria-label={t("Name of column {column}", { column: String(i + 1) })}
                                aria-invalid={
                                  unnamedColumns.has(i) ||
                                  duplicateNames.has(createNameKeys[i] ?? "") ||
                                  undefined
                                }
                                value={createDefs[i]?.name ?? ""}
                                disabled={
                                  mappingDisabled || skipped.has(i) || createDefs[i] === undefined
                                }
                                onChange={edit("definitions", (e) => {
                                  const name = e.target.value;
                                  setDefinitionEdits((previous) => ({
                                    ...previous,
                                    [i]: { ...previous[i], name },
                                  }));
                                })}
                                spellCheck={false}
                                className="h-6 min-w-0 flex-1 rounded-md font-mono text-xs md:text-xs"
                              />
                            </div>
                            <Choice<ImportType>
                              label={t("Type of column {column}", { column: String(i + 1) })}
                              value={allText ? "text" : (createDefs[i]?.ty ?? "text")}
                              options={COLUMN_TYPES}
                              disabled={
                                mappingDisabled ||
                                allText ||
                                skipped.has(i) ||
                                createDefs[i] === undefined
                              }
                              onChange={edit("definitions", (ty: ImportType) =>
                                setDefinitionEdits((previous) => ({
                                  ...previous,
                                  [i]: { ...previous[i], ty },
                                })),
                              )}
                              className="h-6 w-full font-mono"
                            />
                          </div>
                        ) : (
                          <Select
                            value={
                              missingTargets[i] || pendingTargetChoices.has(i)
                                ? ""
                                : (mapping[i] ?? SKIP)
                            }
                            disabled={mappingDisabled || i >= csvNames.length}
                            onValueChange={edit("mapping", (v: string) => {
                              if (reviewMappings) setStartError(null);
                              setOverrides((o) => assignColumnTarget(o, i, v === SKIP ? null : v));
                            })}
                          >
                            <SelectTrigger
                              size="sm"
                              aria-label={t("Target of column {column}", { column: String(i + 1) })}
                              aria-invalid={
                                (reviewMappings && missingTargets[i]) ||
                                (reviewAmbiguity && pendingTargetChoices.has(i))
                              }
                              className={cn(
                                "bg-surface h-6 w-full font-mono text-xs",
                                mapping[i] == null && "text-null italic",
                              )}
                            >
                              <SelectValue
                                placeholder={t(
                                  missingTargets[i] ? "Choose a new target" : "Choose a target",
                                )}
                              />
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value={SKIP} className="text-xs italic">
                                {t("Do not import")}
                              </SelectItem>
                              <SelectSeparator />
                              {tableColumns.map((c) => (
                                <SelectItem key={c} value={c} className="font-mono text-xs">
                                  {c}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                        {header && (
                          <div
                            className="text-muted-foreground mt-1 truncate px-0.5 font-mono"
                            title={csvNames[i]}
                          >
                            {csvNames[i] ?? ""}
                          </div>
                        )}
                        {example && (
                          <p
                            className="text-muted-foreground mt-0.5 max-w-44 truncate px-0.5"
                            title={`Object ${formatCount(example.row)}, line ${formatCount(example.line)}: ${exampleText}`}
                          >
                            Object {formatCount(example.row)}:{" "}
                            <span className="font-mono">{exampleText}</span>
                          </p>
                        )}
                      </th>
                    );
                  })}
                </tr>
              </thead>
              <tbody>
                {data.rows.map((row, r) => (
                  <tr key={r} className="hover:bg-row-hover">
                    <td className="border-gridline bg-surface-2 text-muted-foreground sticky left-0 border-r border-b px-1.5 text-right tabular-nums">
                      {r + 1}
                    </td>
                    {Array.from({ length: width }, (_, i) => {
                      const v = row[i];
                      const skippedCol = effective[i] == null;
                      return (
                        <td
                          key={i}
                          className={cn(
                            "border-gridline max-w-56 truncate border-r border-b px-1.5 py-0.5 font-mono",
                            skippedCol && "text-muted-foreground",
                          )}
                          title={v ?? undefined}
                        >
                          {v === null && (json || emptyAsNull) ? (
                            <span className="text-null italic">NULL</span>
                          ) : (
                            (v ?? "")
                          )}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>

        <DialogFooter className="m-0 shrink-0 flex-row items-center">
          <div className="min-w-0 flex-1">
            {scan ? (
              <div role="status" aria-live="polite" className="flex flex-col gap-1 text-xs">
                <span>{t("Scanning JSON keys…")}</span>
                {scan.progress && (
                  <span className="text-muted-foreground tabular-nums">
                    {t("{count} objects scanned", { count: formatCount(scan.progress.rowsRead) })}
                    {scanPercent === null ? "" : ` · ${scanPercent}%`}
                  </span>
                )}
              </div>
            ) : refreshingDestination ? (
              <QuietStatus delay={400}>{t("Refreshing table details")}</QuietStatus>
            ) : importRun ? (
              <div role="status" aria-live="polite" className="flex min-w-0 flex-col gap-1">
                <div className="flex items-center gap-2 text-xs">
                  <span className="tabular-nums">
                    {t(progress?.phase === "writing" ? "Writing" : "Reading")} ·{" "}
                    {t("{count} rows read", { count: formatCount(progress?.rowsRead ?? 0) })}
                    {progress && progress.rowsImported > 0
                      ? ` · ${t("{count} imported", { count: formatCount(progress.rowsImported) })}`
                      : ""}
                    {importRun.cancelling ? ` · ${t("canceling…")}` : ""}
                  </span>
                </div>
                <div className="bg-surface-2 h-1 w-56 overflow-hidden rounded-full">
                  {/* Before the first progress event the size read is not known yet: a pulsing
                      partial fill says the import is under way rather than an empty, stuck bar. */}
                  <div
                    className={cn(
                      "bg-brand h-full rounded-full",
                      pct === null && "w-1/3 animate-pulse",
                    )}
                    style={pct === null ? undefined : { width: `${pct}%` }}
                  />
                </div>
              </div>
            ) : reviewMappings && !sourceChanged ? (
              <FormError>
                {t("Destination columns changed. Choose new targets or Do not import.")}
              </FormError>
            ) : reviewAmbiguity ? (
              <FormError>
                {t(
                  json
                    ? "Some keys match multiple destination columns. Choose a target or Do not import."
                    : "Some headers match multiple destination columns. Choose a target or Do not import.",
                )}
              </FormError>
            ) : formError ? (
              <FormError clamp title={formError}>
                {formError}
              </FormError>
            ) : failure?.cancelled && failureMessage ? (
              <span role="status" className="text-warning block text-xs">
                {failureMessage}
              </span>
            ) : partialRows > 0 ? (
              <span role="status" className="text-muted-foreground block truncate text-xs">
                {t("An earlier attempt committed {rows} to this table.", {
                  rows: t(partialRows === 1 ? "{count} row" : "{count} rows", {
                    count: formatCount(partialRows),
                  }),
                })}
              </span>
            ) : (
              <span
                className="text-muted-foreground block truncate text-xs"
                data-testid="csv-status"
              >
                {mappingStatus}
              </span>
            )}
          </div>
          {importRun ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={() => void cancel()}
              disabled={importRun.cancelling || activeImportId.current !== importRun.importId}
            >
              {t("Cancel Import")}
            </Button>
          ) : (
            <>
              <Button type="button" variant="outline" size="sm" onClick={close}>
                {t("Cancel")}
              </Button>
              {(sampledKeys || scan) && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={!scan && !canScan}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && event.repeat) event.preventDefault();
                  }}
                  onClick={scan ? cancelScan : (event) => void scanJson(event.currentTarget)}
                >
                  {t(scan ? "Cancel Scan" : "Scan All Keys")}
                </Button>
              )}
              {(preview.isError || sourceChanged || canRefreshPreview) && (
                <Button
                  ref={retryPreviewButton}
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={running || preview.isFetching}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && event.repeat) event.preventDefault();
                  }}
                  onClick={(event) => retryPreview(event.currentTarget)}
                >
                  {t(preview.isError || sourceChanged ? "Retry Preview" : "Refresh Preview")}
                </Button>
              )}
              <Button
                ref={importButton}
                type="button"
                size="sm"
                disabled={!canImport}
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.repeat || event.nativeEvent.isComposing))
                    event.preventDefault();
                }}
                onClick={() => void start()}
              >
                {t(partialRows > 0 ? "Restart Import…" : sampledKeys ? "Import…" : "Import")}
                <KbdHint combo="Mod+Enter" />
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
      {guard.confirm}
      <AlertDialog open={review !== null} onOpenChange={(open) => !open && setReview(null)}>
        <AlertDialogContent
          className="data-[size=default]:sm:max-w-md"
          onKeyDown={(event) => {
            if (event.key === "Enter" && (event.repeat || event.ctrlKey || event.metaKey))
              event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!starting.current) importButton.current?.focus();
          }}
        >
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">
              {t(reviewedRows > 0 ? "Restart import?" : "Import detected JSON keys?")}
            </AlertDialogTitle>
            <AlertDialogDescription className="text-xs">
              {reviewedRows > 0 && (
                <span className="block">
                  {t(
                    "{attempt} committed {rows} to this table. Restarting reads the file from the beginning and can duplicate rows already imported.",
                    {
                      attempt: t(review?.updated ? "A newer import attempt" : "An earlier attempt"),
                      rows:
                        reviewedRows === 1
                          ? t("one row")
                          : t("{count} rows", { count: formatCount(reviewedRows) }),
                    },
                  )}
                </span>
              )}
              {sampledKeys && (
                <span className={cn("block", reviewedRows > 0 && "mt-2")}>
                  {t(
                    "The import uses the mapped keys detected in the first {count} objects. Keys that first appear later will be skipped.",
                    {
                      count: formatCount(JSON_KEY_SAMPLE_LIMIT),
                    },
                  )}
                </span>
              )}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel ref={reviewCancelButton} size="sm">
              {t("Cancel")}
            </AlertDialogCancel>
            <Button
              size="sm"
              disabled={
                !canImport || review?.destination !== destination || review.preview !== data
              }
              onClick={() => review && void start(review)}
            >
              {t(reviewedRows > 0 ? "Restart Import" : "Import Detected Keys")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <Dialog open={outcome !== null} onOpenChange={(open) => !open && closeWizard()}>
        <DialogContent
          showCloseButton={false}
          className="max-h-[calc(100dvh-2rem)] sm:max-w-md"
          onInteractOutside={(event) => event.preventDefault()}
        >
          <DialogHeader>
            <DialogTitle className="text-sm">
              {t("{kind} Import Report", { kind: kindLabel })}
            </DialogTitle>
            <DialogDescription className="text-xs wrap-anywhere">
              {outcome?.target}
            </DialogDescription>
          </DialogHeader>
          <div className="min-h-0 space-y-2 overflow-auto text-xs">
            {outcome && (
              <p className="font-medium">
                {outcome.cancelled && `${t("Import canceled.")} `}
                {outcome.retainedEmptyTable
                  ? t("No rows were imported")
                  : t("Imported {rows}", {
                      rows: t(outcome.imported === 1 ? "{count} row" : "{count} rows", {
                        count: formatCount(outcome.imported),
                      }),
                    })}
                {outcome.skipped > 0 &&
                  `, ${t("skipped {rows}", {
                    rows: t(outcome.skipped === 1 ? "{count} row" : "{count} rows", {
                      count: formatCount(outcome.skipped),
                    }),
                  })}`}
                .
              </p>
            )}
            <ul className="list-disc space-y-1 pl-4 wrap-anywhere">
              {outcome?.warnings.map((warning, i) => (
                <li key={i} className="marker:text-warning">
                  {t(warning)}
                </li>
              ))}
            </ul>
          </div>
          <DialogFooter>
            <Button size="sm" onClick={closeWizard}>
              {t("Done")}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Dialog>
  );
}
