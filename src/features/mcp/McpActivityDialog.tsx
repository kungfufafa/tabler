import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Activity, RotateCw, Trash2 } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
import { Input } from "@/components/ui/input";
import { formatDuration } from "@/lib/format/time";
import { ipc, toIpcError, type HistoryEntry } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { cn } from "@/lib/utils";
import { HISTORY_KEY } from "@/features/editor/historyGroups";

const EMPTY_ENTRIES: readonly HistoryEntry[] = [];

function resultLabel(entry: HistoryEntry): string | null {
  if (entry.affected !== null) return `${entry.affected.toLocaleString()} affected`;
  if (entry.rowCount !== null) return `${entry.rowCount.toLocaleString()} rows`;
  return null;
}

function activityTitle(entry: HistoryEntry): string {
  if (entry.source !== "mcp-activity") return "SQL statement";
  return entry.sql.split("\n", 1)[0]?.replace(/^Tool call: /, "") || "Tool call";
}

function activitySummary(entry: HistoryEntry): string {
  if (entry.source !== "mcp-activity") return entry.sql.replace(/\s+/g, " ");
  return entry.sql.split("\n").slice(1).join(" ") || "No safe arguments";
}

export function McpActivityDialog({
  open,
  onOpenChange,
  windowed = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  windowed?: boolean;
}) {
  const queryClient = useQueryClient();
  const [search, setSearch] = useState("");
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);
  const query = useQuery({
    queryKey: [...HISTORY_KEY, "mcp-activity"],
    queryFn: () => ipc.history.listMcp({ limit: 1000 }),
    enabled: open,
    staleTime: 0,
    refetchOnWindowFocus: false,
  });
  const { refetch } = query;
  const clear = useMutation({
    mutationFn: () => ipc.history.clearMcp(),
    onSuccess: (count) => {
      setConfirmClear(false);
      setSelectedId(null);
      void queryClient.invalidateQueries({ queryKey: HISTORY_KEY });
      toast.success(count === 0 ? "MCP activity is already empty" : "MCP activity cleared");
    },
    onError: (error: unknown) =>
      toast.error("Could not clear MCP activity", { description: toIpcError(error).message }),
  });
  const entries = query.data ?? EMPTY_ENTRIES;
  const visibleEntries = useMemo(() => {
    const needle = search.trim().toLocaleLowerCase();
    if (!needle) return entries;
    return entries.filter((entry) =>
      [entry.connectionName, entry.database, entry.sql, entry.error]
        .filter(Boolean)
        .join(" ")
        .toLocaleLowerCase()
        .includes(needle),
    );
  }, [entries, search]);
  const selected = visibleEntries.find((entry) => entry.id === selectedId) ?? visibleEntries[0];

  useEffect(() => {
    if (open) {
      setSearch("");
      setSelectedId(null);
    }
  }, [open]);

  useEffect(() => {
    if (!open || !windowed) return;
    let disposed = false;
    const refresh = () => {
      if (!disposed) void refetch({ cancelRefetch: false });
    };
    window.addEventListener("focus", refresh);
    const listener = listenWindowEvent("mcp-activity:refresh", refresh).catch((error: unknown) => {
      if (!disposed) console.warn("[mcp-activity] could not listen for refresh", error);
    });
    return () => {
      disposed = true;
      window.removeEventListener("focus", refresh);
      void listener.then((unlisten) => unlisten?.()).catch(() => undefined);
    };
  }, [open, refetch, windowed]);

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent
          showCloseButton={!windowed}
          style={
            windowed
              ? {
                  top: 0,
                  left: 0,
                  transform: "none",
                  width: "100%",
                  maxWidth: "none",
                  height: "100%",
                }
              : undefined
          }
          className={cn(
            "flex flex-col gap-0 overflow-hidden p-0",
            windowed
              ? "h-full rounded-none border-0 shadow-none"
              : "h-[min(42rem,calc(100dvh-3rem))] sm:max-w-[min(900px,calc(100%-2rem))]",
          )}
        >
          <DialogHeader className="shrink-0 border-b px-4 py-3 pr-12">
            <DialogTitle className="flex items-center gap-2 text-sm">
              <Activity aria-hidden className="text-brand-foreground size-4" />
              MCP Activity
            </DialogTitle>
            <DialogDescription className="text-xs">
              Recent MCP tool calls and SQL statements. SQL arguments and tool results are not
              copied into tool activity.
            </DialogDescription>
          </DialogHeader>
          <div className="flex shrink-0 items-center gap-2 border-b px-4 py-3">
            <Input
              aria-label="Filter MCP activity"
              placeholder="Filter by client, database, tool, SQL, or error…"
              value={search}
              onChange={(event) => setSearch(event.target.value)}
              className="h-8 min-w-0 text-xs"
            />
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label="Refresh MCP activity"
              title="Refresh"
              onClick={() => void query.refetch()}
              disabled={query.isFetching}
            >
              <RotateCw
                aria-hidden
                className={cn("size-3.5", query.isFetching && "animate-spin")}
              />
            </Button>
            <Button
              variant="ghost"
              size="sm"
              className="text-destructive hover:text-destructive shrink-0"
              onClick={() => setConfirmClear(true)}
              disabled={entries.length === 0 || clear.isPending}
            >
              <Trash2 aria-hidden />
              Clear
            </Button>
          </div>
          {query.error ? (
            <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2 px-5 text-center">
              <p className="text-destructive text-xs">Could not load MCP activity</p>
              <p className="text-muted-foreground max-w-lg text-xs">
                {toIpcError(query.error).message}
              </p>
              <Button variant="outline" size="sm" onClick={() => void query.refetch()}>
                Retry
              </Button>
            </div>
          ) : query.isLoading ? (
            <p className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center px-4 text-xs">
              Loading MCP activity…
            </p>
          ) : entries.length === 0 ? (
            <p className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center px-4 text-xs">
              No MCP activity yet.
            </p>
          ) : visibleEntries.length === 0 ? (
            <p className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center px-4 text-xs">
              No MCP activity matches this filter.
            </p>
          ) : (
            <div className="grid min-h-0 flex-1 grid-cols-1 divide-y sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)] sm:divide-x sm:divide-y-0">
              <div aria-label="Recent MCP activity" className="min-h-0 overflow-y-auto">
                <ol className="divide-border divide-y">
                  {visibleEntries.map((entry) => (
                    <li key={entry.id}>
                      <button
                        type="button"
                        aria-pressed={selected?.id === entry.id}
                        onClick={() => setSelectedId(entry.id)}
                        className={cn(
                          "hover:bg-accent/60 focus-visible:ring-ring w-full space-y-1.5 px-3 py-2.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset",
                          selected?.id === entry.id && "bg-accent",
                        )}
                      >
                        <span className="flex items-center justify-between gap-3">
                          <span className="truncate text-xs font-medium">
                            {entry.connectionName}
                            {entry.database ? ` / ${entry.database}` : ""}
                          </span>
                          <time
                            dateTime={entry.startedAt}
                            className="text-muted-foreground shrink-0 text-[10px] tabular-nums"
                          >
                            {new Date(entry.startedAt).toLocaleString()}
                          </time>
                        </span>
                        <span className="text-muted-foreground block truncate text-[10px]">
                          <span className="mr-1.5 font-medium">
                            {entry.source === "mcp-activity" ? "Tool call" : "SQL"}
                          </span>
                          <span className="font-mono">{activityTitle(entry)}</span>
                          {entry.source === "mcp-activity" && (
                            <span className="ml-1.5 font-mono">{activitySummary(entry)}</span>
                          )}
                        </span>
                        <span className="text-muted-foreground flex items-center gap-2 text-[10px]">
                          <span className={entry.success ? "text-success" : "text-destructive"}>
                            {entry.success ? "Success" : "Failed"}
                          </span>
                          {entry.durationMs !== null && (
                            <span>{formatDuration(entry.durationMs)}</span>
                          )}
                          {resultLabel(entry) && <span>{resultLabel(entry)}</span>}
                        </span>
                      </button>
                    </li>
                  ))}
                </ol>
              </div>
              <div className="min-h-0 overflow-y-auto p-4">
                {selected ? (
                  <div className="space-y-3">
                    <div>
                      <h3 className="text-xs font-medium">
                        {selected.source === "mcp-activity"
                          ? "Tool request (safe fields only)"
                          : "SQL statement"}
                      </h3>
                      <pre className="bg-muted mt-2 max-h-72 overflow-auto rounded-md p-3 font-mono text-[11px] break-words whitespace-pre-wrap">
                        {selected.sql}
                      </pre>
                    </div>
                    {selected.error && (
                      <div>
                        <h3 className="text-destructive text-xs font-medium">Error</h3>
                        <p className="text-muted-foreground mt-1 text-xs whitespace-pre-wrap">
                          {selected.error}
                        </p>
                      </div>
                    )}
                    <dl className="text-muted-foreground grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[10px]">
                      <dt>Time</dt>
                      <dd>{new Date(selected.startedAt).toLocaleString()}</dd>
                      <dt>Connection</dt>
                      <dd>{selected.connectionName}</dd>
                      {selected.database && (
                        <>
                          <dt>Database</dt>
                          <dd>{selected.database}</dd>
                        </>
                      )}
                      {selected.durationMs !== null && (
                        <>
                          <dt>Duration</dt>
                          <dd>{formatDuration(selected.durationMs)}</dd>
                        </>
                      )}
                      {resultLabel(selected) && (
                        <>
                          <dt>Result</dt>
                          <dd>{resultLabel(selected)}</dd>
                        </>
                      )}
                    </dl>
                  </div>
                ) : null}
              </div>
            </div>
          )}
        </DialogContent>
      </Dialog>
      <NativePromptGate
        requestId={confirmClear ? "clear-mcp-activity" : null}
        spec={
          confirmClear
            ? {
                title: "Clear MCP activity?",
                message:
                  "This permanently removes MCP tool activity and SQL statements. Query history from the SQL editor stays untouched.",
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: "Cancel", variant: "outline" },
                  { id: "clear", label: "Clear MCP Activity", variant: "destructive" },
                ],
                width: 460,
                height: 250,
              }
            : null
        }
        onResult={(result) => {
          setConfirmClear(false);
          if (result?.buttonId === "clear") clear.mutate();
        }}
      >
        <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
          <AlertDialogContent>
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">Clear MCP activity?</AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                This permanently removes MCP tool activity and SQL statements. Query history from
                the SQL editor stays untouched.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={clear.isPending}>Cancel</AlertDialogCancel>
              <AlertDialogAction
                variant="destructive"
                disabled={clear.isPending}
                onClick={(event) => {
                  event.preventDefault();
                  clear.mutate();
                }}
              >
                Clear MCP Activity
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </>
  );
}
