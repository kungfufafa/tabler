import {
  BookmarkPlus,
  ChevronDown,
  Ellipsis,
  FileDown,
  FolderOpen,
  History,
  ListTree,
  PanelBottomClose,
  PanelBottomOpen,
  Play,
  Save,
  Square,
  TextAlignStart,
  type LucideIcon,
} from "lucide-react";
import { useMemo, useRef, type MouseEvent, type ReactNode } from "react";
import { KbdHint } from "@/components/KbdHint";
import { useDelayedFlag } from "@/hooks/useDelayedFlag";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { ActionId } from "@/features/palette/actions";
import { pinsOf, useResultsStore } from "@/features/results/store";
import { useUiText } from "@/lib/i18n/messages";
import { formatCount, formatDuration } from "@/lib/format/time";
import { formatCombo, isMac } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { appliesPartially, has, useCaps } from "@/lib/caps";
import { cn } from "@/lib/utils";
import { updateQueryTab, useQueryTabField } from "@/stores/queryTabs";
import { useTabsStore } from "@/stores/tabs";
import { useResultRowCount } from "@/stores/resultData";
import { BUSY_LABEL_DELAY_MS, ROW_LIMITS } from "./controller";
import { useCursorLabel } from "./cursor";
import { EditorSettingsMenu } from "./EditorSettingsMenu";
import { ElapsedTimer } from "./ElapsedTimer";
import { runSummaryText } from "./labels";
import { useRunSchema } from "./runSchema";
import { resolveResultPanes } from "./panes";
import { RUN_BUTTON_ACTION, useRunButtonStore, type RunButtonMode } from "./runButton";
import { activeEditorKey, useActiveEditorKey } from "./split";
import { getEditorView } from "./editorStates";
import { summarize, type RunSummary as RunSummaryInfo } from "./runModel";

export interface EditorBarHandlers {
  /** Runs the selection, or everything (⇧⌘↩). */
  run: () => void;
  /** Runs the selection, or the statement under the cursor (⌘↩). */
  runCurrent: () => void;
  cancel: () => void;
  explain: () => void;
  analyze: () => void;
  /** Beautify SQL (⌘I). */
  format: () => void;
  /** Uglify SQL (⇧⌘I). */
  minify: () => void;
  /** Collapses / expands the result pane (⌃`). */
  toggleResults: () => void;
  history: () => void;
  open: () => void;
  save: () => void;
  saveAs: () => void;
  /** "Save Selected SQL Statements As…" (⇧⌘S). */
  saveSelection: () => void;
  /** "Add to Queries…" (⌥⌘S): the selection / current statement as a saved query. */
  addToQueries: () => void;
  /** Opens the export dialog on the shown result, or the selection / statement under the cursor. */
  exportResults: () => void;
}

function Tip({
  label,
  action,
  children,
}: {
  label: string;
  action?: ActionId;
  children: ReactNode;
}) {
  const combo = action ? shortcutFor(action) : undefined;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{children}</TooltipTrigger>
      <TooltipContent className="flex items-center gap-1.5">
        {label}
        {combo && <KbdHint combo={combo} />}
      </TooltipContent>
    </Tooltip>
  );
}

function IconButton({
  icon: Icon,
  label,
  action,
  onClick,
  disabled,
  className,
}: {
  icon: LucideIcon;
  label: string;
  action?: ActionId;
  onClick: (e: MouseEvent<HTMLButtonElement>) => void;
  disabled?: boolean;
  className?: string;
}) {
  return (
    <Tip label={label} action={action}>
      <Button
        variant="ghost"
        size="icon-sm"
        aria-label={label}
        onClick={onClick}
        disabled={disabled}
        className={cn(
          "text-muted-foreground hover:text-foreground hover:bg-accent dark:hover:bg-accent aria-expanded:bg-accent",
          className,
        )}
      >
        <Icon />
      </Button>
    </Tip>
  );
}

const Divider = ({ className }: { className?: string }) => (
  <div className={cn("bg-border h-4 w-px shrink-0", className)} aria-hidden />
);

/** An action's primary shortcut, right-aligned in a menu item. */
function MenuShortcut({ action }: { action: ActionId }) {
  const combo = shortcutFor(action);
  return combo ? <DropdownMenuShortcut>{formatCombo(combo)}</DropdownMenuShortcut> : null;
}

/** An action's shortcut inside a bar button (hidden when the bar is narrow). */
function ButtonKbd({ action, className }: { action: ActionId; className?: string }) {
  const combo = shortcutFor(action);
  if (!combo) return null;
  return (
    <span aria-hidden className={className}>
      <KbdHint combo={combo} />
    </span>
  );
}

const nextFrame: (fn: () => void) => void =
  typeof requestAnimationFrame === "function"
    ? (fn) => void requestAnimationFrame(() => fn())
    : (fn) => void setTimeout(fn, 16);

/**
 * After a Run, Cancel or Explain click, keyboard focus goes back to the editor, as in TablePlus:
 * the clicked button unmounts (Run turns into Cancel and back), which would leave focus on the
 * page body, where typing and ⌘↩ do nothing. The next frame restores focus for the original
 * editor and control, leaving newer focus alone (including safe mode or parameter prompts).
 */
function focusEditorAfterClick(tabId: string): void {
  const key = activeEditorKey(tabId);
  const view = getEditorView(key);
  if (!view) return;
  const origin = document.activeElement;
  nextFrame(() => {
    if (
      useTabsStore.getState().activeId !== tabId ||
      activeEditorKey(tabId) !== key ||
      getEditorView(key) !== view
    )
      return;
    const focused = document.activeElement;
    if (focused && focused !== document.body) {
      if (focused !== origin || !focused.closest('[role="toolbar"], [role="menu"]')) return;
    }
    view.focus();
  });
}

/**
 * A split button's menu that ran something: it must not put focus back on its ⌄ trigger when it
 * closes, since `focusEditorAfterClick` moves it to the editor.
 */
function usePickedFromMenu() {
  const picked = useRef(false);
  return {
    pick: (fn: () => void) => () => {
      picked.current = true;
      fn();
    },
    onCloseAutoFocus: (e: Event) => {
      if (!picked.current) return;
      picked.current = false;
      e.preventDefault();
    },
  };
}

/** A ⇧-click, spelled the platform's way. */
const SHIFT_CLICK = isMac ? "⇧-click" : "Shift+Click";

/** Styles shared by the bar's split buttons (a labelled button + its ⌄ menu). */
const splitMain = "h-7 gap-1 rounded-l-md rounded-r-none px-1 text-[12px]";
const splitMenu = "h-7 w-5 rounded-l-none rounded-r-md px-0";
/** Ghost buttons on the bar's surface-2: the primitive's muted hover does not show there. */
const ghostTone = "hover:bg-accent dark:hover:bg-accent aria-expanded:bg-accent";

/**
 * "Line 4, Column 13, Location 40" (+ the selection size) of the pane used last when split. It
 * truncates before the buttons on the right overflow: their shortcut hints are wider off macOS
 * ("Ctrl+Enter" for "⌘↩"), which the bar's breakpoints do not account for.
 */
function CursorPosition({ tabId }: { tabId: string }) {
  const label = useCursorLabel(useActiveEditorKey(tabId));
  return (
    <span
      data-testid="cursor-position"
      title={label}
      className="text-muted-foreground min-w-0 truncate px-1 text-[12px] whitespace-nowrap tabular-nums @max-[760px]:max-w-28 @max-[560px]:hidden"
    >
      {label}
    </span>
  );
}

/**
 * "Running… 1.2 s": only for assistive tech at first, then visible as muted text once the run has
 * taken `BUSY_LABEL_DELAY_MS`, so a slow query shows that it is still going and for how long.
 */
function BusyLabel({ label, since }: { label: string; since: number }) {
  const visible = useDelayedFlag(true, BUSY_LABEL_DELAY_MS);
  return (
    <span
      data-slot="run-busy"
      className={
        visible
          ? "text-muted-foreground animate-in fade-in flex min-w-0 items-center gap-1.5 truncate text-[12px] whitespace-nowrap tabular-nums duration-300 motion-reduce:animate-none"
          : "sr-only"
      }
    >
      <span className="truncate">{label}</span>
      <ElapsedTimer since={since} />
    </span>
  );
}

/**
 * Whether the bar can leave a finished run's outcome to the results footer: one statement, one
 * result set, no error and not canceled. Scripts, errors and cancels keep their summary.
 */
function quietSummary(s: RunSummaryInfo, resultSets: number): boolean {
  return s.statements === 1 && resultSets === 1 && s.errors === 0 && !s.cancelled;
}

/**
 * What the tab's last run did ("3 statements · 200 rows · 45 ms", errors in red), the running
 * statement with a timer, or the plan's outcome while the Plan pane shows. A plain run of one
 * statement with one result says nothing here while that result shows: its footer already gives
 * the row count and time, and TablePlus shows each of them once.
 */
function RunSummary({ tabId }: { tabId: string }) {
  const t = useUiText();
  const run = useQueryTabField(tabId, "run");
  const plan = useQueryTabField(tabId, "plan");
  const pane = useQueryTabField(tabId, "pane");
  const resultsCollapsed = useQueryTabField(tabId, "resultsCollapsed");
  const pins = useResultsStore((s) => pinsOf(s, tabId));
  const { active, results, pin } = resolveResultPanes(pane, run, plan, pins);
  // A pin from an older run has its own footer and says nothing about this run's rows.
  const shown = pin
    ? run?.results.find((result) => result.id === pin.sourceId)
    : results.find((result) => result.id === active);
  const rows = useResultRowCount(shown ? (pin?.id ?? shown.id) : null);
  const box = "flex min-w-0 items-center gap-1 truncate text-[12px] whitespace-nowrap";

  if (run?.status === "running") {
    const n = run.statements.length;
    return (
      <BusyLabel
        label={
          run.cancelling
            ? t("Stopping…")
            : n > 1
              ? `${t("Running statement")} ${n}…`
              : t("Running…")
        }
        since={run.startedAt}
      />
    );
  }
  if (plan?.status === "running")
    return (
      <BusyLabel label={t(plan.cancelling ? "Stopping…" : "Explaining…")} since={plan.startedAt} />
    );
  if (active === "plan" && plan) {
    const title = t(plan.mode === "analyze" ? "Explain Analyze" : "Explain");
    if (plan.status === "error")
      return (
        <span className={cn(box, "text-error")}>
          {t(plan.mode === "analyze" ? "Explain Analyze failed" : "Explain failed")}
        </span>
      );
    if (plan.status === "cancelled")
      return (
        <span className={cn(box, "text-warning")}>
          {t(plan.mode === "analyze" ? "Explain Analyze canceled" : "Explain canceled")}
        </span>
      );
    return (
      <span className={cn(box, "text-muted-foreground tabular-nums")}>
        {title}
        {plan.result ? ` · ${formatDuration(plan.result.durationMs)}` : ""}
      </span>
    );
  }
  if (!run) return null;
  const s = summarize(run);
  // The footer under the result says the rest (the row limit included).
  if (shown && !resultsCollapsed && quietSummary(s, run.results.length)) return null;
  return (
    <span className={box} title={run.sql.length > 500 ? `${run.sql.slice(0, 500)}…` : run.sql}>
      <span
        className={cn(
          "truncate tabular-nums",
          s.errors > 0 ? "text-error" : s.cancelled ? "text-warning" : "text-muted-foreground",
        )}
      >
        {runSummaryText(s, shown ? rows : null, t)}
      </span>
    </span>
  );
}

/** The schema the next run resolves unqualified names against, when one is selected. */
export function RunSchemaLabel({ connectionId }: { connectionId: string | undefined }) {
  const t = useUiText();
  const schema = useRunSchema(connectionId);
  if (schema === null) return null;
  return (
    <span
      className="text-muted-foreground max-w-40 min-w-0 truncate text-[12px] whitespace-nowrap @max-[560px]:hidden"
      title={`${t("Unqualified table names run against the selected schema")}: ${schema}`}
    >
      {t("Schema")}: {schema}
    </span>
  );
}

const LIMIT_VALUES = ROW_LIMITS.map((l) => (l === null ? "none" : String(l)));

function limitLabel(limit: number | null, t: (message: string) => string): string {
  return limit === null ? t("No limit") : formatCount(limit);
}

/** Rows read per statement: "No limit" (the default), 100, 300, 500, 1,000 or 10,000 (per tab). */
function RowLimitSelect({ tabId }: { tabId: string }) {
  const t = useUiText();
  const limit = useQueryTabField(tabId, "rowLimit");
  const value = limit === null ? "none" : String(limit);
  return (
    <Select
      value={value}
      onValueChange={(v) => updateQueryTab(tabId, { rowLimit: v === "none" ? null : Number(v) })}
    >
      <Tip label={t("Rows read per statement")}>
        <SelectTrigger
          size="sm"
          aria-label={t("Row limit")}
          className={cn(
            "text-muted-foreground hover:text-foreground hover:bg-accent dark:hover:bg-accent gap-1 border-transparent bg-transparent px-2 text-[12px] tabular-nums shadow-none dark:bg-transparent [&_svg]:size-3.5",
            "data-[state=open]:bg-accent data-[state=open]:text-foreground",
          )}
        >
          <SelectValue>
            {limit === null ? t("No limit") : `${t("Limit")} ${formatCount(limit)}`}
          </SelectValue>
        </SelectTrigger>
      </Tip>
      <SelectContent align="end" className="min-w-28">
        {ROW_LIMITS.map((l, i) => (
          <SelectItem key={LIMIT_VALUES[i]} value={LIMIT_VALUES[i]!} className="text-xs">
            {limitLabel(l, t)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const RUN_LABELS: Record<RunButtonMode, { caption: string; tip: string }> = {
  current: { caption: "Run Current", tip: "Run the current statement, or the selection" },
  all: { caption: "Run All", tip: "Run all statements, or the selection" },
};

/**
 * Run as a split button: the button runs the current statement or everything, whichever the menu
 * says it should (TablePlus lets you pick); the menu also runs either one. While a statement or an
 * explain runs, Cancel takes its place.
 */
function RunButton({
  handlers,
  busy,
  cancelling,
}: {
  handlers: EditorBarHandlers;
  busy: boolean;
  cancelling: boolean;
}) {
  const t = useUiText();
  const mode = useRunButtonStore((s) => s.mode);
  const setMode = useRunButtonStore((s) => s.setMode);
  const menu = usePickedFromMenu();
  if (busy) {
    return (
      <Tip label={t(cancelling ? "Stopping…" : "Cancel the running query")} action="query.cancel">
        <Button
          size="xs"
          variant="destructive"
          aria-label={t(cancelling ? "Stopping…" : "Cancel")}
          // As wide as Run, so the buttons beside it stay put when a run starts.
          className="h-7 min-w-[7.5rem] gap-2 rounded-md px-2 text-[12px] @max-[760px]:min-w-0"
          onClick={handlers.cancel}
          disabled={cancelling}
        >
          <Square className="size-3 fill-current" />
          <span className="@max-[440px]:hidden">{t(cancelling ? "Stopping…" : "Cancel")}</span>
          <ButtonKbd action="query.cancel" className="@max-[760px]:hidden" />
        </Button>
      </Tip>
    );
  }
  const label = RUN_LABELS[mode];
  const caption = t(label.caption);
  return (
    <div className="flex shrink-0 items-center">
      <Tip label={t(label.tip)} action={RUN_BUTTON_ACTION[mode]}>
        <Button
          size="xs"
          aria-label={caption}
          className={cn(splitMain, "gap-2 px-2")}
          onClick={mode === "all" ? handlers.run : handlers.runCurrent}
        >
          <Play className="size-3.5 fill-current" />
          <span className="@max-[440px]:hidden">{caption}</span>
          <ButtonKbd action={RUN_BUTTON_ACTION[mode]} className="@max-[760px]:hidden" />
        </Button>
      </Tip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            size="xs"
            aria-label={t("Run options")}
            className={cn(splitMenu, "border-l-primary-foreground/20")}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-60" onCloseAutoFocus={menu.onCloseAutoFocus}>
          <DropdownMenuItem onSelect={menu.pick(handlers.runCurrent)}>
            {t("Run Current")}
            <MenuShortcut action="query.run-current" />
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={menu.pick(handlers.run)}>
            {t("Run All")}
            <MenuShortcut action="query.run" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={handlers.addToQueries}>
            {t("Add to Queries…")}
            <MenuShortcut action="query.add-to-queries" />
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handlers.saveAs}>{t("Save SQL As…")}</DropdownMenuItem>
          <DropdownMenuItem onSelect={handlers.saveSelection}>
            {t("Save Selected SQL Statements As…")}
            <MenuShortcut action="query.save-selection" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuLabel>{t("The Run button runs")}</DropdownMenuLabel>
          <DropdownMenuRadioGroup
            value={mode}
            onValueChange={(v) => setMode(v === "all" ? "all" : "current")}
          >
            <DropdownMenuRadioItem value="current">
              {t("The current statement")}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem value="all">{t("All statements")}</DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function BeautifyButton({ handlers }: { handlers: EditorBarHandlers }) {
  const t = useUiText();
  return (
    <div className="flex shrink-0 items-center">
      <Tip
        label={t("Beautify the selection, or the statement under the cursor")}
        action="query.format"
      >
        <Button
          variant="ghost"
          size="xs"
          aria-label={t("Beautify")}
          className={cn(splitMain, ghostTone)}
          onClick={handlers.format}
        >
          <TextAlignStart className="size-3.5" />
          <span className="@max-[760px]:hidden">{t("Beautify")}</span>
        </Button>
      </Tip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            aria-label={t("Format options")}
            className={cn(splitMenu, ghostTone)}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64">
          <DropdownMenuItem onSelect={handlers.format} className="items-start">
            <span className="flex min-w-0 flex-col">
              {t("Beautify SQL")}
              <span className="text-muted-foreground text-xs leading-4">
                {t("The selection, or the statement under the cursor")}
              </span>
            </span>
            <MenuShortcut action="query.format" />
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handlers.minify} className="items-start">
            <span className="flex min-w-0 flex-col">
              {t("Uglify SQL")}
              <span className="text-muted-foreground text-xs leading-4">
                {t("On one line, without comments")}
              </span>
            </span>
            <MenuShortcut action="query.minify" />
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

function ExplainButton({
  handlers,
  busy,
  analyze = true,
  rollsBack = true,
}: {
  handlers: EditorBarHandlers;
  busy: boolean;
  /** Explain Analyze is offered. */
  analyze?: boolean;
  /** An analyzed statement runs in a transaction that is rolled back. */
  rollsBack?: boolean;
}) {
  const t = useUiText();
  const analyzeNote = t(rollsBack ? "Runs in a rolled-back transaction" : "Runs the statement");
  const menu = usePickedFromMenu();
  return (
    <div className="flex shrink-0 items-center">
      <Tip
        label={
          analyze
            ? `${t("Explain")} (${SHIFT_CLICK}: ${t("Explain Analyze")} — ${analyzeNote})`
            : t("Explain")
        }
        action="query.explain"
      >
        <Button
          variant="ghost"
          size="xs"
          aria-label={t("Explain")}
          className={cn(splitMain, ghostTone)}
          onClick={(e) => (e.shiftKey && analyze ? handlers.analyze() : handlers.explain())}
          disabled={busy}
        >
          <ListTree className="size-3.5" />
          <span className="@max-[760px]:hidden">{t("Explain")}</span>
        </Button>
      </Tip>
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            aria-label={t("Explain options")}
            className={cn(splitMenu, ghostTone)}
            disabled={busy}
          >
            <ChevronDown className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="w-64" onCloseAutoFocus={menu.onCloseAutoFocus}>
          <DropdownMenuItem onSelect={menu.pick(handlers.explain)}>
            {t("Explain")}
            <MenuShortcut action="query.explain" />
          </DropdownMenuItem>
          {analyze && (
            <DropdownMenuItem onSelect={menu.pick(handlers.analyze)} className="items-start">
              <span className="flex min-w-0 flex-col">
                {t("Explain Analyze")}
                <span className="text-muted-foreground text-xs leading-4">{analyzeNote}</span>
              </span>
              <DropdownMenuShortcut>{SHIFT_CLICK}</DropdownMenuShortcut>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

/**
 * History (inline when the bar is wide) and one "⋯" menu with every file action: open, save, save
 * as, add to queries, export. TablePlus keeps its bar this sparse (cursor, limit, Beautify, Run).
 */
function FileActions({ handlers, canExport }: { handlers: EditorBarHandlers; canExport: boolean }) {
  const t = useUiText();
  return (
    <>
      <div className="hidden shrink-0 items-center @min-[840px]:flex">
        <IconButton
          icon={History}
          label={t("History")}
          action="query.history"
          onClick={handlers.history}
        />
      </div>
      <DropdownMenu>
        <Tip label={t("More query actions")}>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={t("More query actions")}
              className={cn("text-muted-foreground hover:text-foreground", ghostTone)}
            >
              <Ellipsis />
            </Button>
          </DropdownMenuTrigger>
        </Tip>
        <DropdownMenuContent align="start" className="w-52">
          <DropdownMenuItem onSelect={handlers.history}>
            <History />
            {t("History")}
            <MenuShortcut action="query.history" />
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onSelect={handlers.open}>
            <FolderOpen />
            {t("Open .sql File…")}
            <MenuShortcut action="query.open" />
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handlers.save}>
            <Save />
            {t("Save")}
            <MenuShortcut action="query.save" />
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handlers.saveAs}>
            <span className="size-4" aria-hidden />
            {t("Save As…")}
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={handlers.addToQueries}>
            <BookmarkPlus />
            {t("Add to Queries…")}
            <MenuShortcut action="query.add-to-queries" />
          </DropdownMenuItem>
          {canExport && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem onSelect={handlers.exportResults}>
                <FileDown />
                {t("Export Results…")}
                <MenuShortcut action="export.open" />
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </>
  );
}

/**
 * The bar under the SQL editor, as in TablePlus: the ⚙ settings, the cursor position, the file
 * actions and the outcome of the last run on the left; the row limit, Beautify, Explain and Run on
 * the right. It is a size container so it degrades instead of overflowing when the main panel is
 * narrow. File actions fold into an overflow menu, status and secondary controls get less space,
 * and the groups wrap on the narrowest split workspaces.
 */
export function EditorBar({
  tabId,
  handlers,
  canExport,
}: {
  tabId: string;
  handlers: EditorBarHandlers;
  canExport: boolean;
}) {
  const t = useUiText();
  const run = useQueryTabField(tabId, "run");
  const plan = useQueryTabField(tabId, "plan");
  const resultsCollapsed = useQueryTabField(tabId, "resultsCollapsed");
  const busy = run?.status === "running" || plan?.status === "running";
  const cancelling =
    (run?.status === "running" && run.cancelling) ||
    (plan?.status === "running" && plan.cancelling);
  // What the session offers (unknown: everything, as for the core sessions).
  const connectionId = useTabsStore((s) => s.tabs.find((t) => t.id === tabId)?.connectionId);
  const caps = useCaps(connectionId ?? null);
  const offers = (f: Parameters<typeof has>[1]) => caps === null || has(caps, f);
  // Clicks on Run / Cancel / Explain leave focus in the editor (shortcuts and the palette call
  // `handlers` directly and keep focus where it was).
  const runHandlers = useMemo(() => {
    const back = (fn: () => void) => () => {
      focusEditorAfterClick(tabId);
      fn();
    };
    return {
      ...handlers,
      run: back(handlers.run),
      runCurrent: back(handlers.runCurrent),
      cancel: back(handlers.cancel),
      explain: back(handlers.explain),
      analyze: back(handlers.analyze),
    };
  }, [handlers, tabId]);

  return (
    <div
      role="toolbar"
      aria-label={t("Query")}
      className="border-border bg-surface-2 @container shrink-0 border-t"
    >
      <div className="flex min-h-10 flex-wrap items-center gap-x-2 gap-y-1 px-2 py-1 @max-[440px]:gap-x-1">
        <div className="flex min-w-0 items-center gap-1">
          <EditorSettingsMenu />
          <IconButton
            icon={resultsCollapsed ? PanelBottomOpen : PanelBottomClose}
            label={t(resultsCollapsed ? "Show results" : "Hide results")}
            action="query.toggle-results"
            onClick={handlers.toggleResults}
          />
          <CursorPosition tabId={tabId} />
          <Divider className="@max-[560px]:hidden" />
          <FileActions handlers={handlers} canExport={canExport} />
        </div>
        <Divider className="@max-[440px]:hidden" />
        {/* On the narrowest panes the outcome of the run takes a row of its own. */}
        <RunSchemaLabel connectionId={connectionId} />
        <div className="flex min-w-0 flex-1 items-center empty:hidden @max-[440px]:order-last @max-[440px]:basis-full">
          <RunSummary tabId={tabId} />
        </div>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-1">
          <RowLimitSelect tabId={tabId} />
          {offers("format") && <BeautifyButton handlers={handlers} />}
          {offers("explain") && (
            <ExplainButton
              handlers={runHandlers}
              busy={busy}
              analyze={offers("explainAnalyze")}
              rollsBack={caps === null || !appliesPartially(caps.data.transactions)}
            />
          )}
          <RunButton handlers={runHandlers} busy={busy} cancelling={cancelling} />
        </div>
      </div>
    </div>
  );
}
