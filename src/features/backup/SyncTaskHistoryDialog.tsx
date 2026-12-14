import { History } from "lucide-react";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { FormError } from "@/components/FormError";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { toIpcError } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { useSyncScheduleStore } from "./syncScheduleStore";

type HistoryLoad = { kind: "loading" | "retrying" | "ready" } | { kind: "failed"; message: string };

export function SyncTaskHistoryDialog({
  open,
  onOpenChange,
  requestedRunId = null,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  requestedRunId?: string | null;
}) {
  const runs = useSyncScheduleStore((state) => state.runs);
  const refreshRuns = useSyncScheduleStore((state) => state.refreshRuns);
  const [query, setQuery] = useState("");
  const [load, setLoad] = useState<HistoryLoad>({ kind: "loading" });
  const pending = useRef<symbol | null>(null);
  const filter = useRef<HTMLInputElement>(null);
  const retryFocus = useRef<{ dialog: Element | null } | null>(null);

  const loadHistory = useCallback(
    (retry = false) => {
      if (pending.current !== null) return;
      const request = Symbol();
      pending.current = request;
      setLoad({ kind: retry ? "retrying" : "loading" });
      const finish = (result: HistoryLoad) => {
        if (pending.current !== request) return;
        pending.current = null;
        setLoad(result);
      };
      void refreshRuns().then(
        () => finish({ kind: "ready" }),
        (error: unknown) => finish({ kind: "failed", message: toIpcError(error).message }),
      );
    },
    [refreshRuns],
  );

  useLayoutEffect(() => {
    if (!open) return;
    setQuery("");
    loadHistory();
    return () => {
      pending.current = null;
      retryFocus.current = null;
    };
  }, [loadHistory, open]);

  const retrying = load.kind === "retrying";
  const loading = load.kind === "loading" || retrying;
  const error = load.kind === "failed" ? load.message : null;
  const errorTitle = "Could not load scheduled task history";
  const showsRetry = error !== null || retrying;

  useLayoutEffect(() => {
    const request = retryFocus.current;
    if (!request || loading) return;
    retryFocus.current = null;
    if (load.kind === "ready") capturePickerFocus(filter.current, request.dialog)();
  }, [load.kind, loading]);

  const visibleRuns = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return [...runs]
      .sort((a, b) => {
        const requestedFirst = Number(b.id === requestedRunId) - Number(a.id === requestedRunId);
        return requestedFirst || Date.parse(b.finishedAt) - Date.parse(a.finishedAt);
      })
      .filter((run) => {
        if (!normalized) return true;
        return [run.scheduleName, run.status, run.details, run.startedAt, run.finishedAt]
          .join(" ")
          .toLocaleLowerCase()
          .includes(normalized);
      });
  }, [query, requestedRunId, runs]);

  const nativeSpec = {
    title: "Schedule Task History",
    message:
      error !== null
        ? `${errorTitle}.\n\n${error}`
        : loading
          ? "Loading recent runs of scheduled Sync Database jobs…"
          : runs.length === 0
            ? "No scheduled sync runs yet."
            : `${visibleRuns.length} of ${runs.length} recent scheduled sync runs.`,
    searchDetailsPlaceholder: "Filter by schedule, status, or details…",
    details: visibleRuns.map((run) => ({
      label: `${run.scheduleName} · ${run.status} · ${new Date(run.finishedAt).toLocaleString()}`,
      text: `Started: ${new Date(run.startedAt).toLocaleString()}\nFinished: ${new Date(run.finishedAt).toLocaleString()}\n\n${run.details}`,
    })),
    buttons: [
      ...(showsRetry ? [{ id: "retry", label: "Retry", stayOpen: true, disabled: retrying }] : []),
      { id: "close", label: "Close" },
    ],
    defaultButtonId: showsRetry ? "retry" : "close",
    focusDefaultButton: error !== null,
    width: 760,
    height: 660,
  };

  return (
    <NativePromptGate
      requestId={open ? "sync-task-history" : null}
      spec={nativeSpec}
      onAction={(button) => {
        if (button === "retry" && error !== null) loadHistory(true);
      }}
      onResult={() => onOpenChange(false)}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex h-[min(38rem,calc(100dvh-3rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(680px,calc(100%-2rem))]">
          <DialogHeader className="shrink-0 border-b px-4 py-3 pr-12">
            <DialogTitle className="flex items-center gap-2 text-sm">
              <History aria-hidden className="text-brand-foreground size-4" />
              Schedule Task History
            </DialogTitle>
            <DialogDescription className="text-xs">
              Recent runs of scheduled Sync Database jobs.
            </DialogDescription>
          </DialogHeader>
          <div className="shrink-0 border-b px-4 py-3">
            <Input
              ref={filter}
              aria-label="Filter scheduled task history"
              placeholder="Filter by schedule, status, or details…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-8 text-xs"
            />
          </div>
          {showsRetry && (
            <div className="flex shrink-0 items-center justify-end gap-3 border-b px-4 py-2">
              {error !== null && (
                <FormError className="flex-1" title={error} clamp>
                  {errorTitle}. {error}
                </FormError>
              )}
              <Button
                type="button"
                variant="outline"
                size="xs"
                aria-disabled={retrying || undefined}
                className="aria-disabled:opacity-50"
                onKeyDown={(event) => {
                  if (event.key === "Enter" && (event.repeat || event.nativeEvent.isComposing))
                    event.preventDefault();
                }}
                onClick={(event) => {
                  if (error === null) return;
                  const opener = event.currentTarget;
                  if (opener.ownerDocument.activeElement === opener)
                    retryFocus.current = { dialog: opener.closest('[role="dialog"]') };
                  loadHistory(true);
                }}
              >
                {retrying ? "Retrying…" : "Retry"}
              </Button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && runs.length === 0 ? (
              <p className="text-muted-foreground px-4 py-8 text-center text-xs">
                Loading task history…
              </p>
            ) : visibleRuns.length === 0 ? (
              (error === null || runs.length > 0) && (
                <p className="text-muted-foreground px-4 py-8 text-center text-xs">
                  {runs.length === 0
                    ? "No scheduled sync runs yet."
                    : "No task runs match this filter."}
                </p>
              )
            ) : (
              <ol aria-label="Scheduled task runs" className="divide-border divide-y">
                {visibleRuns.map((run) => (
                  <li key={run.id} className="space-y-1.5 px-4 py-3">
                    <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
                      <span className="truncate text-xs font-medium">{run.scheduleName}</span>
                      <span className="text-muted-foreground text-[10px]">
                        <time dateTime={run.startedAt}>
                          {new Date(run.startedAt).toLocaleString()}
                        </time>
                      </span>
                    </div>
                    <p className="text-muted-foreground flex items-center gap-2 text-[10px]">
                      <span
                        className={cn(
                          "font-medium capitalize",
                          run.status === "success"
                            ? "text-success"
                            : run.status === "failed"
                              ? "text-destructive"
                              : "text-warning",
                        )}
                      >
                        {run.status}
                      </span>
                      <span aria-hidden>·</span>
                      <span className="break-words whitespace-pre-wrap">{run.details}</span>
                    </p>
                  </li>
                ))}
              </ol>
            )}
          </div>
        </DialogContent>
      </Dialog>
    </NativePromptGate>
  );
}
