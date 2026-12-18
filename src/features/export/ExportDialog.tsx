import { FileDown } from "lucide-react";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type FormEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { KbdHint } from "@/components/KbdHint";
import { QuietStatus } from "@/components/QuietLoading";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Segmented } from "@/features/settings/controls";
import { useProfiles } from "@/features/connections/useConnections";
import { runSchemaOf } from "@/features/editor/runSchema";
import { connectionCaps, useCaps } from "@/lib/caps";
import { useUiText } from "@/lib/i18n/messages";
import { toIpcError } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { isReadOnlyStatement } from "@/lib/sql/statement";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { cn } from "@/lib/utils";
import type { RunResult } from "./allResults";
import { pickExportDestination, pickExportFolder, pickExportPath } from "./destination";
import { ExportRunError, FormatOptions, Row } from "./formParts";
import {
  BATCH_SIZE_RANGE,
  EXPORT_NAME_PATTERN_TOKENS,
  UNTITLED_TABLE,
  basename,
  buildExportRequest,
  buildExportResultsRequest,
  clampBatchSize,
  csvProblem,
  dirname,
  encodingForCharset,
  expandExportNamePattern,
  exportProblem,
  exportsQueries,
  fieldsProblem,
  fileExtension,
  fileFilter,
  formatBytes,
  formatCount,
  formatElapsed,
  formatsFor,
  hasCappedBytes,
  loadExportNamePattern,
  loadExportOptions,
  loadLastDir,
  parseFieldList,
  resultsLayout,
  resultsProblem,
  safeExportName,
  safeFileBase,
  saveExportNamePattern,
  saveExportOptions,
  saveLastDir,
  sqlWritesStructure,
  withFields,
  withOfferedFormat,
  type ExportInput,
  type ExportOptions,
  type ExportProblem,
  type FormatKind,
  type ResultsScope,
  type RowScope,
} from "./options";
import {
  cancelExport,
  closeExport,
  currentExportSelection,
  releaseExportTarget,
  runExport,
  runExportResults,
  setExportDraft,
  useExportStore,
  type ExportRun,
  type OpenExportArgs,
} from "./store";
import { TablesExportForm } from "./TablesExportForm";
import { editExportNamePattern } from "./patternWindow";
import { useConnectionCharset } from "./useConnectionCharset";
import { useExportButtonFocus } from "./useExportButtonFocus";
import { useExportPatternTokens } from "./useExportPatternTokens";
import { useExportSource, type ResolvedExportSource } from "./useExportSource";

type UiText = ReturnType<typeof useUiText>;

const problemHint = (problem: ExportProblem, t: UiText) =>
  problem.severity === "fix" ? (
    <span className="text-warning">{t(problem.message)}</span>
  ) : (
    t(problem.message)
  );

function rowsHint(
  src: ResolvedExportSource,
  scope: RowScope,
  problem: ExportProblem | null,
  t: UiText,
): ReactNode {
  if (problem?.field === "rows") return problemHint(problem, t);
  if (scope === "page") {
    if (!src.page) return null;
    // Not loaded yet (the next page is on its way): the export reads from the page's first row.
    if (src.page.rows === null)
      return t("Up to {count} rows from row {first}", {
        count: formatCount(src.page.limit),
        first: formatCount(src.page.first),
      });
    if (src.page.rows === 0) return t("The current page is empty.");
    return t("Rows {first}–{last}", {
      first: formatCount(src.page.first),
      last: formatCount(src.page.first + src.page.rows - 1),
    });
  }
  if (!src.count) return null;
  const n = `${src.count.exact ? "" : "~"}${formatCount(src.count.count)}`;
  const what = t(src.count.count === 1 && src.count.exact ? "{count} row" : "{count} rows", {
    count: n,
  });
  return src.filtered ? t("{rows} match the filter", { rows: what }) : what;
}

/**
 * The bar while the total is unknown (no row count): a segment sliding along the track, so the
 * export does not look stuck on an empty bar. With reduced motion it stays still, a partial fill.
 * Animated with the Web Animations API, which needs no keyframes in the global stylesheet.
 */
function SlidingSegment() {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el || typeof el.animate !== "function") return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const a = el.animate([{ transform: "translateX(-100%)" }, { transform: "translateX(400%)" }], {
      duration: 1400,
      easing: "ease-in-out",
      iterations: Number.POSITIVE_INFINITY,
    });
    return () => a.cancel();
  }, []);
  return <div ref={ref} data-indeterminate="" className="bg-brand h-full w-1/4 rounded-full" />;
}

export function Progress({ run }: { run: ExportRun }) {
  const t = useUiText();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 500);
    return () => clearInterval(t);
  }, []);
  const total = run.expectedRows;
  const pct = total && total > 0 ? Math.min(100, (run.rows / total) * 100) : null;
  return (
    <div role="status" aria-live="polite" className="flex min-w-0 flex-col gap-1">
      <div className="flex min-w-0 items-center gap-2 text-xs">
        <span className="tabular-nums">
          {t(run.rows === 1 ? "{count} row" : "{count} rows", { count: formatCount(run.rows) })}
        </span>
        <span className="text-muted-foreground truncate tabular-nums">
          {formatBytes(run.bytes)} · {formatElapsed(now - run.startedAt)}
          {run.cancelling ? ` · ${t("canceling…")}` : ""}
        </span>
      </div>
      <div className="bg-surface-2 h-1 w-44 overflow-hidden rounded-full">
        {pct === null ? (
          <SlidingSegment />
        ) : (
          <div className="bg-brand h-full rounded-full" style={{ width: `${pct}%` }} />
        )}
      </div>
    </div>
  );
}

/** A result shown in the SQL editor, as the dialog's source. */
type HeldRows = Extract<OpenExportArgs["source"], { kind: "rows" }>;

function canRerunIn(
  scope: HeldRows["rerunScope"],
  connection: OpenConnection | undefined,
): boolean {
  if (scope === undefined) return true;
  return (
    scope !== null &&
    sameConnectionTarget(scope.connection, connection) &&
    !connection.switchingDatabase &&
    connection.info.currentDatabase === scope.databaseTarget.database &&
    runSchemaOf(connection) === scope.schema
  );
}

/**
 * Hint under a shown result's "Rows" choice: what the choice writes, or why the rows shown are
 * not the whole result (or can't be written).
 */
function heldRowsHint(
  held: HeldRows,
  rerun: boolean,
  canRerun: boolean,
  capped: boolean,
  problem: ExportProblem | null,
  t: UiText,
): ReactNode {
  if (rerun)
    return capped
      ? t("Runs the statement again; the file gets every row it returns, binary values in full.")
      : t("Runs the statement again; the file gets every row it returns.");
  if (problem?.field === "rows")
    return (
      <span className="text-warning">
        {problem.message}{" "}
        {t(canRerun ? "Export all rows to read it in full." : "Export its table instead.")}
      </span>
    );
  if (held.stopped === "cancelled")
    return t(
      "The statement was canceled: only the rows that arrived before it stopped are written.",
    );
  if (held.stopped === "error")
    return t(
      "The statement failed partway: only the rows that arrived before the error are written.",
    );
  return t("The result stopped at the row limit; only the rows shown are written.");
}

/** Under the "All results" choice: where the results go, and which of them are not whole. */
function allResultsHint(
  format: FormatKind,
  ext: string,
  results: readonly RunResult[],
  t: UiText,
): ReactNode {
  const cut = results.filter((r) => r.truncated && r.stopped === null).length;
  const stopped = results.filter((r) => r.stopped !== null).length;
  const plural = (n: number) =>
    t(n === 1 ? "{count} result" : "{count} results", { count: String(n) });
  const where =
    format === "xlsx"
      ? t("One workbook with a sheet per result")
      : format === "html"
        ? t("One page with a heading per result")
        : format === "sqlInsert"
          ? t("One script; each result's INSERTs name its table, or untitled")
          : t("One .{ext} file per result in the folder you choose", { ext });
  return (
    <>
      <div>{where}</div>
      {cut > 0 && (
        <div>
          {t("{results} stopped at the row limit: only the rows shown are written.", {
            results: plural(cut),
          })}
        </div>
      )}
      {stopped > 0 && (
        <div>
          {t("{results} canceled or failed partway: only the rows that arrived are written.", {
            results: plural(stopped),
          })}
        </div>
      )}
    </>
  );
}

function ExportForm({ target }: { target: OpenExportArgs }) {
  const t = useUiText();
  const run = useExportStore((s) => s.run);
  const error = useExportStore((s) => s.error);
  const failedSave = useExportStore((s) => s.failedSave);
  const connection = useConnectionsStore((s) => s.byId[target.connectionId]);
  const driver = connection?.info.driver;
  const profiles = useProfiles();
  const profileTag =
    profiles.data?.find((profile) => profile.id === connection?.info.profileId)?.options.tag ?? "";
  const isSql = target.source.kind === "sql";
  const held = target.source.kind === "rows" ? target.source : null;
  const rerunScope = held?.rerunScope;
  const capped = useMemo(() => (held ? hasCappedBytes(held.rows) : false), [held]);
  const caps = useCaps(target.connectionId);
  // A shown result can also be exported by running its statement again: when the rows held are
  // not the whole result (cut at the row limit, or the statement stopped early), and when a
  // binary value was cut to its preview (a PostgreSQL query export reads bytea in full). Only a
  // statement that just reads: running `DELETE … RETURNING` or `CALL` again would write again.
  // And only on a session that exports queries (a core one).
  const rerunSql =
    held?.sql &&
    canRerunIn(rerunScope, connection) &&
    exportsQueries(caps) &&
    isReadOnlyStatement(held.sql) &&
    (held.truncated || held.stopped !== null || (capped && driver === "postgres"))
      ? held.sql
      : null;
  // Reopening the dialog in the same session (e.g. on a running export) restores the form as it was.
  const [draft] = useState(() => useExportStore.getState().draft);
  const [options, setOptions] = useState<ExportOptions>(() =>
    withOfferedFormat(
      draft?.options ?? loadExportOptions(),
      formatsFor(connectionCaps(target.connectionId)),
    ),
  );
  // Only the formats the session writes (no SQL script without SQL export).
  const formats = useMemo(() => formatsFor(caps), [caps]);
  useEffect(() => setOptions((o) => withOfferedFormat(o, formats)), [formats]);
  // Connection ▸ View Using Encoding: a connection reading latin1 (cp1252, UTF-16) writes its files
  // in it, until the encoding is chosen here. The remembered choice is not overwritten by it.
  const rememberedEncoding = useRef(draft?.rememberedEncoding ?? options.encoding);
  const charset = useConnectionCharset(target.connectionId);
  const followed = encodingForCharset(charset);
  // A draft written by the form remembers whether the select was changed; one written from outside
  // (Export Current Page…) has not been touched, so the connection's encoding still applies.
  const [encodingTouched, setEncodingTouched] = useState(draft?.encodingTouched ?? false);
  useEffect(() => {
    if (followed && !encodingTouched)
      setOptions((o) => (o.encoding === followed ? o : { ...o, encoding: followed }));
  }, [followed, encodingTouched]);
  const following = followed !== null && !encodingTouched && options.encoding === followed;
  const storedOptions = (o: ExportOptions): ExportOptions =>
    following ? { ...o, encoding: rememberedEncoding.current } : o;
  const [scope, setScope] = useState<RowScope>(draft?.scope ?? "all");
  // A shown result of a run holding several: this one, or all of them.
  const runResults = held?.runResults ?? null;
  const [resultsScope, setResultsScope] = useState<ResultsScope>(draft?.resultsScope ?? "this");
  const allResults = runResults !== null && resultsScope === "all" ? runResults : null;
  const [visibleOnly] = useState(draft?.visibleOnly ?? true);
  const [fieldsText, setFieldsText] = useState(draft?.fieldsText ?? "");
  const [tableName, setTableName] = useState(draft?.tableName ?? "");
  // The rows shown by default, unless they can't be written as they are.
  const [allRows, setAllRows] = useState(draft?.allRows ?? (capped && rerunSql !== null));
  useEffect(() => {
    if (rerunSql === null) setAllRows(false);
  }, [rerunSql]);
  const [batchText, setBatchText] = useState(
    () => draft?.batchText ?? String(options.sql.batchSize),
  );
  const [submitPhase, setSubmitPhase] = useState<"picking" | "exporting" | null>(null);
  const [retryingDetails, setRetryingDetails] = useState(false);
  const detailsRetryOpener = useRef<HTMLButtonElement>(null);
  const fileNameInput = useRef<HTMLInputElement>(null);
  const currentPageExport = target.intent === "currentPage";
  const src = useExportSource(target, currentPageExport ? "page" : scope, visibleOnly);
  const resultDialog = currentPageExport || held !== null;
  const resultsFiles = allResults !== null && resultsLayout(options.format) === "filePerTable";
  // TablePlus starts table exports with the table name and query-result exports with the result
  // name. Date/time tokens are available through the export name pattern when the user wants them.
  const suggestedStem = safeFileBase(allResults ? "results" : src.fileBase);
  const [fileNameText, setFileNameText] = useState(draft?.fileNameText ?? suggestedStem);
  const [fileNameTouched, setFileNameTouched] = useState(draft?.fileNameTouched ?? false);
  const [namePattern, setNamePattern] = useState(draft?.namePattern ?? loadExportNamePattern());
  const [patternOpen, setPatternOpen] = useState(false);
  const patternButton = useRef<HTMLButtonElement>(null);
  const [editingPattern, setEditingPattern] = useState(namePattern);
  const { patternRef, insertToken } = useExportPatternTokens(editingPattern, setEditingPattern);
  const [patternOpening, setPatternOpening] = useState(false);
  useEffect(() => {
    if (!fileNameTouched) setFileNameText(suggestedStem);
  }, [suggestedStem, fileNameTouched]);
  const nameContext = {
    connection: connection?.info.name ?? "",
    database: connection?.info.currentDatabase ?? "",
    schema: target.source.kind === "table" ? (target.source.table.schema ?? "") : "",
    table:
      target.source.kind === "table"
        ? target.source.table.name
        : allResults
          ? "results"
          : src.fileBase,
    tag: profileTag,
  };
  const patternPreview = expandExportNamePattern(namePattern, nameContext, new Date());
  const editingPreview = expandExportNamePattern(editingPattern, nameContext, new Date());
  const applyNamePattern = (pattern: string) => {
    const preview = expandExportNamePattern(pattern, nameContext, new Date());
    setNamePattern(pattern);
    saveExportNamePattern(pattern);
    setFileNameText(safeExportName(preview || patternPreview));
    setFileNameTouched(true);
  };
  const acceptNamePattern = () => {
    if (!editingPattern.trim()) return;
    applyNamePattern(editingPattern);
    setPatternOpen(false);
  };
  const openNamePattern = async () => {
    if (patternOpening) return;
    const isCurrent = currentExportSelection();
    if (!isCurrent()) return;
    setEditingPattern(namePattern);
    setPatternOpening(true);
    try {
      const result = await editExportNamePattern(namePattern, nameContext);
      if (!isCurrent()) return;
      if (result.kind === "applied") applyNamePattern(result.pattern);
      else if (result.kind === "unavailable") setPatternOpen(true);
    } finally {
      setPatternOpening(false);
    }
  };
  const rerun = rerunSql !== null && allRows;
  // "Fields" narrows a table or a shown result; running a statement again writes what it returns.
  const offersFields = src.fieldNames !== null && !rerun && allResults === null;
  const fields = useMemo(
    () => (offersFields ? parseFieldList(fieldsText) : []),
    [offersFields, fieldsText],
  );
  const fieldsIssue =
    fields.length > 0 && src.fieldNames ? fieldsProblem(fields, src.fieldNames) : null;
  const input = useMemo<ExportInput | null>(() => {
    if (rerun && rerunSql !== null)
      return {
        kind: "sql",
        sql: rerunSql,
        ...(rerunScope?.schema && !rerunScope.searchPath && { schema: rerunScope.schema }),
        ...(rerunScope?.searchPath && { searchPath: rerunScope.searchPath }),
        ...(rerunScope && { databaseTarget: rerunScope.databaseTarget }),
      };
    return src.input && fieldsIssue === null ? withFields(src.input, fields) : src.input;
  }, [rerun, rerunSql, rerunScope, src.input, fields, fieldsIssue]);
  const jsonRenamesDuplicateColumns = useMemo(() => {
    if (options.format !== "json") return false;
    const columnsByResult =
      allResults?.map((result) => result.columns) ??
      (input?.kind === "rows" && fieldsIssue === null ? [input.columns] : []);
    return columnsByResult.some(
      (columns) => new Set(columns.map((column) => column.name)).size !== columns.length,
    );
  }, [allResults, fieldsIssue, input, options.format]);
  const proposedStem = safeExportName(fileNameText.trim() || suggestedStem);
  const extension = `.${fileExtension(options)}`;
  const proposedName =
    !resultsFiles && proposedStem.toLowerCase().endsWith(extension)
      ? proposedStem
      : `${proposedStem}${extension}`;
  const rowSelection =
    input?.kind === "table"
      ? JSON.stringify([
          input.filter,
          input.sort,
          input.columns,
          input.scope === "page" ? input.page : null,
        ])
      : input?.kind;
  const saveChoice = JSON.stringify([proposedName, rowSelection, resultsScope, fieldsText]);
  useEffect(() => {
    if (failedSave && failedSave.choice !== saveChoice)
      useExportStore.setState((s) => (s.failedSave === failedSave ? { failedSave: null } : s));
  }, [failedSave, saveChoice]);
  const statementText = target.source.kind === "sql" ? target.source.sql : (held?.sql ?? null);
  useEffect(
    () =>
      setExportDraft({
        options,
        scope,
        visibleOnly,
        fieldsText,
        fileNameText,
        fileNameTouched,
        namePattern,
        tableName,
        batchText,
        allRows,
        resultsScope,
        encodingTouched,
        rememberedEncoding: rememberedEncoding.current,
      }),
    [
      options,
      scope,
      visibleOnly,
      fieldsText,
      fileNameText,
      fileNameTouched,
      namePattern,
      tableName,
      batchText,
      allRows,
      resultsScope,
      encodingTouched,
    ],
  );

  const running = run !== null;
  const tableSource = input?.kind === "table";
  // The script creates the source table: its INSERTs go there.
  const scriptsTable = tableSource && sqlWritesStructure(options);
  const emptySql =
    isSql && (target.source.kind === "sql" ? target.source.sql.trim() === "" : false);
  const singleProblem = useMemo(
    () => (input ? exportProblem(input, options.format, options.sql) : null),
    [input, options.format, options.sql],
  );
  const allProblem = useMemo(
    () => (allResults ? resultsProblem(allResults, options.format, options.sql) : null),
    [allResults, options.format, options.sql],
  );
  const problem = allResults ? allProblem : singleProblem;
  const csvIssue = options.format === "csv" ? csvProblem(options.csv) : null;
  const canSubmit =
    !running &&
    !patternOpening &&
    !patternOpen &&
    !retryingDetails &&
    src.error === null &&
    input !== null &&
    !emptySql &&
    !problem &&
    csvIssue === null &&
    fieldsIssue === null;

  const { exportButton, cancelExportButton } = useExportButtonFocus(
    canSubmit && submitPhase === null,
  );
  useLayoutEffect(() => {
    if (retryingDetails || src.loading) return;
    const opener = detailsRetryOpener.current;
    detailsRetryOpener.current = null;
    // On failure Retry stays mounted. On success only replace focus that the dialog lost.
    if (!opener || opener.isConnected || !useExportStore.getState().open) return;
    const next = canSubmit ? exportButton.current : fileNameInput.current;
    if (next) capturePickerFocus(next, next.closest('[role="dialog"]'))();
  }, [retryingDetails, src.loading, canSubmit, exportButton]);

  const retryTableDetails = async (opener: HTMLButtonElement) => {
    if (retryingDetails || !src.retryDetails) return;
    detailsRetryOpener.current = opener.ownerDocument.activeElement === opener ? opener : null;
    setRetryingDetails(true);
    try {
      await src.retryDetails();
    } finally {
      setRetryingDetails(false);
    }
  };

  const retryDestination = () => {
    const retry = useExportStore.getState().failedSave;
    return retry?.choice === saveChoice ? retry.path : null;
  };

  const pickSavePath = (finalOptions: ExportOptions) => {
    const path = retryDestination();
    return pickExportPath(
      path ? basename(path) : proposedName,
      fileFilter(finalOptions),
      (path && dirname(path)) || loadLastDir(),
    );
  };

  const runWithDestination = async (
    path: string,
    isCurrent: () => boolean,
    start: () => Promise<unknown>,
  ) => {
    // A fresh selection replaces the previous attempt. Canceling the picker never reaches here.
    useExportStore.setState({ error: null, failedSave: null });
    const result = await start();
    if (result === null && isCurrent() && useExportStore.getState().error !== null)
      useExportStore.setState({ failedSave: { choice: saveChoice, path } });
  };

  /** "All results": one file (Excel, SQL) or a folder with a file per result (CSV, JSON). */
  const submitAllResults = async (
    results: readonly RunResult[],
    finalOptions: ExportOptions,
    isCurrent: () => boolean,
  ) => {
    const oneFile = resultsLayout(finalOptions.format) === "singleFile";
    let destination: string | null;
    try {
      destination = await pickExportDestination(
        () =>
          oneFile
            ? pickSavePath(finalOptions)
            : pickExportFolder(retryDestination() ?? loadLastDir(), "Export Results To"),
        isCurrent,
        exportButton.current,
      );
    } catch (e) {
      if (isCurrent())
        toast.error("Could not open the dialog", { description: toIpcError(e).message });
      return;
    }
    if (!destination || !isCurrent()) return;
    saveExportOptions(storedOptions(finalOptions));
    const dir = oneFile ? dirname(destination) : destination;
    if (dir) saveLastDir(dir);
    let req;
    try {
      req = buildExportResultsRequest({
        exportId: crypto.randomUUID(),
        items: results,
        options: finalOptions,
        target: destination,
        name: proposedStem,
      });
    } catch (e) {
      useExportStore.setState({ error: toIpcError(e).message });
      return;
    }
    await runWithDestination(destination, isCurrent, () =>
      runExportResults(target.connectionId, req),
    );
  };

  const submit = async () => {
    if (submitPhase !== null || !canSubmit || !input) return;
    const isCurrent = currentExportSelection();
    if (!isCurrent() || src.isSourceAvailable?.() === false) return;
    const isCurrentRerun = () => {
      if (!isCurrent()) return false;
      const live = useConnectionsStore.getState().byId[target.connectionId];
      if (!rerun || canRerunIn(rerunScope, live)) return true;
      useExportStore.setState({
        error: "The result's source changed. Review the export and try again.",
      });
      return false;
    };
    const finalOptions: ExportOptions = {
      ...options,
      sql: { ...options.sql, batchSize: clampBatchSize(Number.parseInt(batchText, 10)) },
    };
    setSubmitPhase("picking");
    try {
      if (allResults) {
        await submitAllResults(allResults, finalOptions, isCurrent);
        return;
      }
      const button = exportButton.current;
      const restoreFocus = capturePickerFocus(button, button?.closest('[role="dialog"]'));
      let path: string | null;
      try {
        path = await pickExportDestination(() => pickSavePath(finalOptions), isCurrent, button);
      } catch (e) {
        if (isCurrent())
          toast.error("Could not open the save dialog", { description: toIpcError(e).message });
        return;
      }
      if (!path || !isCurrentRerun() || src.isSourceAvailable?.() === false) return;
      if (src.isTableViewCurrent?.(visibleOnly && fields.length === 0) === false) {
        useExportStore.setState({
          error:
            "The table view changed while choosing where to save. Review the export and try again.",
        });
        restoreFocus();
        return;
      }
      setSubmitPhase("exporting");
      saveExportOptions(storedOptions(finalOptions));
      const dir = dirname(path);
      if (dir) saveLastDir(dir);
      let req;
      try {
        req = buildExportRequest({
          exportId: crypto.randomUUID(),
          path,
          input,
          options: finalOptions,
          // Running the statement again exports a query, which has no table of its own.
          sqlTableName: scriptsTable
            ? ""
            : tableName.trim() || (rerun ? (src.defaultTableName ?? "") : ""),
        });
      } catch (e) {
        useExportStore.setState({ error: toIpcError(e).message });
        return;
      }
      const expectedRows =
        input.kind === "table" && input.scope === "page"
          ? (src.page?.rows ?? null)
          : rerun
            ? null
            : (src.count?.count ?? null);
      await runWithDestination(path, isCurrent, () =>
        runExport(target.connectionId, req, { expectedRows, isCurrent: isCurrentRerun }),
      );
    } finally {
      setSubmitPhase(null);
    }
  };

  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    void submit();
  };

  return (
    <form
      onSubmit={onSubmit}
      onKeyDown={(e) => {
        if (e.key !== "Enter" || e.nativeEvent.isComposing) return;
        // Enter held on the outgoing control must not activate the replacement button.
        if (
          e.repeat &&
          (e.target === cancelExportButton.current || e.target === exportButton.current)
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
      <DialogHeader className="border-border shrink-0 gap-1 border-b px-4 py-3 pr-12">
        <DialogTitle className="flex items-center gap-2 text-sm">
          <FileDown aria-hidden className="text-brand-foreground size-4 shrink-0" />
          {t(resultDialog ? "Export result" : "Export")}
        </DialogTitle>
        {resultDialog ? (
          <DialogDescription className="sr-only">
            {t("Export the current page of {name}.", { name: src.title })}
          </DialogDescription>
        ) : (
          <DialogDescription className="flex min-w-0 items-center gap-1.5 text-xs">
            <span
              className={cn("text-foreground truncate", !isSql && !held && "font-mono")}
              title={src.title}
            >
              {src.title}
            </span>
            {src.details.map((d) => (
              <span key={d} className="shrink-0">
                · {d}
              </span>
            ))}
          </DialogDescription>
        )}
        {!resultDialog && statementText !== null && (
          <pre className="border-border bg-surface-2 text-muted-foreground mt-1 line-clamp-3 max-h-16 overflow-hidden rounded-md border px-2 py-1 font-mono text-[11.5px] leading-4 whitespace-pre-wrap">
            {statementText.trim() || <span className="text-null italic">{t("(empty query)")}</span>}
          </pre>
        )}
      </DialogHeader>

      {/* The wrapper scrolls: a fieldset does not clip its own overflow in every engine. */}
      <div className="min-h-0 flex-1 overflow-y-auto">
        <fieldset disabled={running} className="flex min-w-0 flex-col gap-3 p-4">
          <Row
            id="export-file-name"
            label={resultsFiles ? "File prefix" : "File name"}
            hint={t(
              resultsFiles ? "{extension} will be added" : "{extension} is added if missing",
              { extension },
            )}
          >
            <div className="flex w-full min-w-0 items-center gap-2">
              <Input
                ref={fileNameInput}
                id="export-file-name"
                value={fileNameText}
                onChange={(e) => {
                  const nextName = e.target.value;
                  setNamePattern(nextName);
                  setFileNameTouched(true);
                  setFileNameText(nextName);
                }}
                placeholder={suggestedStem}
                spellCheck={false}
                autoComplete="off"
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
                {t("Customize")}
              </Button>
            </div>
          </Row>
          {src.fromTab && !currentPageExport && (
            <Row id="export-rows" label="Rows" hint={rowsHint(src, scope, problem, t)}>
              <Segmented<RowScope>
                id="export-rows"
                value={scope}
                onChange={setScope}
                options={[
                  { value: "all", label: t("All rows"), title: t("Every row matching the filter") },
                  {
                    value: "page",
                    label: t("Current page"),
                    title: t(
                      src.pageExportable
                        ? "Only the rows on screen"
                        : "Load the page first to export it",
                    ),
                  },
                ]}
              />
            </Row>
          )}
          {runResults && held && (
            <Row
              id="export-results"
              label="Results"
              hint={
                allResults ? (
                  <>
                    {allResultsHint(options.format, fileExtension(options), allResults, t)}
                    {problem?.field === "rows" && problemHint(problem, t)}
                  </>
                ) : undefined
              }
            >
              <Segmented<ResultsScope>
                id="export-results"
                value={resultsScope}
                onChange={setResultsScope}
                options={[
                  {
                    value: "this",
                    label: t("This result"),
                    title: t("Only {result}, as shown", { result: held.label }),
                  },
                  {
                    value: "all",
                    label: t("All results ({count})", { count: String(runResults.length) }),
                    title: t("Every finished result of the run"),
                  },
                ]}
              />
            </Row>
          )}
          {held &&
            !allResults &&
            (rerunSql !== null ||
              held.truncated ||
              held.stopped !== null ||
              problem?.field === "rows") && (
              <Row
                id="export-result-rows"
                label="Rows"
                hint={heldRowsHint(held, rerun, rerunSql !== null, capped, problem, t)}
              >
                {rerunSql !== null ? (
                  <Segmented<"shown" | "all">
                    id="export-result-rows"
                    value={allRows ? "all" : "shown"}
                    onChange={(v) => setAllRows(v === "all")}
                    options={[
                      {
                        value: "shown",
                        label: t("The {count} rows shown", {
                          count: formatCount(held.rows.length),
                        }),
                        title: t("Write the rows the result holds"),
                      },
                      {
                        value: "all",
                        label: t("All rows"),
                        title: t("All rows — runs the statement again"),
                      },
                    ]}
                  />
                ) : (
                  <span id="export-result-rows" className="pt-1.5 text-xs leading-4">
                    {t("The {count} rows shown", { count: formatCount(held.rows.length) })}
                  </span>
                )}
              </Row>
            )}
          {offersFields && (
            <div className="flex min-w-0 flex-col gap-1.5">
              <label htmlFor="export-fields" className="text-xs">
                {t("Select fields to export (separate by , and without space)")}
              </label>
              <Textarea
                id="export-fields"
                value={fieldsText}
                onChange={(e) => setFieldsText(e.target.value)}
                placeholder={t("Export all fields...")}
                rows={3}
                autoFocus={target.focus === "fields"}
                aria-invalid={fieldsIssue ? true : undefined}
                aria-describedby={fieldsIssue ? "export-fields-issue" : undefined}
                spellCheck={false}
                autoComplete="off"
                className="h-20 min-h-20 w-full resize-y rounded-md font-mono text-xs md:text-xs"
              />
              {fieldsIssue ? (
                <span id="export-fields-issue" className="text-warning text-xs">
                  {t(fieldsIssue)}
                </span>
              ) : fields.length > 0 ? (
                <span className="text-muted-foreground text-xs">
                  {t("{count} of {total} fields, in the order typed", {
                    count: String(fields.length),
                    total: String(src.fieldNames!.length),
                  })}
                </span>
              ) : null}
            </div>
          )}
          <span id="export-format-label" className="sr-only">
            {t("Format")}
          </span>
          <Segmented<FormatKind>
            id="export-format"
            value={options.format}
            onChange={(format) => {
              if (format === options.format) return;
              setOptions((o) => ({ ...o, format }));
              useExportStore.setState({ error: null, failedSave: null });
            }}
            options={formats.map((format) => ({ ...format, title: t(format.title) }))}
            variant="tabs"
          />

          <FormatOptions
            options={options}
            setOptions={setOptions}
            tableSource={tableSource}
            encodingFollows={
              following
                ? t("Follows View Using Encoding ({charset})", { charset: charset ?? "" })
                : undefined
            }
            onEncodingChange={() => setEncodingTouched(true)}
            sqlExtra={
              options.sql.content && (
                <>
                  {!allResults && (
                    <Row
                      id="export-table-name"
                      label="Table name"
                      hint={
                        scriptsTable
                          ? "The script creates and fills the source table"
                          : src.defaultTableName
                            ? "Target of the INSERT statements"
                            : "Target of the INSERT statements; without a name they go into untitled"
                      }
                    >
                      <Input
                        id="export-table-name"
                        value={scriptsTable ? "" : tableName}
                        disabled={scriptsTable}
                        onChange={(e) => setTableName(e.target.value)}
                        placeholder={src.defaultTableName ?? UNTITLED_TABLE}
                        spellCheck={false}
                        autoComplete="off"
                        className="h-7 w-56 rounded-md font-mono text-xs md:text-xs"
                      />
                    </Row>
                  )}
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
                </>
              )
            }
          />
          {jsonRenamesDuplicateColumns && (
            <p role="status" className="text-muted-foreground text-xs leading-4">
              {t(
                "JSON keeps the first occurrence of each column name and adds suffixes such as _2 and _3 to repeats.",
              )}
            </p>
          )}
          {problem?.field === "options" && (
            <div className="text-warning text-xs leading-4">{t(problem.message)}</div>
          )}
        </fieldset>
      </div>

      <DialogFooter className="m-0 shrink-0 flex-row items-center">
        <div className="min-w-0 flex-1">
          {run ? (
            <div className="flex min-w-0 flex-col gap-0.5">
              {run.table && (
                <span className="text-muted-foreground truncate text-xs">
                  Result {run.table.index + 1} of {run.table.count}:{" "}
                  <span className="text-foreground">{run.table.name}</span>
                </span>
              )}
              <Progress run={run} />
            </div>
          ) : src.loading || src.error || retryingDetails ? (
            <div className="flex flex-col items-start gap-0.5">
              {src.loading || retryingDetails ? (
                <QuietStatus delay={400}>{t("Loading table details")}</QuietStatus>
              ) : src.error ? (
                <FormError clamp title={src.error}>
                  {src.error}
                </FormError>
              ) : null}
              {(src.retryDetails || retryingDetails) && (
                <Button
                  type="button"
                  variant="link"
                  size="xs"
                  aria-disabled={retryingDetails || undefined}
                  className="h-auto px-0 aria-disabled:opacity-50"
                  onClick={(e) => void retryTableDetails(e.currentTarget)}
                >
                  {t("Retry Table Details")}
                </Button>
              )}
            </div>
          ) : error ? (
            <ExportRunError message={error} />
          ) : null}
        </div>
        {run ? (
          <Button
            ref={cancelExportButton}
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void cancelExport()}
            disabled={run.cancelling}
          >
            {t("Cancel Export")}
          </Button>
        ) : (
          <>
            <Button type="button" variant="outline" size="sm" onClick={closeExport}>
              {t("Cancel")}
            </Button>
            <Button
              ref={exportButton}
              type="submit"
              size="sm"
              disabled={!canSubmit || submitPhase === "exporting"}
              aria-disabled={submitPhase === "picking" || undefined}
              className="aria-disabled:opacity-50"
            >
              {t("Export…")}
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
            <DialogTitle>{t("Customize file name")}</DialogTitle>
          </DialogHeader>
          <div className="flex min-w-0 items-center gap-3 text-xs">
            <span className="text-muted-foreground shrink-0">{t("File name:")}</span>
            <code
              aria-label={t("File name preview")}
              className="bg-surface-2 min-w-0 truncate rounded px-1.5 py-1 font-mono"
            >
              {editingPreview || "—"}
            </code>
          </div>
          <div className="flex min-h-0 flex-col gap-2">
            <label htmlFor="export-file-name-pattern" className="text-xs font-medium">
              {t("Patterns")}
            </label>
            <textarea
              ref={patternRef}
              id="export-file-name-pattern"
              aria-label={t("Patterns")}
              value={editingPattern}
              onChange={(event) => setEditingPattern(event.target.value)}
              spellCheck={false}
              rows={5}
              className="border-input bg-background placeholder:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 min-h-28 w-full resize-none rounded-md border px-3 py-2 font-mono text-xs shadow-xs outline-none focus-visible:ring-3"
            />
          </div>
          <div className="flex flex-col gap-2">
            <h3 className="text-xs font-medium">{t("Available patterns")}</h3>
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
                  {t(token.label)}
                </Button>
              ))}
            </div>
          </div>
          <DialogFooter className="justify-center">
            <Button type="button" disabled={!editingPattern.trim()} onClick={acceptNamePattern}>
              OK
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </form>
  );
}

/** The export dialog; opened through `openExport` (see store.ts). Rendered by `ExportHost`. */
export function ExportDialog() {
  const open = useExportStore((s) => s.open);
  const target = useExportStore((s) => s.target);
  const session = useExportStore((s) => s.session);
  const content = useRef<HTMLDivElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);

  // Result actions open this dialog through the store, so Radix has no trigger to focus on close.
  useEffect(
    () =>
      useExportStore.subscribe((next, previous) => {
        if (!next.open || previous.open) return;
        const focused = document.activeElement;
        // Reopening during the closing animation can still leave focus within this dialog.
        if (content.current?.contains(focused)) return;
        returnFocus.current =
          focused instanceof HTMLElement && focused !== document.body ? focused : null;
      }),
    [],
  );

  return (
    <Dialog open={open} onOpenChange={(next) => !next && closeExport()}>
      <DialogContent
        ref={content}
        // Capped to the window: the header and footer stay put, the options scroll (a short
        // window otherwise cut both off). Exporting tables lists them, like TablePlus's wide
        // Export window; one result is a form of options.
        className={cn(
          "flex max-h-[calc(100dvh-4rem)] flex-col gap-0 overflow-hidden p-0",
          target?.source.kind === "tables"
            ? "sm:h-[min(30rem,calc(100dvh-4rem))] sm:max-w-[min(50rem,calc(100%-2rem))]"
            : "sm:h-[min(32rem,calc(100dvh-4rem))] sm:max-w-[min(25rem,calc(100%-2rem))]",
        )}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.repeat) event.preventDefault();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (useExportStore.getState().open) return;
          // Once the closed dialog animates out, its held results can be released.
          releaseExportTarget();
          const opener = returnFocus.current;
          returnFocus.current = null;
          if (opener?.isConnected && document.activeElement === document.body)
            opener.focus({ preventScroll: true });
        }}
      >
        {target?.source.kind === "tables" ? (
          <TablesExportForm key={session} target={target} />
        ) : (
          target && <ExportForm key={session} target={target} />
        )}
      </DialogContent>
    </Dialog>
  );
}
