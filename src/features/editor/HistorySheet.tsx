import { useMutation, useQuery, useQueryClient, type QueryClient } from "@tanstack/react-query";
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
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { create } from "zustand";
import { EmptyState } from "@/components/EmptyState";
import { Kbd } from "@/components/Kbd";
import { QuietStatus } from "@/components/QuietLoading";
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
  isForeignHistoryEntry,
  isInvalidHistoryRegex,
  isMcpEntry,
  reportForeignHistoryEntry,
  useHistorySearchOptions,
  writeHistorySearchOptions as setOptions,
  type HistoryScope,
} from "@/features/sidebar/historyEntry";
import { formatDuration } from "@/lib/format/time";
import { useUiLocale, useUiText } from "@/lib/i18n/messages";
import { ipc, toIpcError, type HistoryEntry } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { cn } from "@/lib/utils";
import { useTabsStore } from "@/stores/tabs";
import { focusEditor } from "./editorStates";
import { groupByDay, HISTORY_KEY, timeOfDay } from "./historyGroups";
import { rowsLabel } from "./labels";
import { activeEditorKey } from "./split";

const SEARCH_DEBOUNCE_MS = 200;
/** How long a deleted entry can still be brought back with the toast's Undo. */
export const HISTORY_UNDO_MS = 5000;

// The window owns the Undo interval and toast even after the query editor unmounts.
type HistoryDeleteTimer = ReturnType<typeof setTimeout>;
const usePendingDeletes = create<{ entries: ReadonlyMap<number, HistoryDeleteTimer | null> }>()(
  () => ({ entries: new Map() }),
);

function setPendingDelete(id: number, timer?: HistoryDeleteTimer | null): void {
  usePendingDeletes.setState(({ entries }) => {
    const next = new Map(entries);
    if (timer === undefined) next.delete(id);
    else next.set(id, timer);
    return { entries: next };
  });
}

function queueHistoryDelete(qc: QueryClient, id: number, t: ReturnType<typeof useUiText>): boolean {
  if (usePendingDeletes.getState().entries.has(id)) return false;
  const timer = setTimeout(async () => {
    // Keep the entry hidden until the backend result settles, without offering Undo during I/O.
    setPendingDelete(id, null);
    try {
      await ipc.history.delete([id]);
      // Invalidation alone reuses a pending first read, which can still return the deleted entry.
      await qc.cancelQueries({ queryKey: HISTORY_KEY });
      qc.setQueriesData<HistoryEntry[]>({ queryKey: HISTORY_KEY }, (list) =>
        list?.filter((entry) => entry.id !== id),
      );
      await qc.invalidateQueries({ queryKey: HISTORY_KEY });
    } catch (e) {
      toast.error(t("Could not delete the entry"), { description: toIpcError(e).message });
    } finally {
      setPendingDelete(id);
    }
  }, HISTORY_UNDO_MS);
  setPendingDelete(id, timer);
  toast.message(t("Deleted the history entry"), {
    duration: HISTORY_UNDO_MS,
    action: {
      label: t("Undo"),
      onClick: () => {
        if (usePendingDeletes.getState().entries.get(id) !== timer) return;
        clearTimeout(timer);
        setPendingDelete(id);
      },
    },
  });
  return true;
}

function useDebounced<T>(value: T, ms: number): T {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const id = setTimeout(() => setDebounced(value), ms);
    return () => clearTimeout(id);
  }, [value, ms]);
  return debounced;
}

function EntryMeta({ e }: { e: HistoryEntry }) {
  const t = useUiText();
  const parts = [
    timeOfDay(e.startedAt),
    e.durationMs !== null ? formatDuration(e.durationMs) : null,
    e.database ? `${e.connectionName} / ${e.database}` : e.connectionName,
    e.affected !== null
      ? `${rowsLabel(e.affected, t)} ${t("affected")}`
      : e.rowCount !== null
        ? rowsLabel(e.rowCount, t)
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
      className="text-muted-foreground hover:bg-accent data-[state=on]:bg-brand-soft data-[state=on]:text-brand-foreground h-5 min-w-5 rounded px-0.5 [&_svg:not([class*='size-'])]:size-3.5"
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
  const t = useUiText();
  const locale = useUiLocale();
  const qc = useQueryClient();
  const [search, setSearch] = useState("");
  const [allConnections, setAllConnections] = useState(false);
  const scoped = scope && !allConnections ? scope : null;
  const profileId = scoped?.profileId ?? null;
  const database = scoped?.database || null;
  const options = useHistorySearchOptions();
  const term = useDebounced(search.trim(), SEARCH_DEBOUNCE_MS);
  const needle = search.trim();
  const typedMatcher = historyMatcher(needle, options);
  const historyKey = useMemo(
    () => [...HISTORY_KEY, term, options, profileId, database] as const,
    [term, options, profileId, database],
  );
  const history = useQuery({
    queryKey: historyKey,
    queryFn: () =>
      ipc.history.list({ profileId, database, search: term || null, limit: 200, ...options }),
    enabled: open,
    placeholderData: (prev) => prev,
  });
  const [retrying, setRetrying] = useState<{ key: typeof historyKey; error: string } | null>(null);
  const activeRetry = retrying?.key === historyKey ? retrying : null;
  const currentTerm = term === needle;
  const historyError = currentTerm ? (history.error?.message ?? activeRetry?.error ?? null) : null;
  const settled = currentTerm && !history.isPlaceholderData && !history.isPending;
  const searchingRegex = typedMatcher === "backend" && !settled;
  const invalidRegex =
    typedMatcher === "backend" && currentTerm && isInvalidHistoryRegex(history.error);
  const pendingDeletes = usePendingDeletes((s) => s.entries);
  // Literal searches can narrow placeholder rows. Regex actions require the current Rust result.
  const entries = useMemo(
    () =>
      searchingRegex || historyError !== null
        ? []
        : (history.data ?? []).filter(
            (e) =>
              !pendingDeletes.has(e.id) &&
              // Placeholder rows can be from All connections while the scoped query loads.
              (profileId === null || e.profileId === profileId) &&
              !(database && e.database && e.database !== database) &&
              (typeof typedMatcher !== "function" || typedMatcher(e.sql)),
          ),
    // The matcher is rebuilt each render; what it depends on is listed instead.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [
      history.data,
      historyError,
      searchingRegex,
      needle,
      options,
      pendingDeletes,
      profileId,
      database,
    ],
  );
  const searchingHistory =
    entries.length === 0 &&
    (searchingRegex || !currentTerm || (history.isPlaceholderData && needle !== ""));
  const loadingHistory = entries.length === 0 && !settled && !searchingHistory;
  const groups = useMemo(() => groupByDay(entries, new Date(), locale), [entries, locale]);
  const [selectedId, setSelectedId] = useState<number | null>(null);
  const active =
    selectedId === null && entries.length > 0
      ? 0
      : entries.findIndex((entry) => entry.id === selectedId);
  const listRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const retryFocus = useRef<{
    key: typeof historyKey;
    button: HTMLButtonElement;
    dialog: Element | null;
  } | null>(null);
  /** An entry was picked and the sheet is closing: ignore the clicks that trail behind. */
  const closing = useRef(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const listboxId = useId();
  const optionId = (e: HistoryEntry) => `${listboxId}-entry-${e.id}`;
  const activeEntry = entries[active];
  const activeDescendant = activeEntry ? optionId(activeEntry) : undefined;

  useEffect(() => setSelectedId(null), [needle, options, open, profileId, database]);
  useEffect(() => {
    const first = entries[0];
    if (open && first) setSelectedId((selected) => selected ?? first.id);
  }, [entries, open]);
  useEffect(() => {
    if (open) closing.current = false;
  }, [open]);
  useEffect(() => {
    listRef.current
      ?.querySelector(`[data-index="${active}"]`)
      ?.scrollIntoView({ block: "nearest" });
  }, [active]);
  useLayoutEffect(() => {
    const request = retryFocus.current;
    if (!request) return;
    if (!open || request.key !== historyKey) {
      retryFocus.current = null;
      return;
    }
    if (history.isFetching || activeRetry) return;
    retryFocus.current = null;
    capturePickerFocus(history.isError ? request.button : searchRef.current, request.dialog)();
  }, [open, historyKey, history.isFetching, history.isError, activeRetry]);

  const retryHistory = async (button: HTMLButtonElement) => {
    if (activeRetry || history.isFetching || !history.error) return;
    if (button.ownerDocument.activeElement === button)
      retryFocus.current = { key: historyKey, button, dialog: button.closest('[role="dialog"]') };
    const request = { key: historyKey, error: history.error.message };
    setRetrying(request);
    try {
      await history.refetch({ cancelRefetch: false });
    } finally {
      setRetrying((current) => (current === request ? null : current));
    }
  };

  const invalidate = () => qc.invalidateQueries({ queryKey: HISTORY_KEY });
  /**
   * One entry (the trash icon, ⌘⌫): it leaves the list at once and is deleted when the toast's
   * Undo window ends, so a slip of the mouse is not permanent.
   */
  const deleteEntry = (e: HistoryEntry) => {
    if (!queueHistoryDelete(qc, e.id, t)) return;
    if (activeEntry?.id === e.id) {
      setSelectedId((entries[active + 1] ?? entries[active - 1])?.id ?? null);
    }
  };
  const clear = useMutation({
    mutationFn: () => ipc.history.clear(null),
    onSuccess: async () => {
      // A list read started before the clear can still return the old statements.
      await qc.cancelQueries({ queryKey: HISTORY_KEY });
      qc.setQueriesData<HistoryEntry[]>({ queryKey: HISTORY_KEY }, []);
      void invalidate();
      toast.message(t("Query history cleared"));
    },
    onError: (e) =>
      toast.error(t("Could not clear history"), { description: toIpcError(e).message }),
  });

  /** Closes the sheet and inserts / runs the entry, once: later clicks of the gesture are ignored. */
  const pick = (e: HistoryEntry | undefined, then: (sql: string) => void) => {
    if (!e || closing.current) return false;
    closing.current = true;
    onOpenChange(false);
    then(e.sql);
    return true;
  };
  const insert = (e: HistoryEntry | undefined) => pick(e, onInsert);
  const run = (e: HistoryEntry | undefined) => {
    if (!e || !scope || !isForeignHistoryEntry(e, scope)) return pick(e, onRun);
    // Another connection's (or database's) statement never runs on this tab unseen: it lands in
    // the editor, to read and run on purpose.
    if (pick(e, onInsert)) reportForeignHistoryEntry(e, scope);
  };

  const onKeyDown = (ev: KeyboardEvent<HTMLElement>) => {
    if (ev.defaultPrevented || ev.nativeEvent.isComposing) return;
    const target = ev.target as HTMLElement;
    // Buttons (delete, clear, close) handle their own keys.
    if (target.closest("button")) return;
    const mod = ev.metaKey || ev.ctrlKey;
    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
      ev.preventDefault();
      const forward = ev.key === "ArrowDown";
      const next =
        active < 0
          ? forward
            ? 0
            : entries.length - 1
          : Math.max(0, Math.min(entries.length - 1, active + (forward ? 1 : -1)));
      if (entries[next]) setSelectedId(entries[next].id);
    } else if (ev.key === "Enter") {
      ev.preventDefault();
      if (ev.repeat) return;
      if (mod) run(activeEntry);
      else insert(activeEntry);
    } else if (ev.key === "Backspace" && mod) {
      // In the search field ⌘⌫ deletes the typed text; only the focused list deletes entries.
      if (isTextField(target) || !activeEntry) return;
      ev.preventDefault();
      if (ev.repeat) return;
      deleteEntry(activeEntry);
    }
  };

  const showHistoryStatus = invalidRegex || historyError !== null || entries.length === 0;
  let index = 0;
  return (
    <Sheet open={open} onOpenChange={onOpenChange}>
      <SheetContent
        side="right"
        className="flex w-[460px] max-w-full flex-col gap-0 p-0 sm:max-w-[460px]"
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.repeat) event.preventDefault();
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (
            document.activeElement === document.body &&
            useTabsStore.getState().activeId === tabId
          )
            focusEditor(activeEditorKey(tabId));
        }}
        onKeyDown={onKeyDown}
      >
        <SheetHeader className="gap-1 border-b px-4 py-3">
          {/* pr-8 keeps the title clear of the sheet's close X; the search field runs full width. */}
          <SheetTitle className="flex items-center gap-2 pr-8 text-sm">
            <History aria-hidden className="text-brand-foreground size-4 shrink-0" />{" "}
            {t("Query History")}
          </SheetTitle>
          <SheetDescription className="text-xs">
            {t("Double-click or {enter} inserts at the cursor, {run} runs.")
              .split(/(\{enter\}|\{run\})/)
              .map((part, i) =>
                part === "{enter}" || part === "{run}" ? (
                  <Kbd
                    key={i}
                    combo={part === "{enter}" ? "Enter" : "Mod+Enter"}
                    className="mx-0.5 align-middle"
                  />
                ) : (
                  part
                ),
              )}
          </SheetDescription>
          <div className="relative mt-2">
            <Search className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2" />
            <Input
              ref={searchRef}
              autoFocus
              role="combobox"
              aria-controls={showHistoryStatus ? undefined : listboxId}
              aria-expanded={!showHistoryStatus && entries.length > 0}
              aria-autocomplete="list"
              aria-activedescendant={!showHistoryStatus ? activeDescendant : undefined}
              value={search}
              onChange={(e) => setSearch(e.target.value)}
              placeholder={t(options.regex ? "Search SQL (regex)" : "Search SQL")}
              aria-label={t("Search history")}
              aria-invalid={invalidRegex || undefined}
              className="h-7 rounded-md pr-20 pl-7 text-xs md:text-xs"
            />
            <div className="absolute top-1/2 right-1 flex -translate-y-1/2 items-center gap-px">
              <OptionToggle
                pressed={options.matchCase}
                onPressedChange={(on) => setOptions({ matchCase: on })}
                label={t("Match Case")}
              >
                <CaseSensitive />
              </OptionToggle>
              <OptionToggle
                pressed={options.wholeWord}
                onPressedChange={(on) => setOptions({ wholeWord: on })}
                label={t("Whole Word")}
              >
                <WholeWord />
              </OptionToggle>
              <OptionToggle
                pressed={options.regex}
                onPressedChange={(on) => setOptions({ regex: on })}
                label={t("Regex")}
              >
                <Regex />
              </OptionToggle>
            </div>
          </div>
          {scope && (
            <div className="mt-1 flex items-center gap-2 text-xs">
              <span className="text-muted-foreground min-w-0 truncate">
                {allConnections
                  ? t("Showing every connection")
                  : t("Showing {name}", {
                      name: `${scope.connectionName}${scope.database ? ` / ${scope.database}` : ""}`,
                    })}
              </span>
              <Toggle
                size="sm"
                pressed={allConnections}
                onPressedChange={setAllConnections}
                aria-label={t("All connections")}
                className="data-[state=on]:bg-brand-soft data-[state=on]:text-brand-foreground ml-auto h-6 px-2 text-xs"
              >
                {t("All connections")}
              </Toggle>
            </div>
          )}
        </SheetHeader>

        <div className="relative min-h-0 flex-1">
          {!showHistoryStatus && (
            <div
              ref={listRef}
              id={listboxId}
              className="focus-visible:ring-ring absolute inset-0 overflow-auto outline-none focus-visible:ring-1 focus-visible:ring-inset"
              role="listbox"
              aria-label={t("History")}
              tabIndex={0}
              aria-activedescendant={activeDescendant}
            >
              {groups.map((g) => (
                <div key={g.key} role="group" aria-labelledby={`${listboxId}-day-${g.key}`}>
                  <div
                    id={`${listboxId}-day-${g.key}`}
                    aria-hidden
                    className="bg-surface-2/95 text-muted-foreground border-border sticky top-0 z-[1] border-b px-4 py-1 text-xs font-medium backdrop-blur"
                  >
                    {t(g.label)}
                  </div>
                  {g.entries.map((e) => {
                    const i = index++;
                    const selected = e.id === activeEntry?.id;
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
                          if (!closing.current) setSelectedId(e.id);
                        }}
                        onDoubleClick={() => insert(e)}
                      >
                        <div className="text-muted-foreground flex items-center gap-1.5 text-xs">
                          {e.success ? (
                            <CircleCheck
                              className="text-success size-3 shrink-0"
                              aria-label={t("Succeeded")}
                            />
                          ) : (
                            <CircleX
                              className="text-error size-3 shrink-0"
                              aria-label={t("Failed")}
                            />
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
                            title={t("Run ({shortcut})", { shortcut: formatCombo("Mod+Enter") })}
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
                            title={t("Delete entry ({shortcut})", {
                              shortcut: formatCombo("Mod+Backspace"),
                            })}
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
              ))}
            </div>
          )}
          {showHistoryStatus && (
            <div
              className="bg-background absolute inset-0"
              role={
                invalidRegex || historyError !== null
                  ? "alert"
                  : searchingHistory || loadingHistory
                    ? undefined
                    : "status"
              }
            >
              {invalidRegex ? (
                <EmptyState
                  title={t("Invalid regular expression")}
                  description={historyError ?? undefined}
                />
              ) : historyError !== null ? (
                <EmptyState title={t("Could not load the history")} description={historyError}>
                  <Button
                    size="sm"
                    variant="outline"
                    aria-disabled={history.isFetching || !!activeRetry || undefined}
                    className="aria-disabled:opacity-50"
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && event.repeat) event.preventDefault();
                    }}
                    onClick={(event) => void retryHistory(event.currentTarget)}
                  >
                    {t("Retry")}
                  </Button>
                </EmptyState>
              ) : searchingHistory ? (
                <QuietStatus delay={400}>{t("Searching history")}</QuietStatus>
              ) : loadingHistory ? (
                <QuietStatus delay={400}>{t("Loading history")}</QuietStatus>
              ) : (
                <EmptyState
                  icon={History}
                  title={t(term ? "No matches" : "No history yet")}
                  description={
                    term
                      ? t("Nothing you ran contains “{term}”.", { term })
                      : t("Statements you run appear here.")
                  }
                />
              )}
            </div>
          )}
        </div>

        <SheetFooter className="bg-muted/50 text-muted-foreground mt-0 shrink-0 flex-row items-center justify-end border-t text-xs">
          <span className="tabular-nums">
            {entries.length === 200
              ? t("Latest 200 entries")
              : t(entries.length === 1 ? "{count} entry" : "{count} entries", {
                  count: String(entries.length),
                })}
          </span>
          <span className="flex-1" />
          <Button
            variant="outline"
            size="sm"
            disabled={entries.length === 0 || clear.isPending}
            onClick={() => setConfirmClear(true)}
          >
            <Trash2 /> {t("Clear All…")}
          </Button>
        </SheetFooter>
      </SheetContent>

      <NativePromptGate
        requestId={confirmClear ? "clear-query-history" : null}
        spec={
          confirmClear
            ? {
                title: t("Clear query history?"),
                message: t(
                  "Every recorded statement, for all connections, is deleted. This cannot be undone.",
                ),
                defaultButtonId: "cancel",
                buttons: [
                  { id: "cancel", label: t("Cancel"), variant: "outline" },
                  { id: "clear", label: t("Clear History"), variant: "destructive" },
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
              <AlertDialogTitle className="text-sm">{t("Clear query history?")}</AlertDialogTitle>
              <AlertDialogDescription className="text-xs">
                {t(
                  "Every recorded statement, for all connections, is deleted. This cannot be undone.",
                )}
              </AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel size="sm">{t("Cancel")}</AlertDialogCancel>
              <AlertDialogAction size="sm" variant="destructive" onClick={() => clear.mutate()}>
                {t("Clear History")}
              </AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      </NativePromptGate>
    </Sheet>
  );
}
