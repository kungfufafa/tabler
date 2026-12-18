import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileUp, TriangleAlert } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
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
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { openBackupWindow } from "@/features/backup/open";
import { formatBytes, formatCount } from "@/features/export/options";
import { useConnectionSessionChanges } from "@/features/connections/sessionChange";
import { notifyInBackground } from "@/features/notify/notify";
import { guardExecution } from "@/features/safety/guard";
import { useSwitchingDatabase } from "@/features/sidebar/switchDatabase";
import { invalidateConnectionSchema, reportHeldTables } from "@/features/structure/invalidate";
import { has } from "@/lib/caps";
import { useUiLocale, useUiText } from "@/lib/i18n/messages";
import {
  ipc,
  toIpcError,
  type IpcError,
  type SqlImportProgress,
  type SqlImportReport,
  type TextEncoding,
} from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { capturePickerFocus } from "@/lib/pickerFocus";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { ENCODINGS, fileNameOf } from "./mapping";
import { ImportTarget, importTargetText } from "./ImportTarget";
import { importDatabase, useImportActive, useImportStore, type ImportRequest } from "./store";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptField, NativePromptSpec } from "@/features/dialogs/nativePrompt";

const requiresRestoreCode = "SQL_DUMP_REQUIRES_RESTORE";
const requiresPsqlCode = "SQL_DUMP_REQUIRES_PSQL";
const changedDumpMessage = "The SQL dump changed on disk. Refresh the preview before importing.";
const emptyPreviewMessage = "The SQL preview is empty. Update the file, then retry the preview.";
const unavailableTarget =
  "The import target is unavailable. Wait for the connection to be ready, then try again.";
const changedTarget =
  "The import target changed. Review the current database, then choose Import again.";
const changedRestoreTarget =
  "The database changed. Review the current target, then choose Open Restore again.";

function requiresOtherTool(code: string): boolean {
  return code === requiresRestoreCode || code === requiresPsqlCode;
}

const encodingChoice = (value: unknown) =>
  value === "auto" ? value : ENCODINGS.find((encoding) => encoding.value === value)?.value;

/** The preview's warning about bytes that are not UTF-8, or null. */
function invalidUtf8Warning(
  count: number,
  firstLine: number | null,
  selectedEncoding: TextEncoding | "auto",
  t: ReturnType<typeof useUiText>,
): string | null {
  if (count === 0) return null;
  const sequences = t(count === 1 ? "{count} byte sequence is" : "{count} byte sequences are", {
    count: formatCount(count),
  });
  const at =
    firstLine !== null
      ? ` ${t("(the first on line {line})", { line: formatCount(firstLine) })}`
      : "";
  const resolution =
    selectedEncoding === "utf8"
      ? t("they will be read as Windows-1252 because UTF-8 is invalid.")
      : t("they will be read as Windows-1252.");
  return `${t("{sequences} not UTF-8{line}", { sequences, line: at })}: ${resolution}`;
}

interface RunState {
  importId: string;
  target: OpenConnection;
  progress: SqlImportProgress | null;
  cancelling: boolean;
}

/**
 * Import ▸ From SQL Dump…: a preview of the file; "Import" runs every statement on the connection,
 * with progress, cancel, and an opt-in "Ignore errors and continue" checkbox. A run with errors
 * or changes before cancellation keeps the dialog open on its report.
 */
export function SqlImportDialog({
  request,
  path,
  session,
  onClose,
}: {
  request: ImportRequest;
  path: string;
  session: number;
  onClose: () => void;
}) {
  const t = useUiText();
  const locale = useUiLocale();
  const statements = (n: number) =>
    t(n === 1 ? "{count} statement" : "{count} statements", { count: formatCount(n) });
  const failed = (n: number) => t("{count} failed", { count: formatCount(n) });
  const skipped = (n: number) => t("{count} psql commands skipped", { count: formatCount(n) });
  const ran = (n: number) => t("{statements} ran", { statements: statements(n) });
  const { connectionId } = request;
  const isActive = useImportActive(session);
  const qc = useQueryClient();
  const connection = useConnectionsStore((s) =>
    s.disconnecting.includes(connectionId) ? undefined : s.byId[connectionId],
  );
  const switchingDatabase = useSwitchingDatabase(connectionId);
  const changingSession = useConnectionSessionChanges((s) => s.pending.has(connectionId));
  const target =
    connection?.status === "connected" &&
    !connection.switchingDatabase &&
    switchingDatabase === null &&
    !changingSession
      ? connection
      : undefined;
  const [selectedEncoding, setSelectedEncoding] = useState<TextEncoding | "auto">("auto");
  const [stopOnError, setStopOnError] = useState(true);
  const [nativeAttempt, setNativeAttempt] = useState(0);
  const [run, setRun] = useState<RunState | null>(null);
  const [completed, setCompleted] = useState<{
    report: SqlImportReport;
    target: OpenConnection;
  } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [preflightToolError, setPreflightToolError] = useState<IpcError | null>(null);
  const [sourceChanged, setSourceChanged] = useState(false);
  // Set before the safety guard is awaited: a second ⌘↩ or click meanwhile does not start twice.
  const starting = useRef(false);
  const activeImportId = useRef<string | null>(null);
  const [guarding, setGuarding] = useState(false);
  // Cache encoding choices for this opening only. The file may be edited before it is reopened.
  const [previewId, setPreviewId] = useState(() => crypto.randomUUID());
  const previewScope = `${previewId}:${selectedEncoding}`;
  const previewRetry = useRef<{
    scope: string;
    errorUpdates: number;
    opener?: HTMLButtonElement;
    dialog?: Element | null;
  } | null>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const previewPanel = useRef<HTMLPreElement>(null);
  const importButton = useRef<HTMLButtonElement>(null);
  const restoreButton = useRef<HTMLButtonElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const inlineDialog = useRef<HTMLDivElement>(null);
  const restoreReviewOpener = useRef<(() => void) | null>(null);
  const preview = useQuery({
    queryKey: ["sqlDumpPreview", previewId, connectionId, path, selectedEncoding],
    queryFn: () =>
      ipc.imports.previewSql(
        connectionId,
        path,
        selectedEncoding === "auto" ? null : selectedEncoding,
      ),
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
    enabled: !sourceChanged,
  });
  const data = preview.data;
  const emptyPreview = data !== undefined && data.preview.trim().length === 0;
  const previewFailure = preview.isError ? toIpcError(preview.error) : null;
  const toolError =
    preflightToolError ??
    (previewFailure && requiresOtherTool(previewFailure.code) ? previewFailure : null);
  const needsOtherTool = toolError !== null;
  const requiresRestore = toolError?.code === requiresRestoreCode;
  const previewError =
    toolError?.message ??
    (sourceChanged ? changedDumpMessage : previewFailure?.message) ??
    (emptyPreview ? emptyPreviewMessage : null);
  const needsRetry = !needsOtherTool && previewError !== null;
  const previewReady = previewError === null && !preview.isFetching && !!data?.sourceRevision;
  const running = run !== null || guarding;
  const canImport = target !== undefined && previewReady && !running;
  const canOpenRestore =
    requiresRestore &&
    !running &&
    target !== undefined &&
    !target.info.readOnly &&
    has(target.info, "restore") &&
    Boolean(target.info.currentDatabase);
  const canRetryImport = error !== null && canImport;
  const canRetryChangedFile = sourceChanged && !running;
  const report = completed?.report;
  const reportStatus = report?.cancelled
    ? t("The import was canceled.")
    : report?.stopped
      ? t("The import stopped early.")
      : null;
  const displayInfo = (run?.target ?? completed?.target ?? connection)?.info;
  const fileName = data?.fileName ?? fileNameOf(path);

  useLayoutEffect(() => {
    const retry = previewRetry.current;
    if (!retry) return;
    if (retry.scope !== previewScope) {
      previewRetry.current = null;
      return;
    }
    if (preview.isFetching || (!preview.isSuccess && !preview.isError)) return;
    if (preview.isError && preview.errorUpdateCount === retry.errorUpdates) return;
    previewRetry.current = null;
    if (!retry.opener) return;

    const doc = retry.opener.ownerDocument;
    const focused = doc.activeElement;
    if (
      focused &&
      focused !== retry.opener &&
      focused !== retry.dialog &&
      focused !== doc.body &&
      focused !== doc.documentElement
    )
      return;
    (needsRetry ? retryButton.current : previewPanel.current)?.focus();
  }, [
    needsRetry,
    previewScope,
    preview.isFetching,
    preview.isError,
    preview.isSuccess,
    preview.errorUpdateCount,
  ]);

  useLayoutEffect(() => {
    const next = needsOtherTool
      ? (canOpenRestore ? restoreButton : cancelButton).current
      : canRetryChangedFile
        ? retryButton.current
        : canRetryImport
          ? importButton.current
          : null;
    if (next && !next.disabled) capturePickerFocus(next, inlineDialog.current)();
  }, [needsOtherTool, canOpenRestore, canRetryChangedFile, canRetryImport]);

  const targetIsCurrent = (approved: OpenConnection): boolean => {
    const { byId, disconnecting } = useConnectionsStore.getState();
    return (
      !disconnecting.includes(connectionId) &&
      !useConnectionSessionChanges.getState().pending.has(connectionId) &&
      importDatabase(connectionId) !== undefined &&
      sameConnectionTarget(approved, byId[connectionId])
    );
  };

  const close = () => {
    if (!running) onClose();
  };

  const openRestore = () => {
    if (!canOpenRestore || !target || !isActive() || !targetIsCurrent(target)) return false;
    const { profileId, currentDatabase: database } = target.info;
    onClose();
    void openBackupWindow({ mode: "restore", profileId, database });
    return true;
  };

  const start = async (shouldStopOnError = stopOnError) => {
    if (!canImport || starting.current || !isActive()) return;
    starting.current = true;
    try {
      await runImport(target, shouldStopOnError, data.sourceRevision);
    } finally {
      starting.current = false;
    }
  };

  const retryPreview = (button?: HTMLButtonElement) => {
    if (running || !needsRetry || preview.isFetching || previewRetry.current || !isActive()) return;
    const refreshFile = sourceChanged || emptyPreview;
    const nextPreviewId = refreshFile ? crypto.randomUUID() : previewId;
    const opener = button?.ownerDocument.activeElement === button ? button : undefined;
    previewRetry.current = {
      scope: `${nextPreviewId}:${selectedEncoding}`,
      errorUpdates: refreshFile ? 0 : preview.errorUpdateCount,
      opener,
      dialog: opener?.closest('[role="dialog"]'),
    };
    setError(null);
    if (refreshFile) {
      // The other encoding previews also belong to the old source file.
      setPreviewId(nextPreviewId);
      setSourceChanged(false);
    } else void preview.refetch({ cancelRefetch: false });
  };

  const runImport = async (
    approvedTarget: OpenConnection,
    shouldStopOnError: boolean,
    sourceRevision: string,
  ) => {
    if (!targetIsCurrent(approvedTarget)) {
      setError(changedTarget);
      return;
    }
    const database = approvedTarget.info.currentDatabase;
    setGuarding(true);
    let allowed: boolean;
    try {
      allowed = await guardExecution(connectionId, {
        kind: "operation",
        label: "Import SQL dump",
        write: true,
      });
    } catch (e) {
      if (isActive()) setError(toIpcError(e).message);
      return;
    } finally {
      if (isActive()) setGuarding(false);
    }
    if (!isActive()) return;
    if (!targetIsCurrent(approvedTarget)) {
      setError(
        "The import target changed while waiting for approval. Review the current database and try again.",
      );
      return;
    }
    if (!allowed) return;
    const importId = crypto.randomUUID();
    activeImportId.current = importId;
    // The run replaces the footer. Keep focus on the dialog until the user moves it.
    const dialog = inlineDialog.current;
    if (dialog && dialog.ownerDocument.activeElement === importButton.current)
      dialog.focus({ preventScroll: true });
    setError(null);
    setCompleted(null);
    setRun({ importId, target: approvedTarget, progress: null, cancelling: false });
    try {
      const result = await ipc.imports.sql(
        connectionId,
        { importId, path, stopOnError: shouldStopOnError, sourceRevision },
        selectedEncoding === "auto" ? null : selectedEncoding,
        (p) => setRun((r) => (r?.importId === importId ? { ...r, progress: p } : r)),
        { database },
      );
      activeImportId.current = null;
      // A failed statement can also retain changes (for example, SQLite INSERT OR FAIL).
      if (
        (result.executed > 0 || result.failed > 0) &&
        sameConnectionTarget(approvedTarget, useConnectionsStore.getState().byId[connectionId])
      )
        reportHeldTables(invalidateConnectionSchema(qc, connectionId));
      if (!result.cancelled)
        void notifyInBackground({
          title: result.stopped
            ? t("SQL dump import stopped")
            : result.failed > 0
              ? t("SQL dump imported with errors")
              : t("Imported SQL dump"),
          body: `${fileName} · ${ran(result.executed)}${result.failed > 0 ? `, ${failed(result.failed)}` : ""}`,
        });
      const showCancellationReport =
        result.cancelled &&
        isActive() &&
        (result.executed > 0 ||
          result.failed > 0 ||
          result.skipped > 0 ||
          result.rolledBack !== null ||
          result.notes.length > 0);
      if (result.cancelled && !showCancellationReport) {
        toast.message(t("Import canceled"), {
          description: [
            result.executed > 0 || result.failed > 0
              ? t("{summary} before it stopped.", {
                  summary: [ran(result.executed), result.failed > 0 && failed(result.failed)]
                    .filter(Boolean)
                    .join(", "),
                })
              : t("No statements ran."),
            ...result.notes,
          ].join("\n"),
        });
        onClose();
      } else if (
        showCancellationReport ||
        result.stopped ||
        result.failed > 0 ||
        result.notes.length > 0
      ) {
        setCompleted({ report: result, target: approvedTarget });
      } else {
        toast.success(t("Imported SQL dump"), {
          description: `${fileName} · ${statements(result.executed)}${result.skipped > 0 ? ` · ${skipped(result.skipped)}` : ""} · ${importTargetText(approvedTarget.info, null, null, locale)}`,
        });
        onClose();
      }
    } catch (e) {
      activeImportId.current = null;
      const failure = toIpcError(e);
      const { code, message } = failure;
      if (code === "CANCELLED") {
        toast.message(t("Import canceled"), { description: t("No statements ran.") });
        onClose();
        return;
      }
      if (code === "SQL_FILE_CHANGED") {
        if (isActive()) setSourceChanged(true);
        return;
      }
      if (requiresOtherTool(code)) {
        if (isActive()) setPreflightToolError(failure);
        return;
      }
      void notifyInBackground({ title: t("Could not import the SQL dump"), body: message });
      setError(message);
    } finally {
      setRun(null);
    }
  };

  const cancel = async () => {
    if (!run || run.cancelling || activeImportId.current !== run.importId || !isActive()) return;
    const { importId } = run;
    setRun((r) => (r?.importId === importId ? { ...r, cancelling: true } : r));
    try {
      await ipc.imports.cancel(importId, true);
    } catch (e) {
      if (activeImportId.current !== importId || !isActive()) return;
      setRun((r) => (r?.importId === importId ? { ...r, cancelling: false } : r));
      toast.error(t("Could not cancel the import"), { description: toIpcError(e).message });
    }
  };

  const progress = run?.progress;
  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, (progress.bytes / progress.totalBytes) * 100)
      : null;
  const resolvedEncoding = ENCODINGS.find((e) => e.value === data?.encoding)?.label;
  const encodingWarning = data
    ? invalidUtf8Warning(data.invalidUtf8, data.firstInvalidLine, selectedEncoding, t)
    : null;
  const previewStatus = needsOtherTool
    ? requiresRestore
      ? "Restore required"
      : "Import unavailable"
    : sourceChanged
      ? "SQL dump changed"
      : preview.isError
        ? "Could not read SQL dump"
        : data
          ? t(
              data.more
                ? "Preview includes {count} statement snippets or more"
                : "Preview includes {count} statement snippets",
              { count: formatCount(data.statements.length) },
            )
          : "Reading SQL dump";
  const nativeFields: NativePromptField[] =
    running || report
      ? []
      : [
          {
            id: "encoding",
            label: t("Encoding"),
            type: "select",
            value: selectedEncoding,
            options: [
              {
                value: "auto",
                label: t("Auto Detect ({encoding})", { encoding: resolvedEncoding ?? "…" }),
              },
              ...ENCODINGS.map((encoding) => ({ value: encoding.value, label: encoding.label })),
            ],
          },
          ...(needsOtherTool
            ? []
            : [
                {
                  id: "ignoreErrors",
                  label: t("Ignore errors and continue"),
                  type: "checkbox" as const,
                  value: !stopOnError,
                },
              ]),
        ];
  const nativeDetails = report
    ? report.errors.map((item) => ({
        label: `${t("Line {line}", { line: formatCount(item.line) })} · ${item.message}`,
        text: item.sql,
        copy: true,
      }))
    : [
        {
          label: t("File"),
          text: `${fileName}\n${path}${data ? `\n${formatBytes(data.size)}${data.compressed ? " · gzip" : ""}` : ""}`,
        },
        ...(encodingWarning ? [{ label: t("Encoding warning"), text: encodingWarning }] : []),
        ...(data && !run && !previewError && !preview.isFetching
          ? [
              {
                label: t(
                  data.previewMore ? "SQL preview (first 100,000 characters)" : "SQL preview",
                ),
                text: `${data.preview}${data.previewMore ? "\n\n…" : ""}`,
                copy: true,
              },
            ]
          : []),
      ];
  const targetLabel = [fileName, importTargetText(displayInfo, null, null, locale)]
    .filter(Boolean)
    .join(" · ");
  const nativeMessage = report
    ? [
        targetLabel,
        `${ran(report.executed)}${report.failed > 0 ? ` · ${failed(report.failed)}` : ""}${report.skipped > 0 ? ` · ${skipped(report.skipped)}` : ""}.`,
        reportStatus,
        ...report.notes,
      ]
    : run
      ? [
          targetLabel,
          progress
            ? `${ran(progress.statements)}${progress.failed > 0 ? ` · ${failed(progress.failed)}` : ""}\n${t("{read} of {total}", { read: formatBytes(progress.bytes), total: formatBytes(progress.totalBytes) })}`
            : null,
          run.cancelling
            ? t("Canceling the import…")
            : !progress
              ? t("Starting the import…")
              : null,
        ]
      : [
          `${t(previewStatus)} · ${targetLabel}`,
          previewError && t(previewError),
          !target && t(unavailableTarget),
          !needsOtherTool &&
            t(
              "The statements run one by one on this connection. For large or complex dumps use File ▸ Restore…, which runs the database’s own tools.",
            ),
          error && t(error),
        ];
  // The child can answer with a previously rendered destination, encoding, or file revision.
  const targetKey = JSON.stringify(
    target
      ? [
          target.info.profileId,
          target.info.driver,
          target.info.currentUser,
          target.info.currentDatabase,
        ]
      : null,
  );
  const targetPrefix = `import:${targetKey}:`;
  const restoreButtonId = `restore:${targetKey}`;
  const importButtonId = `${targetPrefix}${selectedEncoding}:${data?.sourceRevision ?? ""}`;
  const nativeSpec: NativePromptSpec = {
    title: t(report ? "SQL Import Report" : "Import SQL Dump"),
    message: nativeMessage.filter(Boolean).join("\n\n"),
    details: nativeDetails,
    searchDetailsPlaceholder:
      report && report.errors.length > 0 ? t("Filter import errors…") : undefined,
    closeDisabled: run !== null,
    resizable: true,
    width: 900,
    height: report ? 520 : 720,
    minWidth: 700,
    minHeight: report ? 420 : 520,
    fields: nativeFields,
    focusDefaultButton: (needsOtherTool || needsRetry || canRetryImport) && !report && !run,
    defaultButtonId: run
      ? "cancel-import"
      : report
        ? "done"
        : needsOtherTool
          ? canOpenRestore
            ? restoreButtonId
            : "cancel"
          : needsRetry
            ? "retry-preview"
            : importButtonId,
    shortcuts:
      !run && !report && !needsOtherTool ? [{ combo: "Mod+Enter", buttonId: importButtonId }] : [],
    buttons: run
      ? [
          {
            id: "cancel-import",
            label: t(run.cancelling ? "Canceling…" : "Cancel Import"),
            variant: "outline",
            disabled: run.cancelling,
            stayOpen: true,
          },
        ]
      : report
        ? [{ id: "done", label: t("Done") }]
        : [
            { id: "cancel", label: t("Cancel"), variant: "outline" },
            ...(requiresRestore
              ? [
                  {
                    id: restoreButtonId,
                    label: t("Open Restore…"),
                    disabled: !canOpenRestore,
                  },
                ]
              : []),
            ...(needsRetry
              ? [
                  {
                    id: "retry-preview",
                    label: t("Retry Preview"),
                    variant: "outline" as const,
                    disabled: preview.isFetching,
                    stayOpen: true,
                  },
                ]
              : []),
            {
              id: importButtonId,
              label: t("Import"),
              disabled: !canImport,
            },
          ],
  };
  const nativeRequestId = guarding
    ? null
    : `sql-import:${connectionId}:${path}:${run?.importId ?? (report ? "report" : `preview:${nativeAttempt}`)}`;

  return (
    <NativePromptGate
      requestId={nativeRequestId}
      spec={nativeSpec}
      onValuesChange={(values) => {
        const encoding = encodingChoice(values.encoding);
        if (encoding) setSelectedEncoding(encoding);
        if (typeof values.ignoreErrors === "boolean") setStopOnError(!values.ignoreErrors);
      }}
      onAction={(buttonId) => {
        if (buttonId === "cancel-import") void cancel();
        else if (buttonId === "retry-preview") retryPreview();
      }}
      onResult={(result) => {
        if (result?.buttonId?.startsWith("restore:")) {
          if (!isActive()) return;
          if (result.buttonId !== restoreButtonId || !openRestore()) {
            setNativeAttempt((attempt) => attempt + 1);
            if (requiresRestore) setError(changedRestoreTarget);
          }
        } else if (result?.buttonId?.startsWith("import:")) {
          if (!isActive()) return;
          const encoding = encodingChoice(result.values.encoding) ?? selectedEncoding;
          const shouldStopOnError =
            typeof result.values.ignoreErrors === "boolean"
              ? !result.values.ignoreErrors
              : stopOnError;
          setSelectedEncoding(encoding);
          setStopOnError(shouldStopOnError);
          setNativeAttempt((attempt) => attempt + 1);
          if (needsOtherTool) return;
          if (!result.buttonId.startsWith(targetPrefix)) {
            setError(changedTarget);
            return;
          }
          if (encoding !== selectedEncoding || result.buttonId !== importButtonId || !canImport) {
            if (!sourceChanged)
              setError(
                encoding !== selectedEncoding
                  ? "Review the preview for the selected encoding, then choose Import again."
                  : "Review the current SQL preview, then choose Import again.",
              );
            return;
          }
          void start(shouldStopOnError);
        } else if (result?.buttonId === "done") onClose();
        else close();
      }}
    >
      {guarding ? null : (
        <Dialog open onOpenChange={(open) => !open && close()}>
          <DialogContent
            ref={inlineDialog}
            className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col gap-0 p-0 sm:max-w-[min(48rem,calc(100%-2rem))]"
            showCloseButton={!running}
            onOpenAutoFocus={(event) => {
              restoreReviewOpener.current ??= capturePickerFocus(null);
              if (run && inlineDialog.current) {
                event.preventDefault();
                inlineDialog.current.focus({ preventScroll: true });
              }
            }}
            onCloseAutoFocus={(event) => {
              event.preventDefault();
              const current = useImportStore.getState();
              if (current.session === session && current.request === null)
                restoreReviewOpener.current?.();
            }}
            onInteractOutside={(e) => running && e.preventDefault()}
            onEscapeKeyDown={(e) => running && e.preventDefault()}
            onKeyDown={(e) => {
              if (report || e.defaultPrevented || e.nativeEvent.isComposing) return;
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                if (!e.repeat) void start();
              }
            }}
          >
            <DialogHeader className="border-border shrink-0 gap-1 border-b px-4 py-3 pr-12">
              <DialogTitle className="flex items-center gap-2 text-sm">
                <FileUp aria-hidden className="text-brand-foreground size-4 shrink-0" />
                {t(report ? "SQL Import Report" : "Import SQL Dump")}
              </DialogTitle>
              <DialogDescription className="flex min-w-0 items-center gap-1.5 text-xs">
                <span className="text-foreground truncate font-mono" title={path}>
                  {fileName}
                </span>
                {data && (
                  <span className="shrink-0">
                    · {formatBytes(data.size)}
                    {data.compressed ? " (gzip)" : ""}
                  </span>
                )}
              </DialogDescription>
              <ImportTarget info={displayInfo} />
            </DialogHeader>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
              {!report && (
                <div className="flex items-center justify-between gap-3">
                  <span className="text-muted-foreground text-xs">
                    {t(
                      data?.previewMore && !previewError
                        ? "Preview (first 100,000 characters)"
                        : "Preview",
                    )}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="text-muted-foreground text-xs">{t("Encoding")}</span>
                    <Select
                      value={selectedEncoding}
                      onValueChange={(v) => setSelectedEncoding(v as TextEncoding | "auto")}
                      disabled={running}
                    >
                      <SelectTrigger
                        aria-label={t("Encoding")}
                        size="sm"
                        className="h-7 w-44 text-xs"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="auto" className="text-xs">
                          {t("Auto Detect ({encoding})", { encoding: resolvedEncoding ?? "…" })}
                        </SelectItem>
                        {ENCODINGS.map((option) => (
                          <SelectItem key={option.value} value={option.value} className="text-xs">
                            {option.label}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                </div>
              )}
              {report ? (
                <div className="flex min-h-0 flex-1 flex-col gap-2">
                  <p className="text-xs">
                    {ran(report.executed)}
                    {report.failed > 0 && (
                      <>
                        , <span className="text-error">{failed(report.failed)}</span>
                      </>
                    )}
                    .{reportStatus && ` ${reportStatus}`}
                    {report.skipped > 0 && ` ${skipped(report.skipped)}.`}
                  </p>
                  {report.notes.length > 0 && (
                    <ul aria-label={t("Notes")} className="flex flex-col gap-1">
                      {report.notes.map((n) => (
                        <li key={n} className="flex items-start gap-1.5 text-xs">
                          <TriangleAlert
                            aria-hidden
                            className="text-warning mt-px size-3.5 shrink-0"
                          />
                          <span>{n}</span>
                        </li>
                      ))}
                    </ul>
                  )}
                  <ul
                    aria-label={t("Errors")}
                    hidden={report.errors.length === 0}
                    className="selectable border-border min-h-0 flex-1 divide-y overflow-y-auto rounded-md border"
                  >
                    {report.errors.map((e) => (
                      <li key={e.index} className="flex flex-col gap-1 px-2 py-1.5">
                        <span className="text-error text-xs">
                          {t("Line {line}", { line: formatCount(e.line) })}: {e.message}
                        </span>
                        <pre className="text-muted-foreground line-clamp-3 font-mono text-[11.5px] leading-4 whitespace-pre-wrap">
                          {e.sql}
                        </pre>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : previewError ? (
                <FormError>{t(previewError)}</FormError>
              ) : !data ? (
                <QuietStatus delay={400}>{t("Reading the file")}</QuietStatus>
              ) : (
                <>
                  {encodingWarning && (
                    <div role="note" className="flex items-start gap-1.5 text-xs">
                      <TriangleAlert aria-hidden className="text-warning mt-px size-3.5 shrink-0" />
                      {encodingWarning}
                    </div>
                  )}
                  <pre
                    ref={previewPanel}
                    role="region"
                    aria-label={t("SQL preview")}
                    tabIndex={0}
                    data-testid="sql-preview"
                    className="selectable border-border bg-surface-2 focus-visible:ring-ring min-h-24 flex-1 overflow-auto rounded-md border px-2 py-1.5 font-mono text-[11.5px] leading-4 whitespace-pre-wrap focus-visible:ring-1"
                  >
                    {data.preview}
                    {data.previewMore ? "\n\n…" : ""}
                  </pre>
                </>
              )}
              {!report && !needsOtherTool && (
                <div className="flex flex-col gap-1">
                  <label className="flex h-7 cursor-default items-center gap-2 text-xs">
                    <Checkbox
                      checked={!stopOnError}
                      disabled={running}
                      onCheckedChange={(v) => setStopOnError(v !== true)}
                    />
                    {t("Ignore errors and continue")}
                  </label>
                  <p className="text-muted-foreground text-xs leading-4">
                    {t(
                      "The statements run one by one on this connection. For large or complex dumps use File ▸ Restore…, which runs the database’s own tools.",
                    )}
                  </p>
                </div>
              )}
            </div>

            <DialogFooter className="m-0 shrink-0 flex-row items-center">
              <div className="min-w-0 flex-1">
                {run ? (
                  <div role="status" aria-live="polite" className="flex min-w-0 flex-col gap-1">
                    <div className="flex items-center gap-2 text-xs">
                      <span className="tabular-nums">
                        {statements(progress?.statements ?? 0)}
                        {progress && progress.failed > 0 ? ` · ${failed(progress.failed)}` : ""}
                        {progress
                          ? ` · ${t("{read} of {total}", { read: formatBytes(progress.bytes), total: formatBytes(progress.totalBytes) })}`
                          : ""}
                        {run.cancelling ? " · canceling…" : ""}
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
                ) : !report && (error || !target) ? (
                  <FormError clamp title={t(error ?? unavailableTarget)}>
                    {t(error ?? unavailableTarget)}
                  </FormError>
                ) : null}
              </div>
              {run ? (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  onClick={() => void cancel()}
                  disabled={run.cancelling}
                >
                  {t("Cancel Import")}
                </Button>
              ) : report ? (
                <Button type="button" size="sm" onClick={onClose}>
                  {t("Done")}
                </Button>
              ) : (
                <>
                  <Button
                    ref={cancelButton}
                    type="button"
                    variant="outline"
                    size="sm"
                    onClick={close}
                  >
                    {t("Cancel")}
                  </Button>
                  {requiresRestore && (
                    <Button
                      ref={restoreButton}
                      type="button"
                      size="sm"
                      disabled={!canOpenRestore}
                      onClick={() => {
                        if (!openRestore()) setError(changedRestoreTarget);
                      }}
                    >
                      {t("Open Restore…")}
                    </Button>
                  )}
                  {needsRetry && (
                    <Button
                      ref={retryButton}
                      type="button"
                      variant="outline"
                      size="sm"
                      disabled={preview.isFetching}
                      onClick={(event) => retryPreview(event.currentTarget)}
                      onKeyDown={(event) => {
                        if (
                          event.key === "Enter" &&
                          (event.repeat || event.nativeEvent.isComposing)
                        )
                          event.preventDefault();
                      }}
                    >
                      {t("Retry Preview")}
                    </Button>
                  )}
                  <Button
                    ref={importButton}
                    type="button"
                    size="sm"
                    disabled={!canImport}
                    onClick={() => void start()}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && (event.repeat || event.nativeEvent.isComposing))
                        event.preventDefault();
                    }}
                  >
                    {t("Import")}
                    <KbdHint combo="Mod+Enter" />
                  </Button>
                </>
              )}
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </NativePromptGate>
  );
}
