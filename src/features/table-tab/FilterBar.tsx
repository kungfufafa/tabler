import { ChevronDown, Copy, FileDown, Minus, Plus, Settings } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Kbd } from "@/components/Kbd";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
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
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { consoleSegments } from "@/features/console/highlight";
import { writeClipboard } from "@/features/datagrid/clipboard";
import { keepCellEditorFocused } from "@/features/datagrid/useDraftWork";
import { useAction, type ActionId } from "@/features/palette/actions";
import { useUiText } from "@/lib/i18n/messages";
import type { ColumnMeta, Conjunction, Dialect, FilterOp, RawFilter } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { radioGroupKeyDown } from "@/lib/radioKeys";
import { cn } from "@/lib/utils";
import {
  FILTER_DEFAULT_COLUMNS,
  FILTER_DEFAULT_OPERATORS,
  FILTER_DEFAULT_STATES,
  setPref,
  usePrefs,
  type FilterDefaultColumn,
  type FilterDefaultOperator,
  type FilterDefaultState,
} from "@/stores/prefs";
import type { FilterRowSpec } from "@/stores/tableTabs";
import { BAR_HOVER, BarIconButton, BarTooltip } from "./BarParts";
import { focusFilterRow, type FilterPart } from "./filterFocus";
import { RawSqlInput } from "./RawSqlInput";
import {
  ANY_COLUMN,
  CORE_FILTERS,
  defaultFilterRow,
  isAnyColumnRow,
  isRawSqlRow,
  isTextValueOp,
  opAllowed,
  opDef,
  opLabel,
  opsFor,
  RAW_SQL_COLUMN,
  rowValueError,
  targetOf,
  whereOfPageSql,
  type FilterSession,
  type OpDef,
} from "./filters";

const RAW_SQL_PLACEHOLDER = "e.g. age > 30 AND name LIKE 'A%'";
/**
 * A field of the bar (docs/ui-conventions.md, Forms): h-6, 11px at every window width (the
 * primitive's `md:text-sm` would win otherwise); `data-[size=sm]:h-6` beats a small select's h-7.
 */
const FIELD_CLASS =
  "bg-surface h-6 rounded-md font-mono text-xs md:text-xs data-[size=sm]:h-6 data-[size=sm]:rounded-md";

/** How the raw filter row reads for each kind of raw filter a session takes. */
const RAW_FILTER: Record<RawFilter, { label: string; hint: string; placeholder: string }> = {
  sqlWhere: { label: "Raw SQL", hint: "WHERE …", placeholder: RAW_SQL_PLACEHOLDER },
  json: { label: "Raw query", hint: "{ … }", placeholder: 'e.g. {"age": {"$gt": 30}}' },
  queryString: { label: "Query string", hint: "q=…", placeholder: "e.g. age:>30 AND name:A*" },
};

/** The hint in a value field: a list, a pattern, JSON, hex (a blob column) or any column's text. */
function valuePlaceholder(
  def: OpDef,
  any: boolean,
  hex: boolean,
  t: (message: string) => string,
): string {
  if (hex) return def.arity === "list" ? "hex, hex, …" : "hex, e.g. 00ff";
  if (def.arity === "list") return "a, b, c";
  if (def.op === "like" || def.op === "notLike" || def.op === "ilike") return "%pattern%";
  if (def.op === "jsonContains" || def.op === "jsonNotContains") return '{"key": "value"}';
  return t(any ? "value in any column" : "value");
}

/** Display form of an action's primary shortcut ("" when it has none). */
const keysOf = (id: ActionId) => formatCombo(shortcutFor(id) ?? "");

/**
 * The strip's key legend (TablePlus prints one between SQL and Clear). Read when rendered, so a
 * rebound key shows as bound; a key with no binding is left out.
 */
const LEGEND_ITEMS: ReadonlyArray<{ label: string; id?: ActionId; keys?: string }> = [
  { label: "Insert", id: "filter.duplicate" },
  { label: "Remove", id: "filter.remove" },
  { label: "Up", id: "filter.prev" },
  { label: "Down", id: "filter.next" },
  { label: "Check", id: "filter.toggle" },
  { label: "Apply", keys: "Enter" },
  { label: "Hide", keys: "Escape" },
];
function legendText(t: (message: string) => string): string {
  return LEGEND_ITEMS.flatMap(({ label, id, keys }) => {
    const combo = keys ?? (id ? shortcutFor(id) : undefined);
    return combo ? [`${t(label)}: ${formatCombo(combo)}`] : [];
  }).join("  ·  ");
}

const COLUMN_LABELS: Record<FilterDefaultColumn, string> = {
  primaryKey: "Primary key when available",
  anyColumn: "Any column",
  rawSql: "Raw SQL",
};
const OPERATOR_LABELS: Record<FilterDefaultOperator, string> = { eq: "=", contains: "Contains" };
const STATE_LABELS: Record<FilterDefaultState, string> = {
  restore: "Restore the last filter state",
  show: "Always show",
  hide: "Always hide",
};

/**
 * The "SQL" button: the SELECT the table shows now (the page's own, values inlined, highlighted
 * like the console's), or only its WHERE; Copy puts the shown text on the clipboard.
 */
function SqlButton({
  sql,
  dirty,
  dialect,
}: {
  sql: string | null;
  dirty: boolean;
  /** Highlights the query; null: another engine's query, shown plain. */
  dialect: Dialect | null;
}) {
  const t = useUiText();
  const [view, setView] = useState<"full" | "where">("full");
  const where = whereOfPageSql(sql);
  const applyKeys = shortcutFor("filter.apply");
  const shown = view === "full" ? sql : where ? `WHERE ${where}` : null;
  const copy = async () => {
    if (!shown) return;
    try {
      await writeClipboard(shown);
      toast.success(t("Copied"));
    } catch (e) {
      toast.error(t("Could not copy to the clipboard"), { description: (e as Error).message });
    }
  };
  const tab = (id: typeof view, label: string) => (
    <button
      type="button"
      role="radio"
      aria-checked={view === id}
      tabIndex={view === id ? 0 : -1}
      onKeyDown={radioGroupKeyDown}
      onClick={() => setView(id)}
      className={cn(
        "focus-visible:ring-ring/50 rounded px-1.5 text-xs leading-5 transition-colors outline-none focus-visible:ring-2",
        view === id
          ? "bg-brand-soft text-brand-foreground"
          : "text-muted-foreground hover:bg-accent hover:text-foreground",
      )}
    >
      {label}
    </button>
  );
  return (
    <Popover>
      <BarTooltip label={t("Show the query of the rows shown")}>
        <PopoverTrigger asChild>
          <Button
            variant="ghost"
            size="xs"
            aria-label={t("Show the filter's SQL")}
            className={cn("text-muted-foreground hover:text-foreground font-mono", BAR_HOVER)}
          >
            SQL
          </Button>
        </PopoverTrigger>
      </BarTooltip>
      <PopoverContent
        side="bottom"
        align="start"
        className="w-[32rem] max-w-[90vw] gap-2 p-3 text-xs"
      >
        <div className="flex items-center gap-1">
          <div
            role="radiogroup"
            aria-label={t("SQL to show")}
            className="flex items-center gap-0.5"
          >
            {tab("full", t("Full query"))}
            {tab("where", t("WHERE only"))}
          </div>
          <span className="flex-1" />
          <Button
            variant="ghost"
            size="xs"
            disabled={!shown}
            onClick={() => void copy()}
            className="text-muted-foreground hover:text-foreground"
          >
            <Copy />
            {t("Copy")}
          </Button>
        </div>
        {shown ? (
          <pre
            data-testid={view === "full" ? "filter-sql" : "filter-where"}
            className="bg-surface border-border max-h-60 overflow-auto rounded-md border px-2 py-1.5 font-mono text-[11.5px] whitespace-pre-wrap select-text"
          >
            {consoleSegments(shown, dialect).map((seg, i) => (
              <span key={i} className={seg.cls || undefined}>
                {seg.text}
              </span>
            ))}
          </pre>
        ) : (
          <p className="text-muted-foreground text-xs">
            {t(
              sql === null ? "The query shows once the page has loaded." : "No filter is applied.",
            )}
          </p>
        )}
        {dirty && (
          <p className="text-muted-foreground text-xs">
            {t("The bar has changes that are not applied yet")}
            {applyKeys ? (
              <>
                {" ("}
                <Kbd combo={applyKeys} className="mx-0.5 align-middle" />
                {` ${t("applies them")}).`}
              </>
            ) : (
              "."
            )}
          </p>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** ⚙: the defaults new filter rows and newly opened tables start from (preferences). */
function FilterSettings() {
  const t = useUiText();
  const column = usePrefs((p) => p.filterDefaultColumn);
  const operator = usePrefs((p) => p.filterDefaultOperator);
  const state = usePrefs((p) => p.filterDefaultState);
  return (
    <DropdownMenu modal={false}>
      <BarTooltip label={t("Filter settings")}>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={t("Filter settings")}
            className={cn("text-muted-foreground hover:text-foreground", BAR_HOVER)}
          >
            <Settings />
          </Button>
        </DropdownMenuTrigger>
      </BarTooltip>
      <DropdownMenuContent align="start" side="bottom" className="w-60">
        <DropdownMenuLabel>{t("Default filter column")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={column}
          onValueChange={(v) => setPref("filterDefaultColumn", v as FilterDefaultColumn)}
        >
          {FILTER_DEFAULT_COLUMNS.map((v) => (
            <DropdownMenuRadioItem key={v} value={v}>
              {t(COLUMN_LABELS[v])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("Default filter operator")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={operator}
          onValueChange={(v) => setPref("filterDefaultOperator", v as FilterDefaultOperator)}
        >
          {FILTER_DEFAULT_OPERATORS.map((v) => (
            <DropdownMenuRadioItem key={v} value={v} className="font-mono">
              {t(OPERATOR_LABELS[v])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuLabel>{t("Default filter state")}</DropdownMenuLabel>
        <DropdownMenuRadioGroup
          value={state}
          onValueChange={(v) => setPref("filterDefaultState", v as FilterDefaultState)}
        >
          {FILTER_DEFAULT_STATES.map((v) => (
            <DropdownMenuRadioItem key={v} value={v}>
              {t(STATE_LABELS[v])}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

/** `[Apply All ▾]`: AND (⌘↩, the default) or OR (⇧⌘↩) over the checked rows. */
function ApplyAll({
  dirty,
  title,
  onApply,
}: {
  dirty: boolean;
  title: string;
  onApply: (conjunction: Conjunction) => void;
}) {
  const t = useUiText();
  // Changes waiting to be applied make Apply All the bar's primary action (the brand fill).
  const variant = dirty ? "default" : "outline";
  const actionClass = "transition-colors";
  const editorBeforeMenu = useRef<HTMLElement | null>(null);
  return (
    <div className="flex items-center">
      <Button
        size="xs"
        onMouseDown={keepCellEditorFocused}
        onClick={() => onApply("and")}
        variant={variant}
        title={title}
        className={cn(actionClass, "rounded-r-none")}
      >
        {t("Apply All")}
      </Button>
      <DropdownMenu
        modal={false}
        onOpenChange={(open) => {
          if (!open) return;
          const focused = document.activeElement;
          editorBeforeMenu.current =
            focused instanceof HTMLElement && focused.closest('[data-scope="grid-edit"]')
              ? focused
              : null;
        }}
      >
        <DropdownMenuTrigger asChild>
          <Button
            size="xs"
            variant={variant}
            aria-label={t("Apply All options")}
            data-preserve-cell-draft
            className={cn(
              actionClass,
              "border-l-border -ml-px rounded-l-none px-1",
              dirty && "border-l-primary-foreground/30",
            )}
          >
            <ChevronDown />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-auto min-w-72"
          data-preserve-cell-draft
          onCloseAutoFocus={(event) => {
            const editor = editorBeforeMenu.current;
            editorBeforeMenu.current = null;
            if (!editor?.isConnected) return;
            event.preventDefault();
            editor.focus({ preventScroll: true });
          }}
        >
          <DropdownMenuItem onSelect={() => onApply("and")}>
            {t("Apply All Checked Filters with AND – Default")}
            <DropdownMenuShortcut>{keysOf("filter.apply")}</DropdownMenuShortcut>
          </DropdownMenuItem>
          <DropdownMenuItem onSelect={() => onApply("or")}>
            {t("Apply All Checked Filters with OR")}
            <DropdownMenuShortcut>{keysOf("filter.apply-or")}</DropdownMenuShortcut>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  );
}

type Popup = { id: string; part: "column" | "op" };

/**
 * The filter rows above the grid (TablePlus): `[✓] [column] [operator] [value] [Apply] [−] [+]`,
 * then a strip with ⚙, Export, the applied SQL, the keys, Clear and Apply All ▾. The column list
 * starts with Raw SQL (with column / keyword autocomplete) and Any column; the operators follow
 * the driver. A row's Apply (or ↩ in its value) applies that filter alone (TablePlus); Apply All
 * (⌘↩ anywhere) applies the checked rows with AND, ⇧⌘↩ with OR; ⌘I duplicates the
 * focused row (its column and operator, the value left blank) and ⇧⌘I removes it; ⌘↑ / ⌘↓ move
 * between rows (⌘↓ on the last one goes down to the data), ⌘B checks / unchecks one, ⌘← / ⌘→ open
 * its column / operator list, and ⎋ closes the bar.
 */
export function FilterBar({
  columns,
  rows,
  conjunction,
  dirty,
  dialect = "postgres",
  session = CORE_FILTERS,
  sql = null,
  onChange,
  onApply,
  onClear,
  onClose,
  onExport,
  focusRequest = 0,
  focusRowId = null,
  onApplyRow,
  appliedRows,
  table = "",
  onFocusData,
}: {
  columns: ColumnMeta[];
  rows: FilterRowSpec[];
  conjunction: Conjunction;
  /** The rows differ from the applied filters. */
  dirty: boolean;
  /** Decides the "– Case …" labels and highlights the SQL; null: another engine's. */
  dialect?: Dialect | null;
  /** What the session's filters offer (operators, raw filter, Any column): a core session's. */
  session?: FilterSession;
  /** The current page's SELECT (the "SQL" button shows its WHERE). */
  sql?: string | null;
  onChange: (rows: FilterRowSpec[], conjunction: Conjunction) => void;
  /** Applies the checked rows, joined with `conjunction` (the bar's own when not given). */
  onApply: (conjunction?: Conjunction) => void;
  onClear: () => void;
  /** ⎋ with the focus in the bar (and no popover open). */
  onClose?: () => void;
  /** Exports the rows the applied filters select. */
  onExport?: () => void;
  /**
   * Bumped by ⌘F (and the Filters button): the value field of `focusRowId` (the last applied
   * filter) takes the focus, else the last row's. 0 = no request yet.
   */
  focusRequest?: number;
  focusRowId?: string | null;
  /** A row's Apply / ↩: applies that filter alone; without it they apply all checked rows. */
  onApplyRow?: (id: string) => void;
  /** The applied filters: a row that matches its applied self reads "Applied". */
  appliedRows?: readonly FilterRowSpec[];
  /** The table's name (Raw SQL completes its columns). */
  table?: string;
  /** ⌘↓ on the last row: the focus goes down to the data grid. */
  onFocusData?: () => void;
}) {
  const t = useUiText();
  const barRef = useRef<HTMLDivElement>(null);
  const defaultColumn = usePrefs((p) => p.filterDefaultColumn);
  const defaultOperator = usePrefs((p) => p.filterDefaultOperator);
  const fresh = () =>
    defaultFilterRow(columns, { column: defaultColumn, operator: defaultOperator }, session);
  const defaultOp: FilterOp = fresh().op;
  const offered = session.ops;
  const rawFilter = session.raw === null ? null : RAW_FILTER[session.raw];
  /** Where the focus goes once `rows` changes (⌘I / ⇧⌘I / + / ⌘↑ / ⌘↓). */
  const focusAfter = useRef<{ index: number; part: FilterPart } | null>(null);
  const focusRow = (index: number, part: FilterPart) => focusFilterRow(barRef.current, index, part);
  useEffect(() => {
    const f = focusAfter.current;
    if (f === null) return;
    focusAfter.current = null;
    focusRow(f.index, f.part);
  }, [rows]);
  // ⌘F jumps to the last applied filter (TablePlus b190), its text selected to type over.
  useEffect(() => {
    if (focusRequest === 0) return;
    const at = focusRowId === null ? -1 : rows.findIndex((r) => r.id === focusRowId);
    focusRow(at >= 0 ? at : rows.length - 1, "value");
    const el = document.activeElement;
    if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) el.select();
    // Only a new request moves the focus, not edits to the rows.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusRequest]);
  const [popup, setPopup] = useState<Popup | null>(null);

  const update = (id: string, patch: Partial<FilterRowSpec>) =>
    onChange(
      rows.map((r) => (r.id === id ? { ...r, ...patch } : r)),
      conjunction,
    );
  /** A new column: an operator it does not offer goes back to the default one. */
  const changeColumn = (row: FilterRowSpec, column: string) => {
    const keep = column === RAW_SQL_COLUMN || opAllowed(row.op, offered, targetOf(column, columns));
    update(row.id, keep ? { column } : { column, op: defaultOp });
  };
  const add = () => onChange([...rows, fresh()], conjunction);
  /** A blank condition on the column and operator of `row` (the value left to type). */
  const likeRow = (row: FilterRowSpec): FilterRowSpec => {
    const blank = { ...fresh(), column: row.column, op: row.op };
    if (!opAllowed(blank.op, offered, targetOf(blank.column, columns)))
      blank.op = opAllowed("eq", offered) ? "eq" : defaultOp;
    return blank;
  };
  /** `+`: a blank condition on the same column and operator, right under `id`. */
  const addAfter = (id: string) => {
    const at = rows.findIndex((r) => r.id === id);
    if (at < 0) return add();
    const next = [...rows];
    next.splice(at + 1, 0, likeRow(rows[at]!));
    focusAfter.current = { index: at + 1, part: "value" };
    onChange(next, conjunction);
  };
  /** ⌘I: TablePlus clones the column and the operator only; the value is typed anew. */
  const duplicate = (id: string) => {
    const at = rows.findIndex((r) => r.id === id);
    if (at < 0) return;
    const next = [...rows];
    next.splice(at + 1, 0, likeRow(rows[at]!));
    focusAfter.current = { index: at + 1, part: "value" };
    onChange(next, conjunction);
  };
  const remove = (id: string) => {
    const at = rows.findIndex((r) => r.id === id);
    if (at < 0) return;
    focusAfter.current = {
      index: Math.max(0, at === rows.length - 1 ? at - 1 : at),
      part: "value",
    };
    onChange(
      rows.filter((r) => r.id !== id),
      conjunction,
    );
  };

  // The bar's keys are the keymap's "filter" scope (`data-scope="filter"` below): the keyboard
  // provider resolves them before any control sees the key (a select trigger would open on ↩),
  // and they act on the row that holds the focus.
  const rowOf = (target: Element | null) =>
    target?.closest<HTMLElement>("[data-filter-row]")?.dataset.filterRow ?? null;
  const partOf = (target: Element | null): FilterPart =>
    (target?.closest<HTMLElement>("[data-filter-part]")?.dataset.filterPart as
      FilterPart | undefined) ?? "value";
  const focusedRow = () => {
    const id = rowOf(document.activeElement);
    const at = id === null ? -1 : rows.findIndex((r) => r.id === id);
    return at < 0 ? null : { id: id!, at, row: rows[at]! };
  };
  const [hasFocus, setHasFocus] = useState(false);
  const on = <T,>(handler: T): T | null => (hasFocus ? handler : null);
  useAction(
    "filter.apply",
    on(() => onApply("and")),
  );
  useAction(
    "filter.apply-or",
    on(() => onApply("or")),
  );
  useAction(
    "filter.duplicate",
    on(() => {
      const f = focusedRow();
      if (f) duplicate(f.id);
      else add();
    }),
  );
  useAction(
    "filter.remove",
    on(() => {
      const f = focusedRow();
      if (f) remove(f.id);
    }),
  );
  const step = (by: number) => {
    const f = focusedRow();
    if (!f) return;
    // ⌘↓ on the last row leaves the bar for the data.
    if (by > 0 && f.at === rows.length - 1 && onFocusData) return onFocusData();
    const part = partOf(document.activeElement);
    focusRow(Math.max(0, Math.min(rows.length - 1, f.at + by)), part);
  };
  useAction(
    "filter.prev",
    on(() => step(-1)),
  );
  useAction(
    "filter.next",
    on(() => step(1)),
  );
  useAction(
    "filter.toggle",
    on(() => {
      const f = focusedRow();
      if (f) update(f.id, { enabled: !f.row.enabled });
    }),
  );
  useAction(
    "filter.column",
    on(() => {
      const f = focusedRow();
      if (f) setPopup({ id: f.id, part: "column" });
    }),
  );
  useAction(
    "filter.operator",
    on(() => {
      const f = focusedRow();
      if (f && !isRawSqlRow(f.row)) setPopup({ id: f.id, part: "op" });
    }),
  );

  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.nativeEvent.isComposing || e.key !== "Escape" || e.defaultPrevented || !onClose) return;
    if (!e.currentTarget.contains(e.target as Node)) return;
    e.preventDefault();
    onClose();
  };
  const applyRow = (row: FilterRowSpec) => {
    if (!isRawSqlRow(row) && targetOf(row.column, columns) === null) return;
    if (onApplyRow) onApplyRow(row.id);
    else onApply();
  };
  const onKey = (e: React.KeyboardEvent, row: FilterRowSpec) => {
    if (e.nativeEvent.isComposing) return;
    if (e.key === "Enter" && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      e.preventDefault();
      applyRow(row);
    }
  };
  /**
   * Whether the row still matches a checked, previously applied condition. Invalid conditions
   * are skipped by `toFilterGroup` even if they match.
   */
  const matchesApplied = (row: FilterRowSpec) =>
    (appliedRows ?? []).some(
      (a) =>
        a.id === row.id &&
        a.enabled &&
        row.enabled &&
        a.column === row.column &&
        a.op === row.op &&
        a.value === row.value &&
        a.value2 === row.value2,
    );
  const columnNames = columns.map((c) => c.name);
  const applyTitle = [
    `${t("Apply All checked filters")} (${formatCombo("Enter")} ${t("in a value")},`,
    `${keysOf("filter.apply")} ${t("with AND")},`,
    `${keysOf("filter.apply-or")} ${t("with OR")})`,
  ].join(" ");
  const applyShortcut = shortcutFor("filter.apply");
  // AND / OR sits in its own column once there is more than one condition to join.
  const joined = rows.length > 1;
  const popupProps = (row: FilterRowSpec, part: Popup["part"]) => ({
    open: popup?.id === row.id && popup.part === part,
    onOpenChange: (open: boolean) => setPopup(open ? { id: row.id, part } : null),
  });
  return (
    <div
      ref={barRef}
      role="region"
      aria-label={t("Filters")}
      className="border-border bg-surface-2 @container flex shrink-0 flex-col border-b"
      data-scope="filter"
      onKeyDown={onKeyDown}
      onFocus={(e) => {
        if (e.currentTarget.contains(e.target as Node)) setHasFocus(true);
      }}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setHasFocus(false);
      }}
    >
      <div className="flex flex-col gap-1 px-2 py-2">
        {rows.map((row, i) => {
          const def = opDef(row.op);
          const raw = isRawSqlRow(row);
          const any = isAnyColumnRow(row);
          const hasValue = raw || def.arity !== 0;
          const target = targetOf(row.column, columns);
          const missingColumn = !raw && target === null;
          const ops = opsFor(offered, target);
          const applyRowTitle = [
            `${t("Apply this filter alone")} (${formatCombo("Enter")} ${t("in its value")});`,
            t("Apply All applies the checked ones"),
          ].join(" ");
          const error = rowValueError(row, columns);
          const displayError = error ? t(error) : null;
          const errorId = error ? `filter-error-${row.id}` : undefined;
          const errorMessage = displayError
            ? [
                `${row.column}: ${displayError}`,
                `— ${t("this condition is skipped until it is fixed.")}`,
              ].join(" ")
            : null;
          const applied = !error && matchesApplied(row);
          const enabledTitle =
            displayError ??
            t(row.enabled ? "Applied (uncheck to skip it)" : "Skipped (check to apply it)");
          const invalidValue = !!error && !missingColumn;
          const hex = columns.find((c) => c.name === row.column)?.kind === "bytes";
          return (
            <Fragment key={row.id}>
              <div
                data-filter-row={row.id}
                className="flex min-w-0 flex-wrap items-center gap-1 @lg:flex-nowrap"
              >
                <Checkbox
                  checked={row.enabled}
                  onCheckedChange={(v) => update(row.id, { enabled: v === true })}
                  aria-label={t("Enable filter")}
                  data-filter-part="check"
                  title={`${enabledTitle} · ${keysOf("filter.toggle")}`}
                />
                {joined && (
                  <div className="flex w-10 shrink-0 justify-center">
                    {i > 0 && (
                      <button
                        type="button"
                        className="text-brand-foreground hover:bg-accent focus-visible:ring-ring/50 rounded px-1 font-mono text-xs leading-5 transition-colors outline-none focus-visible:ring-2"
                        title={t("Toggle AND / OR for all conditions")}
                        onClick={() => onChange(rows, conjunction === "and" ? "or" : "and")}
                      >
                        {conjunction.toUpperCase()}
                      </button>
                    )}
                  </div>
                )}
                <Select
                  value={row.column}
                  onValueChange={(v) => changeColumn(row, v)}
                  {...popupProps(row, "column")}
                >
                  <SelectTrigger
                    size="sm"
                    aria-label={t("Filter column")}
                    aria-invalid={missingColumn || undefined}
                    aria-describedby={missingColumn ? errorId : undefined}
                    data-filter-part="column"
                    title={`${t("Column")} (${keysOf("filter.column")})`}
                    className={cn(
                      FIELD_CLASS,
                      "shrink-0",
                      raw ? "w-28" : "w-40 @max-xl:w-32 @max-md:w-24",
                    )}
                  >
                    <SelectValue placeholder={t("Column")}>
                      {missingColumn ? row.column : undefined}
                    </SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {rawFilter && (
                      <SelectItem value={RAW_SQL_COLUMN} className="text-xs">
                        {t(rawFilter.label)}
                        <span className="text-muted-foreground ml-2 font-mono">
                          {rawFilter.hint}
                        </span>
                      </SelectItem>
                    )}
                    {session.anyColumn && (
                      <SelectItem value={ANY_COLUMN} className="text-xs">
                        {t("Any column")}
                      </SelectItem>
                    )}
                    {(rawFilter || session.anyColumn) && <SelectSeparator />}
                    {columns.map((c) => (
                      <SelectItem key={c.name} value={c.name} className="font-mono text-xs">
                        {c.name}
                        <span className="text-muted-foreground ml-2">{c.dataType}</span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                {raw ? (
                  <RawSqlInput
                    value={row.value}
                    onValueChange={(value) => update(row.id, { value })}
                    onEnter={() => applyRow(row)}
                    dialect={session.raw === "sqlWhere" ? dialect : null}
                    table={table}
                    columns={columnNames}
                    placeholder={rawFilter?.placeholder ?? RAW_SQL_PLACEHOLDER}
                    aria-label={t(session.raw === "sqlWhere" ? "Raw SQL condition" : "Raw filter")}
                    data-filter-value
                    data-filter-part="value"
                    spellCheck={false}
                    autoCapitalize="off"
                    autoCorrect="off"
                    className={FIELD_CLASS}
                    autoFocus={i === rows.length - 1 && row.value === ""}
                  />
                ) : (
                  <Select
                    value={row.op}
                    onValueChange={(v) => update(row.id, { op: v as FilterOp })}
                    {...popupProps(row, "op")}
                  >
                    <SelectTrigger
                      size="sm"
                      aria-label={t("Filter operator")}
                      data-filter-part="op"
                      title={`${t("Operator")} (${keysOf("filter.operator")})`}
                      className={cn(FIELD_CLASS, "w-28 shrink-0 @max-xl:w-24 @max-md:w-20")}
                    >
                      <SelectValue>{t(opLabel(row.op, dialect))}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      {ops.map((o) => (
                        <SelectItem key={o.op} value={o.op} className="font-mono text-xs">
                          {t(opLabel(o.op, dialect))}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
                {!raw && def.arity !== 0 && (
                  <Input
                    value={row.value}
                    onChange={(e) => update(row.id, { value: e.target.value })}
                    onKeyDown={(e) => onKey(e, row)}
                    aria-label={t("Filter value")}
                    aria-invalid={invalidValue || undefined}
                    aria-describedby={invalidValue ? errorId : undefined}
                    title={invalidValue ? (displayError ?? undefined) : undefined}
                    data-filter-value
                    data-filter-part="value"
                    placeholder={valuePlaceholder(def, any, hex && !isTextValueOp(row.op), t)}
                    className={cn(FIELD_CLASS, "min-w-12 flex-1")}
                    autoFocus={i === rows.length - 1 && row.value === ""}
                  />
                )}
                {!raw && def.arity === 2 && (
                  <>
                    <span className="text-muted-foreground text-xs">AND</span>
                    <Input
                      value={row.value2}
                      onChange={(e) => update(row.id, { value2: e.target.value })}
                      onKeyDown={(e) => onKey(e, row)}
                      aria-label={t("Second filter value")}
                      aria-invalid={invalidValue || undefined}
                      aria-describedby={invalidValue ? errorId : undefined}
                      title={invalidValue ? (displayError ?? undefined) : undefined}
                      placeholder={hex ? "hex, e.g. ffff" : undefined}
                      data-filter-part="value2"
                      className={cn(FIELD_CLASS, "min-w-12 flex-1")}
                    />
                  </>
                )}
                {!hasValue && <span className="flex-1" />}
                <div className="ml-auto flex shrink-0 items-center">
                  <Button
                    variant={applied ? "ghost" : "outline"}
                    size="xs"
                    className={cn(
                      "mr-1 w-16 transition-colors",
                      applied && cn("text-muted-foreground", BAR_HOVER),
                    )}
                    data-filter-part="apply"
                    disabled={missingColumn}
                    onMouseDown={keepCellEditorFocused}
                    onClick={() => applyRow(row)}
                    title={
                      missingColumn
                        ? (displayError ?? undefined)
                        : onApplyRow
                          ? applyRowTitle
                          : applyTitle
                    }
                  >
                    {t(applied ? "Applied" : "Apply")}
                  </Button>
                  <BarIconButton
                    label={t("Remove filter")}
                    tooltip={t("Remove this condition")}
                    action="filter.remove"
                    onClick={() => remove(row.id)}
                  >
                    <Minus />
                  </BarIconButton>
                  <BarIconButton
                    label={t("Add filter")}
                    tooltip={t("Add a condition like this one below")}
                    action="filter.duplicate"
                    onClick={() => addAfter(row.id)}
                  >
                    <Plus />
                  </BarIconButton>
                </div>
              </div>
              {/* Said in words, not only by a red border: this condition is not applied. */}
              {errorMessage && (
                <p
                  id={errorId}
                  role="alert"
                  className="text-error truncate pl-6 text-xs"
                  title={displayError ?? undefined}
                >
                  {errorMessage}
                </p>
              )}
            </Fragment>
          );
        })}
      </div>
      <div className="border-border flex h-8 items-center gap-1 border-t px-2">
        <FilterSettings />
        {onExport && (
          <BarTooltip label={t("Export the filtered rows")}>
            <Button
              variant="ghost"
              size="xs"
              onClick={onExport}
              className={cn("text-muted-foreground hover:text-foreground", BAR_HOVER)}
            >
              <FileDown />
              {t("Export")}
            </Button>
          </BarTooltip>
        )}
        <SqlButton sql={sql} dirty={dirty} dialect={dialect} />
        {/* TablePlus prints the bar's keys in the strip; dropped when the window is narrow. */}
        <span className="flex min-w-0 flex-1 justify-center px-2">
          <span
            data-testid="filter-keys"
            aria-hidden
            className="text-muted-foreground truncate text-xs @max-lg:hidden"
          >
            {legendText(t)}
          </span>
        </span>
        <BarTooltip label={t("Remove every condition and show all rows")}>
          <Button
            variant="ghost"
            size="xs"
            onMouseDown={keepCellEditorFocused}
            onClick={onClear}
            disabled={rows.length === 0}
            className={cn("text-muted-foreground hover:text-foreground", BAR_HOVER)}
          >
            {t("Clear")}
          </Button>
        </BarTooltip>
        {applyShortcut && <Kbd combo={applyShortcut} className="mr-1 @max-lg:hidden" />}
        <ApplyAll dirty={dirty} title={applyTitle} onApply={onApply} />
      </div>
    </div>
  );
}
