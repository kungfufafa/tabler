import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  CaseSensitive,
  CircleCheck,
  CircleX,
  History,
  Play,
  Regex,
  Search,
  Trash2,
  WholeWord,
} from "lucide-react";
import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { Kbd } from "@/components/Kbd";
import { NativePromptGate } from "@/features/dialogs/NativePromptGate";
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
import { Input } from "@/components/ui/input";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "@/components/ui/sheet";
import { Toggle } from "@/components/ui/toggle";
import { McpBadge } from "@/features/sidebar/McpBadge";
import {
  historyMatcher,
  isMcpEntry,
  readHistorySearchOptions,
  writeHistorySearchOptions,
  type HistorySearchOptions,
} from "@/features/sidebar/historyEntry";
import { formatDuration } from "@/lib/format/time";
import { ipc, toIpcError, type HistoryEntry } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { cn } from "@/lib/utils";
import { focusEditor } from "./editorStates";
import { groupByDay, HISTORY_KEY, timeOfDay } from "./historyGroups";
import { plural, rowsLabel } from "./labels";

const SEARCH_DEBOUNCE_MS = 200;
/** How long a deleted entry can still be brought back with the toast's Undo. */
export const HISTORY_UNDO_MS = 5000;

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

/** The connection and database a query tab runs on. */
export interface HistoryScope {
  profileId: string;
  connectionName: string;
  database: string | null;
}

/** True when running `e` here would hit another connection or database than it was run on. */
function isForeign(e: HistoryEntry, scope: HistoryScope): boolean {
  if (e.profileId !== scope.profileId) return true;
  return Boolean(e.database && scope.database && e.database !== scope.database);
}

function EntryMeta({ e }: { e: HistoryEntry }) {
  const parts = [
    timeOfDay(e.startedAt),
    e.durationMs !== null ? formatDuration(e.durationMs) : null,
    e.database ? `${e.connectionName} / ${e.database}` : e.connectionName,
    e.affected !== null
      ? `${rowsLabel(e.affected)} affected`
      : e.rowCount !== null
        ? rowsLabel(e.rowCount)
        : null,
  ].filter(Boolean);
  return <span className="min-w-0 truncate tabular-nums">{parts.join(" · ")}</span>;
}

/** One of the search options (Match Case / Whole Word / Regex), shown as a toggle in the field. */
function OptionToggle({
  pressed,
  onPressedChange,
  label,
  children,
}: {
  pressed: boolean;
  onPressedChange: (on: boolean) => void;
  label: string;
  children: ReactNode;
}) {
  return (
    <Toggle
      size="sm"
      pressed={pressed}
      onPressedChange={onPressedChange}
      aria-label={label}
      title={label}
      className="text-muted-foreground hover:bg-accent data-[state=on]:bg-brand-soft data-[state=on]:text-brand h-5 min-w-5 rounded px-0.5 [&_svg:not([class*='size-'])]:size-3.5"
    >
      {children}
    </Toggle>
  );
}

const isTextField = (el: HTMLElement) =>
  el.closest("input, textarea, [contenteditable='true']") !== null;

/**
 * History: every statement the backend recorded, newest first, grouped by day. A click only selects
 * the entry; a double-click (or Enter) inserts the SQL at the cursor and NEVER runs it; ⌘↩ (or the
 * entry's Run button) runs it. The search field drives the list as a combobox (arrows, Enter, ⌘↩)
 * and has the History pane's options (Match Case, Whole Word, Regex; remembered and shared with
 * the pane); ⌘⌫ deletes the active entry while the list itself has focus.
 */
export function HistorySheet({
  tabId,
  open,
  onOpenChange,
  onInsert,
  onRun,
  scope,
}: {
  tabId: string;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onInsert: (sql: string) => void;
  onRun: (sql: string) => void;
  /** The tab's connection: the list defaults to it, and only its entries run from here. */
  scope?: HistoryScope;
}) {
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [allConnections, setAllConnections] = useState(false);
  const scoped = scope && !allConnections ? scope : null;
  const profileId = scoped?.profileId ?? null;
  const [options, setOptionsState] = useState(readHistorySearchOptions);
  const term = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
  const needle = search.trim();
  const typedMatcher = historyMatcher(needle, options);
  const invalidRegex = typedMatcher === "invalid";
  const history = useQuery({
    queryKey: [...HISTORY_KEY, term, options, profileId],
    queryFn: () => ipc.history.list({ profileId, search: term || null, limit: 200, ...options }),
    enabled: open && historyMatcher(term, options) !== "invalid",
    placeholderData: (prev) => prev,
  });
  /** Entries deleted in the sheet but still undoable: hidden now, deleted when the toast ends. */
  const [undoable, setUndoable] = useState<ReadonlySet<number>>(() => new Set());
  // The fetch is debounced and keeps showing the previous list until the new one lands. Filter by
  // what is typed right now, so the rows on screen (and the one Enter / ⌘↩ acts on) always match.
  const entries = useMemo(
    () =>
      typedMatcher === "invalid"
        ? []
        : (history.data ?? []).filter(
            (e) =>
              !undoable.has(e.id) &&
              // This connection's list is the current database's: statements of its others hide.
              !(scoped?.database && e.database && e.database !== scoped.database) &&
              (typeof typedMatcher !== "function" || typedMatcher(e.sql)),
          ),
    // The matcher is rebuilt each render; what it depends on is listed instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [history.data, needle, options, undoable, scoped?.profileId, scoped?.database],
  );
  const setOptions = (patch: Partial<HistorySearchOptions>) =>
    setOptionsState((o) => {
      const next = { ...o, ...patch };
      writeHistorySearchOptions(next);
      return next;
    });
  // The History pane may have changed them since the sheet last opened.
  useEffect(() => {
    if (open) setOptionsState(readHistorySearchOptions());
  }, [open]);
  const settled = term === search.trim() && !history.isPlaceholderData;
  const groups = useMemo(() => groupByDay(entries), [entries]);
  const [activeIndex, setActiveIndex] = useState(0);
  const active = Math.max(0, Math.min(activeIndex, entries.length - 1));
  const listRef = useRef<HTMLDivElement>(null);
  /** An entry was picked and the sheet is closing: ignore the clicks that trail behind. */
  const closing = useRef(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const listboxId = useId();
  const optionId = (e: HistoryEntry) => `${listboxId}-entry-${e.id}`;
  const activeEntry = entries[active];
  const activeDescendant = activeEntry ? optionId(activeEntry) : undefined;

  useEffect(() => setActiveIndex(0), [needle, options, open]);
  useEffect(() => {
    if (open) closing.current = false;
  }, [open]);
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);

  const invalidate = () => void qc.invalidateQueries({ queryKey: HISTORY_KEY });
  const remove = useMutation({
    mutationFn: (ids: number[]) => ipc.history.delete(ids),
    onSuccess: invalidate,
    onError: (e) =>
      toast.error("Could not delete the entry", { description: toIpcError(e).message }),
  });
  /** Deletes waiting for their Undo window to end, by entry id. */
  const pendingDeletes = useRef(new Map<number, ReturnType<typeof setTimeout>>());
  const commitDelete = (id: number) => {
    const timer = pendingDeletes.current.get(id);
    if (timer === undefined) return;
    clearTimeout(timer);
    pendingDeletes.current.delete(id);
    remove.mutate([id], {
      onSettled: () =>
        setUndoable((prev) => {
          const next = new Set(prev);
          next.delete(id);
          return next;
        }),
    });
  };
  const commitDeleteRef = useRef(commitDelete);
  commitDeleteRef.current = commitDelete;
  // A delete still in its Undo window when the editor goes away is kept, not forgotten.
  useEffect(() => {
    const pending = pendingDeletes.current;
    return () => {
      for (const id of [...pending.keys()]) commitDeleteRef.current(id);
    };
  }, []);
  /**
   * One entry (the trash icon, ⌘⌫): it leaves the list at once and is deleted when the toast's
   * Undo window ends, so a slip of the mouse is not permanent.
   */
  const deleteEntry = (e: HistoryEntry) => {
    if (pendingDeletes.current.has(e.id)) return;
    setUndoable((prev) => new Set(prev).add(e.id));
    pendingDeletes.current.set(
      e.id,
      setTimeout(() => commitDeleteRef.current(e.id), HISTORY_UNDO_MS),
    );
    toast.message("Deleted the history entry", {
      duration: HISTORY_UNDO_MS,
      action: {
        label: "Undo",
        onClick: () => {
          const timer = pendingDeletes.current.get(e.id);
          if (timer === undefined) return;
          clearTimeout(timer);
          pendingDeletes.current.delete(e.id);
          setUndoable((prev) => {
            const next = new Set(prev);
            next.delete(e.id);
            return next;
          });
        },
      },
    });
  };
  const clear = useMutation({
    mutationFn: () => ipc.history.clear(null),
    onSuccess: () => {
      invalidate();
      toast.message("Query history cleared");
    },
    onError: (e) => toast.error("Could not clear history", { description: toIpcError(e).message }),
  });

  /** Closes the sheet and inserts / runs the entry, once: later clicks of the gesture are ignored. */
  const pick = (e: HistoryEntry | undefined, then: (sql: string) => void) => {
    if (!e || closing.current) return;
    closing.current = true;
    onOpenChange(false);
    then(e.sql);
  };
  const insert = (e: HistoryEntry | undefined) => pick(e, onInsert);
  const run = (e: HistoryEntry | undefined) => {
    if (!e || !scope || !isForeign(e, scope)) return pick(e, onRun);
    // Another connection's (or database's) statement never runs on this tab unseen: it lands in
    // the editor, to read and run on purpose.
    const source = e.database ? `${e.connectionName} / ${e.database}` : e.connectionName;
    const target = scope.database
      ? `${scope.connectionName} / ${scope.database}`
      : scope.connectionName;
    pick(e, onInsert);
    toast.message(`Inserted without running: it ran on ${source}`, {
      description: `This tab is connected to ${target}.`,
    });
  };

  const onKeyDown = (ev: KeyboardEvent<HTMLElement>) => {
    const target = ev.target as HTMLElement;
    // Buttons (delete, clear, close) handle their own keys.
    if (target.closest("button")) return;
    const mod = ev.metaKey || ev.ctrlKey;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const delta = ev.key === "ArrowDown" ? 1 : -1;
      setActiveIndex(Math.max(0, Math.min(entries.length - 1, active + delta)));
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (mod) run(activeEntry);
      else insert(activeEntry);
    } else if (ev.key === "Backspace" && mod) {
      // In the search field ⌘⌫ deletes the typed text; only the focused list deletes entries.
      if (isTextField(target) || !activeEntry) return;
      ev.preventDefault();
      deleteEntry(activeEntry);
    }
  };

  let index = 0;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-[460px] max-w-full flex-col gap-0 p-0 sm:max-w-[460px]"
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          focusEditor(tabId);
        }}
        onKeyDown={onKeyDown}
      >
        <SheetHeader className="gap-1 border-b px-4 py-3">
          {/* pr-8 keeps the title clear of the sheet's close X; the search field runs full width. */}
          <SheetTitle className="flex items-center gap-2 pr-8 text-sm">
            <History aria-hidden className="text-brand size-4 shrink-0" /> Query History
          </SheetTitle>
          <SheetDescription className="text-xs">
            Double-click or <Kbd combo="Enter" className="mx-0.5 align-middle" /> inserts at the
            cursor, <Kbd combo="Mod+Enter" className="mx-0.5 align-middle" /> runs.
          </SheetDescription>
          <div className="relative mt-2">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              autoFocus
              role="combobox"
              aria-controls={listboxId}
              aria-expanded={entries.length > 0}
              aria-autocomplete="list"
              aria-activedescendant={activeDescendant}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={options.regex ? "Search SQL (regex)" : "Search SQL"}
              aria-label="Search history"
              aria-invalid={invalidRegex || undefined}
              className="h-7 rounded-md pr-20 pl-7 text-xs md:text-xs"
            />
            <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-px">
              <OptionToggle
                pressed={options.matchCase}
                onPressedChange={(on) => setOptions({ matchCase: on })}
                label="Match Case"
              >
                <CaseSensitive />
              </OptionToggle>
              <OptionToggle
                pressed={options.wholeWord}
                onPressedChange={(on) => setOptions({ wholeWord: on })}
                label="Whole Word"
              >
                <WholeWord />
              </OptionToggle>
              <OptionToggle
                pressed={options.regex}
                onPressedChange={(on) => setOptions({ regex: on })}
                label="Regex"
              >
                <Regex />
              </OptionToggle>
            </div>
          </div>
          {scope && (
            <div className="mt-1 flex items-center gap-2 text-xs">
              <span className="text-muted-foreground min-w-0 truncate">
                {allConnections
                  ? "Showing every connection"
                  : `Showing ${scope.connectionName}${scope.database ? ` / ${scope.database}` : ""}`}
              </span>
              <Toggle
                size="sm"
                pressed={allConnections}
                onPressedChange={setAllConnections}
                aria-label="All connections"
                className="data-[state=on]:bg-brand-soft data-[state=on]:text-brand ml-auto h-6 px-2 text-xs"
              >
                All connections
              </Toggle>
            </div>
          )}
        </SheetHeader>

        <div
          ref={listRef}
          id={listboxId}
          className="focus-visible:ring-ring min-h-0 flex-1 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset"
          role="listbox"
          aria-label="History"
          tabIndex={0}
          aria-activedescendant={activeDescendant}
        >
          {invalidRegex ? (
            <EmptyState
              title="Invalid regular expression"
              description="Fix the pattern, or turn Regex off."
            />
          ) : history.isError ? (
            <EmptyState title="Could not load the history" description={history.error.message} />
          ) : entries.length === 0 && settled && !history.isPending ? (
            <EmptyState
              icon={History}
              title={term ? "No matches" : "No history yet"}
              description={
                term ? `Nothing you ran contains “${term}”.` : "Statements you run appear here."
              }
            />
          ) : (
            groups.map((g) => (
              <div key={g.key} role="group" aria-labelledby={`${listboxId}-day-${g.key}`}>
                <div
                  id={`${listboxId}-day-${g.key}`}
                  aria-hidden
                  className="bg-surface-2/95 text-muted-foreground border-border sticky top-0 z-[1] border-b px-4 py-1 text-xs font-medium backdrop-blur"
                >
                  {g.label}
                </div>
                {g.entries.map((e) => {
                  const i = index++;
                  const selected = i === active;
                  return (
                    <div
                      key={e.id}
                      id={optionId(e)}
                      role="option"
                      aria-selected={selected}
                      data-index={i}
                      className={cn(
                        "group border-gridline cursor-pointer border-b px-4 py-2",
                        selected ? "bg-brand-soft" : "hover:bg-row-hover",
                      )}
                      // A click selects; the double-click inserts (it never runs the statement).
                      onClick={() => {
                        if (!closing.current) setActiveIndex(i);
                      }}
                      onDoubleClick={() => insert(e)}
                    >
                      <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
                        {e.success ? (
                          <CircleCheck
                            className="text-success size-3 shrink-0"
                            aria-label="Succeeded"
                          />
                        ) : (
                          <CircleX className="text-error size-3 shrink-0" aria-label="Failed" />
                        )}
                        <EntryMeta e={e} />
                        {e.source === "explain" && (
                          <span className="border-border text-muted-foreground inline-flex h-4 shrink-0 items-center rounded-sm border px-1 text-[10px] leading-none font-medium">
                            explain
                          </span>
                        )}
                        {isMcpEntry(e) && <McpBadge />}
                        {/* Pointer only: from the keyboard, ⌘↩ runs and ⌘⌫ deletes the active entry. */}
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-hidden
                          data-testid="history-run"
                          title={`Run (${formatCombo("Mod+Enter")})`}
                          className="hover:text-foreground ml-auto shrink-0 opacity-0 transition-colors group-hover:opacity-100"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            run(e);
                          }}
                        >
                          <Play className="size-3.5" />
                        </button>
                        <button
                          type="button"
                          tabIndex={-1}
                          aria-hidden
                          title={`Delete entry (${formatCombo("Mod+Backspace")})`}
                          className="hover:text-error shrink-0 opacity-0 transition-colors group-hover:opacity-100"
                          onClick={(ev) => {
                            ev.stopPropagation();
                            deleteEntry(e);
                          }}
                        >
                          <Trash2 className="size-3.5" />
                        </button>
                      </div>
                      <pre className="text-foreground mt-1 line-clamp-3 font-mono text-[11.5px] leading-4 break-words whitespace-pre-wrap">
                        {e.sql}
                      </pre>
                      {!e.success && e.error && (
                        <div className="text-error mt-0.5 truncate text-xs" title={e.error}>
                          {e.error}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))
          )}
        </div>

        <SheetFooter className="bg-muted/50 text-muted-foreground mt-0 shrink-0 flex-row items-center justify-end border-t text-xs">
          <span className="tabular-nums">
            {entries.length === 200
              ? "Latest 200 entries"
              : plural(entries.length, "entry", "entries")}
          </span>
          <span className="flex-1" />
          <Button
            variant="outline"
            size="sm"
            disabled={entries.length === 0 || clear.isPending}
            onClick={() => setConfirmClear(true)}
          >
            <Trash2 /> Clear All…
          </Button>
        </SheetFooter>
      </SheetContent>

      <NativePromptGate
        requestId={confirmClear ? "clear-query-history" : null}
        spec={
          confirmClear
            ? {
                title: "Clear query history?",
                message:
                  "Every recorded statement, for all connections, is deleted. This cannot be undone.",
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: "Cancel", variant: "outline" },
                  { id: "clear", label: "Clear History", variant: "destructive" },
                ],
              }
            : null
        }
        onResult={(result) => {
          setConfirmClear(false);
          if (result?.buttonId === "clear") clear.mutate();
        }}
      >
        <AlertDialog open={confirmClear} onOpenChange={setConfirmClear}>
          <AlertDialogContent className="data-[size=default]:sm:max-w-md">
            <AlertDialogHeader>
              <AlertDialogTitle className="text-sm">Clear query history?</AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                Every recorded statement, for all connections, is deleted. This cannot be undone.
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">Cancel</AlertDialogCancel>
              <AlertDialogAction size="sm" variant="destructive" onClick={() => clear.mutate()}>
                Clear History
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </Sheet>
  );
}
