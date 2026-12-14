import { FileDown, Filter, Lock, Plus } from "lucide-react";
import type { ReactNode } from "react";
import { QuietStatus } from "@/components/QuietLoading";
import { Button } from "@/components/ui/button";
import { formatCount, formatDuration } from "@/lib/format/time";
import { useUiText } from "@/lib/i18n/messages";
import type { ColumnMeta, RowCount } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { BAR_HOVER, BarIconButton, BarSeparator, BarTooltip, BottomBarFrame } from "./BarParts";
import { ColumnsMenu } from "./ColumnsMenu";
import { Pagination, type CursorPaging, type PageChange } from "./Pagination";
import type { DefaultOrder } from "./tableViewMemory";

/**
 * "1–200 of ~1,000 rows · 4 ms": the page's place in the table, and how long it took. While rows
 * are selected: "15 of ~999,985 rows selected · 4 ms" (TablePlus): the table's row count, with the
 * same "~" when it is an estimate, once it is known (the page's rows until then).
 */
function RowSummary({
  offset,
  pageRows,
  selectedRows,
  shownRows,
  count,
  countPending,
  exactCounting,
  loading,
  durationMs,
  sql,
  onCountExact,
}: {
  offset: number;
  pageRows: number;
  selectedRows: number;
  shownRows: number;
  count: RowCount | null;
  countPending: boolean;
  exactCounting?: boolean;
  loading: boolean;
  durationMs: number | null;
  sql: string | null;
  onCountExact: () => void;
}) {
  const t = useUiText();
  const total = count?.count ?? null;
  // The rows the selection is out of: the table's count plus the staged new rows (the grid shows
  // them too), never fewer than the rows shown (a stale estimate).
  const known = total === null ? null : total + Math.max(0, shownRows - pageRows);
  const outOf = known !== null && known >= shownRows ? known : shownRows;
  const outOfEstimated = known !== null && known >= shownRows && count?.exact === false;
  const range =
    pageRows === 0
      ? "0"
      : `${(offset + 1).toLocaleString()}–${(offset + pageRows).toLocaleString()}`;
  const hasTotal = total !== null && total > 0;
  const estimated = hasTotal && !count?.exact;
  const rangeLabel = (
    hasTotal || countPending
      ? t(total === 1 ? "{range} of {total} row" : "{range} of {total} rows")
      : t("{range} rows")
  ).replace("{range}", range);
  const [beforeTotal, afterTotal] = estimated ? rangeLabel.split("{total}") : [];
  return (
    <span
      data-testid="row-summary"
      className="flex min-w-0 items-center gap-2 text-[12px] leading-4 whitespace-nowrap tabular-nums"
      title={sql ?? undefined}
    >
      {selectedRows > 0 ? (
        <span className="text-foreground min-w-0 truncate font-medium">
          {t(
            outOf === 1
              ? "{selected} of {total} row selected"
              : "{selected} of {total} rows selected",
          )
            .replace("{selected}", formatCount(selectedRows))
            .replace("{total}", formatCount(outOf, outOfEstimated))}
        </span>
      ) : (
        <span className="text-muted-foreground min-w-0 truncate">
          {estimated ? (
            <>
              {beforeTotal}
              <button
                type="button"
                className="hover:text-foreground focus-visible:ring-ring/50 rounded-sm underline decoration-dotted underline-offset-2 transition-colors outline-none focus-visible:ring-2"
                title={t("Estimated — click for an exact count")}
                disabled={exactCounting}
                onClick={onCountExact}
              >
                {formatCount(total, true)}
              </button>
              {afterTotal}
            </>
          ) : (
            rangeLabel.replace("{total}", hasTotal ? formatCount(total) : "…")
          )}
        </span>
      )}
      {loading ? (
        // Nothing to look at while a page loads quickly: the rows and the time appear when it is
        // in. A slow one says "Loading…" in the time's place, so a click on › does not look dead.
        <QuietStatus delay={400} className="shrink-0 p-0">
          {t("Loading")}
        </QuietStatus>
      ) : (
        durationMs !== null && (
          <span className="text-muted-foreground shrink-0 @max-xl:hidden">
            · {formatDuration(durationMs)}
          </span>
        )
      )}
    </span>
  );
}

export interface TableBottomBarProps {
  /** The Data | Structure switch, at the far left. */
  leading?: ReactNode;
  /** `[+ Row]` inserts a row (disabled on read-only tables). */
  canAddRow: boolean;
  onAddRow: () => void;
  committing?: boolean;
  /**
   * Why the rows cannot be edited: a quiet "Read-only" label after `[+ Row]` with this as its
   * tooltip, so the state shows before the user tries to edit.
   */
  readOnlyReason?: string;
  // ---- the row summary and paging
  offset: number;
  /** Position of the previous rows while the requested page is loading. */
  visibleOffset?: number;
  limit: number;
  pageRows: number;
  /**
   * Rows selected in the grid: the summary reads "N of M rows selected" while there are any, M
   * being the table's row count (`count`; the rows shown while it is pending).
   */
  selectedRows?: number;
  /** Rows the grid shows (the page plus staged new rows); `pageRows` when not given. */
  shownRows?: number;
  count: RowCount | null;
  countPending: boolean;
  exactCounting?: boolean;
  /** The page's query time; null before the first page loaded. */
  durationMs: number | null;
  /** The page's SELECT (the row summary's tooltip). */
  sql: string | null;
  loading: boolean;
  onPageChange: (next: PageChange) => void;
  onCountExact: () => void;
  // ---- filters
  filtersVisible: boolean;
  /** Enabled filter conditions that are applied. */
  activeFilters: number;
  onToggleFilters: () => void;
  // ---- columns
  columns: ColumnMeta[];
  hidden: string[];
  columnsOpen: boolean;
  onColumnsOpenChange: (open: boolean) => void;
  onApplyColumns: (visible: string[]) => void;
  onJumpToColumn: () => void;
  onSearchReplace: () => void;
  onExport?: () => void;
  /** ⚙ ▸ Default order (the table's Default content order). */
  defaultOrder?: DefaultOrder;
  onDefaultOrderChange?: (order: DefaultOrder) => void;
  hasPrimaryKey?: boolean;
  /** A table read by cursor: Previous / Next only (`offset` is the rows before this page). */
  cursor?: CursorPaging | null;
  /** The exact count is offered (default: yes). */
  countable?: boolean;
  /** The filter bar has something to offer (default: yes). */
  filterable?: boolean;
}

/**
 * The table tab's bottom bar (TablePlus): `[Data | Structure] [+ Row]`, the row summary in the
 * middle, then `[Filters] [Columns] Export ‹ ⚙ ›`.
 */
export function TableBottomBar(p: TableBottomBarProps) {
  const filtered = p.activeFilters > 0;
  return (
    <BottomBarFrame aria-label="Table data">
      {p.leading && <div className="flex shrink-0 items-center">{p.leading}</div>}
      <BarTooltip label="Add a row" action="grid.new-row">
        <Button
          variant="ghost"
          size="xs"
          aria-label="Add row"
          disabled={!p.canAddRow}
          onClick={p.onAddRow}
          className={cn(
            "text-muted-foreground hover:text-foreground transition-colors @max-md:px-1",
            BAR_HOVER,
          )}
        >
          <Plus />
          <span className="@max-md:hidden">Add Row</span>
        </Button>
      </BarTooltip>
      {p.committing ? (
        <QuietStatus delay={400} className="shrink-0 px-1 py-0">
          Committing
        </QuietStatus>
      ) : p.readOnlyReason ? (
        <BarTooltip label={p.readOnlyReason}>
          {/* Focusable, so the reason is reachable from the keyboard too. */}
          <span
            role="note"
            tabIndex={0}
            data-testid="read-only"
            aria-label={p.readOnlyReason}
            className="text-muted-foreground focus-visible:ring-ring/50 flex shrink-0 items-center gap-1 rounded-sm px-1 text-xs outline-none focus-visible:ring-2"
          >
            <Lock aria-hidden className="size-3" />
            <span className="@max-lg:hidden">Read-only</span>
          </span>
        </BarTooltip>
      ) : null}
      <div className="flex min-w-0 flex-1 justify-center px-1">
        <RowSummary
          offset={p.visibleOffset ?? p.offset}
          pageRows={p.pageRows}
          selectedRows={p.selectedRows ?? 0}
          shownRows={p.shownRows ?? p.pageRows}
          count={p.count}
          countPending={p.countPending}
          exactCounting={p.exactCounting}
          loading={p.loading}
          durationMs={p.durationMs}
          sql={p.sql}
          onCountExact={p.onCountExact}
        />
      </div>
      <BarTooltip label={p.filtersVisible ? "Hide filters" : "Show filters"} action="grid.filter">
        <Button
          variant="ghost"
          size="xs"
          aria-label="Filters"
          aria-pressed={p.filtersVisible}
          disabled={p.filterable === false}
          onClick={p.onToggleFilters}
          className={cn(
            "text-muted-foreground hover:text-foreground transition-colors @max-sm:px-1",
            BAR_HOVER,
            // A pressed toggle is a selection (docs/ui-conventions.md, State tokens).
            p.filtersVisible &&
              "bg-brand-soft text-brand-foreground hover:bg-brand-soft hover:text-brand-foreground dark:hover:bg-brand-soft",
            filtered && "text-brand-foreground hover:text-brand-foreground",
          )}
        >
          <Filter />
          <span className="@max-3xl:hidden">Filters</span>
          {filtered && (
            <span className="text-xs leading-4 font-medium tabular-nums">{p.activeFilters}</span>
          )}
        </Button>
      </BarTooltip>
      <ColumnsMenu
        columns={p.columns}
        hidden={p.hidden}
        open={p.columnsOpen}
        onOpenChange={p.onColumnsOpenChange}
        onApplyColumns={p.onApplyColumns}
        onJumpToColumn={p.onJumpToColumn}
        onSearchReplace={p.onSearchReplace}
      />
      {/* ⇧⌘E is the multi-table export; this one exports this table's filtered rows. */}
      {p.onExport && (
        <BarIconButton
          label="Export…"
          tooltip="Export the table's rows (the filtered ones)"
          onClick={p.onExport}
        >
          <FileDown />
        </BarIconButton>
      )}
      <BarSeparator />
      <Pagination
        offset={p.offset}
        limit={p.limit}
        pageRows={p.visibleOffset === undefined ? p.pageRows : 0}
        count={p.count}
        onChange={p.onPageChange}
        onCountExact={p.onCountExact}
        exactCounting={p.exactCounting}
        defaultOrder={p.defaultOrder}
        onDefaultOrderChange={p.onDefaultOrderChange}
        hasPrimaryKey={p.hasPrimaryKey}
        cursor={p.cursor}
        countable={p.countable}
      />
    </BottomBarFrame>
  );
}
