import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowDown,
  ArrowDownUp,
  ArrowUp,
  Copy,
  ExternalLink,
  Eye,
  EyeOff,
  Filter,
  KeyRound,
  Link2,
  MoveHorizontal,
} from "lucide-react";
import {
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuShortcut,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useAutoExpandColumns } from "@/features/appearance/autoExpand";
import { useRowHeightChange } from "@/features/appearance/gridMetrics";
import { captureEditorFocus } from "@/features/editor/captureEditorFocus";
import { useAction, type ActionId } from "@/features/palette/actions";
import type { FilterOp, SortSpec, Value } from "@/lib/ipc";
import { useUiText } from "@/lib/i18n/messages";
import { comboFromEvent, formatCombo, isMac } from "@/lib/keys/combo";
import { findShortcut, shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { cellDisplay, displayValue, editText, valuesEqual, valueText } from "@/lib/values";
import { toggleRowDetail } from "@/stores/inspector";
import { usePrefs } from "@/stores/prefs";
import { stageTabDrafts, useTabsStore } from "@/stores/tabs";
import { CellEditor, type EditorExit } from "./CellEditor";
import { bytesHex, wholeBytes } from "./cellText";
import {
  copiedMarkers,
  formatCells,
  formatColumnValues,
  parseTsvPaste,
  readClipboardText,
  rememberCopy,
  sniffCsvPaste,
  writeClipboard,
  type CopyContext,
  type CopyFormat,
} from "./clipboard";
import { csvDefaults } from "./csv";
import {
  fitWidth,
  hiddenCount,
  hideColumn,
  idAfter,
  moveColumn,
  resetLayout,
  showAll,
} from "./columnState";
import { GeometryPreview } from "./geometry/GeometryView";
import { parseWkt } from "./geometry/wkt";
import { GridCell } from "./GridCell";
import { useLacksFields } from "./lacksFields";
import {
  renderGridMenuExtensions,
  setActiveGridMenuContext,
  type GridMenuContext,
} from "./menuExtensions";
import {
  holdsWholeRows,
  pastedRows,
  pastedValue,
  planPaste,
  planPasteWithinRange,
  type PastedRow,
} from "./paste";
import { QuickLook, type ReferencedRows } from "./quicklook/QuickLook";
import type { QuickLookWindowOpenResult } from "./quicklook/windowContext";
import {
  EMPTY_SELECTION,
  isCellSelected,
  isRowSelected,
  mergeSpans,
  remapSelectionColumns,
  selectedColumns,
  selectedRowCount,
  selectedRows,
  selectionReducer,
  selectionRect,
  type Rect,
  type SelectionAction,
  type SelectionState,
} from "./selection";
import { NOW_KINDS, NOW_LABEL } from "./setValue";
import { addSort, nextSort } from "./sort";
import { CellDraftTabContext, hasCellDraft } from "./useDraftWork";
import {
  acceptsEmpty,
  AUTO_FIT_SAMPLE_ROWS,
  autoFitWidth,
  canEditViewCell,
  viewCellReadOnlyReason,
  columnWidth,
  EMPTY_COLUMN_STATE,
  fkColumnsText,
  fkLabel,
  fksOf,
  gutterWidth,
  HEADER_H,
  isCompositeFk,
  layoutColumns,
  MAX_COL_W,
  MIN_COL_W,
  ROW_H,
  SLIM_GUTTER_W,
  type CellPos,
  type ColumnState,
  type FkRef,
  type GridColumn,
  type ViewRow,
} from "./types";

/**
 * Row/table actions the grid asks its owner to perform. Column indexes here (`cells[].c`,
 * `edits[].c`) are SOURCE indexes — positions in the `columns` prop, i.e. in `ViewRow.cells` —
 * never visual positions (columns can be hidden or reordered). `r` is the row index.
 */
export type GridAction =
  /**
   * Set Value ▸ NULL / EMPTY ('' in text columns) / DEFAULT / NOW() (date and time columns) /
   * Add a File… (a file's bytes into binary columns; the owner asks for the file).
   */
  | { type: "setNull" | "setEmpty" | "setDefault" | "setNow" | "setFile"; cells: CellPos[] }
  /** Delete or duplicate selected rows; restore staged row values when requested by the owner. */
  | { type: "deleteRows" | "duplicateRows" | "revertRows"; rows: number[] }
  | { type: "newRow" }
  /** ⌘V of whole rows: new rows with these cells set (`c` SOURCE index), the rest at their defaults. */
  | { type: "insertRows"; rows: PastedRow[] }
  | { type: "undo" }
  /** A paste: every cell's typed value, applied as one batch (one undo step). */
  | { type: "setValues"; edits: Array<{ r: number; c: number; value: Value }> };

/** A "Quick Filter" picked from the cell menu (TablePlus): the owner replaces its filters with it. */
export interface QuickFilter {
  column: GridColumn;
  op: Extract<FilterOp, "eq" | "ne" | "in" | "notIn" | "isNull" | "isNotNull">;
  /** The focused value for = / ≠, the distinct selected values for IN / NOT IN, none for IS NULL. */
  values: Value[];
}

/** What the cell menu's Import ▸ can start (TablePlus: CSV, JSON, SQL dump). */
export type GridImportKind = "csv" | "json" | "sql";

const IMPORT_ITEMS: ReadonlyArray<{ kind: GridImportKind; label: string }> = [
  { kind: "csv", label: "From CSV…" },
  { kind: "json", label: "From JSON…" },
  { kind: "sql", label: "From SQL dump…" },
];

export interface FocusedCell {
  /** VISUAL position (row, visible column). */
  pos: CellPos;
  /** Index of the focused column in the `columns` prop / `row.cells`. */
  sourceIndex: number;
  column: GridColumn;
  value: Value;
  row: ViewRow;
}

/** Browsing context owned by a tab, discarded when the tab closes. */
export interface GridViewport {
  scope?: string;
  selection?: SelectionState;
  selectionColumns?: readonly string[];
  selectionRows?: readonly { index: number; key: string | undefined }[];
  scrollTop?: number;
  scrollLeft?: number;
}

function rememberSelectedRows(
  selection: SelectionState,
  getRow: DataGridProps["getRow"],
): NonNullable<GridViewport["selectionRows"]> {
  const selected = new Set(selectedRows(selection));
  for (const cell of [selection.focus, selection.anchor, selection.end]) {
    if (cell) selected.add(cell.r);
  }
  return Array.from(selected, (index) => ({ index, key: getRow(index)?.key }));
}

function rebindSelectedRows(
  selection: SelectionState,
  remembered: GridViewport["selectionRows"],
  getRow: DataGridProps["getRow"],
  rowCount: number,
): SelectionState {
  if (!remembered?.some(({ index, key }) => key === undefined || getRow(index)?.key !== key))
    return selection;

  // A range cannot safely select the replacement occupants of its old positions.
  const cleared = selection.cols.length > 0 ? { ...selection, focus: null } : EMPTY_SELECTION;
  const [row] = remembered;
  if (remembered.length !== 1 || row?.key === undefined) return cleared;

  let index = -1;
  for (let r = 0; r < rowCount; r++) {
    if (getRow(r)?.key !== row.key) continue;
    if (index !== -1) return cleared;
    index = r;
  }
  if (index === -1) return cleared;
  return {
    ...selection,
    rows: selection.rows.map(() => ({ anchor: index, focus: index })),
    focus: selection.focus && { ...selection.focus, r: index },
    anchor: selection.anchor && { ...selection.anchor, r: index },
    end: selection.end && { ...selection.end, r: index },
  };
}

function restoreViewportSelection(
  viewport: GridViewport | undefined,
  columnIds: readonly string[],
  getRow: DataGridProps["getRow"],
  rowCount: number,
): SelectionState {
  const selection = rebindSelectedRows(
    viewport?.selection ?? EMPTY_SELECTION,
    viewport?.selectionRows,
    getRow,
    rowCount,
  );
  return viewport?.selectionColumns
    ? remapSelectionColumns(selection, viewport.selectionColumns, columnIds)
    : selection;
}

export interface DataGridProps {
  columns: GridColumn[];
  rowCount: number;
  getRow: (index: number) => ViewRow | undefined;
  loading?: boolean;
  /**
   * New rows are on their way while the old ones still show (a slow page, sort or filter): a thin
   * bar under the header says so. The caller sets it only after a delay, so fast loads show nothing.
   */
  refreshing?: boolean;
  emptyText?: string;
  /** A way out under `emptyText` (e.g. Clear Filters when no rows match the filter). */
  emptyAction?: ReactNode;
  sort?: SortSpec[];
  onSortChange?: (sort: SortSpec[]) => void;
  /** The sort handler validates the current inline edit before replacing rows. */
  allowSortWhileEditing?: boolean;
  columnState?: ColumnState;
  onColumnStateChange?: (state: ColumnState) => void;
  /** Called when the focused cell changes (for the inspector). */
  onFocusCell?: (cell: FocusedCell | null) => void;
  /** Lets a single-row inspector finish its draft before the selection leaves that row. */
  onBeforeLeaveInspectedRow?: () => boolean;
  /** Called with the number of selected rows whenever it changes (the bottom bar's "N of M"). */
  onSelectionChange?: (rows: number) => void;
  /**
   * The arrow of a foreign-key cell, ⌘J and the cell menu's Open item. A column with one
   * single-column key calls `(column, value)`; with several keys the grid asks which one first and
   * passes it as `fk`. A composite key also passes the clicked row's cells (SOURCE order), which
   * hold its other columns.
   */
  onOpenFk?: (column: GridColumn, value: Value, fk?: FkRef, row?: readonly Value[]) => void;
  /**
   * Dialect/table used by "Copy as INSERT"; without one (a session of no core dialect) the grid
   * offers no INSERTs rather than write PostgreSQL's.
   */
  copyContext?: CopyContext;
  /** Enables inline editing and row actions. */
  editable?: boolean;
  /** Explains why a grid cannot accept an edit (e.g. "This table is read-only"). */
  readOnlyNotice?: string;
  /** When true the grid owns the grid-scoped keyboard actions (one active grid at a time). */
  active?: boolean;
  /** `c` is a SOURCE column index. False keeps the editor open for a refused save. */
  onEditCommit?: (r: number, c: number, value: Value) => void | boolean;
  onAction?: (action: GridAction) => void;
  /** Enables the cell menu's "Quick Filter" submenu. */
  onQuickFilter?: (filter: QuickFilter) => void;
  /** Enables the header menu's "Filter with Column" (a new filter condition on that column). */
  onFilterColumn?: (column: GridColumn) => void;
  /** Called with the selected row indexes whenever they change (the sidebar's bulk edit). */
  onSelectedRowsChange?: (rows: number[]) => void;
  /** Row numbers in the gutter (default on); without them the gutter is a slim status strip. */
  rowNumbers?: boolean;
  /** Enables the cell menu's "Refresh". */
  onRefresh?: () => void;
  /**
   * Enables the FK cell menu's "Generate JOIN" (the column holds a foreign key). With several
   * keys the grid asks which one first and passes it as `fk`.
   */
  onGenerateJoin?: (column: GridColumn, fk?: FkRef) => void;
  /** Formats available in the cell menu's Import submenu. */
  importKinds?: readonly GridImportKind[];
  /** Starts the selected import. */
  onImport?: (kind: GridImportKind) => void;
  /** Enables the cell menu's "Export Current Page…" (table grids). */
  onExportPage?: () => void;
  /** Enables the cell menu's "Export Result…" (a SQL result's rows); it replaces the page export. */
  onExportResult?: () => void;
  /**
   * ⌘↑ on the first row (or with no rows) hands the focus to the filter bar. Passed only while
   * the bar is shown; without it ⌘↑ always jumps to the first row.
   */
  onFocusFilters?: () => void;
  /**
   * ⌘↩ opens Quick Look (table grids). Off by default: in a SQL tab's results ⌘↩ stays Run
   * Current; the menu and a middle-click still open it there.
   */
  quickLookKey?: boolean;
  /** Quick Look on an FK cell: the row(s) it references. */
  onLoadReferenced?: (column: GridColumn, value: Value) => Promise<ReferencedRows>;
  /** Moves a table cell's Quick Look editor to a resizable native window. */
  onOpenQuickLookWindow?: (
    row: ViewRow,
    column: GridColumn,
    value: Value,
    rowIndex: number,
    columnIndex: number,
    isCurrent: () => boolean,
  ) => Promise<QuickLookWindowOpenResult>;
  /** Quick Look on a blob cut to its preview: the whole value (`c` is a SOURCE index). */
  onLoadFullValue?: (r: number, c: number, signal?: AbortSignal) => Promise<Value>;
  /** Whether the owner can locate this original value safely for a full-value read. */
  canLoadFullValue?: (row: ViewRow, c: number) => boolean;
  /**
   * Selects (as a click would) and scrolls to this cell (`c` a SOURCE index) each time a new
   * object is passed: the SQL editor's find in results steps through its matches with it.
   */
  revealCell?: CellPos | null;
  /** Shows the column if hidden, then scrolls to and focuses it. `request` permits repeated jumps. */
  jumpColumn?: { id: string; request: number } | null;
  /** The grid scrolls back to the top whenever this changes (a table tab's page, TablePlus). */
  scrollResetKey?: unknown;
  viewport?: GridViewport;
  /**
   * The grid drops its selection whenever this changes: a successful commit deselects the rows it
   * edited (TablePlus #2979).
   */
  deselectKey?: unknown;
  className?: string;
}

const NULL: Value = { t: "null" };

function cellFromEvent(target: EventTarget | null): CellPos | null {
  const el = (target as Element | null)?.closest?.<HTMLElement>("[data-cell]");
  if (!el) return null;
  return { r: Number(el.dataset.r), c: Number(el.dataset.c) };
}

/** Most cells a Set Value on whole columns touches. */
const MAX_ACTION_CELLS = 20_000;

interface CopyChoice {
  label: string;
  /** Name used in the "Copied N rows as …" toast. */
  short: string;
  format: CopyFormat;
  headers?: boolean;
}

/** Copy Rows As ▸: the observed TablePlus Windows 27.2 choices, in their original order. */
const COPY_CHOICES: CopyChoice[] = [
  { label: "Plain Text", short: "Plain Text", format: "tsv" },
  { label: "JSON", short: "JSON", format: "json" },
  { label: "Markdown Table", short: "Markdown Table", format: "markdown" },
  { label: "TSV", short: "TSV", format: "tsv" },
  { label: "TSV with Header", short: "TSV with Header", format: "tsv", headers: true },
  { label: "CSV", short: "CSV", format: "csv" },
  { label: "CSV with Header", short: "CSV with Header", format: "csv", headers: true },
  { label: "INSERT Statement", short: "INSERT statements", format: "insert" },
];

/** The Copy As choices a grid offers: SQL INSERTs only with a core dialect to write them in. */
function copyChoicesFor(copyContext: CopyContext | undefined): CopyChoice[] {
  return copyContext ? COPY_CHOICES : COPY_CHOICES.filter((c) => c.format !== "insert");
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** Most distinct values an IN / NOT IN quick filter collects from the selection. */
const MAX_IN_VALUES = 1000;

/** Display form of an action's primary shortcut ("" when it has none). */
function keysFor(id: ActionId): string {
  const keys = shortcutFor(id);
  return keys ? formatCombo(keys) : "";
}

function MenuKeys({ id }: { id: ActionId }) {
  const keys = keysFor(id);
  return keys ? <ContextMenuShortcut>{keys}</ContextMenuShortcut> : null;
}

/** Short single-line form of a value for menu labels. */
function shortValue(v: Value, lacksFields: boolean): string {
  const text = displayValue(v, lacksFields).text;
  return text.length > 24 ? `${text.slice(0, 23)}…` : text;
}

/** "Quick Filter" items for the focused value; the IN list is collected when the submenu opens. */
function QuickFilterItems({
  column,
  value,
  collect,
  onPick,
}: {
  column: GridColumn;
  value: Value;
  collect: () => Value[];
  onPick: (filter: QuickFilter) => void;
}) {
  const [values] = useState(collect);
  const lacksFields = useLacksFields();
  const name = column.name;
  const pick = (op: QuickFilter["op"], vals: Value[] = []) => onPick({ column, op, values: vals });
  return (
    <>
      {value.t === "null" ? (
        <>
          <ContextMenuItem onSelect={() => pick("isNull")}>{name} IS NULL</ContextMenuItem>
          <ContextMenuItem onSelect={() => pick("isNotNull")}>{name} IS NOT NULL</ContextMenuItem>
        </>
      ) : (
        <>
          <ContextMenuItem onSelect={() => pick("eq", [value])}>
            {name} = {shortValue(value, lacksFields)}
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => pick("ne", [value])}>
            {name} ≠ {shortValue(value, lacksFields)}
          </ContextMenuItem>
        </>
      )}
      {values.length > 1 && (
        <>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => pick("in", values)}>
            {name} IN ({plural(values.length, "selected value")})
          </ContextMenuItem>
          <ContextMenuItem onSelect={() => pick("notIn", values)}>
            {name} NOT IN ({plural(values.length, "selected value")})
          </ContextMenuItem>
        </>
      )}
    </>
  );
}

type MenuTarget = { kind: "cell" } | { kind: "header"; id: string };

/** Where the ⌥-click Set Value menu opens, in content coordinates. */
interface QuickMenu {
  x: number;
  y: number;
}

/**
 * The foreign-key menu: the keys of a cell's column, anchored under that cell (content
 * coordinates). `purpose` says what the pick does: open the referenced rows or generate a JOIN.
 */
interface FkMenu {
  x: number;
  y: number;
  column: GridColumn;
  value: Value;
  /** The row's cells (SOURCE order): a composite key reads its other columns from them. */
  cells: readonly Value[];
  fks: readonly FkRef[];
  purpose: "open" | "join";
}

interface QuickLookTarget {
  r: number;
  source: number;
  rowKey: string;
  column: GridColumn;
  value: Value;
  detached?: boolean;
}

interface HeaderPress {
  id: string;
  pointerId: number;
  x: number;
  y: number;
  shift: boolean;
  alt: boolean;
  meta: boolean;
  dragging: boolean;
  sortOnly: boolean;
}

interface Reorder {
  id: string;
  targetId: string;
  before: boolean;
  /** Drop indicator position in content coordinates. */
  x: number;
}

/** Zebra stripe on every other row: a faint foreground tint, so it works in both themes. */
const ZEBRA = "bg-foreground/[2.5%]";
/** Narrower columns keep the header for the name; the type stays in the tooltip. */
const TYPE_LABEL_MIN_WIDTH = 112;

const layer = (color: string) => `linear-gradient(${color}, ${color})`;

/**
 * Tints layered over a row number's OPAQUE background (it is sticky: cells scroll under it, so the
 * translucent dark-theme staged colours must not replace its background): the selection, then
 * the row's error or staged state.
 */
function gutterTint(row: ViewRow | undefined, selected: boolean): string | undefined {
  const layers: string[] = [];
  if (selected) layers.push(layer("var(--grid-selection)"));
  if (row?.error) layers.push(layer("color-mix(in oklab, var(--error) 25%, transparent)"));
  else if (row?.status === "deleted") layers.push(layer("var(--deleted)"));
  else if (row?.status === "inserted") layers.push(layer("var(--inserted)"));
  else if (row?.status === "updated") layers.push(layer("var(--changed)"));
  return layers.length > 0 ? layers.join(", ") : undefined;
}

const DRAG_THRESHOLD = 4;
const EDGE = 24;

/** `a`…`b` (inclusive). */
const span = (a: number, b: number) => Array.from({ length: b - a + 1 }, (_, i) => a + i);

/** How long the pointer rests on a geometry cell before its preview shows. */
const GEOMETRY_HOVER_MS = 350;
const PASTE_TARGET_CHANGED = "The grid changed. Paste again.";

type InlineEdit = {
  pos: CellPos;
  source: number;
  rowKey: string;
  column: GridColumn;
  previous: Value;
  initialText: string;
};

export function DataGrid({
  columns,
  rowCount,
  getRow,
  loading,
  refreshing = false,
  emptyText = "No rows",
  emptyAction,
  sort = [],
  onSortChange,
  allowSortWhileEditing = false,
  columnState: columnStateProp,
  onColumnStateChange,
  onFocusCell,
  onBeforeLeaveInspectedRow,
  onSelectionChange,
  onOpenFk,
  copyContext,
  editable = false,
  readOnlyNotice,
  active = false,
  onEditCommit,
  onAction,
  onQuickFilter,
  onFilterColumn,
  onSelectedRowsChange,
  rowNumbers = true,
  onRefresh,
  onGenerateJoin,
  importKinds,
  onImport,
  onExportPage,
  onExportResult,
  onFocusFilters,
  quickLookKey = false,
  onLoadReferenced,
  onOpenQuickLookWindow,
  onLoadFullValue,
  canLoadFullValue,
  revealCell,
  jumpColumn,
  scrollResetKey,
  viewport,
  deselectKey,
  className,
}: DataGridProps) {
  const t = useUiText();
  const importItems = onImport
    ? IMPORT_ITEMS.filter(({ kind }) => importKinds?.includes(kind))
    : [];
  const scrollerRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const [localColumnState, setLocalColumnState] = useState<ColumnState>(EMPTY_COLUMN_STATE);
  const [jumpFlashId, setJumpFlashId] = useState<string | null>(null);
  const columnState = columnStateProp ?? localColumnState;
  const setColumnState = useCallback(
    (next: ColumnState) => {
      setLocalColumnState(next);
      onColumnStateChange?.(next);
    },
    [onColumnStateChange],
  );
  // `Other{missing}` is a missing field only on a session that sends one (`isMissingValue`).
  const lacksFields = useLacksFields();
  const copyChoices = useMemo(() => copyChoicesFor(copyContext), [copyContext]);
  // General ▸ Table Data ▸ Auto expand text column.
  useAutoExpandColumns({ columns, columnState, setColumnState, rowCount, loading, getRow });
  // `cols` are the visible columns in display order; `src[c]` maps a visual column to its index in
  // `columns` / `row.cells`. Selection and virtualization use visual indexes; data access uses src.
  const { cols, src } = useMemo(() => layoutColumns(columns, columnState), [columns, columnState]);
  // Columns open sized to their content (TablePlus): each column the user has not sized is fitted
  // once to the table's first rows, per column set. The fit is not remembered, so a schema change
  // (or reopening the table) fits again, and a column the user resizes keeps the user's width.
  const [fitted, setFitted] = useState<{ key: string; widths: Record<string, number> } | null>(
    null,
  );
  const fitKey = useMemo(() => columns.map((c) => c.id).join("\u0001"), [columns]);
  const fittedWidths = fitted?.key === fitKey ? fitted.widths : undefined;
  const widths = useMemo(
    () => cols.map((c) => columnWidth(c, columnState, fittedWidths)),
    [cols, columnState, fittedWidths],
  );
  const offsets = useMemo(() => {
    const out: number[] = new Array(widths.length + 1);
    out[0] = 0;
    for (let i = 0; i < widths.length; i++) out[i + 1] = out[i]! + widths[i]!;
    return out;
  }, [widths]);
  const totalWidth = offsets[offsets.length - 1] ?? 0;
  /** Row-number gutter: as narrow as the largest row number allows (a slim strip without them). */
  const gutterW = rowNumbers ? gutterWidth(rowCount) : SLIM_GUTTER_W;
  const zebra = usePrefs((p) => p.gridAlternatingRows);
  const expansionTips = usePrefs((p) => p.gridExpansionTooltips);
  const autoHideScrollers = usePrefs((p) => p.gridAutoHideScrollers);
  const loadingWallpaper = usePrefs((p) => p.gridLoadingWallpaper);
  // Size to Fit / double-clicking a column border measure with the grid's font size.
  const gridFontSize = usePrefs((p) => p.gridFontSize);
  const colIndexById = useMemo(() => new Map(cols.map((c, i) => [c.id, i])), [cols]);
  const valueAt = useCallback(
    (row: ViewRow, c: number): Value => row.cells[src[c] ?? -1] ?? NULL,
    [src],
  );
  // Before paint, so the columns do not visibly jump from their header widths.
  useLayoutEffect(() => {
    if (fitted?.key === fitKey || rowCount === 0 || loading) return;
    const sample: ViewRow[] = [];
    for (let r = 0; r < Math.min(rowCount, AUTO_FIT_SAMPLE_ROWS); r++) {
      const row = getRow(r);
      if (row) sample.push(row);
    }
    // Rows that are not loaded yet: fit once they are.
    if (sample.length === 0) return;
    const next: Record<string, number> = {};
    columns.forEach((col, i) => {
      const texts = sample.map((row) => cellDisplay(row.cells[i] ?? NULL, lacksFields).text);
      const fk = fksOf(col).length > 0 ? 16 : 0;
      next[col.id] = autoFitWidth(fitWidth(col, texts, gridFontSize) + fk);
    });
    setFitted({ key: fitKey, widths: next });
  }, [fitted, fitKey, rowCount, loading, getRow, columns, gridFontSize, lacksFields]);

  const viewportScope = useMemo(() => JSON.stringify(scrollResetKey), [scrollResetKey]);
  const [viewportRestore, setViewportRestore] = useState(() =>
    viewport && viewport.scope === viewportScope
      ? { viewport: { ...viewport }, waitingForRows: !!loading }
      : null,
  );
  const waitingForViewportRows = viewportRestore?.waitingForRows === true;
  const restoredViewport = waitingForViewportRows ? undefined : viewportRestore?.viewport;
  const columnIds = useMemo(() => cols.map((column) => column.id), [cols]);
  const [selectionColumns, setSelectionColumns] = useState(columnIds);
  const [previousGetRow, setPreviousGetRow] = useState(() => getRow);
  const [selection, setSelection] = useState(() =>
    restoreViewportSelection(restoredViewport, columnIds, getRow, rowCount),
  );
  if (
    selectionColumns.length !== columnIds.length ||
    selectionColumns.some((id, index) => id !== columnIds[index])
  ) {
    // Reconcile before exposing the new indexes to field actions or the focused-cell callback.
    setSelectionColumns(columnIds);
    setSelection((current) => remapSelectionColumns(current, selectionColumns, columnIds));
  }
  if (viewport && previousGetRow !== getRow) {
    // Table pages update their row lookup when data changes. Retarget before actions see it.
    setPreviousGetRow(() => getRow);
    if (!waitingForViewportRows) {
      setSelection((current) =>
        rebindSelectedRows(
          current,
          rememberSelectedRows(current, previousGetRow),
          getRow,
          rowCount,
        ),
      );
    }
  }
  if (viewportRestore?.waitingForRows) {
    // A remount can show a loading grid before the saved page returns. Check its row keys only
    // once the page arrives, and discard the snapshot if the user changes the request.
    if (viewportRestore.viewport.scope !== viewportScope) setViewportRestore(null);
    else if (!loading) {
      setSelection(restoreViewportSelection(viewportRestore.viewport, columnIds, getRow, rowCount));
      setViewportRestore({ ...viewportRestore, waitingForRows: false });
    }
  }
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const bounds = useMemo(() => ({ rows: rowCount, cols: cols.length }), [rowCount, cols.length]);
  // A Data/Structure switch can unmount this grid before its passive viewport effect runs.
  const saveViewportSelection = useCallback(
    (next: SelectionState) => {
      if (!viewport) return;
      if (viewport.scope !== viewportScope) {
        viewport.scrollTop = scrollerRef.current?.scrollTop ?? 0;
        viewport.scrollLeft = scrollerRef.current?.scrollLeft ?? 0;
      }
      viewport.scope = viewportScope;
      viewport.selection = next;
      viewport.selectionColumns = selectionColumns;
      viewport.selectionRows = rememberSelectedRows(next, getRow);
    },
    [viewport, viewportScope, selectionColumns, getRow],
  );
  const dispatch = useCallback(
    (action: SelectionAction): boolean => {
      if (waitingForViewportRows && action.type !== "clamp") setViewportRestore(null);
      const next = selectionReducer(selectionRef.current, action, bounds);
      if (!onBeforeLeaveInspectedRow || action.type === "clamp") {
        selectionRef.current = next;
        if (!waitingForViewportRows || action.type !== "clamp") saveViewportSelection(next);
        setSelection(next);
        return true;
      }
      const current = selectionRef.current;
      const row = current.focus?.r;
      if (row !== undefined) {
        const entersBulk =
          selectedRowCount(next) > 1 &&
          isRowSelected(next, row) &&
          (selectedRowCount(current) <= 1 || !isRowSelected(current, row));
        if ((next.focus?.r !== row || entersBulk) && !onBeforeLeaveInspectedRow()) return false;
      }
      selectionRef.current = next;
      saveViewportSelection(next);
      setSelection(next);
      return true;
    },
    [bounds, onBeforeLeaveInspectedRow, saveViewportSelection, waitingForViewportRows],
  );
  useEffect(() => {
    dispatch({ type: "clamp" });
  }, [bounds, dispatch]);

  const [editing, setEditing] = useState<InlineEdit | null>(null);
  const [quickMenu, setQuickMenu] = useState<QuickMenu | null>(null);
  /** The menu of a cell whose column holds several foreign keys (its arrow, ⌘J, the cell menu). */
  const [fkMenu, setFkMenu] = useState<FkMenu | null>(null);
  const [quickLook, setQuickLook] = useState<QuickLookTarget | null>(null);
  const quickLookRef = useRef(quickLook);
  quickLookRef.current = quickLook;
  /**
   * The Quick Look holds an edit that is not saved: a detached panel must not be handed another
   * cell then (its text would be lost). The ref is for handlers, the state re-syncs the panel with
   * the focused cell once the edit is saved or dropped.
   */
  const [quickLookDirty, setQuickLookDirty] = useState(false);
  const quickLookDirtyRef = useRef(false);
  const onQuickLookDirty = useCallback((dirty: boolean) => {
    quickLookDirtyRef.current = dirty;
    setQuickLookDirty(dirty);
  }, []);
  const makeQuickLookTarget = useCallback(
    (r: number, source: number, detached?: boolean): QuickLookTarget | null => {
      const row = getRow(r);
      const column = columns[source];
      return row && column
        ? { r, source, rowKey: row.key, column, value: row.cells[source] ?? NULL, detached }
        : null;
    },
    [columns, getRow],
  );
  const resolveCell = useCallback(
    (target: Pick<QuickLookTarget, "r" | "source" | "rowKey" | "column">) => {
      const source =
        columns[target.source]?.id === target.column.id
          ? target.source
          : columns.findIndex(({ id }) => id === target.column.id);
      if (source < 0) return null;
      const column = columns[source]!;
      let r = target.r;
      let row = getRow(r);
      if (row?.key !== target.rowKey) {
        row = undefined;
        for (let index = 0; index < rowCount; index++) {
          const candidate = getRow(index);
          if (candidate?.key !== target.rowKey) continue;
          if (row) return null;
          row = candidate;
          r = index;
        }
      }
      return row ? { r, row, source, column, value: row.cells[source] ?? NULL } : null;
    },
    [columns, getRow, rowCount],
  );
  const quickLookCell = quickLook && resolveCell(quickLook);
  // Move the editor with its record and column without remounting the draft.
  const inlineCell = editing && resolveCell({ ...editing, r: editing.pos.r });
  const editorPos = editing && {
    r: inlineCell?.r ?? editing.pos.r,
    c: colIndexById.get(editing.column.id) ?? editing.pos.c,
  };
  if (
    quickLook &&
    !quickLookDirty &&
    quickLookCell &&
    (quickLook.r !== quickLookCell.r ||
      quickLook.source !== quickLookCell.source ||
      quickLook.column !== quickLookCell.column ||
      (quickLook.value !== quickLookCell.value &&
        !valuesEqual(quickLook.value, quickLookCell.value)))
  ) {
    setQuickLook({
      ...quickLook,
      r: quickLookCell.r,
      source: quickLookCell.source,
      column: quickLookCell.column,
      value: quickLookCell.value,
    });
  }
  const quickLookGrid = { resolveCell, editable, onEditCommit };
  const quickLookGridRef = useRef(quickLookGrid);
  quickLookGridRef.current = quickLookGrid;
  const [menuTarget, setMenuTarget] = useState<MenuTarget>({ kind: "cell" });
  const [reorder, setReorder] = useState<Reorder | null>(null);

  const rowVirtualizer = useVirtualizer({
    count: rowCount,
    getScrollElement: () => scrollerRef.current,
    estimateSize: () => ROW_H,
    paddingStart: HEADER_H,
    overscan: 8,
  });
  // Settings ▸ Appearance ▸ Data table: a new row height (`ROW_H` is live) re-measures the rows.
  useRowHeightChange(() => rowVirtualizer.measure());
  const colVirtualizer = useVirtualizer({
    horizontal: true,
    count: cols.length,
    getScrollElement: () => scrollerRef.current,
    estimateSize: (i) => widths[i] ?? 120,
    paddingStart: gutterW,
    overscan: 3,
    getItemKey: (i) => cols[i]?.id ?? i,
  });
  useEffect(() => {
    colVirtualizer.measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [widths]);

  const previousFocusKey = useRef("");
  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el || !restoredViewport) return;
    el.scrollTop = restoredViewport.scrollTop ?? 0;
    el.scrollLeft = restoredViewport.scrollLeft ?? 0;
    const focus = restoredViewport.selection?.focus;
    if (focus) previousFocusKey.current = `${focus.r}:${focus.c}`;
  }, [restoredViewport]);
  useEffect(() => {
    if (!viewport || waitingForViewportRows) return;
    if (viewport.scope !== viewportScope) {
      viewport.scrollTop = scrollerRef.current?.scrollTop ?? 0;
      viewport.scrollLeft = scrollerRef.current?.scrollLeft ?? 0;
    }
    viewport.scope = viewportScope;
    viewport.selection = selection;
    viewport.selectionColumns = selectionColumns;
    viewport.selectionRows = rememberSelectedRows(selection, getRow);
  }, [viewport, viewportScope, selection, selectionColumns, getRow, waitingForViewportRows]);
  const focusKey = selection.focus ? `${selection.focus.r}:${selection.focus.c}` : "";
  useEffect(() => {
    const f = selection.focus;
    if (!f) {
      previousFocusKey.current = "";
      onFocusCell?.(null);
      return;
    }
    if (previousFocusKey.current !== focusKey) {
      rowVirtualizer.scrollToIndex(f.r, { align: "auto" });
      colVirtualizer.scrollToIndex(f.c, { align: "auto" });
    }
    previousFocusKey.current = focusKey;
    const row = getRow(f.r);
    const column = cols[f.c];
    const sourceIndex = src[f.c];
    if (row && column && sourceIndex !== undefined)
      onFocusCell?.({ pos: f, sourceIndex, column, value: valueAt(row, f.c), row });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, getRow, cols, src, active]);

  useEffect(() => {
    const c = revealCell ? src.indexOf(revealCell.c) : -1;
    if (!revealCell || c < 0 || revealCell.r >= rowCount) return;
    if (!dispatch({ type: "set", pos: { r: revealCell.r, c } })) return;
    // Also when the cell was selected already but scrolled away.
    rowVirtualizer.scrollToIndex(revealCell.r, { align: "auto" });
    colVirtualizer.scrollToIndex(c, { align: "auto" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [revealCell]);

  // A new page starts at its top (TablePlus b256).
  const previousScrollScope = useRef(viewportScope);
  useEffect(() => {
    if (previousScrollScope.current === viewportScope) return;
    previousScrollScope.current = viewportScope;
    const el = scrollerRef.current;
    if (el) el.scrollTop = 0;
    if (viewport) viewport.scrollTop = 0;
  }, [viewportScope, viewport]);

  // A commit deselects the rows it edited (TablePlus #2979).
  const lastDeselect = useRef(deselectKey);
  useEffect(() => {
    if (lastDeselect.current === deselectKey) return;
    lastDeselect.current = deselectKey;
    dispatch({ type: "clear" });
  }, [deselectKey, dispatch]);

  // The detached Quick Look follows the focused cell, unless it holds an edit that is not saved:
  // it keeps showing the cell being edited until the edit is saved or dropped.
  useEffect(() => {
    const f = selection.focus;
    if (!f || quickLookDirty) return;
    const source = src[f.c];
    if (source === undefined || !quickLookRef.current?.detached) return;
    const next = makeQuickLookTarget(f.r, source, true);
    if (next) {
      setQuickLook((q) =>
        q?.detached && (q.rowKey !== next.rowKey || q.column.id !== next.column.id) ? next : q,
      );
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [focusKey, src, quickLookDirty, makeQuickLookTarget]);

  const selectedCount = selectedRowCount(selection);
  useEffect(() => {
    onSelectionChange?.(selectedCount);
  }, [selectedCount, onSelectionChange]);
  // `selection.rows` changes identity only when the selected rows do.
  useEffect(() => {
    onSelectedRowsChange?.(selectedRows(selection));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selection.rows, onSelectedRowsChange]);

  const focusGrid = useCallback(() => scrollerRef.current?.focus({ preventScroll: true }), []);

  // One jump request acts once: later column/row changes must not pull the focus back.
  const handledJump = useRef(0);
  useEffect(() => {
    if (!jumpColumn || handledJump.current === jumpColumn.request) return;
    const c = cols.findIndex((column) => column.id === jumpColumn.id);
    if (c < 0) return;
    handledJump.current = jumpColumn.request;
    colVirtualizer.scrollToIndex(c, { align: "auto" });
    if (rowCount > 0) {
      const r = Math.min(selectionRef.current.focus?.r ?? 0, rowCount - 1);
      dispatch({ type: "set", pos: { r, c } });
    }
    focusGrid();
    setJumpFlashId(jumpColumn.id);
    const timer = window.setTimeout(() => setJumpFlashId(null), 700);
    return () => window.clearTimeout(timer);
  }, [jumpColumn, cols, colVirtualizer, rowCount, dispatch, focusGrid]);

  // ---- editing -------------------------------------------------------------
  const canEditCell = useCallback(
    (pos: CellPos): boolean => {
      if (!editable) return false;
      const col = cols[pos.c];
      const row = getRow(pos.r);
      const source = src[pos.c];
      if (!col?.editable || source === undefined || !canEditViewCell(row, source)) return false;
      // Blobs edit as hex, once held in full (a long one is only a preview until Quick Look loads it).
      return col.kind !== "bytes" || wholeBytes(valueAt(row, pos.c));
    },
    [editable, cols, getRow, src, valueAt],
  );
  /** Explains why Enter or double-click cannot edit a row or a binary preview. */
  const noteReadOnlyCell = useCallback(
    (pos: CellPos): boolean => {
      const col = cols[pos.c];
      const row = getRow(pos.r);
      if (!editable || !col?.editable || !row) return false;
      const reason = row.readOnlyReason ?? viewCellReadOnlyReason(valueAt(row, pos.c));
      if (reason) {
        toast.message(reason);
        return true;
      }
      if (col.kind !== "bytes") return false;
      if (wholeBytes(valueAt(row, pos.c))) return false;
      toast.message("Only a preview of this value is loaded", {
        description: "Open it in Quick Look to load it in full and edit it as hex.",
      });
      return true;
    },
    [editable, cols, getRow, valueAt],
  );

  /**
   * Opens the editor on a cell with its current value (typing never starts an edit), or with
   * `text` (the edit a blur could not stage, reopened from its toast).
   */
  const startEdit = useCallback(
    (pos: CellPos, text?: string) => {
      if (!canEditCell(pos)) return;
      const row = getRow(pos.r)!;
      const value = valueAt(row, pos.c);
      setEditing({
        pos,
        source: src[pos.c]!,
        rowKey: row.key,
        column: cols[pos.c]!,
        previous: value,
        initialText: text ?? (value.t === "bytes" ? bytesHex(value.v.base64) : editText(value)),
      });
    },
    [canEditCell, cols, getRow, src, valueAt],
  );
  // The toast's "Edit" runs later, against the grid as it is then: rows may have been added,
  // sorted or paged and columns moved, so it finds the cell again by row key and column id.
  const latestGrid = useRef({ startEdit, getRow, rowCount, cols });
  latestGrid.current = { startEdit, getRow, rowCount, cols };
  /**
   * A blur left an edit whose text does not parse: rather than lose it without a word, say why and
   * offer to reopen the editor on the same cell with the typed text.
   */
  const dropInvalidEdit = ({ pos, rowKey, column }: InlineEdit, text: string, error: string) => {
    const { name: colName, id: colId } = column;
    toast.error(`${colName}: ${error}`, {
      description: "The edit was not staged.",
      action: {
        label: "Edit",
        onClick: () => {
          const g = latestGrid.current;
          let r = g.getRow(pos.r)?.key === rowKey ? pos.r : -1;
          for (let i = 0; r < 0 && i < g.rowCount; i++) if (g.getRow(i)?.key === rowKey) r = i;
          const c = g.cols.findIndex((col) => col.id === colId);
          if (r < 0 || c < 0) {
            toast.message(`The row or the ${colName} column is no longer shown.`);
            return;
          }
          const at = { r, c };
          if (!dispatch({ type: "set", pos: at })) return;
          focusGrid();
          g.startEdit(at, text);
        },
      },
    });
  };

  const finishEdit = (value: Value | null, exit: EditorExit) => {
    const current = editing;
    if (current && value) {
      const { column, previous } = current;
      const liveSource = inlineCell?.source;
      const liveColumn = editorPos && cols[editorPos.c];
      if (
        !editable ||
        !inlineCell ||
        liveSource === undefined ||
        !canEditViewCell(inlineCell.row, liveSource) ||
        liveColumn?.id !== column.id ||
        liveColumn.kind !== column.kind ||
        !liveColumn.editable ||
        !editorPos ||
        src[editorPos.c] !== liveSource ||
        (inlineCell.value !== previous && !valuesEqual(inlineCell.value, previous))
      ) {
        toast.message(
          (!editable && readOnlyNotice) || "The edited cell changed while it was open",
          {
            id: "stale-inline-cell-edit",
            description: "Your draft is still available in the editor.",
          },
        );
        return false;
      }
      if (onEditCommit?.(inlineCell.r, liveSource, value) === false) return false;
    }
    setEditing(null);
    focusGrid();
    // Dialog/portal editors drop focus as they unmount (Radix settles it in a timeout); take it
    // back unless the user has moved on to something else.
    const refocus = () => {
      const a = document.activeElement;
      if (!a || a === document.body) focusGrid();
    };
    window.setTimeout(refocus, 0);
    window.setTimeout(refocus, 50);
    if (!current || !editorPos) return;
    if (
      (editorPos.r !== current.pos.r || editorPos.c !== current.pos.c) &&
      (selectionRef.current.focus?.r !== editorPos.r ||
        selectionRef.current.focus?.c !== editorPos.c)
    )
      dispatch({ type: "set", pos: editorPos });
    if (exit === "enter") dispatch({ type: "move", dr: 1, dc: 0, shift: false, jump: false });
    else if (exit === "tab" || exit === "shiftTab") {
      const dc = exit === "tab" ? 1 : -1;
      dispatch({ type: "move", dr: 0, dc, shift: false, jump: false });
      // ⇥ in an editor keeps editing: the next cell of the row opens its editor (TablePlus), unless
      // the row ends there or that cell cannot be edited (then only the selection moves).
      const next = { r: editorPos.r, c: editorPos.c + dc };
      if (next.c >= 0 && next.c < cols.length && canEditCell(next)) startEdit(next);
    }
  };

  // ---- grid-scoped actions (only the active grid registers them) -----------
  const act = useCallback(
    (make: (s: SelectionState) => GridAction | null) => {
      const a = make(selectionRef.current);
      if (a) onAction?.(a);
    },
    [onAction],
  );
  /**
   * The cells Set Value works on, as SOURCE positions (what `GridAction` carries): the focused
   * column of every selected row (just the focused cell when no row is selected), or every cell of
   * the selected columns.
   */
  const sourceCells = useCallback(
    (s: SelectionState): CellPos[] => {
      const out: CellPos[] = [];
      const rect = selectionRect(s);
      if (rect) {
        for (let r = rect.r0; r <= rect.r1 && out.length < MAX_ACTION_CELLS; r++)
          for (let c = rect.c0; c <= rect.c1; c++) {
            const source = src[c];
            if (source !== undefined) out.push({ r, c: source });
          }
        return out.slice(0, MAX_ACTION_CELLS);
      }
      if (s.cols.length > 0) {
        const sources = selectedColumns(s).flatMap((c) => src[c] ?? []);
        for (let r = 0; r < rowCount && out.length < MAX_ACTION_CELLS; r++)
          for (const c of sources) out.push({ r, c });
        return out.slice(0, MAX_ACTION_CELLS);
      }
      const f = s.focus;
      const source = f ? src[f.c] : undefined;
      if (!f || source === undefined) return out;
      const rows = selectedRows(s);
      return (rows.length > 0 ? rows : [f.r]).map((r) => ({ r, c: source }));
    },
    [src, rowCount],
  );
  /**
   * Rows asked for (a new row, pasted rows): once they show up (as the grid's last rows) they are
   * selected and the first one focused, so new rows on a long page are scrolled into view.
   * `before` is the row count when they were asked for.
   */
  const pendingRows = useRef<{ before: number; count: number; blank?: boolean } | null>(null);
  const newRow = useCallback(() => {
    if (!onAction) return;
    pendingRows.current = { before: rowCount, count: 1, blank: true };
    onAction({ type: "newRow" });
  }, [onAction, rowCount]);
  // A blank new row is focused on the first column the user has to fill (editable, no default),
  // not on an auto-increment id; no editor opens, so ↩ or a double-click starts the edit there.
  const colsRef = useRef(cols);
  colsRef.current = cols;
  useEffect(() => {
    const pending = pendingRows.current;
    if (pending === null || rowCount === pending.before) return;
    pendingRows.current = null;
    const c = pending.blank
      ? Math.max(
          0,
          colsRef.current.findIndex((col) => col.editable && !col.hasDefault),
        )
      : 0;
    if (rowCount === pending.before + pending.count)
      dispatch({
        type: "selectRows",
        r0: pending.before,
        r1: rowCount - 1,
        focus: { r: pending.before, c },
      });
  }, [rowCount, dispatch]);

  const enabled = active && editable && !!onAction;
  const setSelectedValue = useCallback(
    (type: "setNull" | "setEmpty" | "setDefault" | "setNow" | "setFile") =>
      act((selection) => {
        let readOnlyReason: string | undefined;
        const cells = sourceCells(selection).filter(({ r }) => {
          const reason = getRow(r)?.readOnlyReason;
          readOnlyReason ??= reason;
          return !reason;
        });
        if (readOnlyReason) toast.message(readOnlyReason);
        return readOnlyReason && cells.length === 0 ? null : { type, cells };
      }),
    [act, sourceCells, getRow],
  );
  const setNull = useCallback(() => setSelectedValue("setNull"), [setSelectedValue]);
  const setEmpty = useCallback(() => setSelectedValue("setEmpty"), [setSelectedValue]);
  const setDefault = useCallback(() => setSelectedValue("setDefault"), [setSelectedValue]);
  const setNow = useCallback(() => setSelectedValue("setNow"), [setSelectedValue]);
  const setFile = useCallback(() => setSelectedValue("setFile"), [setSelectedValue]);
  useAction("grid.set-null", enabled ? setNull : null);
  useAction("grid.set-empty", enabled ? setEmpty : null);
  useAction("grid.set-default", enabled ? setDefault : null);
  // Edit ▸ Set Value ▸ Now (local time) in the native menu.
  useAction("grid.set-now", enabled ? setNow : null);
  /** ⌥↩: the Set Value menu under the focused cell (like an ⌥-click on it). */
  const openSetValueMenu = useCallback(() => {
    const f = selectionRef.current.focus;
    if (!f) return;
    setQuickMenu({ x: gutterW + (offsets[f.c] ?? 0), y: HEADER_H + (f.r + 1) * ROW_H });
  }, [gutterW, offsets]);
  useAction("grid.set-value", enabled ? openSetValueMenu : null);
  /** A row action on the selected rows (nothing when none are, e.g. while columns are selected). */
  const rowAction = useCallback(
    (type: "deleteRows" | "duplicateRows" | "revertRows") =>
      act((s) => {
        const rows = selectedRows(s);
        if (type === "deleteRows") {
          const reason = rows.map((r) => getRow(r)?.readOnlyReason).find(Boolean);
          if (reason) {
            toast.message(reason);
            return null;
          }
        }
        return rows.length > 0 ? { type, rows } : null;
      }),
    [act, getRow],
  );
  const deleteRows = useCallback(() => {
    if (!editable || !onAction) {
      if (readOnlyNotice) toast.message(readOnlyNotice);
      return;
    }
    rowAction("deleteRows");
  }, [editable, onAction, readOnlyNotice, rowAction]);
  const duplicateRows = useCallback(() => rowAction("duplicateRows"), [rowAction]);
  useAction("grid.delete-rows", active ? deleteRows : null);
  useAction("grid.duplicate-row", enabled ? duplicateRows : null);
  useAction("grid.new-row", enabled ? newRow : null);
  useAction("grid.undo", enabled ? () => act(() => ({ type: "undo" })) : null);
  // Read-only grids (query results) have a row detail too.
  useAction("grid.toggle-detail", active ? toggleRowDetail : null);

  // ---- foreign keys ----------------------------------------------------------
  /** An arrow press on a cell with several keys: its menu opens on release (see `endPointer`). */
  const fkPress = useRef<{ pos: CellPos } | null>(null);
  /** Opens `fk` (or generates its JOIN): the owner's callback in the form its contract names. */
  const runFk = useCallback(
    (
      purpose: FkMenu["purpose"],
      column: GridColumn,
      value: Value,
      cells: readonly Value[],
      fk: FkRef,
      chosen: boolean,
    ) => {
      if (purpose === "join") {
        if (chosen || isCompositeFk(fk)) onGenerateJoin?.(column, fk);
        else onGenerateJoin?.(column);
      } else if (isCompositeFk(fk)) onOpenFk?.(column, value, fk, cells);
      else if (chosen) onOpenFk?.(column, value, fk);
      else onOpenFk?.(column, value);
    },
    [onOpenFk, onGenerateJoin],
  );
  /**
   * The foreign key action on the cell at `pos`: one key runs at once, several ask which one in a
   * small menu under the cell.
   */
  const chooseFk = useCallback(
    (purpose: FkMenu["purpose"], pos: CellPos) => {
      const row = getRow(pos.r);
      const column = cols[pos.c];
      if (!row || !column) return;
      const fks = fksOf(column);
      if (fks.length === 0) return;
      const value = valueAt(row, pos.c);
      if (purpose === "open" && value.t === "null") return;
      if (fks.length === 1) return runFk(purpose, column, value, row.cells, fks[0]!, false);
      setFkMenu({
        x: gutterW + (offsets[pos.c] ?? 0),
        y: HEADER_H + (pos.r + 1) * ROW_H,
        column,
        value,
        cells: row.cells,
        fks,
        purpose,
      });
    },
    [getRow, cols, valueAt, runFk, gutterW, offsets],
  );
  /** ⌘J: the focused cell's referenced row(s). */
  const openFocusedFk = useCallback(() => {
    const f = selectionRef.current.focus;
    if (f) chooseFk("open", f);
  }, [chooseFk]);
  useAction("grid.open-fk", active && onOpenFk ? openFocusedFk : null);
  // The FK menu highlights its first key once it has mounted, so ↩ picks it at once.
  const fkMenuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!fkMenu) return;
    const id = window.setTimeout(
      () =>
        fkMenuRef.current
          ?.querySelector<HTMLElement>('[role="menuitem"]')
          ?.focus({ preventScroll: true }),
      0,
    );
    return () => window.clearTimeout(id);
  }, [fkMenu]);

  // ---- copy ----------------------------------------------------------------
  /** The block of `rect`'s cells (visual indexes), or of `rowIdx` × `vcs`. */
  const collectBlock = useCallback(
    (rowIdx: readonly number[], vcs: readonly number[]) => {
      if (rowIdx.length === 0 || vcs.length === 0) return null;
      const rows: Value[][] = [];
      for (const r of rowIdx) {
        const row = getRow(r);
        if (row) rows.push(vcs.map((c) => valueAt(row, c)));
      }
      return { columns: vcs.map((c) => cols[c]!), rows };
    },
    [cols, getRow, valueAt],
  );
  /**
   * What ⌘C / Copy Rows As copy: the cell range, the selected rows over the visible columns in
   * display order, or every row of the selected columns.
   */
  const collectSelected = useCallback((): { columns: GridColumn[]; rows: Value[][] } | null => {
    const s = selectionRef.current;
    const rect = selectionRect(s);
    if (rect) return collectBlock(span(rect.r0, rect.r1), span(rect.c0, rect.c1));
    const byColumn = s.cols.length > 0;
    const vcs = byColumn ? selectedColumns(s) : cols.map((_, c) => c);
    const indexes = byColumn ? span(0, rowCount - 1) : selectedRows(s);
    return collectBlock(indexes, vcs);
  }, [cols, rowCount, collectBlock]);
  /** Copy Selected Cells (As): the cell range, one focused cell, or every selected whole-column value. */
  const collectCells = useCallback((): { columns: GridColumn[]; rows: Value[][] } | null => {
    const s = selectionRef.current;
    const rect = selectionRect(s);
    if (rect) return collectBlock(span(rect.r0, rect.r1), span(rect.c0, rect.c1));
    if (s.cols.length > 0) return collectBlock(span(0, rowCount - 1), selectedColumns(s));
    if (!s.focus) return null;
    return collectBlock([s.focus.r], [s.focus.c]);
  }, [rowCount, collectBlock]);
  /** For the cell menu's extensions (Plugins ▸) and, in the active grid, the menu bar's plugins. */
  const extensionContext = useCallback((): GridMenuContext => {
    const s = selectionRef.current;
    const focus = s.focus;
    const row = focus ? getRow(focus.r) : undefined;
    const source = focus ? src[focus.c] : undefined;
    const rect = selectionRect(s);
    const picked = rect ? span(rect.r0, rect.r1) : selectedRows(s);
    const indexes = picked.length > 0 ? picked : focus ? [focus.r] : [];
    return {
      columns,
      copyContext,
      focusedRow: row?.cells ?? null,
      focusedColumn: source ?? null,
      selectedRows: () =>
        indexes.flatMap((r) => {
          const cells = getRow(r)?.cells;
          return cells ? [cells] : [];
        }),
      stageFocused:
        editable && onEditCommit && focus && source !== undefined && canEditViewCell(row, source)
          ? (value) => onEditCommit(focus.r, source, value)
          : undefined,
    };
  }, [columns, copyContext, getRow, src, editable, onEditCommit]);
  useEffect(
    () => (active ? setActiveGridMenuContext(extensionContext) : undefined),
    [active, extensionContext],
  );

  /** Plain text for ⌘C, its NULL / DEFAULT fields remembered for a paste back into Tabler. */
  const tsvOf = useCallback((block: { columns: GridColumn[]; rows: Value[][] }) => {
    const text = formatCells("tsv", block.columns, block.rows);
    rememberCopy(text, block.rows);
    return text;
  }, []);
  const copy = useCallback(async () => {
    const block = collectSelected();
    if (!block) return;
    try {
      await writeClipboard(tsvOf(block));
    } catch (e) {
      toast.error("Could not copy to the clipboard", { description: (e as Error).message });
    }
  }, [collectSelected, tsvOf]);

  const copyText = useCallback(async (text: string, done?: string) => {
    try {
      await writeClipboard(text);
    } catch (e) {
      toast.error("Could not copy to the clipboard", { description: (e as Error).message });
      return;
    }
    if (done) toast.success(done);
  }, []);
  /** Edit ▸ Copy Cell Value: the focused cell's text (NULL as empty). */
  const copyCellValue = useCallback(() => {
    const f = selectionRef.current.focus;
    const row = f ? getRow(f.r) : undefined;
    if (f && row) void copyText(valueText(valueAt(row, f.c)) ?? "");
  }, [getRow, valueAt, copyText]);
  const copyColumnName = useCallback(
    (col: GridColumn) => void copyText(col.name, "Copied column name"),
    [copyText],
  );
  /** Context menu ▸ Copy All Column Values: the focused column of every row the grid holds. */
  const copyColumnValues = useCallback(() => {
    const f = selectionRef.current.focus;
    if (!f) return;
    const values: Value[] = [];
    for (let r = 0; r < rowCount; r++) {
      const row = getRow(r);
      if (row) values.push(valueAt(row, f.c));
    }
    void copyText(formatColumnValues(values), `Copied ${plural(values.length, "value")}`);
  }, [rowCount, getRow, valueAt, copyText]);

  const copyAs = useCallback(
    async (choice: CopyChoice, what: "rows" | "cells" = "rows") => {
      const block = what === "cells" ? collectCells() : collectSelected();
      if (!block) return;
      try {
        await writeClipboard(
          choice.format === "tsv" && !choice.headers
            ? tsvOf(block)
            : formatCells(choice.format, block.columns, block.rows, {
                ...copyContext,
                headers: choice.headers ?? false,
                // Settings ▸ General ▸ CSV default options (a Tab delimiter gives TSV, as in TablePlus).
                csv: csvDefaults(),
              }),
        );
      } catch (e) {
        toast.error("Could not copy to the clipboard", { description: (e as Error).message });
        return;
      }
      const n = block.rows.length * block.columns.length;
      toast.success(
        what === "cells"
          ? `Copied ${plural(n, "cell")} as ${choice.short}`
          : `Copied ${plural(block.rows.length, "row")} as ${choice.short}`,
      );
    },
    [collectSelected, collectCells, copyContext, tsvOf],
  );
  /** Context menu ▸ Copy Selected Cells: the cells as plain text (like ⌘C on a range). */
  const copyCells = useCallback(async () => {
    const block = collectCells();
    if (!block) return;
    try {
      await writeClipboard(tsvOf(block));
    } catch (e) {
      toast.error("Could not copy to the clipboard", { description: (e as Error).message });
      return;
    }
    toast.success(`Copied ${plural(block.rows.length * block.columns.length, "cell")}`);
  }, [collectCells, tsvOf]);

  // ---- paste ---------------------------------------------------------------
  const canPaste = editable && !!onAction;
  const pasteText = useCallback(
    (
      text: string,
      selectedCells = false,
      s = selectionRef.current,
      originalRow?: DataGridProps["getRow"],
    ) => {
      if (!canPaste) {
        if (readOnlyNotice) toast.message(readOnlyNotice);
        return;
      }
      // "" parses to one empty field: a copied NULL / empty cell pastes as NULL (or '' for text) —
      // unless Tabler copied it and remembers which fields were NULL.
      // Comma / semicolon separated text (a CSV file, Copy as CSV) splits into columns as well.
      const block = sniffCsvPaste(text, cols.length, csvDefaults()) ?? parseTsvPaste(text);
      if (block.length === 0) return;
      const markers = copiedMarkers(text);
      const rect = selectionRect(s);
      // TablePlus: copied rows (one field per visible column) paste as new rows. Its separate
      // "Paste to Selected Cells" command always writes into the current selection instead.
      if (!selectedCells && !rect && holdsWholeRows(block, cols.length)) {
        const { rows, skipped } = pastedRows(block, cols, src, markers);
        pendingRows.current = { before: rowCount, count: rows.length };
        onAction?.({ type: "insertRows", rows });
        let msg = `Pasted ${plural(rows.length, "row")}`;
        if (skipped > 0) msg += ` · ${plural(skipped, "value")} skipped`;
        toast.success(msg);
        return;
      }
      if (!s.focus) {
        toast.message("Select a cell to paste into");
        return;
      }
      // A value goes into the focused cell; a block starts in its column, on the first row of the
      // selected rows around it. With whole columns selected (or a cell range), a value fills them
      // and a block starts at their top-left.
      const f = s.focus;
      const cellRange = rect ?? { r0: f.r, r1: f.r, c0: f.c, c1: f.c };
      const ranges: Rect[] = selectedCells
        ? [cellRange]
        : rect
          ? [rect]
          : mergeSpans(s.cols).map(([c0, c1]) => ({ r0: 0, r1: rowCount - 1, c0, c1 }));
      const value = block.length === 1 && block[0]!.length === 1;
      const run = mergeSpans(s.rows).find(([r0, r1]) => f.r >= r0 && f.r <= r1);
      const anchor = { r: value ? f.r : (run?.[0] ?? f.r), c: f.c };
      const plan = selectedCells
        ? planPasteWithinRange(block, cellRange, rowCount, cols.length)
        : planPaste(block, ranges, anchor, rowCount, cols.length);
      const edits: Array<{ r: number; c: number; value: Value }> = [];
      let skipped = plan.skippedValues ?? 0;
      for (const t of plan.targets) {
        const col = cols[t.c];
        const row = getRow(t.r);
        const original = originalRow?.(t.r);
        if (originalRow && original?.key !== row?.key) {
          toast.message(PASTE_TARGET_CHANGED);
          return;
        }
        const source = src[t.c];
        if (
          !col ||
          source === undefined ||
          !canEditViewCell(row, source) ||
          !col.editable ||
          col.kind === "bytes"
        ) {
          skipped++;
          continue;
        }
        if (editing?.rowKey === row.key && editing.column.id === col.id) {
          toast.message("Finish editing the target cell, then paste again.");
          return;
        }
        const cell = row.cells[source] ?? NULL;
        const value = pastedValue(col, t.text, cell, markers?.get(`${t.br}:${t.bc}`), lacksFields);
        if (!value) {
          skipped++;
          continue;
        }
        if (originalRow) {
          // A later edit can change a destination value without changing its row key.
          const before = original?.cells[source] ?? NULL;
          if (cell !== before && !valuesEqual(cell, before)) {
            toast.message(PASTE_TARGET_CHANGED);
            return;
          }
        }
        edits.push({ r: t.r, c: source, value });
      }
      if (edits.length > 0) onAction?.({ type: "setValues", edits });
      let msg = `Pasted ${plural(edits.length, "cell")}`;
      if (skipped > 0)
        msg += selectedCells ? ` · ${plural(skipped, "value")} skipped` : ` · ${skipped} skipped`;
      if (plan.clippedRows > 0) msg += ` · ${plural(plan.clippedRows, "row")} did not fit`;
      if (plan.clippedCols > 0) msg += ` · ${plural(plan.clippedCols, "column")} did not fit`;
      if (edits.length > 0) toast.success(msg);
      else toast.message(msg);
    },
    [canPaste, readOnlyNotice, rowCount, cols, getRow, src, onAction, lacksFields, editing],
  );
  const pasteLayout = JSON.stringify([fitKey, columnIds, sort]);
  // A changed page, layout, or commit generation invalidates a pending clipboard read.
  const pasteScope = useMemo(
    () => ({ active, scrollResetKey, deselectKey, pasteLayout, rowCount }),
    [active, scrollResetKey, deselectKey, pasteLayout, rowCount],
  );
  const pasteTarget = { pasteScope, pasteText, getRow };
  const pasteTargetRef = useRef(pasteTarget);
  pasteTargetRef.current = pasteTarget;
  const paste = useCallback(
    async (selectedCells = false) => {
      if (!canPaste) {
        if (readOnlyNotice) toast.message(readOnlyNotice);
        return;
      }
      const selection = selectionRef.current;
      const start = pasteTargetRef.current;
      let text: string;
      try {
        text = await readClipboardText();
      } catch (e) {
        toast.error("Could not read the clipboard", { description: (e as Error).message });
        return;
      }
      if (!scrollerRef.current) return;
      const current = pasteTargetRef.current;
      if (current.pasteScope !== start.pasteScope) {
        toast.message(PASTE_TARGET_CHANGED);
        return;
      }
      current.pasteText(text, selectedCells, selection, start.getRow);
    },
    [canPaste, readOnlyNotice],
  );

  // ---- Quick Look --------------------------------------------------------
  const openQuickLook = useCallback(
    (pos?: CellPos) => {
      const f = pos ?? selectionRef.current.focus;
      const source = f ? src[f.c] : undefined;
      const q = quickLookRef.current;
      if (!f || source === undefined) return;
      const next = makeQuickLookTarget(f.r, source, q?.detached);
      if (!next) return;
      if (q && quickLookDirtyRef.current) {
        if (q.rowKey !== next.rowKey || q.column.id !== next.column.id)
          toast.message("Save or discard the edit in Quick Look first");
        return;
      }
      setQuickLook(next);
    },
    [src, makeQuickLookTarget],
  );
  useAction("grid.quick-look", active && quickLookKey ? () => openQuickLook() : null);

  useAction("grid.copy", active ? () => void copy() : null);
  // Edit ▸ Copy Cell Value: the same text the cell menu's Copy Cell Value copies.
  useAction("grid.copy-cell", active ? copyCellValue : null);
  useAction("grid.copy-selected-cells", active ? () => void copyCells() : null);
  useAction("grid.paste", enabled ? () => void paste() : null);
  useAction("grid.paste-selected", enabled ? () => void paste(true) : null);

  // ---- column header -------------------------------------------------------
  const fitColumn = useCallback(
    (id: string) => {
      const vi = colIndexById.get(id);
      const col = vi === undefined ? undefined : cols[vi];
      if (vi === undefined || !col) return;
      const texts: string[] = [];
      for (const vr of rowVirtualizer.getVirtualItems()) {
        const row = getRow(vr.index);
        if (row) texts.push(cellDisplay(valueAt(row, vi), lacksFields).text);
      }
      const w = fitWidth(col, texts, gridFontSize) + (fksOf(col).length > 0 ? 16 : 0);
      setColumnState({
        ...columnState,
        widths: { ...columnState.widths, [id]: Math.min(MAX_COL_W, w) },
      });
    },
    [
      colIndexById,
      cols,
      rowVirtualizer,
      getRow,
      valueAt,
      setColumnState,
      columnState,
      gridFontSize,
      lacksFields,
    ],
  );

  /** The gutter corner's button (TablePlus): every column sized to its visible values. */
  const fitAllColumns = useCallback(() => {
    const widths = { ...columnState.widths };
    const visible = rowVirtualizer.getVirtualItems();
    cols.forEach((col, vi) => {
      const texts: string[] = [];
      for (const vr of visible) {
        const row = getRow(vr.index);
        if (row) texts.push(cellDisplay(valueAt(row, vi), lacksFields).text);
      }
      const w = fitWidth(col, texts, gridFontSize) + (fksOf(col).length > 0 ? 16 : 0);
      widths[col.id] = Math.min(MAX_COL_W, w);
    });
    setColumnState({ ...columnState, widths });
  }, [
    cols,
    rowVirtualizer,
    getRow,
    valueAt,
    setColumnState,
    columnState,
    gridFontSize,
    lacksFields,
  ]);

  const commitReorder = (r: Reorder) => {
    const allIds = columns.map((c) => c.id);
    const beforeId = r.before ? r.targetId : idAfter(allIds, columnState, r.targetId);
    const next = moveColumn(allIds, columnState, r.id, beforeId);
    if (next !== columnState) setColumnState(next);
  };

  // ---- mouse ---------------------------------------------------------------
  const dragging = useRef(false);
  const resizing = useRef<{ id: string; startX: number; startW: number } | null>(null);
  const headerPress = useRef<HeaderPress | null>(null);
  /** Cell under the last primary-button press (null when it landed on a gutter, header or blank). */
  const pressedCell = useRef<CellPos | null>(null);
  const refusedPress = useRef<"primary" | "context" | null>(null);
  /** An ⌥-press on a cell: its Set Value menu opens on release (after the press moved the focus). */
  const quickPress = useRef<QuickMenu | null>(null);
  /**
   * Runs once the context menu has closed instead of handing the focus back to the grid (for items
   * that move the focus elsewhere: the menu's focus trap would pull it back while it animates out).
   */
  const afterMenuClose = useRef<(() => void) | null>(null);
  const restoreHeaderEditor = useRef<ReturnType<typeof captureEditorFocus>>(null);
  const editTabId = useContext(CellDraftTabContext);
  const hasSortDraft = () =>
    allowSortWhileEditing && editing !== null && editTabId !== null && hasCellDraft(editTabId);
  const setHeaderLayout = (next: ColumnState) => {
    if (hasSortDraft() && editTabId !== null && !stageTabDrafts([editTabId])) return;
    setColumnState(next);
  };

  const cancelHeaderDrag = () => {
    const press = headerPress.current;
    headerPress.current = null;
    setReorder(null);
    const el = scrollerRef.current;
    if (press && el?.hasPointerCapture(press.pointerId)) el.releasePointerCapture(press.pointerId);
  };

  const onPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    // Events from portaled children (editors, menus) bubble here through React; ignore them.
    if (!e.currentTarget.contains(e.target as Node)) return;
    const target = e.target as HTMLElement;
    const header = target.closest<HTMLElement>("[data-header]");
    const contextClick = e.button === 2 || (e.button === 0 && e.ctrlKey && isMac);
    refusedPress.current = null;
    const select = (action: SelectionAction): boolean => {
      if (dispatch(action)) {
        focusGrid();
        return true;
      }
      e.preventDefault();
      refusedPress.current = contextClick ? "context" : "primary";
      return false;
    };
    if (
      editing &&
      (!allowSortWhileEditing ||
        !onSortChange ||
        !header ||
        header.dataset.header === "__corner" ||
        target.closest("[data-resize]") ||
        (!contextClick && (e.button !== 0 || e.altKey)))
    )
      return;
    if (e.button === 1) {
      // Middle-click: Quick Look on the cell (TablePlus).
      const cell = cellFromEvent(target);
      if (!cell) return;
      e.preventDefault();
      if (select({ type: isCellSelected(selection, cell.r, cell.c) ? "focus" : "set", pos: cell }))
        openQuickLook(cell);
      return;
    }
    if (e.button === 0 && !contextClick) pressedCell.current = null;
    quickPress.current = null;
    const resizeId = target.closest<HTMLElement>("[data-resize]")?.dataset.resize;
    if (resizeId !== undefined && !contextClick) {
      e.preventDefault();
      e.stopPropagation();
      const i = colIndexById.get(resizeId) ?? 0;
      resizing.current = { id: resizeId, startX: e.clientX, startW: widths[i] ?? 120 };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    if (target.closest("[data-fk]") && !contextClick) {
      const cell = cellFromEvent(target);
      const column = cell ? cols[cell.c] : undefined;
      if (cell && column && onOpenFk) {
        // One key opens at once; several ask which, once the press is released (the menu would
        // lose the focus the press moves to the arrow).
        if (fksOf(column).length > 1) fkPress.current = { pos: cell };
        else chooseFk("open", cell);
      }
      return;
    }
    // The corner's fit-all button handles its own click.
    if (target.closest("[data-fit-all]")) return;
    if (header) {
      const id = header.dataset.header!;
      if (id === "__corner" && e.button === 0 && !contextClick) {
        select({ type: "selectAll" });
        return;
      }
      // A sort validates the editor on pointerup; focusing the grid here would discard invalid text.
      if (hasSortDraft()) e.preventDefault();
      else focusGrid();
      if (contextClick) {
        setMenuTarget(id === "__corner" ? { kind: "cell" } : { kind: "header", id });
        return;
      }
      if (e.button !== 0) return;
      // Sorting/selecting happens on pointerup when the pointer barely moved; a drag reorders.
      headerPress.current = {
        id,
        pointerId: e.pointerId,
        x: e.clientX,
        y: e.clientY,
        shift: e.shiftKey,
        alt: e.altKey,
        // ⌘ on macOS, Ctrl elsewhere (TablePlus for Windows maps every ⌘ to Ctrl).
        meta: isMac ? e.metaKey : e.ctrlKey,
        dragging: false,
        sortOnly: editing !== null,
      };
      e.currentTarget.setPointerCapture(e.pointerId);
      return;
    }
    // ⌘-click (Ctrl-click off macOS) toggles a row in and out of the selection.
    const toggle = isMac ? e.metaKey : e.ctrlKey;
    const gutter = target.closest<HTMLElement>("[data-gutter]");
    if (gutter) {
      const r = Number(gutter.dataset.gutter);
      if (contextClick) {
        // Inside the selection the rows stay selected; the clicked row takes the focus, so Quick
        // Filter, Copy Cell Value and the foreign-key items act on it, not on a stale cell.
        const action: SelectionAction = isRowSelected(selection, r)
          ? {
              type: "focus",
              pos: { r, c: Math.min(selection.focus?.c ?? 0, Math.max(0, cols.length - 1)) },
            }
          : { type: "selectRow", r, shift: false, meta: false };
        if (select(action)) setMenuTarget({ kind: "cell" });
        return;
      }
      if (e.button !== 0) return;
      if (!select({ type: "selectRow", r, shift: e.shiftKey, meta: toggle })) return;
      // Dragging down the row numbers selects a range of rows too.
      if (!toggle) {
        dragging.current = true;
        e.currentTarget.setPointerCapture(e.pointerId);
      }
      return;
    }
    const cell = cellFromEvent(target);
    if (!cell) {
      // The blank area under the rows: the menu opens without a stale focused cell, so the items
      // that act on a cell (Quick Filter, Copy Cell Value, Set Value…) are disabled.
      if (contextClick && select({ type: "clear" })) setMenuTarget({ kind: "cell" });
      return;
    }
    if (contextClick) {
      // A right-click inside the selection keeps it (the menu works on every selected row) and
      // focuses the clicked cell (Copy Cell Value, Quick Filter); outside, it selects that row.
      if (select({ type: isCellSelected(selection, cell.r, cell.c) ? "focus" : "set", pos: cell }))
        setMenuTarget({ kind: "cell" });
      return;
    }
    if (e.button !== 0) return;
    if (e.altKey && editable && onAction) {
      // TablePlus: ⌥-click a cell for its Set Value menu (NULL / EMPTY / DEFAULT). A press inside
      // the selection keeps it, so the menu applies to the clicked column of every selected row.
      if (!select({ type: isCellSelected(selection, cell.r, cell.c) ? "focus" : "set", pos: cell }))
        return;
      const box = contentRef.current?.getBoundingClientRect();
      quickPress.current = { x: e.clientX - (box?.left ?? 0), y: e.clientY - (box?.top ?? 0) };
      return;
    }
    if (!select({ type: "click", pos: cell, shift: e.shiftKey, meta: toggle })) return;
    pressedCell.current = cell;
    // A drag from the press selects a range of rows (not after a ⌘-click toggle).
    if (!toggle) {
      dragging.current = true;
      e.currentTarget.setPointerCapture(e.pointerId);
    }
  };

  const onPointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (resizing.current) {
      const { id, startX, startW } = resizing.current;
      const w = Math.max(MIN_COL_W, Math.min(MAX_COL_W, startW + (e.clientX - startX)));
      setColumnState({ ...columnState, widths: { ...columnState.widths, [id]: w } });
      return;
    }
    const scroller = scrollerRef.current;
    const press = headerPress.current;
    if (press) {
      if (!press.dragging) {
        if (Math.hypot(e.clientX - press.x, e.clientY - press.y) < DRAG_THRESHOLD) return;
        press.dragging = true;
      }
      if (press.sortOnly) return;
      if (!scroller) return;
      const rect = scroller.getBoundingClientRect();
      const x = Math.max(rect.left + gutterW + 1, Math.min(e.clientX, rect.right - 1));
      const el = document
        .elementFromPoint(x, rect.top + HEADER_H / 2)
        ?.closest<HTMLElement>("[data-header]");
      const targetId = el?.dataset.header;
      const vi = targetId === undefined ? undefined : colIndexById.get(targetId);
      if (el && targetId !== undefined && vi !== undefined) {
        const r = el.getBoundingClientRect();
        const before = x < r.left + r.width / 2;
        const lineX = gutterW + (before ? offsets[vi]! : offsets[vi + 1]!);
        setReorder((cur) =>
          cur && cur.targetId === targetId && cur.before === before && cur.x === lineX
            ? cur
            : { id: press.id, targetId, before, x: lineX },
        );
      }
      if (e.clientX > rect.right - EDGE) scroller.scrollLeft += 12;
      else if (e.clientX < rect.left + gutterW + EDGE) scroller.scrollLeft -= 12;
      return;
    }
    if (!dragging.current) return;
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const cell = cellFromEvent(hit);
    const gutterRow = hit?.closest<HTMLElement>("[data-gutter]")?.dataset.gutter;
    if (cell) dispatch({ type: "dragTo", pos: cell });
    else if (gutterRow !== undefined)
      dispatch({
        type: "dragTo",
        pos: { r: Number(gutterRow), c: selectionRef.current.focus?.c ?? 0 },
        rowsOnly: true,
      });
    if (scroller) {
      const rect = scroller.getBoundingClientRect();
      if (e.clientY > rect.bottom - EDGE) scroller.scrollTop += 12;
      else if (e.clientY < rect.top + HEADER_H + EDGE) scroller.scrollTop -= 12;
      if (e.clientX > rect.right - EDGE) scroller.scrollLeft += 12;
      else if (e.clientX < rect.left + gutterW + EDGE) scroller.scrollLeft -= 12;
    }
  };

  const endPointer = (e: ReactPointerEvent<HTMLDivElement>) => {
    const quick = quickPress.current;
    quickPress.current = null;
    if (quick && e.type === "pointerup") setQuickMenu(quick);
    const fkOpen = fkPress.current;
    fkPress.current = null;
    if (fkOpen && e.type === "pointerup" && (e.target as Element).closest?.("[data-fk]"))
      chooseFk("open", fkOpen.pos);
    const press = headerPress.current;
    headerPress.current = null;
    if (press && e.type === "pointerup") {
      if (press.dragging) {
        if (reorder) commitReorder(reorder);
      } else if (press.alt) {
        const c = colIndexById.get(press.id);
        if (c !== undefined)
          dispatch({ type: "selectColumn", c, shift: press.shift, meta: press.meta });
      } else if (onSortChange) {
        onSortChange(nextSort(sort, press.id, press.shift));
      }
    }
    setReorder(null);
    dragging.current = false;
    resizing.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId))
      e.currentTarget.releasePointerCapture(e.pointerId);
  };

  const onDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (editing || refusedPress.current || !e.currentTarget.contains(e.target as Node)) return;
    // Pointer capture (set on pointerdown for drag-select) retargets click/dblclick to the scroller,
    // so hit-test the point instead of trusting e.target.
    const hit = document.elementFromPoint(e.clientX, e.clientY);
    const resizeId = hit?.closest<HTMLElement>("[data-resize]")?.dataset.resize;
    if (resizeId !== undefined) {
      fitColumn(resizeId);
      return;
    }
    if (hit?.closest("[data-header]") || hit?.closest("[data-gutter]")) return;
    // Only a double-click ON a cell edits: a row number or the blank area below / beside the rows
    // must not open the editor on whatever cell happens to be focused. When the point no longer
    // resolves to a cell (the content moved under the pointer), use the cell both presses hit.
    const cell = cellFromEvent(hit) ?? pressedCell.current;
    if (cell) {
      if (!noteReadOnlyCell(cell)) startEdit(cell);
      return;
    }
    // TablePlus: double-clicking the blank area below the last row inserts a row.
    const scroller = scrollerRef.current;
    if (!scroller || !editable || !onAction || loading) return;
    const y = e.clientY - scroller.getBoundingClientRect().top + scroller.scrollTop;
    if (y > HEADER_H + rowCount * ROW_H) newRow();
  };

  const onContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    if (refusedPress.current === "context") {
      refusedPress.current = null;
      e.preventDefault();
      return;
    }
    // Right-clicks inside portaled editors/menus must not open the grid menu.
    if (!e.currentTarget.contains(e.target as Node)) {
      e.preventDefault();
      return;
    }
    const header = (e.target as Element).closest?.<HTMLElement>("[data-header]");
    const id = header?.dataset.header;
    restoreHeaderEditor.current =
      id && id !== "__corner" && hasSortDraft() ? captureEditorFocus() : null;
    setMenuTarget(id && id !== "__corner" ? { kind: "header", id } : { kind: "cell" });
  };

  // ---- keyboard ------------------------------------------------------------
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (
      editing ||
      quickMenu ||
      fkMenu ||
      (quickLook && !quickLook.detached) ||
      !e.currentTarget.contains(e.target as Node)
    )
      return;
    if (e.key === "Escape" && headerPress.current?.dragging) {
      e.preventDefault();
      cancelHeaderDrag();
      return;
    }
    // Grid keys for grids that do not own the global actions (e.g. query results); an active grid
    // registered them, so the keyboard provider ran them before this handler.
    switch (findShortcut(comboFromEvent(e.nativeEvent), "grid")?.id) {
      case "grid.copy":
        e.preventDefault();
        void copy();
        return;
      case "grid.copy-selected-cells":
        e.preventDefault();
        void copyCells();
        return;
      case "grid.paste":
        e.preventDefault();
        void paste();
        return;
      case "grid.paste-selected":
        e.preventDefault();
        void paste(true);
        return;
      case "grid.toggle-detail":
        // Space shows the row detail; it never starts an edit with a space.
        e.preventDefault();
        toggleRowDetail();
        return;
      case "grid.quick-look":
        if (!quickLookKey) break;
        e.preventDefault();
        openQuickLook();
        return;
    }
    const mod = e.metaKey || e.ctrlKey;
    const move = (dr: number, dc: number) => {
      e.preventDefault();
      dispatch({ type: "move", dr, dc, shift: e.shiftKey, jump: mod });
    };
    switch (e.key) {
      case "ArrowUp":
        // ⌘↑ on the first row (or with no rows) goes up to the filter bar (TablePlus); anywhere
        // else it jumps to the first row.
        if (
          mod &&
          !e.shiftKey &&
          !e.altKey &&
          onFocusFilters &&
          (rowCount === 0 || selection.focus?.r === 0)
        ) {
          e.preventDefault();
          onFocusFilters();
          return;
        }
        return move(-1, 0);
      case "ArrowDown":
        return move(1, 0);
      case "ArrowLeft":
        return move(0, -1);
      case "ArrowRight":
        return move(0, 1);
      case "Home":
        e.preventDefault();
        return dispatch({ type: "move", dr: mod ? -1 : 0, dc: -1, shift: e.shiftKey, jump: true });
      case "End":
        e.preventDefault();
        return dispatch({ type: "move", dr: mod ? 1 : 0, dc: 1, shift: e.shiftKey, jump: true });
      case "PageDown":
      case "PageUp": {
        e.preventDefault();
        const page = Math.max(
          1,
          Math.floor(((scrollerRef.current?.clientHeight ?? 400) - HEADER_H) / ROW_H) - 1,
        );
        return dispatch({
          type: "move",
          dr: e.key === "PageDown" ? page : -page,
          dc: 0,
          shift: e.shiftKey,
          jump: false,
        });
      }
      case "Tab":
        e.preventDefault();
        if (!e.shiftKey && selection.focus && canEditCell(selection.focus)) {
          startEdit(selection.focus);
          return;
        }
        // ⇧⇥ moves back when no cell editor is open; readonly cells remain navigable with Tab.
        return dispatch({
          type: "move",
          dr: 0,
          dc: e.shiftKey ? -1 : 1,
          shift: false,
          jump: false,
        });
      case "Escape":
        return dispatch({ type: "collapse" });
      case "Enter":
        // After a cell commits, repeat events from the same press arrive back in the grid.
        if (!selection.focus || (e.repeat && !mod && !e.altKey && !e.shiftKey)) return;
        if (canEditCell(selection.focus)) {
          e.preventDefault();
          startEdit(selection.focus);
        } else if (noteReadOnlyCell(selection.focus)) e.preventDefault();
        return;
      case "Backspace":
      case "Delete":
        // TablePlus: ⌫ / ⌦ (and ⌘⌫) stage the selected rows for deletion; they never edit a cell.
        // (⇧⌘⌫ is Discard all changes: not a delete even when there is nothing to discard.)
        if (e.altKey || e.shiftKey) return;
        e.preventDefault();
        if (editable && onAction) deleteRows();
        else if (readOnlyNotice) toast.message(readOnlyNotice);
        return;
      case "a":
      case "A":
        if (mod) {
          e.preventDefault();
          dispatch({ type: "selectAll" });
        }
        return;
      // Typing does not edit (TablePlus): ↩, ⇥ or a double-click do, so a stray key changes nothing.
    }
  };

  // Native Edit → Copy / Paste (menu bar) arrive as DOM clipboard events.
  const onCopy = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (editing || !e.currentTarget.contains(e.target as Node)) return;
    const block = collectSelected();
    if (!block) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", tsvOf(block));
  };
  const onPaste = (e: React.ClipboardEvent<HTMLDivElement>) => {
    if (editing || !e.currentTarget.contains(e.target as Node)) return;
    e.preventDefault();
    // No text on the clipboard at all (nothing copied, or only an image): nothing to paste. An
    // empty text item is different — it is a copied NULL / empty cell, pasted as one empty field.
    const types = e.clipboardData.types as ArrayLike<string> | undefined;
    if (types && !Array.from(types).includes("text/plain")) return;
    pasteText(e.clipboardData.getData("text/plain"));
  };

  // ---- hover: expansion tooltips, geometry previews, idle scroll bars ------
  const [geoHover, setGeoHover] = useState<{
    key: string;
    text: string;
    typeName: string;
    left: number;
    top: number;
    bottom: number;
  } | null>(null);
  const hoverTimer = useRef<number | null>(null);
  const hoverKey = useRef<string | null>(null);
  const clearHover = useCallback(() => {
    if (hoverTimer.current !== null) window.clearTimeout(hoverTimer.current);
    hoverTimer.current = null;
    hoverKey.current = null;
    setGeoHover(null);
  }, []);
  useEffect(() => clearHover, [clearHover]);
  const onMouseOver = (e: React.MouseEvent<HTMLDivElement>) => {
    if (dragging.current || resizing.current || headerPress.current || editing) return;
    const el = (e.target as Element).closest?.<HTMLElement>("[data-cell]");
    if (!el || !e.currentTarget.contains(el)) return clearHover();
    const pos = cellFromEvent(el);
    const col = pos ? cols[pos.c] : undefined;
    const row = pos ? getRow(pos.r) : undefined;
    if (!pos || !col || !row) return clearHover();
    const value = valueAt(row, pos.c);
    // Preferences ▸ Table Data ▸ Allows expansion Tool Tips: the whole value of a cut-off cell.
    if (expansionTips) {
      const text = el.firstElementChild as HTMLElement | null;
      const d = cellDisplay(value, lacksFields);
      if (text && text.scrollWidth > text.clientWidth && !d.placeholder)
        el.title = d.text.slice(0, 2000);
      else el.removeAttribute("title");
    }
    // A spatial value shows a small drawing of itself (TablePlus's geometry viewer on hover).
    const key = `${pos.r}:${pos.c}`;
    if (col.kind !== "geometry" || value.t !== "other") return clearHover();
    if (hoverKey.current === key) return;
    clearHover();
    hoverKey.current = key;
    const text = value.v.text;
    hoverTimer.current = window.setTimeout(() => {
      hoverTimer.current = null;
      const r = el.getBoundingClientRect();
      setGeoHover({
        key,
        text,
        typeName: col.dataType,
        left: r.left,
        top: r.top,
        bottom: r.bottom,
      });
    }, GEOMETRY_HOVER_MS);
  };
  const geoPreview = useMemo(() => (geoHover ? parseWkt(geoHover.text) : null), [geoHover]);

  /** Auto hide table scrollers: the scroll bars show while scrolling (and on hover). */
  const [scrolling, setScrolling] = useState(false);
  const scrollTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (scrollTimer.current !== null) window.clearTimeout(scrollTimer.current);
    },
    [],
  );
  const onScroll = () => {
    if (viewport && !waitingForViewportRows && scrollerRef.current) {
      viewport.scrollTop = scrollerRef.current.scrollTop;
      viewport.scrollLeft = scrollerRef.current.scrollLeft;
    }
    if (hoverKey.current !== null) clearHover();
    if (!autoHideScrollers) return;
    setScrolling(true);
    if (scrollTimer.current !== null) window.clearTimeout(scrollTimer.current);
    scrollTimer.current = window.setTimeout(() => setScrolling(false), 900);
  };

  // ---- render --------------------------------------------------------------
  const virtualRows = rowVirtualizer.getVirtualItems();
  const virtualCols = colVirtualizer.getVirtualItems();
  const totalHeight = rowVirtualizer.getTotalSize();
  const focusedCol = selection.focus ? cols[selection.focus.c] : undefined;
  const focusedRow = selection.focus ? getRow(selection.focus.r) : undefined;
  const focusedValue =
    focusedRow && selection.focus ? valueAt(focusedRow, selection.focus.c) : undefined;
  const byColumn = selection.cols.length > 0;
  const rect = selectionRect(selection);
  /** Rows Copy / Copy Rows As work on (every row while whole columns are selected). */
  const copyRows = rect ? rect.r1 - rect.r0 + 1 : byColumn ? rowCount : selectedCount;

  const headerId = menuTarget.kind === "header" ? menuTarget.id : null;
  const headerVi = headerId === null ? undefined : colIndexById.get(headerId);
  // Looked up among ALL columns: after "Hide Column" the menu still shows header items while closing.
  const headerCol = headerId === null ? undefined : columns.find((c) => c.id === headerId);
  const headerSorted = headerId !== null && sort.some((s) => s.column === headerId);
  const hiddenN = hiddenCount(columns, columnState);

  // Set Value items that would change nothing for the target column(s) are disabled.
  const settable = { null: false, empty: false, default: false, now: false, file: false };
  const setValueRowSpans: [number, number][] = rect
    ? [[rect.r0, rect.r1]]
    : byColumn
      ? [[0, rowCount - 1]]
      : selection.rows.length > 0
        ? mergeSpans(selection.rows)
        : selection.focus
          ? [[selection.focus.r, selection.focus.r]]
          : [];
  let canSetValue = false;
  if (editable) {
    const targets = rect
      ? span(rect.c0, rect.c1)
      : byColumn
        ? selectedColumns(selection)
        : selection.focus
          ? [selection.focus.c]
          : [];
    for (const c of targets) {
      const col = cols[c];
      const source = src[c];
      if (!col?.editable || source === undefined) continue;
      const hasTarget = setValueRowSpans.some(([first, last]) => {
        for (let r = first; r <= last; r++) {
          if (canEditViewCell(getRow(r), source)) return true;
        }
        return false;
      });
      if (!hasTarget) continue;
      canSetValue = true;
      settable.null ||= col.nullable;
      settable.empty ||= acceptsEmpty(col);
      settable.default ||= col.hasDefault;
      settable.now ||= NOW_KINDS.has(col.kind);
      settable.file ||= col.kind === "bytes";
    }
  }
  const canQuickFilter =
    !!onQuickFilter &&
    !!focusedCol &&
    !!focusedValue &&
    focusedCol.kind !== "bytes" &&
    focusedValue.t !== "default";
  /** Distinct non-NULL values of the focused column in the selected rows (for IN / NOT IN). */
  const collectInValues = (): Value[] => {
    const s = selectionRef.current;
    const f = s.focus;
    if (!f) return [];
    const seen = new Set<string>();
    const out: Value[] = [];
    const rows =
      s.cols.length > 0 ? Array.from({ length: rowCount }, (_, r) => r) : selectedRows(s);
    for (const r of rows) {
      const row = getRow(r);
      const v = row ? valueAt(row, f.c) : NULL;
      const text = valueText(v);
      if (text === null || seen.has(text)) continue;
      seen.add(text);
      out.push(v);
      if (out.length >= MAX_IN_VALUES) break;
    }
    return out;
  };

  // Selected rows get a full-row accent tint (row number included), selected columns a full-height
  // one, a cell range a tinted box with an accent border. Drawn above the cells, so staged
  // colours show through.
  const rowSelected = (r: number) => !byColumn && !rect && isRowSelected(selection, r);
  const inRangeRows = (r: number) => !!rect && r >= rect.r0 && r <= rect.r1;
  const overlay = rect ? (
    <div
      data-selection="cells"
      className="ring-brand/60 pointer-events-none absolute z-[1] bg-(--grid-selection) ring-1 ring-inset"
      style={{
        left: gutterW + (offsets[rect.c0] ?? 0),
        top: HEADER_H + rect.r0 * ROW_H,
        width: (offsets[rect.c1 + 1] ?? 0) - (offsets[rect.c0] ?? 0),
        height: (rect.r1 - rect.r0 + 1) * ROW_H,
      }}
    />
  ) : byColumn ? (
    mergeSpans(selection.cols).map(([c0, c1]) => (
      <div
        key={`c${c0}`}
        data-selection="columns"
        className="pointer-events-none absolute z-[1] bg-(--grid-selection)"
        style={{
          left: gutterW + (offsets[c0] ?? 0),
          top: HEADER_H,
          width: (offsets[c1 + 1] ?? 0) - (offsets[c0] ?? 0),
          height: rowCount * ROW_H,
        }}
      />
    ))
  ) : (
    mergeSpans(selection.rows).map(([r0, r1]) => (
      <div
        key={`r${r0}`}
        data-selection="rows"
        className="pointer-events-none absolute z-[1] bg-(--grid-selection)"
        style={{
          left: gutterW,
          top: HEADER_H + r0 * ROW_H,
          width: totalWidth,
          height: (r1 - r0 + 1) * ROW_H,
        }}
      />
    ))
  );

  const editorRect = editorPos
    ? {
        left: gutterW + (offsets[editorPos.c] ?? 0),
        top: HEADER_H + editorPos.r * ROW_H,
        width: widths[editorPos.c] ?? 120,
        height: ROW_H,
      }
    : null;
  const closeQuickLook = () => {
    setQuickLook(null);
    focusGrid();
    // The dialog settles the focus in a timeout as it closes; take it back.
    window.setTimeout(() => {
      const a = document.activeElement;
      if (!a || a === document.body) focusGrid();
    }, 0);
  };
  const saveQuickLook = (target: QuickLookTarget, value: Value) => {
    // The separate-window flow can stage after an await. Use the current grid and the draft's
    // original value to avoid overwriting another record or a more recent edit.
    const current = quickLookGridRef.current;
    const cell = current.resolveCell(target);
    if (
      !scrollerRef.current ||
      !current.editable ||
      !current.onEditCommit ||
      !cell?.column.editable ||
      cell.column.kind !== target.column.kind ||
      !canEditViewCell(cell.row, cell.source) ||
      (cell.value !== target.value && !valuesEqual(cell.value, target.value))
    )
      return false;
    if (current.onEditCommit(cell.r, cell.source, value) === false) return false;
    if (!target.detached) closeQuickLook();
    else {
      // Quick Look can keep newer text typed during a save, which now edits this baseline.
      setQuickLook((q) =>
        q?.rowKey === target.rowKey && q.column.id === target.column.id ? { ...q, value } : q,
      );
    }
  };
  const quickLookSource =
    quickLook &&
    quickLookCell &&
    quickLook.column.kind === quickLookCell.column.kind &&
    (quickLook.value === quickLookCell.value || valuesEqual(quickLook.value, quickLookCell.value))
      ? quickLookCell
      : null;

  const altClick = isMac ? "⌥Click" : "Alt+Click";
  /** Row and value actions (Set Value, Insert / Duplicate / Delete). */
  const canAct = editable && !!onAction;
  const focusedFks = focusedCol ? fksOf(focusedCol) : [];
  const openFkItem = focusedFks.length > 0 && focusedValue && focusedValue.t !== "null" && (
    <ContextMenuItem
      onSelect={() => {
        // Several keys: their menu opens once this one has closed.
        const pos = selection.focus;
        if (pos && focusedFks.length > 1) afterMenuClose.current = () => chooseFk("open", pos);
        else if (pos) chooseFk("open", pos);
      }}
    >
      <ExternalLink />{" "}
      {focusedFks.length > 1
        ? t("Open Referenced Row…")
        : `${t("Open")} ${focusedFks[0]!.table} · ${fkColumnsText(focusedFks[0]!)}`}
      <MenuKeys id="grid.open-fk" />
    </ContextMenuItem>
  );

  const joinItem = focusedFks.length > 0 && onGenerateJoin && (
    <ContextMenuItem
      onSelect={() => {
        const pos = selection.focus;
        if (pos && focusedFks.length > 1) afterMenuClose.current = () => chooseFk("join", pos);
        else if (pos) chooseFk("join", pos);
      }}
    >
      <Link2 /> {t("Generate JOIN")}
    </ContextMenuItem>
  );

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          ref={scrollerRef}
          tabIndex={0}
          data-scope="grid"
          data-active-grid={active || undefined}
          className={cn(
            "group/grid bg-surface focus-visible:ring-ring relative h-full w-full overflow-auto outline-none select-none focus-visible:ring-1 focus-visible:ring-inset",
            // Selected rows (macOS table style): the accent while the grid has the focus, grey
            // otherwise.
            "[--grid-selection:color-mix(in_oklab,var(--foreground)_8%,transparent)] focus-within:[--grid-selection:color-mix(in_oklab,var(--brand)_18%,transparent)] dark:focus-within:[--grid-selection:color-mix(in_oklab,var(--brand)_28%,transparent)]",
            // Preferences ▸ Table Data ▸ Auto hide table scrollers: thin bars, shown only while
            // scrolling or hovering them.
            autoHideScrollers &&
              "hover:[&::-webkit-scrollbar-thumb]:bg-foreground/15 data-[scrolling]:[&::-webkit-scrollbar-thumb]:bg-foreground/35 [&::-webkit-scrollbar]:size-2 [&::-webkit-scrollbar-corner]:bg-transparent [&::-webkit-scrollbar-thumb]:rounded-full [&::-webkit-scrollbar-thumb]:bg-transparent [&::-webkit-scrollbar-track]:bg-transparent",
            className,
          )}
          data-autohide-scrollers={autoHideScrollers ? "" : undefined}
          data-scrolling={autoHideScrollers && scrolling ? "" : undefined}
          style={{ contain: "strict", overscrollBehavior: "contain" }}
          onScroll={onScroll}
          onMouseOver={onMouseOver}
          onMouseLeave={clearHover}
          onPointerDownCapture={clearHover}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={endPointer}
          onPointerCancel={endPointer}
          onDoubleClick={onDoubleClick}
          onContextMenu={onContextMenu}
          onKeyDown={onKeyDown}
          onCopy={onCopy}
          onPaste={onPaste}
        >
          <div
            ref={contentRef}
            className="relative min-w-full"
            style={{ width: gutterW + totalWidth, height: totalHeight }}
          >
            <div
              className="bg-surface-2 sticky top-0 z-[3] shadow-[inset_0_-1px_0_var(--border)]"
              style={{ height: HEADER_H }}
            >
              <div
                data-header="__corner"
                className="border-border bg-surface-2 sticky left-0 z-[4] float-left flex h-full items-center justify-center border-r border-b"
                style={{ width: gutterW }}
              >
                {/* TablePlus's corner icon: size every column to fit; the corner itself selects all. */}
                <button
                  type="button"
                  data-fit-all=""
                  aria-label={t("Size all columns to fit")}
                  title={t("Size all columns to fit")}
                  onClick={fitAllColumns}
                  className="text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 flex size-5 max-h-full items-center justify-center rounded-sm outline-none focus-visible:ring-2"
                >
                  <MoveHorizontal className="size-3.5" />
                </button>
              </div>
              {refreshing && (
                // Along the header's bottom edge, so it stays in view however far the rows scroll.
                <div
                  data-testid="grid-refreshing"
                  role="progressbar"
                  aria-label={t("Loading rows")}
                  className="bg-brand/70 pointer-events-none absolute inset-x-0 bottom-0 z-[5] h-0.5 animate-pulse motion-reduce:animate-none"
                />
              )}
              {virtualCols.map((vc) => {
                const col = cols[vc.index]!;
                const s = sort.find((x) => x.column === col.id);
                const sortIndex = sort.length > 1 && s ? sort.indexOf(s) + 1 : null;
                return (
                  <div
                    key={vc.key}
                    data-header={col.id}
                    title={[
                      col.name,
                      col.dataType,
                      !col.nullable ? t("not null") : null,
                      !col.editable ? t("read-only") : null,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                    className={cn(
                      "border-border bg-surface-2 text-foreground hover:bg-accent absolute top-0 flex h-full items-center justify-between gap-2 border-r border-b px-2 text-[12px] font-medium",
                      col.align === "right" && "flex-row-reverse",
                      reorder?.id === col.id && "opacity-50",
                      jumpFlashId === col.id &&
                        "bg-brand-soft text-brand-foreground ring-brand/50 ring-1 ring-inset",
                    )}
                    style={{ left: vc.start, width: vc.size }}
                  >
                    <span className="flex min-w-0 items-center gap-1">
                      {col.isPk && (
                        <KeyRound
                          data-pk=""
                          aria-label={t("Primary key")}
                          className="text-warning size-3 shrink-0"
                        />
                      )}
                      <span className="truncate">{col.name}</span>
                      {s && (
                        <span
                          data-sort={s.dir}
                          role="img"
                          aria-label={t(s.dir === "asc" ? "Sorted ascending" : "Sorted descending")}
                          className={cn(
                            "text-brand-foreground flex shrink-0 items-center tabular-nums",
                            col.align === "right" && "order-first",
                          )}
                        >
                          {s.dir === "asc" ? (
                            <ArrowUp className="size-3" />
                          ) : (
                            <ArrowDown className="size-3" />
                          )}
                          {sortIndex && <span className="text-[10px]">{sortIndex}</span>}
                        </span>
                      )}
                    </span>
                    {vc.size >= TYPE_LABEL_MIN_WIDTH && (
                      <span className="text-muted-foreground max-w-[40%] min-w-0 shrink-[100] truncate text-xs font-normal">
                        {col.dataType}
                      </span>
                    )}
                    <div
                      data-resize={col.id}
                      title={t("Drag to resize · double-click to fit")}
                      className="hover:bg-brand/50 absolute top-0 right-0 h-full w-1.5 cursor-col-resize"
                    />
                  </div>
                );
              })}
              {reorder && (
                <div
                  aria-hidden
                  className="bg-brand pointer-events-none absolute top-0 z-[5] w-0.5"
                  style={{ left: reorder.x - 1, height: HEADER_H }}
                />
              )}
            </div>

            {virtualRows.map((vr) => {
              const row = getRow(vr.index);
              const isFocusRow = selection.focus?.r === vr.index;
              const selected = rowSelected(vr.index);
              return (
                <div
                  key={vr.key}
                  data-row={vr.index}
                  data-selected={selected ? "" : undefined}
                  className={cn(
                    "group/row hover:bg-row-hover absolute left-0",
                    // Subtle zebra striping; staged cell colours and the selection paint over it (a
                    // selected row shows the accent tint alone).
                    !selected && zebra && vr.index % 2 === 1 && ZEBRA,
                  )}
                  style={{ top: vr.start, height: vr.size, width: gutterW + totalWidth }}
                >
                  <div
                    data-gutter={vr.index}
                    className={cn(
                      "border-border bg-surface-2 text-muted-foreground sticky left-0 z-[2] float-left flex h-full items-center justify-end border-r border-b pr-1.5 text-xs tabular-nums",
                      (isFocusRow || selected || inRangeRows(vr.index)) && "text-foreground",
                      row?.error && "text-error",
                    )}
                    style={{
                      width: gutterW,
                      backgroundImage: gutterTint(row, selected || inRangeRows(vr.index)),
                    }}
                    title={
                      row?.error ??
                      (row?.status === "inserted"
                        ? t("New row")
                        : row?.status === "deleted"
                          ? t("Marked for deletion")
                          : undefined)
                    }
                  >
                    {rowNumbers ? (row?.status === "inserted" ? "+" : vr.index + 1) : null}
                  </div>
                  {row
                    ? virtualCols.map((vc) => {
                        const source = src[vc.index] ?? -1;
                        return (
                          <GridCell
                            key={vc.key}
                            r={vr.index}
                            c={vc.index}
                            value={row.cells[source] ?? NULL}
                            col={cols[vc.index]!}
                            left={vc.start}
                            width={vc.size}
                            rowStatus={row.status}
                            changed={row.changed?.has(source)}
                          />
                        );
                      })
                    : virtualCols.map((vc) => (
                        <div
                          key={vc.key}
                          className="border-gridline absolute top-0 flex h-full items-center border-r border-b px-2"
                          style={{ left: vc.start, width: vc.size }}
                        />
                      ))}
                </div>
              );
            })}

            {overlay}
            {selection.focus && !editing && (
              <div
                data-focus-ring=""
                className="ring-grid-cursor/50 group-focus-within/grid:ring-grid-cursor pointer-events-none absolute z-[1] ring-1 ring-inset forced-colors:outline forced-colors:-outline-offset-1 forced-colors:outline-[Highlight]"
                style={{
                  left: gutterW + (offsets[selection.focus.c] ?? 0),
                  top: HEADER_H + selection.focus.r * ROW_H,
                  width: widths[selection.focus.c] ?? 0,
                  height: ROW_H,
                }}
              >
                {/* TablePlus marks the focused cell with a small dot on its top-left corner and a larger
                    one on its bottom-right (the fill handle's spot). */}
                <span className="bg-grid-cursor absolute top-0 left-0 size-[5px] -translate-x-1/2 -translate-y-1/2 rounded-full opacity-50 group-focus-within/grid:opacity-100 forced-colors:hidden" />
                <span className="bg-grid-cursor absolute right-0 bottom-0 size-[7px] translate-x-1/2 translate-y-1/2 rounded-full opacity-50 group-focus-within/grid:opacity-100 forced-colors:hidden" />
              </div>
            )}
            {editing && editorRect && (
              <CellEditor
                key={`${editing.pos.r}:${editing.source}`}
                col={editing.column}
                initialText={editing.initialText}
                previous={editing.previous}
                {...editorRect}
                onCommit={(v, exit) => finishEdit(v, exit)}
                onCancel={() => finishEdit(null, "blur")}
                onDropInvalid={(text, error) => dropInvalidEdit(editing, text, error)}
              />
            )}
            {quickMenu && selection.focus && (
              <DropdownMenu open onOpenChange={(open) => !open && setQuickMenu(null)}>
                <DropdownMenuTrigger asChild>
                  <div
                    aria-hidden
                    className="pointer-events-none absolute size-0"
                    style={{ left: quickMenu.x, top: quickMenu.y }}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  sideOffset={2}
                  className="w-44"
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    focusGrid();
                  }}
                >
                  <DropdownMenuLabel>{t("Set Value")}</DropdownMenuLabel>
                  <DropdownMenuItem disabled={!settable.empty} onSelect={setEmpty}>
                    EMPTY
                    <DropdownMenuShortcut>{keysFor("grid.set-empty")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!settable.null} onSelect={setNull}>
                    NULL
                    <DropdownMenuShortcut>{keysFor("grid.set-null")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={!settable.default} onSelect={setDefault}>
                    DEFAULT
                    <DropdownMenuShortcut>{keysFor("grid.set-default")}</DropdownMenuShortcut>
                  </DropdownMenuItem>
                  {settable.now && (
                    <DropdownMenuItem onSelect={setNow}>{NOW_LABEL}</DropdownMenuItem>
                  )}
                  {settable.file && (
                    <DropdownMenuItem onSelect={setFile}>{t("Add a File…")}</DropdownMenuItem>
                  )}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
            {fkMenu && (
              <DropdownMenu open onOpenChange={(open) => !open && setFkMenu(null)}>
                <DropdownMenuTrigger asChild>
                  <div
                    aria-hidden
                    className="pointer-events-none absolute size-0"
                    style={{ left: fkMenu.x, top: fkMenu.y }}
                  />
                </DropdownMenuTrigger>
                <DropdownMenuContent
                  align="start"
                  sideOffset={2}
                  className="min-w-48"
                  ref={fkMenuRef}
                  onCloseAutoFocus={(e) => {
                    e.preventDefault();
                    // The source grid can stay mounted when a referenced tab is in the other group.
                    if (!editTabId || useTabsStore.getState().activeId === editTabId) focusGrid();
                  }}
                >
                  <DropdownMenuLabel>
                    {t(fkMenu.purpose === "join" ? "Generate JOIN with" : "Open")}
                  </DropdownMenuLabel>
                  {fkMenu.fks.map((fk, i) => (
                    <DropdownMenuItem
                      key={`${fk.name ?? ""}:${i}`}
                      title={fk.name}
                      onSelect={() =>
                        runFk(fkMenu.purpose, fkMenu.column, fkMenu.value, fkMenu.cells, fk, true)
                      }
                    >
                      {fkLabel(fk)}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </div>
          {quickLook && (quickLookCell || quickLookDirty) && (
            <QuickLook
              key={JSON.stringify([quickLook.rowKey, quickLook.column.id])}
              column={quickLook.column}
              value={quickLook.value}
              rowNumber={(quickLookCell?.r ?? quickLook.r) + 1}
              detached={quickLook.detached}
              onDetach={() => {
                setQuickLook((q) => (q ? { ...q, detached: true } : q));
                focusGrid();
              }}
              onClose={closeQuickLook}
              onDirtyChange={onQuickLookDirty}
              onOpenWindow={
                quickLookSource && onOpenQuickLookWindow
                  ? (value, isCurrent) =>
                      onOpenQuickLookWindow(
                        quickLookSource.row,
                        quickLookSource.column,
                        value,
                        quickLookSource.r,
                        quickLookSource.source,
                        isCurrent,
                      )
                  : undefined
              }
              onSave={
                quickLookDirty ||
                (editable &&
                  onEditCommit &&
                  quickLookCell?.column.editable &&
                  canEditViewCell(quickLookCell.row, quickLookCell.source))
                  ? (value) => saveQuickLook(quickLook, value)
                  : undefined
              }
              loadReferenced={
                quickLook.column.fk && onLoadReferenced && quickLook.value.t !== "null"
                  ? () => onLoadReferenced(quickLook.column, quickLook.value)
                  : undefined
              }
              onOpenReferenced={
                quickLook.column.fk && onOpenFk
                  ? () => {
                      closeQuickLook();
                      // The key the viewer shows, not whichever of the column's keys sorts first.
                      onOpenFk(quickLook.column, quickLook.value, quickLook.column.fk);
                    }
                  : undefined
              }
              loadFull={
                quickLookSource &&
                onLoadFullValue &&
                quickLookSource.row.status !== "inserted" &&
                (canLoadFullValue?.(quickLookSource.row, quickLookSource.source) ??
                  !quickLookSource.row.readOnlyReason)
                  ? (signal) => onLoadFullValue(quickLookSource.r, quickLookSource.source, signal)
                  : undefined
              }
            />
          )}

          {rowCount === 0 && !loading && (
            <div
              className="text-muted-foreground pointer-events-none absolute inset-0 flex flex-col items-center justify-center gap-2 text-xs"
              style={{ paddingTop: HEADER_H }}
            >
              {t(emptyText)}
              {/* The overlay lets clicks through to the grid; only the action takes them (and keeps
                  them from the grid's own press, double-click and key handling). */}
              {emptyAction && (
                <div
                  className="pointer-events-auto"
                  onPointerDown={(e) => e.stopPropagation()}
                  onDoubleClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                >
                  {emptyAction}
                </div>
              )}
            </div>
          )}
          {rowCount === 0 && loading && loadingWallpaper && (
            // General ▸ Use loading wallpaper: a quiet pattern while the first page loads.
            <div
              data-testid="loading-wallpaper"
              aria-hidden
              className="pointer-events-none absolute inset-x-0 bottom-0"
              style={{
                top: HEADER_H,
                backgroundImage:
                  "repeating-linear-gradient(135deg, color-mix(in oklab, var(--foreground) 5%, transparent) 0 1px, transparent 1px 14px), radial-gradient(color-mix(in oklab, var(--foreground) 6%, transparent) 1px, transparent 1px)",
                backgroundSize: "auto, 14px 14px",
              }}
            />
          )}
          {geoHover &&
            geoPreview &&
            createPortal(
              <div
                role="tooltip"
                data-testid="geometry-preview"
                className="border-border bg-popover text-popover-foreground pointer-events-none fixed z-50 rounded-md border p-1.5 shadow-md"
                style={{
                  left: Math.max(4, Math.min(geoHover.left, window.innerWidth - 200)),
                  top:
                    geoHover.bottom + 160 > window.innerHeight
                      ? Math.max(4, geoHover.top - 156)
                      : geoHover.bottom + 4,
                }}
              >
                <GeometryPreview g={geoPreview} />
                <div className="text-muted-foreground mt-1 max-w-[180px] truncate font-mono text-xs">
                  {geoPreview.type}
                  {geoPreview.dims && ` ${geoPreview.dims}`}
                  {geoPreview.srid !== null && ` · SRID ${geoPreview.srid}`}
                </div>
              </div>,
              document.body,
            )}
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent
        className="w-60"
        data-preserve-cell-draft={allowSortWhileEditing && headerId !== null ? true : undefined}
        onCloseAutoFocus={(e) => {
          const run = afterMenuClose.current;
          afterMenuClose.current = null;
          const restoreEditor = restoreHeaderEditor.current;
          restoreHeaderEditor.current = null;
          if (restoreEditor?.()) e.preventDefault();
          if (!run) return;
          e.preventDefault();
          run();
        }}
      >
        {headerId !== null && headerCol ? (
          <>
            <ContextMenuItem onSelect={() => copyColumnName(headerCol)}>
              <Copy /> {t("Copy Name")}
            </ContextMenuItem>
            {onFilterColumn && (
              <ContextMenuItem
                onSelect={() => {
                  afterMenuClose.current = () => onFilterColumn(headerCol);
                }}
              >
                <Filter /> {t("Filter with Column")}
              </ContextMenuItem>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem
              disabled={cols.length <= 1 || headerVi === undefined}
              onSelect={() => setHeaderLayout(hideColumn(columnState, headerCol.id))}
            >
              <EyeOff /> {t("Hide Column")}
            </ContextMenuItem>
            <ContextMenuItem
              inset
              disabled={
                columnState.order.length === 0 && Object.keys(columnState.widths).length === 0
              }
              onSelect={() => setHeaderLayout(resetLayout(columnState))}
            >
              {t("Reset Column Positions and Widths")}
            </ContextMenuItem>
            {onSortChange && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  onSelect={() => onSortChange([{ column: headerCol.id, dir: "asc", nulls: null }])}
                >
                  <ArrowUp /> {t("Sort ASC")}
                </ContextMenuItem>
                <ContextMenuItem
                  onSelect={() =>
                    onSortChange([{ column: headerCol.id, dir: "desc", nulls: null }])
                  }
                >
                  <ArrowDown /> {t("Sort DESC")}
                </ContextMenuItem>
                <ContextMenuItem
                  inset
                  disabled={!headerSorted}
                  onSelect={() => onSortChange(sort.filter((s) => s.column !== headerCol.id))}
                >
                  {t("Remove Sort")}
                </ContextMenuItem>
                <ContextMenuSub>
                  <ContextMenuSubTrigger>
                    <ArrowDownUp /> {t("Add to Sort")}
                  </ContextMenuSubTrigger>
                  <ContextMenuSubContent className="w-36" data-preserve-cell-draft>
                    <ContextMenuItem
                      onSelect={() => onSortChange(addSort(sort, headerCol.id, "asc"))}
                    >
                      <ArrowUp /> ASC
                    </ContextMenuItem>
                    <ContextMenuItem
                      onSelect={() => onSortChange(addSort(sort, headerCol.id, "desc"))}
                    >
                      <ArrowDown /> DESC
                    </ContextMenuItem>
                  </ContextMenuSubContent>
                </ContextMenuSub>
              </>
            )}
            <ContextMenuSeparator />
            <ContextMenuItem
              inset
              disabled={headerVi === undefined}
              onSelect={() =>
                headerVi !== undefined &&
                dispatch({ type: "selectColumn", c: headerVi, shift: false, meta: false })
              }
            >
              {t("Select Column")}
              <ContextMenuShortcut>{altClick}</ContextMenuShortcut>
            </ContextMenuItem>
            <ContextMenuItem
              disabled={hiddenN === 0}
              onSelect={() => setHeaderLayout(showAll(columnState))}
            >
              <Eye /> {t("Show All Columns")}
              {hiddenN > 0
                ? ` (${t("Hidden columns count").replace("{count}", String(hiddenN))})`
                : ""}
            </ContextMenuItem>
            <ContextMenuItem onSelect={() => fitColumn(headerCol.id)}>
              <MoveHorizontal /> {t("Size to Fit")}
            </ContextMenuItem>
          </>
        ) : (
          <>
            <ContextMenuItem disabled={!selection.focus} onSelect={() => openQuickLook()}>
              {t("Quick Look Editor")}
              {quickLookKey && <MenuKeys id="grid.quick-look" />}
            </ContextMenuItem>
            {canAct && (
              <ContextMenuSub>
                <ContextMenuSubTrigger disabled={!selection.focus || !canSetValue}>
                  {t("Set Value")}
                </ContextMenuSubTrigger>
                <ContextMenuSubContent className="w-44">
                  <ContextMenuItem disabled={!settable.empty} onSelect={setEmpty}>
                    EMPTY
                    <MenuKeys id="grid.set-empty" />
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!settable.null} onSelect={setNull}>
                    NULL
                    <MenuKeys id="grid.set-null" />
                  </ContextMenuItem>
                  <ContextMenuItem disabled={!settable.default} onSelect={setDefault}>
                    DEFAULT
                    <MenuKeys id="grid.set-default" />
                  </ContextMenuItem>
                  {settable.now && <ContextMenuItem onSelect={setNow}>{NOW_LABEL}</ContextMenuItem>}
                  {settable.file && (
                    <>
                      <ContextMenuSeparator />
                      <ContextMenuItem onSelect={setFile}>{t("Add a File…")}</ContextMenuItem>
                    </>
                  )}
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            {onRefresh && (
              <ContextMenuItem onSelect={onRefresh}>
                {t("Refresh")}
                <MenuKeys id="view.refresh" />
              </ContextMenuItem>
            )}
            {(canPaste || canAct) && <ContextMenuSeparator />}
            {canPaste && (
              <ContextMenuItem onSelect={() => void paste()}>
                {t("Paste")}
                <MenuKeys id="grid.paste" />
              </ContextMenuItem>
            )}
            {canPaste && (
              <ContextMenuItem onSelect={() => void paste(true)}>
                {t("Paste to Selected Cells")}
                <MenuKeys id="grid.paste-selected" />
              </ContextMenuItem>
            )}
            {canAct && (
              <>
                <ContextMenuItem onSelect={newRow}>
                  {t("Add row")}
                  <MenuKeys id="grid.new-row" />
                </ContextMenuItem>
                <ContextMenuItem disabled={selectedCount === 0} onSelect={duplicateRows}>
                  {t("Duplicate")}
                  <MenuKeys id="grid.duplicate-row" />
                </ContextMenuItem>
              </>
            )}
            {(canPaste || canAct || onRefresh) && <ContextMenuSeparator />}
            <ContextMenuItem disabled={copyRows === 0} onSelect={() => void copy()}>
              {t("Copy Rows")}
              <MenuKeys id="grid.copy" />
            </ContextMenuItem>
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={copyRows === 0}>
                {t("Copy Rows As")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="w-48">
                {copyChoices.map((choice) => (
                  <ContextMenuItem key={choice.label} onSelect={() => void copyAs(choice)}>
                    {t(choice.label)}
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuItem disabled={!selection.focus} onSelect={() => void copyCells()}>
              {t("Copy Selected Cells")}
              <MenuKeys id="grid.copy-selected-cells" />
            </ContextMenuItem>
            <ContextMenuSub>
              <ContextMenuSubTrigger disabled={!selection.focus}>
                {t("Copy Selected Cells As")}
              </ContextMenuSubTrigger>
              <ContextMenuSubContent className="w-48">
                {copyChoices.map((choice) => (
                  <ContextMenuItem key={choice.label} onSelect={() => void copyAs(choice, "cells")}>
                    {t(choice.label)}
                  </ContextMenuItem>
                ))}
              </ContextMenuSubContent>
            </ContextMenuSub>
            <ContextMenuItem disabled={!focusedCol} onSelect={copyColumnValues}>
              {t("Copy All Column Values")}
            </ContextMenuItem>
            {(canQuickFilter || openFkItem || joinItem) && <ContextMenuSeparator />}
            {canQuickFilter && (
              <ContextMenuSub>
                <ContextMenuSubTrigger>{t("Quick Filter")}</ContextMenuSubTrigger>
                <ContextMenuSubContent className="max-w-80 min-w-48">
                  <QuickFilterItems
                    column={focusedCol}
                    value={focusedValue}
                    collect={collectInValues}
                    onPick={onQuickFilter}
                  />
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            {openFkItem}
            {joinItem}
            {(importItems.length > 0 || onExportPage || onExportResult) && <ContextMenuSeparator />}
            {onImport && importItems.length > 0 && (
              <ContextMenuSub>
                <ContextMenuSubTrigger>{t("Import")}</ContextMenuSubTrigger>
                <ContextMenuSubContent className="w-44">
                  {importItems.map(({ kind, label }) => (
                    <ContextMenuItem
                      key={kind}
                      onSelect={() => {
                        afterMenuClose.current = () => onImport(kind);
                      }}
                    >
                      {t(label)}
                    </ContextMenuItem>
                  ))}
                </ContextMenuSubContent>
              </ContextMenuSub>
            )}
            {onExportResult ? (
              // A SQL result has no pages: it exports as a whole, never both items.
              <ContextMenuItem
                onSelect={() => {
                  afterMenuClose.current = onExportResult;
                }}
              >
                {t("Export result…")}
              </ContextMenuItem>
            ) : (
              onExportPage && (
                <ContextMenuItem
                  onSelect={() => {
                    afterMenuClose.current = onExportPage;
                  }}
                >
                  {t("Export current page…")}
                </ContextMenuItem>
              )
            )}
            {canAct && (
              <>
                <ContextMenuSeparator />
                <ContextMenuItem
                  variant="destructive"
                  disabled={
                    selectedCount === 0 ||
                    selectedRows(selection).some((r) => !!getRow(r)?.readOnlyReason)
                  }
                  onSelect={deleteRows}
                >
                  {t("Delete Rows")}
                  <MenuKeys id="grid.delete-rows" />
                </ContextMenuItem>
              </>
            )}
            {renderGridMenuExtensions(extensionContext)}
          </>
        )}
      </ContextMenuContent>
    </ContextMenu>
  );
}
