import { useEffect, useMemo, useState } from "react";
import { History } from "lucide-react";
import { toast } from "sonner";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { useSyncScheduleStore } from "./syncScheduleStore";

export function SyncTaskHistoryDialog({
  open,
  onOpenChange,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const runs = useSyncScheduleStore((state) => state.runs);
  const refreshRuns = useSyncScheduleStore((state) => state.refreshRuns);
  const [query, setQuery] = useState("");
  const [loading, setLoading] = useState(false);

  useEffect(() => {
    if (!open) return;
    let current = true;
    setQuery("");
    setLoading(true);
    void refreshRuns()
      .catch((error: unknown) => {
        toast.error("Could not load scheduled task history", {
          description: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => {
        if (current) setLoading(false);
      });
    return () => {
      current = false;
    };
  }, [open, refreshRuns]);

  const visibleRuns = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    return [...runs]
      .sort((a, b) => Date.parse(b.finishedAt) - Date.parse(a.finishedAt))
      .filter((run) => {
        if (!normalized) return true;
        return [run.scheduleName, run.status, run.details, run.startedAt, run.finishedAt]
          .join(" ")
          .toLocaleLowerCase()
          .includes(normalized);
      });
  }, [query, runs]);

  const nativeSpec = {
    title: "Schedule Task History",
    message: loading
      ? "Loading recent runs of scheduled Sync Database jobs…"
      : runs.length === 0
        ? "No scheduled sync runs yet."
        : `${visibleRuns.length} of ${runs.length} recent scheduled sync runs.`,
    searchDetailsPlaceholder: "Filter by schedule, status, or details…",
    details: visibleRuns.map((run) => ({
      label: `${run.scheduleName} · ${run.status} · ${new Date(run.finishedAt).toLocaleString()}`,
      text: `Started: ${new Date(run.startedAt).toLocaleString()}\nFinished: ${new Date(run.finishedAt).toLocaleString()}\n\n${run.details}`,
    })),
    buttons: [{ id: "close", label: "Close" }],
    defaultButtonId: "close",
    width: 760,
    height: 660,
  };

  return (
    <NativePromptGate
      requestId={open ? "sync-task-history" : null}
      spec={nativeSpec}
      onResult={() => onOpenChange(false)}
    >
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="flex h-[min(38rem,calc(100dvh-3rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(680px,calc(100%-2rem))]">
          <DialogHeader className="shrink-0 border-b px-4 py-3 pr-12">
            <DialogTitle className="flex items-center gap-2 text-sm">
              <History aria-hidden className="text-brand size-4" />
              Schedule Task History
            </DialogTitle>
            <DialogDescription className="text-xs">
              Recent runs of scheduled Sync Database jobs.
            </DialogDescription>
          </DialogHeader>
          <div className="shrink-0 border-b px-4 py-3">
            <Input
              aria-label="Filter scheduled task history"
              placeholder="Filter by schedule, status, or details…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              className="h-8 text-xs"
            />
          </div>
          <div className="min-h-0 flex-1 overflow-y-auto">
            {loading && runs.length === 0 ? (
              <p className="text-muted-foreground px-4 py-8 text-center text-xs">
                Loading task history…
              </p>
            ) : visibleRuns.length === 0 ? (
              <p className="text-muted-foreground px-4 py-8 text-center text-xs">
                {runs.length === 0
                  ? "No scheduled sync runs yet."
                  : "No task runs match this filter."}
              </p>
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
