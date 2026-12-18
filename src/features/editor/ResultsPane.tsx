import { useQueryClient } from "@tanstack/react-query";
import {
  ChartColumn,
  ChartLine,
  ChartPie,
  Pin,
  Rows3,
  Search,
  Settings2,
  Table2,
  TriangleAlert,
  X,
} from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  type KeyboardEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { Kbd } from "@/components/Kbd";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuLabel,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChartView } from "@/features/charts/ChartView";
import type { ChartDirective, ChartKind } from "@/features/charts/directive";
import { directiveFor, setResultView, useResultView } from "@/features/charts/store";
import { useCommitting } from "@/features/commit/store";
import { ROW_H } from "@/features/datagrid/types";
import { useExportAvailable } from "@/features/export/availability";
import { useAction } from "@/features/palette/actions";
import { setResultRerun } from "@/features/results/commit";
import { appendedHeader, pinnedLabel, resultTabText } from "@/features/results/footer";
import { confirmUnpinDiscard } from "@/features/results/rerunConfirm";
import {
  installResultsLifecycle,
  pinResult,
  pinsOf,
  stagingOf,
  unpinResult,
  useResultsStore,
  type PinnedResult,
} from "@/features/results/store";
import { pendingCount } from "@/features/staging/model";
import { useUiText } from "@/lib/i18n/messages";
import type { Dialect } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { radioGroupKeyDown } from "@/lib/radioKeys";
import { cn } from "@/lib/utils";
import { sameConnectionTarget, useConnectionsStore } from "@/stores/connections";
import { usePrefs } from "@/stores/prefs";
import { getQueryTab, updateQueryTab, useQueryTabField, type ResultPane } from "@/stores/queryTabs";
import { useResultRowCount } from "@/stores/resultData";
import { useTabsStore } from "@/stores/tabs";
import { closePlan, exportQuery, runQuery } from "./controller";
import { focusEditor } from "./editorStates";
import { HISTORY_KEY } from "./historyGroups";
import { MessagesView } from "./MessagesView";
import { installNoticeNotifications } from "./notices";
import { resolveResultPanes } from "./panes";
import { PlanView } from "./PlanView";
import { ResultLayoutChoices } from "./ResultLayoutChoices";
import { ResultFooter, ResultGrid } from "./ResultSetGrid";
import { summarize, type ResultSetInfo } from "./runModel";
import { closeFind, installFindLifecycle, openFind, useFind } from "./search/store";
import { activeEditorKey } from "./split";
import { useResultLayoutMenu } from "./useResultLayoutMenu";

installResultsLifecycle();
installNoticeNotifications();
installFindLifecycle();

/** The chrome around a stacked result set (the rows are `ROW_H` high: a live value, Appearance). */
const STACK_CHROME_H = 24 + 28;
/** Rows a stacked result set shows before it scrolls on its own. */
const STACK_MAX_ROWS = 12;
const STACK_MIN_ROWS = 3;

/** One segment of the results strip (or of the Chart | Grid switch: `role` radio). */
function PaneTab({
  active,
  onSelect,
  children,
  title,
  role = "tab",
}: {
  active: boolean;
  onSelect: () => void;
  children: ReactNode;
  title?: string;
  role?: "tab" | "radio";
}) {
  return (
    <button
      type="button"
      role={role}
      aria-selected={role === "tab" ? active : undefined}
      aria-checked={role === "radio" ? active : undefined}
      tabIndex={active ? 0 : -1}
      title={title}
      onKeyDown={role === "radio" ? radioGroupKeyDown : undefined}
      onClick={onSelect}
      className={cn(
        "flex h-full shrink-0 items-center gap-2 px-2 text-[12px] whitespace-nowrap transition-colors outline-none",
        // Tailwind v4: `outline-none` sets --tw-outline-style:none, so the ring needs its style.
        "focus-visible:outline-ring/70 focus-visible:outline-2 focus-visible:-outline-offset-1 focus-visible:outline-solid",
        role === "tab" ? "relative" : "rounded-sm",
        active
          ? cn(
              "text-foreground font-medium",
              role === "tab"
                ? "after:bg-brand after:pointer-events-none after:absolute after:inset-x-0 after:bottom-0 after:h-0.5"
                : "bg-accent",
            )
          : "text-muted-foreground hover:text-foreground hover:bg-accent",
      )}
    >
      {children}
    </button>
  );
}

function ResultTab({
  info,
  label,
  active,
  pinned = false,
  counts,
  onSelect,
}: {
  info: ResultSetInfo;
  label: string;
  active: boolean;
  pinned?: boolean;
  /**
   * Rows and time in the label: only when several result tabs need telling apart. A lone result
   * keeps them in its footer, and in the tab's tooltip.
   */
  counts: boolean;
  onSelect: () => void;
}) {
  const t = useUiText();
  const rows = useResultRowCount(info.id);
  const pending = useResultsStore((s) => stagingOf(s, info.id).changes.size);
  const full = resultTabText(label, rows, info.durationMs, t);
  const title = [pinned && t("Pinned result"), !counts && full].filter(Boolean).join(": ");
  return (
    <PaneTab active={active} onSelect={onSelect} title={title || undefined}>
      {pinned && <Pin className="size-3.5" aria-label={t("Pinned")} />}
      <span className="tabular-nums">{counts ? full : label}</span>
      {info.truncated && (
        <TriangleAlert className="text-warning size-3" aria-label={t("Truncated")} />
      )}
      {pending > 0 && (
        <span
          aria-label={t("Pending changes")}
          className="bg-brand size-1.5 shrink-0 rounded-full"
          data-slot="result-pending"
        />
      )}
    </PaneTab>
  );
}

function ResultsEmpty() {
  const t = useUiText();
  const shortcuts = [
    { label: t("Run Current"), combo: shortcutFor("query.run-current") },
    { label: t("Run All"), combo: shortcutFor("query.run") },
    { label: t("Explain"), combo: shortcutFor("query.explain") },
  ].flatMap(({ label, combo }) =>
    combo
      ? [
          <li key={label} className="flex items-center gap-1 whitespace-nowrap">
            {label}
            <Kbd combo={combo} />
          </li>,
        ]
      : [],
  );
  return (
    <EmptyState
      title={t("Run a query")}
      description={t("Results appear here after a statement runs.")}
      className="justify-center-safe overflow-y-auto p-4"
    >
      {shortcuts.length > 0 && (
        <ul className="text-muted-foreground flex flex-wrap justify-center gap-x-4 gap-y-2 text-xs">
          {shortcuts}
        </ul>
      )}
    </EmptyState>
  );
}

/**
 * Results header ▸ Result View Mode. Pin Result and row numbers are the result footer's buttons
 * (one place each, as in TablePlus).
 */
function ResultsMenu() {
  const t = useUiText();
  const menu = useResultLayoutMenu();
  return (
    <DropdownMenu open={menu.open} onOpenChange={menu.onOpenChange}>
      <DropdownMenuTrigger
        aria-label={t("Result options")}
        title={t("Result options")}
        className="text-muted-foreground hover:text-foreground hover:bg-accent data-[state=open]:bg-accent focus-visible:ring-ring/50 flex size-7 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2"
      >
        <Settings2 className="size-3.5" />
      </DropdownMenuTrigger>
      <DropdownMenuContent
        align="end"
        className="min-w-60"
        data-preserve-cell-draft=""
        onCloseAutoFocus={menu.onCloseAutoFocus}
      >
        <DropdownMenuLabel>{t("Result View Mode")}</DropdownMenuLabel>
        <ResultLayoutChoices selectMode={menu.selectMode} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** What a result shown in the pane is: a set of the current run, or a pinned copy. */
interface Shown {
  info: ResultSetInfo;
  label: string;
  /** Set when it is a pinned copy. */
  pin: PinnedResult | null;
  stopped: PinnedResult["stopped"];
  sql: string | null;
  /** The chart its statement's comment asks for (`-- TablePlus BarChart x: …, y: …`). */
  directive: ChartDirective | null;
}

const CHART_ICONS: Record<ChartKind, typeof ChartColumn> = {
  bar: ChartColumn,
  line: ChartLine,
  pie: ChartPie,
};

/** The results header's Chart | Grid switch of a result with a chart directive. */
function ViewSwitch({ resultId, kind }: { resultId: string; kind: ChartKind }) {
  const t = useUiText();
  const view = useResultView(resultId, true);
  const ChartIcon = CHART_ICONS[kind];
  return (
    <div
      role="radiogroup"
      aria-label={t("Result view")}
      className="border-border bg-surface-2 flex h-7 shrink-0 items-stretch rounded-md border p-0.5"
    >
      <PaneTab
        role="radio"
        active={view === "chart"}
        onSelect={() => setResultView(resultId, "chart")}
      >
        <ChartIcon className="size-3.5" />
        {t("Chart")}
      </PaneTab>
      <PaneTab
        role="radio"
        active={view === "grid"}
        onSelect={() => setResultView(resultId, "grid")}
      >
        <Table2 className="size-3.5" />
        {t("Grid")}
      </PaneTab>
    </div>
  );
}

/** A result's body: its chart (when its comment asks for one and the switch says so) or grid. */
function ResultBody({
  shown,
  height,
  footer,
  ...grid
}: {
  shown: Shown;
  tabId: string;
  connectionId: string | null;
  dialect: Dialect | null;
  active: boolean;
  height?: number;
  footer: ReactNode;
  /** The grid menu's Export Result…. */
  onExport?: () => void;
}) {
  const view = useResultView(shown.info.id, shown.directive !== null);
  if (view === "chart" && shown.directive)
    return (
      <div
        className="flex min-h-0 flex-col"
        style={height === undefined ? { height: "100%" } : { height }}
      >
        <div className="min-h-0 flex-1">
          <ChartView
            resultId={shown.info.id}
            columns={shown.info.columns}
            directive={shown.directive}
            done={shown.info.done}
          />
        </div>
        {footer}
      </div>
    );
  return (
    <ResultGrid
      {...grid}
      info={shown.info}
      label={shown.label}
      sql={shown.sql}
      height={height}
      footer={footer}
    />
  );
}

/**
 * Result sets, messages and plan of the tab's latest run, below the editor bar: a compact
 * segmented strip (pinned results, Result 1 / Result 2 or all of them in one "Results" tab,
 * Messages, Plan) over the selected pane, which has TablePlus's footer: row count, time, Show
 * Message, Pin Result, row numbers and Export…. Results whose columns come from one table with
 * its primary key are editable; ⌘S commits their staged changes.
 */
export function ResultsPane({ tabId, dialect }: { tabId: string; dialect: Dialect | null }) {
  const t = useUiText();
  const qc = useQueryClient();
  const run = useQueryTabField(tabId, "run");
  const plan = useQueryTabField(tabId, "plan");
  const pane = useQueryTabField(tabId, "pane");
  const isActive = useTabsStore((s) => s.activeId === tabId);
  const connectionId = useTabsStore((s) => {
    const tab = s.tabs.find((t) => t.id === tabId);
    return tab?.kind === "query" ? tab.connectionId : null;
  });
  const canExport = useExportAvailable(connectionId);
  const mode = usePrefs((p) => p.resultViewMode);
  const committing = useCommitting(connectionId);
  const pins = useResultsStore((s) => pinsOf(s, tabId));
  const findOpen = useFind(tabId).open;
  const strip = useRef<HTMLDivElement>(null);
  const planTab = useRef<HTMLDivElement>(null);
  const restoreFocusFrom = useRef<Element | null>(null);
  const pendingUnpin = useRef<AbortController | null>(null);

  const closePlanFromStrip = () => {
    const current = getQueryTab(tabId).plan;
    if (!current || current.status === "running") return;
    const focused = document.activeElement;
    restoreFocusFrom.current = planTab.current?.contains(focused) ? focused : null;
    closePlan(tabId);
  };

  // "Re-run" after a commit runs the result's statement again in this tab.
  useEffect(() => {
    setResultRerun(
      (id, sub) =>
        void runQuery(id, sub, {
          onHistoryChanged: () => void qc.invalidateQueries({ queryKey: HISTORY_KEY }),
        }),
    );
  }, [qc]);

  // ⌘F in a result grid (or the header's search icon): find & replace in the shown result.
  const findTarget = useRef<Shown | null>(null);
  const openFindHere = useCallback(() => {
    const target = findTarget.current;
    if (!target) return;
    if (target.directive) setResultView(target.info.id, "grid");
    openFind(tabId);
  }, [tabId]);
  useAction("grid.filter", isActive ? openFindHere : null);

  const { active, results } = useMemo(
    () => resolveResultPanes(pane, run, plan, pins),
    [pane, run, plan, pins],
  );
  useLayoutEffect(() => {
    const origin = restoreFocusFrom.current;
    restoreFocusFrom.current = null;
    if (!origin || origin.isConnected || !isActive || document.activeElement !== document.body) {
      return;
    }
    const selected = strip.current?.querySelector<HTMLElement>(
      '[role="tab"][aria-selected="true"]',
    );
    if (selected) selected.focus();
    else focusEditor(activeEditorKey(tabId));
  }, [active, isActive, pins, plan, tabId]);
  useLayoutEffect(() => () => pendingUnpin.current?.abort(), [active, tabId]);
  if (!run && !plan && pins.length === 0) return <ResultsEmpty />;

  const runIndex = (info: ResultSetInfo) => (run?.results.indexOf(info) ?? 0) + 1;
  const shownOf = (id: string): Shown | null => {
    const pin = pins.find((p) => p.id === id);
    if (pin)
      return {
        info: pin.info,
        label: pinnedLabel(pin.label, t),
        pin,
        stopped: pin.stopped,
        sql: pin.sql,
        directive: directiveFor(pin.id, { pinnedFrom: pin.sourceId }),
      };
    const info = results.find((r) => r.id === id);
    if (!info || !run) return null;
    const statement = run.statements.find((s) => s.index === info.statementIndex);
    const status = statement?.status ?? run.status;
    return {
      info,
      label: `${t("Result")} ${runIndex(info)}`,
      pin: null,
      stopped: info.done && (status === "cancelled" || status === "error") ? status : null,
      sql: statement?.sql ?? null,
      directive: directiveFor(info.id, { tabId, run, statementIndex: info.statementIndex }),
    };
  };

  const append = mode === "append" && results.length > 0;
  const activeResult = results.find((r) => r.id === active);
  /** The strip's tabs, in order (the stacked results are one tab: their first set's id). */
  const panes: ResultPane[] = [
    ...pins.map((p) => p.id),
    ...(append ? [results[0]!.id] : results.map((r) => r.id)),
    ...(run ? (["messages"] as const) : []),
    ...(plan ? (["plan"] as const) : []),
  ];
  const activeTab: ResultPane = append && activeResult ? results[0]!.id : active;
  const select = (p: ResultPane) => {
    const current = getQueryTab(tabId);
    if (current.pane !== p || !current.paneSelectedByUser)
      updateQueryTab(tabId, { pane: p, paneSelectedByUser: true });
  };
  const interactWithPane = () => {
    if (!append || !activeResult) select(active);
  };
  const errors = run ? summarize(run).errors : 0;
  const counts = pins.length + (append ? 0 : results.length) > 1;

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    const i = panes.indexOf(activeTab);
    const nextIndex = (i + (e.key === "ArrowRight" ? 1 : -1) + panes.length) % panes.length;
    const next = panes[nextIndex];
    if (next === undefined) return;
    e.preventDefault();
    select(next);
    const tabs = e.currentTarget.querySelectorAll<HTMLElement>("[role=tab]");
    tabs[nextIndex]?.focus();
  };

  const unpin = async (pin: PinnedResult, focusOrigin: HTMLButtonElement | null) => {
    if (pendingUnpin.current) return;
    const isCurrent = () => {
      if (useTabsStore.getState().activeId !== tabId) return false;
      const { pane, run, plan } = getQueryTab(tabId);
      const pins = pinsOf(useResultsStore.getState(), tabId);
      return resolveResultPanes(pane, run, plan, pins).pin === pin;
    };
    if (!isCurrent()) return;

    const removePin = () => {
      unpinResult(tabId, pin.id);
      if (!pinsOf(useResultsStore.getState(), tabId).includes(pin)) {
        restoreFocusFrom.current = focusOrigin;
      }
    };
    const staged = stagingOf(useResultsStore.getState(), pin.id);
    const count = pendingCount(staged);
    if (count === 0) {
      removePin();
      return;
    }
    if (!connectionId) return;
    const opening = useConnectionsStore.getState().byId[connectionId];
    if (!opening) return;
    const ownsSession = () => {
      const { activeId, tabs } = useTabsStore.getState();
      const connections = useConnectionsStore.getState();
      const current = connections.byId[connectionId];
      return (
        activeId === tabId &&
        tabs.find((tab) => tab.id === tabId)?.connectionId === connectionId &&
        connections.activeId === connectionId &&
        sameConnectionTarget(opening, current) &&
        !current.switchingDatabase
      );
    };
    if (!ownsSession()) return;

    const attempt = new AbortController();
    pendingUnpin.current = attempt;
    const cancelOnSessionChange = () => {
      if (!ownsSession()) attempt.abort();
    };
    const stopWatchingTabs = useTabsStore.subscribe(cancelOnSessionChange);
    const stopWatchingConnections = useConnectionsStore.subscribe(cancelOnSessionChange);
    try {
      const answer = await confirmUnpinDiscard(tabId, count, attempt.signal);
      if (answer !== "discard" || attempt.signal.aborted || !ownsSession() || !isCurrent()) return;
      const current = stagingOf(useResultsStore.getState(), pin.id);
      if (pendingCount(current) > 0 && current.changes !== staged.changes) {
        toast.message("Pinned result edits changed", {
          description: "Review the current edits, then unpin again.",
        });
        return;
      }
      removePin();
    } finally {
      stopWatchingTabs();
      stopWatchingConnections();
      pendingUnpin.current = null;
    }
  };

  const togglePin = (shown: Shown, button: HTMLButtonElement) => {
    const focusOrigin = document.activeElement === button ? button : null;
    if (shown.pin) {
      void unpin(shown.pin, focusOrigin);
      return;
    }
    const id = pinResult(tabId, shown.info, shown.label, shown.sql);
    if (!id) return;
    restoreFocusFrom.current = focusOrigin;
    if (getQueryTab(tabId).pane === shown.info.id) select(id);
  };
  const exportShown = (shown: Shown) => {
    select(shown.info.id);
    exportQuery(tabId);
  };

  const gridFor = (shown: Shown, gridActive: boolean, height?: number) => (
    <ResultBody
      key={shown.info.id}
      shown={shown}
      tabId={tabId}
      connectionId={connectionId}
      dialect={dialect}
      active={gridActive}
      height={height}
      onExport={canExport ? () => exportShown(shown) : undefined}
      footer={
        <FooterFor
          shown={shown}
          onShowMessage={run ? () => select("messages") : null}
          onTogglePin={(button) => togglePin(shown, button)}
          pinDisabled={committing}
          onExport={canExport ? () => exportShown(shown) : undefined}
        />
      }
    />
  );

  const activeShown = typeof active === "string" ? shownOf(active) : null;
  findTarget.current = activeShown;

  return (
    <div className="bg-surface flex h-full min-h-0 flex-col">
      <div className="border-border flex h-8 shrink-0 items-center gap-2 border-b px-2">
        <div
          ref={strip}
          role="tablist"
          aria-label={t("Results")}
          className="flex h-full min-w-0 [scrollbar-width:none] items-stretch gap-1 overflow-x-auto"
          onKeyDown={onKeyDown}
        >
          {pins.map((p) => (
            <ResultTab
              key={p.id}
              info={p.info}
              label={p.label}
              pinned
              counts={counts}
              active={active === p.id}
              onSelect={() => select(p.id)}
            />
          ))}
          {append ? (
            <PaneTab
              active={!!activeResult}
              onSelect={() => select(activeResult ? activeResult.id : results[0]!.id)}
            >
              <Rows3 className="size-3.5" />
              {t("Results")}
              <span className="text-muted-foreground tabular-nums">{results.length}</span>
            </PaneTab>
          ) : (
            results.map((r) => (
              <ResultTab
                key={r.id}
                info={r}
                label={`${t("Result")} ${runIndex(r)}`}
                counts={counts}
                active={active === r.id}
                onSelect={() => select(r.id)}
              />
            ))
          )}
          {run && (
            <PaneTab active={active === "messages"} onSelect={() => select("messages")}>
              {t("Messages")}
              {errors > 0 && <span className="text-error tabular-nums">{errors}</span>}
            </PaneTab>
          )}
          {plan && (
            <div
              ref={planTab}
              className="flex shrink-0 items-stretch"
              // Delete on the focused Plan tab closes it too (the × is out of the tab order).
              onKeyDown={(e) => {
                if (e.key !== "Delete" && e.key !== "Backspace") return;
                e.preventDefault();
                closePlanFromStrip();
              }}
            >
              <PaneTab active={active === "plan"} onSelect={() => select("plan")}>
                {t("Plan")}
              </PaneTab>
              {/* The last plan stays through later runs until it is closed here. */}
              {plan.status !== "running" && (
                <button
                  type="button"
                  aria-label={t("Close Plan")}
                  title={t("Close Plan")}
                  tabIndex={-1}
                  onClick={closePlanFromStrip}
                  className="text-muted-foreground hover:text-foreground hover:bg-accent my-auto flex size-5 items-center justify-center rounded-sm transition-colors outline-none"
                >
                  <X className="size-3.5" />
                </button>
              )}
            </div>
          )}
        </div>
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {activeShown?.directive && (
            <ViewSwitch resultId={activeShown.info.id} kind={activeShown.directive.kind} />
          )}
          <button
            type="button"
            aria-label={t("Find in result")}
            title={`${t("Find in result")} (${formatCombo(shortcutFor("grid.filter") ?? "Mod+F")})`}
            aria-pressed={findOpen}
            disabled={!activeShown}
            onClick={() => (findOpen ? closeFind(tabId) : openFindHere())}
            className={cn(
              "text-muted-foreground hover:text-foreground hover:bg-accent focus-visible:ring-ring/50 flex size-7 shrink-0 items-center justify-center rounded-md transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50",
              findOpen &&
                "bg-brand-soft text-brand-foreground hover:bg-brand-soft hover:text-brand-foreground",
            )}
          >
            <Search className="size-3.5" />
          </button>
          <ResultsMenu />
        </div>
      </div>
      <div
        className="min-h-0 flex-1"
        role="tabpanel"
        onPointerDownCapture={interactWithPane}
        onKeyDownCapture={interactWithPane}
      >
        {active === "plan" && plan ? (
          <PlanView tabId={tabId} plan={plan} dialect={dialect} />
        ) : append && activeResult ? (
          <div className="h-full overflow-y-auto" data-slot="appended-results">
            {results.map((r) => {
              const shown = shownOf(r.id)!;
              return (
                <AppendedResult
                  key={r.id}
                  n={runIndex(r)}
                  info={r}
                  selected={r.id === active}
                  onSelect={() => select(r.id)}
                >
                  {(height) => gridFor(shown, isActive && r.id === active, height)}
                </AppendedResult>
              );
            })}
          </div>
        ) : activeShown ? (
          gridFor(activeShown, isActive)
        ) : run ? (
          <MessagesView tabId={tabId} run={run} />
        ) : null}
      </div>
    </div>
  );
}

/** One result set of "Append All Results in One Tab": a header, then its grid and footer. */
function AppendedResult({
  n,
  info,
  selected,
  onSelect,
  children,
}: {
  n: number;
  info: ResultSetInfo;
  selected: boolean;
  onSelect: () => void;
  children: (height: number) => ReactNode;
}) {
  const t = useUiText();
  const rows = useResultRowCount(info.id);
  const pending = useResultsStore((s) => stagingOf(s, info.id).changes.size);
  const shownRows = Math.min(STACK_MAX_ROWS, Math.max(STACK_MIN_ROWS, rows + pending));
  return (
    <section
      aria-label={`${t("Result")} ${n}`}
      data-selected={selected || undefined}
      className="border-border border-b last:border-b-0"
      onPointerDownCapture={onSelect}
      onFocusCapture={onSelect}
    >
      <header
        className={cn(
          "bg-surface-2 text-muted-foreground border-border flex h-6 items-center gap-2 border-b px-3 text-[12px] tabular-nums",
          selected && "text-foreground font-medium",
        )}
      >
        {appendedHeader(n, rows, info.durationMs, t)}
        {info.truncated && (
          <TriangleAlert className="text-warning size-3" aria-label={t("Truncated")} />
        )}
      </header>
      {children(STACK_CHROME_H + (shownRows + 1) * ROW_H)}
    </section>
  );
}

function FooterFor({
  shown,
  onShowMessage,
  onTogglePin,
  pinDisabled,
  onExport,
}: {
  shown: Shown;
  onShowMessage: (() => void) | null;
  onTogglePin: (button: HTMLButtonElement) => void;
  pinDisabled: boolean;
  onExport?: () => void;
}) {
  const rows = useResultRowCount(shown.info.id);
  return (
    <ResultFooter
      info={shown.info}
      rows={rows}
      pinned={shown.pin !== null}
      stopped={shown.stopped}
      onShowMessage={onShowMessage}
      onTogglePin={onTogglePin}
      pinDisabled={pinDisabled}
      onExport={onExport}
    />
  );
}
