import { useQuery, useQueryClient } from "@tanstack/react-query";
import { FileUp, TriangleAlert } from "lucide-react";
import { useRef, useState } from "react";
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
import { formatBytes, formatCount } from "@/features/export/options";
import { notifyInBackground } from "@/features/notify/notify";
import { guardExecution } from "@/features/safety/guard";
import { invalidateConnectionSchema, reportHeldTables } from "@/features/structure/invalidate";
import {
  ipc,
  toIpcError,
  type SqlImportProgress,
  type SqlImportReport,
  type TextEncoding,
} from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { ENCODINGS, fileNameOf } from "./mapping";
import { ImportTarget, importTargetText } from "./ImportTarget";
import { closeImport, type ImportRequest } from "./store";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import type { NativePromptField, NativePromptSpec } from "@/features/dialogs/nativePrompt";

const statements = (n: number) => `${formatCount(n)} statement${n === 1 ? "" : "s"}`;

/** The preview's warning about bytes that are not UTF-8, or null. */
function invalidUtf8Warning(
  count: number,
  firstLine: number | null,
  selectedEncoding: TextEncoding | "auto",
): string | null {
  if (count === 0) return null;
  const sequences = `${formatCount(count)} byte sequence${count === 1 ? " is" : "s are"}`;
  const at = firstLine !== null ? ` (the first on line ${formatCount(firstLine)})` : "";
  const resolution =
    selectedEncoding === "utf8"
      ? "they will be read as Windows-1252 because UTF-8 is invalid."
      : "they will be read as Windows-1252.";
  return `${sequences} not UTF-8${at}: ${resolution}`;
}

interface RunState {
  importId: string;
  progress: SqlImportProgress | null;
  cancelling: boolean;
}

/**
 * Import ▸ From SQL Dump…: a preview of the file; "Import" runs every statement on the connection,
 * with progress, cancel, and an opt-in "Ignore errors and continue" checkbox. A run with errors
 * keeps the dialog open on its report.
 */
export function SqlImportDialog({ request, path }: { request: ImportRequest; path: string }) {
  const { connectionId } = request;
  const qc = useQueryClient();
  const [selectedEncoding, setSelectedEncoding] = useState<TextEncoding | "auto">("auto");
  const [stopOnError, setStopOnError] = useState(true);
  const [run, setRun] = useState<RunState | null>(null);
  const [report, setReport] = useState<SqlImportReport | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Set before the safety guard is awaited: a second ⌘↩ or click meanwhile does not start twice.
  const starting = useRef(false);
  const [guarding, setGuarding] = useState(false);
  const preview = useQuery({
    queryKey: ["sqlDumpPreview", connectionId, path, selectedEncoding],
    queryFn: () =>
      ipc.imports.previewSql(
        connectionId,
        path,
        selectedEncoding === "auto" ? null : selectedEncoding,
      ),
    staleTime: Infinity,
    gcTime: 60_000,
    retry: false,
  });
  const data = preview.data;
  const running = run !== null || guarding;
  const fileName = data?.fileName ?? fileNameOf(path);

  const close = () => {
    if (!running) closeImport();
  };

  const start = async () => {
    if (running || !data || starting.current) return;
    starting.current = true;
    try {
      await runImport();
    } finally {
      starting.current = false;
    }
  };

  const runImport = async () => {
    setGuarding(true);
    let allowed: boolean;
    try {
      allowed = await guardExecution(connectionId, {
        kind: "operation",
        label: "Import SQL dump",
        write: true,
      });
    } catch (e) {
      setError(toIpcError(e).message);
      return;
    } finally {
      setGuarding(false);
    }
    if (!allowed) return;
    const importId = crypto.randomUUID();
    setError(null);
    setReport(null);
    setRun({ importId, progress: null, cancelling: false });
    try {
      const result = await ipc.imports.sql(
        connectionId,
        { importId, path, stopOnError },
        selectedEncoding === "auto" ? null : selectedEncoding,
        (p) => setRun((r) => (r?.importId === importId ? { ...r, progress: p } : r)),
      );
      // The dump may have changed any table; press ⌘R in a tab to see its new rows.
      if (result.executed > 0) reportHeldTables(invalidateConnectionSchema(qc, connectionId));
      if (!result.cancelled)
        void notifyInBackground({
          title: result.failed > 0 ? "SQL dump imported with errors" : "Imported SQL dump",
          body: `${fileName} · ${statements(result.executed)} ran${result.failed > 0 ? `, ${formatCount(result.failed)} failed` : ""}`,
        });
      if (result.cancelled) {
        toast.message("Import canceled", {
          description: [
            `${statements(result.executed)} ran before it stopped.`,
            ...result.notes,
          ].join("\n"),
        });
        closeImport();
      } else if (result.notes.length > 0) {
        // Rolled back, decoded as Windows-1252…: stay on the report.
        setReport(result);
      } else if (result.failed === 0) {
        toast.success("Imported SQL dump", {
          description: `${fileName} · ${statements(result.executed)}${result.skipped > 0 ? ` · ${formatCount(result.skipped)} psql commands skipped` : ""} · ${importTargetText(connectionId)}`,
        });
        closeImport();
      } else {
        setReport(result);
      }
    } catch (e) {
      const message = toIpcError(e).message;
      void notifyInBackground({ title: "Could not import the SQL dump", body: message });
      setError(message);
    } finally {
      setRun(null);
    }
  };

  const cancel = async () => {
    if (!run || run.cancelling) return;
    setRun({ ...run, cancelling: true });
    try {
      await ipc.imports.cancel(run.importId);
    } catch (e) {
      toast.error("Could not cancel the import", { description: toIpcError(e).message });
    }
  };

  const progress = run?.progress;
  const pct =
    progress && progress.totalBytes > 0
      ? Math.min(100, (progress.bytes / progress.totalBytes) * 100)
      : null;
  const resolvedEncoding = ENCODINGS.find((e) => e.value === data?.encoding)?.label;
  const encodingWarning = data
    ? invalidUtf8Warning(data.invalidUtf8, data.firstInvalidLine, selectedEncoding)
    : null;
  const nativeFields: NativePromptField[] = running
    ? []
    : [
        {
          id: "encoding",
          label: "Encoding",
          type: "select",
          value: selectedEncoding,
          options: [
            { value: "auto", label: `Auto Detect (${resolvedEncoding ?? "…"})` },
            ...ENCODINGS.map((encoding) => ({ value: encoding.value, label: encoding.label })),
          ],
        },
        {
          id: "ignoreErrors",
          label: "Ignore errors and continue",
          type: "checkbox",
          value: !stopOnError,
        },
      ];
  const nativeDetails = [
    {
      label: "File",
      text: `${fileName}\n${path}${data ? `\n${formatBytes(data.size)}${data.compressed ? " · gzip" : ""}` : ""}`,
    },
    ...(encodingWarning ? [{ label: "Encoding warning", text: encodingWarning }] : []),
    ...(data
      ? [
          {
            label: `SQL preview${data.previewMore ? " (first 100,000 characters)" : ""}`,
            text: `${data.preview}${data.previewMore ? "\n\n…" : ""}`,
            copy: true,
          },
        ]
      : []),
    ...(run
      ? [
          {
            label: "Import progress",
            text: run.progress
              ? `${statements(run.progress.statements)} ran${run.progress.failed > 0 ? ` · ${formatCount(run.progress.failed)} failed` : ""}\n${formatBytes(run.progress.bytes)} of ${formatBytes(run.progress.totalBytes)}${run.cancelling ? "\nCanceling…" : ""}`
              : run.cancelling
                ? "Canceling the import…"
                : "Starting the import…",
          },
        ]
      : []),
    ...(report
      ? [
          {
            label: "Import report",
            text: `${statements(report.executed)} ran${report.failed > 0 ? ` · ${formatCount(report.failed)} failed` : ""}${report.skipped > 0 ? ` · ${formatCount(report.skipped)} psql commands skipped` : ""}${report.stopped ? "\nStopped at the first error." : ""}${report.cancelled ? "\nCanceled." : ""}${report.notes.length > 0 ? `\n\nNotes\n${report.notes.join("\n")}` : ""}`,
          },
          ...report.errors.map((item) => ({
            label: `Line ${formatCount(item.line)} · ${item.message}`,
            text: item.sql,
            copy: true,
          })),
        ]
      : []),
  ];
  const nativeSpec: NativePromptSpec = {
    title: report ? "SQL Import Report" : "Import SQL Dump",
    message: [
      `${data ? `Preview includes ${formatCount(data.statements.length)} statement snippets${data.more ? " or more" : ""}` : "Reading SQL dump"} · ${fileName}. Target: ${importTargetText(connectionId)}.`,
      "Statements run one by one on this connection. For large or complex dumps use File ▸ Restore…, which runs the database's own tools.",
      error,
      run?.progress
        ? `${statements(run.progress.statements)} ran · ${formatBytes(run.progress.bytes)} of ${formatBytes(run.progress.totalBytes)}${run.cancelling ? " · canceling" : ""}`
        : null,
    ]
      .filter(Boolean)
      .join("\n\n"),
    details: nativeDetails,
    searchDetailsPlaceholder: report ? "Filter import errors…" : undefined,
    closeDisabled: run !== null,
    resizable: true,
    width: 900,
    height: 720,
    minWidth: 700,
    minHeight: 520,
    fields: nativeFields,
    defaultButtonId: run ? "cancel-import" : report ? "done" : "import",
    shortcuts: !run && !report ? [{ combo: "Mod+Enter", buttonId: "import" }] : [],
    buttons: run
      ? [
          {
            id: "cancel-import",
            label: run.cancelling ? "Canceling…" : "Cancel Import",
            variant: "outline",
            disabled: run.cancelling,
            stayOpen: true,
          },
        ]
      : report
        ? [{ id: "done", label: "Done" }]
        : [
            { id: "cancel", label: "Cancel", variant: "outline" },
            {
              id: "import",
              label: "Import",
              disabled: !data || data.preview.trim().length === 0,
            },
          ],
  };
  const nativeRequestId = guarding
    ? null
    : `sql-import:${connectionId}:${path}:${run?.importId ?? (report ? "report" : "preview")}`;

  return (
    <NativePromptGate
      requestId={nativeRequestId}
      spec={nativeSpec}
      onValuesChange={(values) => {
        if (typeof values.encoding === "string")
          setSelectedEncoding(values.encoding as TextEncoding | "auto");
        if (typeof values.ignoreErrors === "boolean") setStopOnError(!values.ignoreErrors);
      }}
      onAction={(buttonId) => {
        if (buttonId === "cancel-import") void cancel();
      }}
      onResult={(result) => {
        if (result?.buttonId === "import") void start();
        else if (result?.buttonId === "done") closeImport();
        else close();
      }}
    >
      {guarding ? null : (
        <Dialog open onOpenChange={(open) => !open && close()}>
          <DialogContent
            className="flex h-[min(34rem,calc(100dvh-4rem))] flex-col gap-0 p-0 sm:max-w-[min(48rem,calc(100%-2rem))]"
            showCloseButton={!running}
            onInteractOutside={(e) => running && e.preventDefault()}
            onEscapeKeyDown={(e) => running && e.preventDefault()}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey) && !report) {
                e.preventDefault();
                void start();
              }
            }}
          >
            <DialogHeader className="border-border shrink-0 gap-1 border-b px-4 py-3 pr-12">
              <DialogTitle className="flex items-center gap-2 text-sm">
                <FileUp aria-hidden className="text-brand size-4 shrink-0" />
                Import SQL Dump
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
              <ImportTarget connectionId={connectionId} />
            </DialogHeader>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden p-4">
              {report ? (
                <div className="flex min-h-0 flex-1 flex-col gap-2">
                  <p className="text-xs">
                    {statements(report.executed)} ran
                    {report.failed > 0 && (
                      <>
                        , <span className="text-error">{formatCount(report.failed)} failed</span>
                      </>
                    )}
                    {report.stopped ? " — the import stopped at the first error." : "."}
                    {report.skipped > 0 && ` ${formatCount(report.skipped)} psql commands skipped.`}
                  </p>
                  {report.notes.length > 0 && (
                    <ul aria-label="Notes" className="flex flex-col gap-1">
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
                    aria-label="Errors"
                    hidden={report.errors.length === 0}
                    className="selectable border-border min-h-0 flex-1 divide-y overflow-y-auto rounded-md border"
                  >
                    {report.errors.map((e) => (
                      <li key={e.index} className="flex flex-col gap-1 px-2 py-1.5">
                        <span className="text-error text-xs">
                          Line {formatCount(e.line)}: {e.message}
                        </span>
                        <pre className="text-muted-foreground line-clamp-3 font-mono text-[11.5px] leading-4 whitespace-pre-wrap">
                          {e.sql}
                        </pre>
                      </li>
                    ))}
                  </ul>
                </div>
              ) : preview.isError ? (
                <FormError>{preview.error.message}</FormError>
              ) : !data ? (
                <QuietStatus delay={400}>Reading the file</QuietStatus>
              ) : (
                <>
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-muted-foreground text-xs">
                      Preview{data.previewMore ? " (first 100,000 characters)" : ""}
                    </span>
                    <div className="flex items-center gap-2">
                      <span className="text-muted-foreground text-xs">Encoding</span>
                      <Select
                        value={selectedEncoding}
                        onValueChange={(v) => setSelectedEncoding(v as TextEncoding | "auto")}
                        disabled={running}
                      >
                        <SelectTrigger aria-label="Encoding" size="sm" className="h-7 w-44 text-xs">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="auto" className="text-xs">
                            Auto Detect ({resolvedEncoding ?? "…"})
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
                  {encodingWarning && (
                    <div role="note" className="flex items-start gap-1.5 text-xs">
                      <TriangleAlert aria-hidden className="text-warning mt-px size-3.5 shrink-0" />
                      {encodingWarning}
                    </div>
                  )}
                  <pre
                    data-testid="sql-preview"
                    className="selectable border-border bg-surface-2 min-h-24 flex-1 overflow-auto rounded-md border px-2 py-1.5 font-mono text-[11.5px] leading-4 whitespace-pre-wrap"
                  >
                    {data.preview}
                    {data.previewMore ? "\n\n…" : ""}
                  </pre>
                </>
              )}
              {!report && (
                <div className="flex flex-col gap-1">
                  <label className="flex h-7 cursor-default items-center gap-2 text-xs">
                    <Checkbox
                      checked={!stopOnError}
                      disabled={running}
                      onCheckedChange={(v) => setStopOnError(v !== true)}
                    />
                    Ignore errors and continue
                  </label>
                  <p className="text-muted-foreground text-xs leading-4">
                    The statements run one by one on this connection. For large or complex dumps use
                    File ▸ Restore…, which runs the database’s own tools.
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
                        {progress && progress.failed > 0
                          ? ` · ${formatCount(progress.failed)} failed`
                          : ""}
                        {progress
                          ? ` · ${formatBytes(progress.bytes)} of ${formatBytes(progress.totalBytes)}`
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
                ) : error ? (
                  <FormError clamp title={error}>
                    {error}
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
                  Cancel Import
                </Button>
              ) : report ? (
                <Button type="button" size="sm" onClick={() => closeImport()}>
                  Done
                </Button>
              ) : (
                <>
                  <Button type="button" variant="outline" size="sm" onClick={close}>
                    Cancel
                  </Button>
                  <Button
                    type="button"
                    size="sm"
                    disabled={!data || data.preview.trim().length === 0}
                    onClick={() => void start()}
                  >
                    Import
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
