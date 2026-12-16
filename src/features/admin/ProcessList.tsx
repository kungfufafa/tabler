import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, RefreshCw, Server, TriangleAlert } from "lucide-react";
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type MouseEvent,
} from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { QuietStatus } from "@/components/QuietLoading";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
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
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { guardExecution } from "@/features/safety/guard";
import { useUiText } from "@/lib/i18n/messages";
import { ipc, type Driver, type KillScope, type ProcessRow } from "@/lib/ipc";
import { formatCombo, isMac } from "@/lib/keys/combo";
import { cn } from "@/lib/utils";
import { adminKeys, PROCESS_REFRESH_MS } from "./keys";
import { NativeSelect } from "./parts";
import {
  cellText,
  clickSelection,
  filterProcesses,
  killSummary,
  processColumns,
  processDatabases,
  sortProcesses,
  type ProcessColumnId,
  type ProcessSort,
} from "./processes";
import { errorInfo } from "./run";

/** Tools ▸ Process List… (⌘.): the server's sessions, with Kill Query / Kill Connection. */
export function ProcessListDialog({
  connectionId,
  driver,
  connectionName,
  onClose,
}: {
  connectionId: string;
  driver: Driver;
  connectionName: string;
  onClose: () => void;
}) {
  const t = useUiText();
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[min(680px,calc(100dvh-4rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(1120px,calc(100%-2rem))]">
        <DialogHeader className="shrink-0 gap-1 border-b px-4 py-3 pr-12">
          <DialogTitle className="text-sm">{t("Running Queries")}</DialogTitle>
          <DialogDescription className="truncate text-xs">{connectionName}</DialogDescription>
        </DialogHeader>
        {driver === "sqlite" ? (
          <EmptyState
            icon={Server}
            title={t("Process list is not available")}
            description={t("SQLite runs inside Tabler: it has no server sessions to list or kill.")}
          />
        ) : (
          <ProcessListBody connectionId={connectionId} driver={driver} />
        )}
      </DialogContent>
    </Dialog>
  );
}

interface KillRequest {
  scope: KillScope;
  targets: ProcessRow[];
}

function processSelectionKey({ id, user, client, database, application }: ProcessRow): string {
  return JSON.stringify([id, user, client, database, application]);
}

/** Compare the available session identity and, for Kill Query, the observed statement. */
function killTargetsMatch({ scope, targets }: KillRequest, rows: readonly ProcessRow[] = []) {
  const byId = new Map(rows.map((row) => [row.id, row]));
  return targets.every((target) => {
    const row = byId.get(target.id);
    if (!row || processSelectionKey(row) !== processSelectionKey(target)) return false;
    if (scope === "connection") return true;
    return (
      row.query === target.query &&
      row.command === target.command &&
      row.startedAt === target.startedAt &&
      // MySQL has no query start timestamp, but a shorter duration can reveal a restart.
      (row.startedAt !== null ||
        row.durationMs === null ||
        target.durationMs === null ||
        row.durationMs >= target.durationMs)
    );
  });
}

function ProcessListBody({ connectionId, driver }: { connectionId: string; driver: Driver }) {
  const t = useUiText();
  const qc = useQueryClient();
  const [auto, setAuto] = useState(false);
  const [hideIdle, setHideIdle] = useState(false);
  const [database, setDatabase] = useState<string | null>(null);
  const [sort, setSort] = useState<ProcessSort>({ column: "id", desc: false });
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [anchor, setAnchor] = useState<string | null>(null);
  const [confirm, setConfirm] = useState<KillRequest | null>(null);
  const [killing, setKilling] = useState(false);
  const lifetime = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    const controller = new AbortController();
    lifetime.current = controller;
    return () => controller.abort();
  }, []);

  const listKey = adminKeys.processes(connectionId);
  const list = useQuery({
    queryKey: listKey,
    queryFn: () => ipc.admin.processes(connectionId),
    refetchInterval: auto ? PROCESS_REFRESH_MS : false,
    refetchOnWindowFocus: false,
    gcTime: 0,
    retry: false,
  });
  const columns = processColumns(driver);
  const all = useMemo(() => list.data ?? [], [list.data]);
  const databases = useMemo(() => processDatabases(all), [all]);
  const rows = useMemo(() => {
    if (list.isError) return [];
    return sortProcesses(filterProcesses(all, { database, hideIdle }), sort).map((row) => ({
      row,
      key: processSelectionKey(row),
    }));
  }, [all, database, hideIdle, list.isError, sort]);
  const keys = useMemo(() => rows.map(({ key }) => key), [rows]);
  // A refresh can reuse a process ID for a different session.
  const picked = rows.filter(({ key }) => selected.has(key)).map(({ row }) => row);
  const focused = rows.find(({ key }) => key === anchor)?.row;
  useLayoutEffect(() => {
    if (list.isError) setConfirm(null);
    if (!list.isSuccess) return;
    const visible = new Set(keys);
    setSelected((current) => {
      const remaining = [...current].filter((key) => visible.has(key));
      return remaining.length === current.size ? current : new Set(remaining);
    });
    setAnchor((current) => (current !== null && visible.has(current) ? current : null));
  }, [keys, list.isError, list.isSuccess]);

  const requestKill = (scope: KillScope) => {
    if (picked.length > 0 && !killing) setConfirm({ scope, targets: picked });
  };

  const reportChangedTargets = () =>
    toast.error(t("Could not kill"), {
      description: t("The selected processes changed. Review the list and try again."),
    });

  const onRowClick = (e: MouseEvent, key: string) => {
    const toggle = isMac ? e.metaKey : e.ctrlKey;
    setSelected(clickSelection(keys, selected, anchor, key, { toggle, range: e.shiftKey }));
    if (!e.shiftKey) setAnchor(key);
  };

  // A right-click on a row outside the selection acts on that row alone, as in the sidebar.
  const onRowContextMenu = (key: string) => {
    if (selected.has(key)) return;
    setSelected(new Set([key]));
    setAnchor(key);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    // A row's context menu is portaled but still bubbles its keys here through React: arrows
    // that move in the menu must not move the selection the menu is about to act on.
    if (!(e.target instanceof Node) || !e.currentTarget.contains(e.target)) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    if (mod && e.key.toLowerCase() === "a") {
      e.preventDefault();
      setSelected(new Set(keys));
      return;
    }
    // Delete asks to kill the selected queries, through the usual confirmation. Kill Connection
    // stays on the menu and the footer only: it is too destructive for a single key.
    if ((e.key === "Delete" || e.key === "Backspace") && !mod && !e.shiftKey && !e.altKey) {
      e.preventDefault();
      requestKill("query");
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    const at = anchor === null ? -1 : keys.indexOf(anchor);
    const next =
      keys[Math.max(0, Math.min(keys.length - 1, at + (e.key === "ArrowDown" ? 1 : -1)))];
    if (next === undefined) return;
    setAnchor(next);
    setSelected(new Set([next]));
  };

  const toggleSort = (column: ProcessColumnId) =>
    setSort((s) => (s.column === column ? { column, desc: !s.desc } : { column, desc: false }));

  const kill = async (request: KillRequest) => {
    const { scope } = request;
    const targets = request.targets.map((r) => r.id);
    const signal = lifetime.current?.signal;
    const before = qc.getQueryState<ProcessRow[]>(listKey);
    if (
      targets.length === 0 ||
      killing ||
      !signal ||
      signal.aborted ||
      before?.status !== "success"
    )
      return;
    setConfirm(null);
    if (!killTargetsMatch(request, before.data)) {
      reportChangedTargets();
      return;
    }
    setKilling(true);
    const label =
      targets.length === 1
        ? t(
            scope === "query"
              ? "Kill the query of process {id}"
              : "Kill the connection of process {id}",
            { id: targets[0] ?? "" },
          )
        : t(
            scope === "query"
              ? "Kill the query of {count} processes"
              : "Kill the connection of {count} processes",
            { count: String(targets.length) },
          );
    let dispatched = false;
    try {
      const approved = await guardExecution(
        connectionId,
        { kind: "operation", label, write: true },
        signal,
      );
      if (!approved || signal.aborted) return;
      const current = qc.getQueryState<ProcessRow[]>(listKey);
      if (current?.status !== "success" || current.errorUpdateCount !== before.errorUpdateCount) {
        toast.error(t("Could not kill"), {
          description: t("The process list could not be refreshed. Review the list and try again."),
        });
        return;
      }
      if (!killTargetsMatch(request, current.data)) {
        reportChangedTargets();
        return;
      }
      dispatched = true;
      const outcomes = await ipc.admin.kill(connectionId, targets, scope);
      const summary = killSummary(outcomes, scope, t);
      const description = summary.failed.map((f) => `${f.id}: ${f.message}`).join("\n");
      if (summary.failed.length === 0) toast.success(summary.title);
      else toast.error(summary.title, { description });
    } catch (e) {
      if (dispatched || !signal.aborted)
        toast.error(t("Could not kill"), { description: errorInfo(e).message });
    } finally {
      if (!signal.aborted) setKilling(false);
      if (dispatched) {
        const affected = { queryKey: listKey, exact: true };
        // A reopened list may have started reading before the kill finished.
        await qc.cancelQueries(affected);
        void qc.invalidateQueries(affected);
      }
    }
  };

  return (
    <>
      <div className="border-border flex h-10 shrink-0 items-center gap-3 border-b px-3 text-xs">
        <label className="flex items-center gap-1.5 whitespace-nowrap">
          <span className="text-muted-foreground">{t("Database")}</span>
          <NativeSelect
            aria-label={t("Database filter")}
            value={database ?? ""}
            onChange={(e) => setDatabase(e.target.value === "" ? null : e.target.value)}
            className="w-40"
          >
            <option value="">{t("All databases")}</option>
            {databases.map((d) => (
              <option key={d} value={d}>
                {d}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="flex h-7 items-center gap-2 whitespace-nowrap">
          <Checkbox checked={hideIdle} onCheckedChange={(v) => setHideIdle(v === true)} />
          {t("Hide idle")}
        </label>
        <label className="flex h-7 items-center gap-2 whitespace-nowrap">
          <Checkbox checked={auto} onCheckedChange={(v) => setAuto(v === true)} />
          {t("Auto-refresh (2 s)")}
        </label>
        <span className="flex-1" />
        <Button
          variant="outline"
          size="xs"
          onClick={() => void list.refetch()}
          disabled={list.isFetching}
        >
          <RefreshCw />
          {t("Refresh")}
        </Button>
      </div>

      <div
        role="grid"
        aria-label={t("Processes")}
        aria-multiselectable
        tabIndex={0}
        onKeyDown={onKeyDown}
        className="focus-visible:ring-ring min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset"
      >
        {list.isError ? (
          <EmptyState
            icon={TriangleAlert}
            title={t("Could not list the processes")}
            description={errorInfo(list.error).message}
          >
            <Button variant="outline" size="xs" onClick={() => void list.refetch()}>
              {t("Try Again")}
            </Button>
          </EmptyState>
        ) : list.isPending ? (
          <QuietStatus delay={400}>{t("Loading processes")}</QuietStatus>
        ) : (
          <table className="w-full min-w-[900px] table-fixed border-collapse text-xs">
            <colgroup>
              {columns.map((c) => (
                <col key={c.id} className={c.width} />
              ))}
            </colgroup>
            <thead>
              <tr className="text-muted-foreground [&>th]:bg-surface-2 h-7 text-left text-xs [&>th]:sticky [&>th]:top-0 [&>th]:z-10 [&>th]:shadow-[inset_0_-1px_0_var(--color-border)]">
                {columns.map((c) => (
                  <th
                    key={c.id}
                    aria-sort={
                      sort.column === c.id ? (sort.desc ? "descending" : "ascending") : "none"
                    }
                    className="px-0 font-medium"
                  >
                    <button
                      type="button"
                      onClick={() => toggleSort(c.id)}
                      className={cn(
                        "hover:text-foreground focus-visible:ring-ring flex h-7 w-full items-center gap-1 px-2 text-left transition-colors outline-none focus-visible:ring-1 focus-visible:ring-inset",
                        c.numeric && "justify-end",
                      )}
                    >
                      {t(c.label)}
                      {sort.column === c.id &&
                        (sort.desc ? (
                          <ArrowDown aria-hidden className="size-3" />
                        ) : (
                          <ArrowUp aria-hidden className="size-3" />
                        ))}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ row, key }) => (
                <ProcessTableRow
                  key={key}
                  row={row}
                  columns={columns.map((c) => c.id)}
                  numeric={columns.filter((c) => c.numeric).map((c) => c.id)}
                  selected={selected.has(key)}
                  onClick={(e) => onRowClick(e, key)}
                  onContextMenu={() => onRowContextMenu(key)}
                  onKill={requestKill}
                  t={t}
                />
              ))}
              {rows.length === 0 && (
                <tr>
                  <td
                    colSpan={columns.length}
                    className="text-muted-foreground py-6 text-center text-xs"
                  >
                    {t(all.length === 0 ? "No sessions" : "No sessions match the filter")}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        )}
      </div>

      {focused?.query && (
        <div className="border-border bg-surface-2 max-h-24 shrink-0 overflow-auto border-t px-3 py-2">
          <pre className="selectable font-mono text-xs break-words whitespace-pre-wrap">
            {focused.query}
          </pre>
        </div>
      )}

      <DialogFooter className="m-0 shrink-0 items-center">
        <div className="text-muted-foreground min-w-0 flex-1 text-xs tabular-nums">
          {t(rows.length === 1 ? "{count} session" : "{count} sessions", {
            count: String(rows.length),
          })}
          {picked.length > 0 && ` · ${t("{count} selected", { count: String(picked.length) })}`}
        </div>
        <Button
          variant="outline"
          size="sm"
          disabled={picked.length === 0 || killing}
          onClick={() => requestKill("query")}
        >
          {t("Kill Query")}
        </Button>
        <Button
          variant="destructive"
          size="sm"
          disabled={picked.length === 0 || killing}
          onClick={() => requestKill("connection")}
        >
          {t("Kill Connection")}
        </Button>
      </DialogFooter>

      {confirm && !list.isError && (
        <KillConfirm
          driver={driver}
          scope={confirm.scope}
          targets={confirm.targets}
          onCancel={() => setConfirm(null)}
          onConfirm={() => void kill(confirm)}
        />
      )}
    </>
  );
}

function ProcessTableRow({
  row,
  columns,
  numeric,
  selected,
  onClick,
  onContextMenu,
  onKill,
  t,
}: {
  row: ProcessRow;
  columns: ProcessColumnId[];
  numeric: ProcessColumnId[];
  selected: boolean;
  onClick: (e: MouseEvent) => void;
  onContextMenu: () => void;
  onKill: (scope: KillScope) => void;
  t: ReturnType<typeof useUiText>;
}) {
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <tr
          role="row"
          aria-selected={selected}
          data-process={row.id}
          onMouseDown={(e) => {
            // ⇧-click extends the selection; keep the browser from selecting text.
            if (e.shiftKey) e.preventDefault();
          }}
          onClick={onClick}
          onContextMenu={onContextMenu}
          className={cn(
            "border-gridline h-7 cursor-default border-b select-none",
            selected ? "bg-brand-soft" : "hover:bg-row-hover",
          )}
        >
          <ProcessCells row={row} columns={columns} numeric={numeric} t={t} />
        </tr>
      </ContextMenuTrigger>
      <ContextMenuContent>
        <ContextMenuItem onSelect={() => onKill("query")}>
          {t("Kill Query…")}
          <ContextMenuShortcut>{formatCombo(isMac ? "Backspace" : "Delete")}</ContextMenuShortcut>
        </ContextMenuItem>
        <ContextMenuItem variant="destructive" onSelect={() => onKill("connection")}>
          {t("Kill Connection…")}
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          disabled={!row.query}
          onSelect={() => row.query && copyToClipboard(row.query, t)}
        >
          {t("Copy Query")}
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => copyToClipboard(row.id, t)}>
          {t("Copy ID")}
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/** The rows are not selectable text: the menu's Copy items put a query or id on the clipboard. */
function copyToClipboard(text: string, t: ReturnType<typeof useUiText>): void {
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!clip) {
    toast.error(t("Could not copy"));
    return;
  }
  void clip.writeText(text).then(
    () => toast.success(t("Copied")),
    () => toast.error(t("Could not copy")),
  );
}

function ProcessCells({
  row,
  columns,
  numeric,
  t,
}: {
  row: ProcessRow;
  columns: ProcessColumnId[];
  numeric: ProcessColumnId[];
  t: ReturnType<typeof useUiText>;
}) {
  return (
    <>
      {columns.map((c) => {
        const text = cellText(row, c);
        return (
          <td
            key={c}
            title={
              c === "query"
                ? (row.query ?? undefined)
                : c === "duration"
                  ? (row.startedAt ?? undefined)
                  : text
            }
            className={cn(
              "truncate px-2",
              numeric.includes(c) && "text-right tabular-nums",
              (c === "query" || c === "id") && "font-mono",
              c === "query" && !text && "text-null",
            )}
          >
            {c === "id" && row.own && (
              <span
                className="bg-brand-soft text-brand-foreground mr-1 inline-flex h-4 items-center rounded-sm px-1 font-sans text-[10px] leading-none font-medium"
                title={t(
                  row.current
                    ? "The session listing these processes"
                    : "One of Tabler's own sessions",
                )}
              >
                Tabler
              </span>
            )}
            {text || (c === "query" ? "—" : "")}
          </td>
        );
      })}
    </>
  );
}

const KILL_TEXT: Partial<Record<Driver, Record<KillScope, string>>> = {
  postgres: {
    query:
      "pg_cancel_backend asks each session to stop its running statement; the sessions stay connected.",
    connection:
      "pg_terminate_backend ends each session; whatever its open transaction did is rolled back.",
  },
  mysql: {
    query: "KILL QUERY stops each thread's running statement; the connections stay open.",
    connection: "KILL closes each connection; whatever its open transaction did is rolled back.",
  },
  sqlite: { query: "", connection: "" },
};

function KillConfirm({
  driver,
  scope,
  targets,
  onCancel,
  onConfirm,
}: {
  driver: Driver;
  scope: KillScope;
  targets: ProcessRow[];
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const t = useUiText();
  const own = targets.filter((t) => t.own);
  const title =
    targets.length === 1
      ? t(
          scope === "query"
            ? "Kill the query of process {id}?"
            : "Kill the connection of process {id}?",
          { id: targets[0]?.id ?? "" },
        )
      : t(
          scope === "query"
            ? "Kill the queries of {count} processes?"
            : "Kill the connections of {count} processes?",
          { count: String(targets.length) },
        );
  const help = KILL_TEXT[driver]?.[scope];
  const warning =
    own.length > 0
      ? t(
          driver === "mysql"
            ? "Possibly Tabler's own sessions selected: {count}. Stopping them interrupts Tabler, which reconnects on its next query."
            : "Tabler's own sessions selected: {count}. Stopping them interrupts Tabler, which reconnects on its next query.",
          { count: String(own.length) },
        )
      : null;
  return (
    <NativePromptGate
      requestId={`${scope}:${targets.map((target) => target.id).join(":")}`}
      spec={{
        title,
        message: [help ? t(help) : null, warning].filter(Boolean).join("\n\n"),
        defaultButtonId: "confirm",
        buttons: [
          { id: "cancel", label: t("Cancel"), variant: "outline" },
          {
            id: "confirm",
            label: t(scope === "query" ? "Kill Query" : "Kill Connection"),
            variant: "destructive",
          },
        ],
      }}
      onResult={(result) => (result?.buttonId === "confirm" ? onConfirm() : onCancel())}
    >
      <AlertDialog open onOpenChange={(open) => !open && onCancel()}>
        <AlertDialogContent className="data-[size=default]:sm:max-w-md">
          <AlertDialogHeader>
            <AlertDialogTitle className="text-sm">{title}</AlertDialogTitle>
            <AlertDialogDescription className="text-xs">{help && t(help)}</AlertDialogDescription>
          </AlertDialogHeader>
          {own.length > 0 && (
            <p
              role="alert"
              className="border-warning/40 bg-warning/10 flex gap-2 rounded-md border px-2.5 py-2 text-xs"
            >
              <TriangleAlert aria-hidden className="text-warning mt-0.5 size-3.5 shrink-0" />
              <span>{warning}</span>
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel size="sm">{t("Cancel")}</AlertDialogCancel>
            <Button variant="destructive" size="sm" autoFocus onClick={onConfirm}>
              {t(scope === "query" ? "Kill Query" : "Kill Connection")}
            </Button>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </NativePromptGate>
  );
}
