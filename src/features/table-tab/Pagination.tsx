import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Settings2 } from "lucide-react";
import { useId, useRef, useState, type FormEvent } from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { keepCellEditorFocused } from "@/features/datagrid/useDraftWork";
import { formatCount } from "@/lib/format/time";
import { useUiText } from "@/lib/i18n/messages";
import type { RowCount } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { PAGE_SIZES } from "@/stores/prefs";
import { BAR_HOVER, BarIconButton, BarTooltip } from "./BarParts";
import { DEFAULT_ORDERS, type DefaultOrder } from "./tableViewMemory";
import { hasNextOffsetPage } from "./useTableRows";

const ORDER_LABELS: Record<DefaultOrder, string> = {
  none: "None",
  pkAsc: "Primary key ASC",
  pkDesc: "Primary key DESC",
};

export interface PageChange {
  offset: number;
  limit: number;
}

/**
 * The paging of a table read by cursor (`Paging::Cursor`): the page shown (1-based), whether
 * another follows, and the step to the previous or next one. There is no offset to jump to.
 */
export interface CursorPaging {
  page: number;
  hasNext: boolean;
  onTurn: (dir: -1 | 1) => void;
}

/** The page sizes offered for `limit` (the tab's own size is kept when it is not a preset). */
function pageSizes(limit: number): number[] {
  const sizes: number[] = [...PAGE_SIZES];
  return sizes.includes(limit) ? sizes : [...sizes, limit].sort((a, b) => a - b);
}

/**
 * TablePlus's `‹ ⚙ ›` paging control: previous / next page, and a popover with the page size
 * (Limit), a free Offset, the first / last page, the exact row count and the table's "Default
 * content order" (remembered per table; used while no column is sorted).
 */
export function Pagination({
  offset,
  limit,
  pageRows,
  count,
  onChange,
  onCountExact,
  exactCounting = false,
  defaultOrder,
  onDefaultOrderChange,
  hasPrimaryKey = true,
  cursor = null,
  countable = true,
}: {
  offset: number;
  limit: number;
  pageRows: number;
  count: RowCount | null;
  onChange: (next: PageChange) => void;
  onCountExact: () => void;
  exactCounting?: boolean;
  /** Paging by cursor instead of offset (Previous / Next only). */
  cursor?: CursorPaging | null;
  /** "Count rows exactly" is offered (a session that cannot count has none). */
  countable?: boolean;
  /** The table's Default content order (shown when `onDefaultOrderChange` is given). */
  defaultOrder?: DefaultOrder;
  onDefaultOrderChange?: (order: DefaultOrder) => void;
  /** Without a primary key there is no key order to choose. */
  hasPrimaryKey?: boolean;
}) {
  const t = useUiText();
  const total = count?.count ?? null;
  const exactTotal = count?.exact ? count.count : null;
  const page = cursor ? cursor.page : Math.floor(offset / limit) + 1;
  const pages = exactTotal !== null && !cursor ? Math.max(1, Math.ceil(exactTotal / limit)) : null;
  const hasNext = cursor ? cursor.hasNext : hasNextOffsetPage(offset, limit, pageRows, count);
  const atFirst = cursor ? cursor.page <= 1 : offset === 0;
  const pageLabel = t("Page {page}").replace("{page}", page.toLocaleString());
  const pageStatus =
    pages !== null && page <= pages
      ? t("Page {page} of {pages}")
          .replace("{page}", page.toLocaleString())
          .replace("{pages}", pages.toLocaleString())
      : pageLabel;
  const rowLabel = (count: number, estimated = false) =>
    t(count === 1 && !estimated ? "{count} row" : "{count} rows").replace(
      "{count}",
      formatCount(count, estimated),
    );
  const id = useId();
  const [open, setOpen] = useState(false);
  const editorBeforeOpen = useRef<HTMLElement | null>(null);
  const [draft, setDraft] = useState({ limit: String(limit), offset: String(offset) });
  const draftLimit = Number(draft.limit);
  const lastPageOffset =
    exactTotal !== null && !cursor
      ? Math.max(0, Math.ceil(exactTotal / draftLimit) - 1) * draftLimit
      : null;
  const openChange = (next: boolean) => {
    if (next) {
      const editor = document.activeElement;
      editorBeforeOpen.current =
        editor instanceof HTMLElement && editor.closest('[data-scope="grid-edit"]') ? editor : null;
      setDraft({ limit: String(limit), offset: String(offset) });
    }
    setOpen(next);
  };
  /** Closes the popover first: the change may ask about pending edits in a dialog. */
  const go = (next: PageChange) => {
    setOpen(false);
    onChange(next);
  };
  const offsetValue = Number(draft.offset);
  const offsetValid =
    draft.offset.trim() !== "" && Number.isFinite(offsetValue) && offsetValue >= 0;
  const submit = (e: FormEvent) => {
    e.preventDefault();
    // By cursor only the page size changes (from the first page).
    if (cursor) return go({ offset: 0, limit: draftLimit });
    if (!offsetValid) return;
    go({ offset: Math.floor(offsetValue), limit: draftLimit });
  };
  return (
    <div className="border-border bg-surface flex h-7 shrink-0 items-center gap-1 rounded-md border @max-sm:gap-0">
      <BarIconButton
        label={t("Previous page")}
        action="grid.prev-page"
        disabled={atFirst}
        onPointerDown={keepCellEditorFocused}
        onClick={() =>
          cursor ? cursor.onTurn(-1) : onChange({ offset: Math.max(0, offset - limit), limit })
        }
      >
        <ChevronLeft />
      </BarIconButton>
      <Popover open={open} onOpenChange={openChange}>
        <BarTooltip label={t(cursor ? "Page size" : "Page size and offset")}>
          <PopoverTrigger asChild>
            <Button
              variant="ghost"
              size="xs"
              aria-label={t("Pagination settings")}
              onPointerDown={keepCellEditorFocused}
              className={cn(
                "text-muted-foreground hover:text-foreground min-w-6 px-1 transition-colors",
                BAR_HOVER,
              )}
            >
              <span className="tabular-nums @max-lg:hidden">{pageLabel}</span>
              <Settings2 />
            </Button>
          </PopoverTrigger>
        </BarTooltip>
        <PopoverContent
          side="top"
          align="end"
          aria-label={t("Pagination")}
          className="w-max max-w-[calc(100vw-1.5rem)] gap-3 p-3 text-xs sm:min-w-64"
          data-preserve-cell-draft
          onInteractOutside={(event) => {
            if (!event.defaultPrevented) editorBeforeOpen.current = null;
          }}
          onCloseAutoFocus={(event) => {
            const editor = editorBeforeOpen.current;
            editorBeforeOpen.current = null;
            if (!editor?.isConnected) return;
            event.preventDefault();
            editor.focus({ preventScroll: true });
          }}
        >
          <div className="text-muted-foreground flex items-center justify-between gap-2 tabular-nums">
            <span className="text-foreground font-medium">{pageStatus}</span>
            {total !== null && (
              <span title={t(count?.exact ? "Exact row count" : "Estimated row count")}>
                {rowLabel(total, !count?.exact)}
              </span>
            )}
          </div>
          <form onSubmit={submit} className="grid grid-cols-[auto_1fr] items-center gap-2">
            <label htmlFor={`${id}-limit`} className="text-muted-foreground">
              {t("Limit")}
            </label>
            <Select
              value={draft.limit}
              onValueChange={(v) => setDraft((d) => ({ ...d, limit: v }))}
            >
              <SelectTrigger
                id={`${id}-limit`}
                size="sm"
                aria-label={t("Limit")}
                className="w-full text-xs"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {pageSizes(limit).map((n) => (
                  <SelectItem key={n} value={String(n)} className="text-xs tabular-nums">
                    {rowLabel(n)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            {!cursor && (
              <>
                <label htmlFor={`${id}-offset`} className="text-muted-foreground">
                  {t("Offset")}
                </label>
                <Input
                  id={`${id}-offset`}
                  type="number"
                  min={0}
                  step={1}
                  inputMode="numeric"
                  value={draft.offset}
                  onChange={(e) => setDraft((d) => ({ ...d, offset: e.target.value }))}
                  aria-invalid={!offsetValid || undefined}
                  className="h-7 rounded-md text-xs tabular-nums md:text-xs"
                />
              </>
            )}
            <div className="col-span-2 flex flex-wrap items-center gap-1">
              {!cursor && (
                <>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={offset === 0 && draftLimit === limit}
                    onClick={() => go({ offset: 0, limit: draftLimit })}
                  >
                    <ChevronsLeft />
                    {t("First Page")}
                  </Button>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={
                      lastPageOffset === null || (offset === lastPageOffset && draftLimit === limit)
                    }
                    onClick={() =>
                      lastPageOffset !== null && go({ offset: lastPageOffset, limit: draftLimit })
                    }
                  >
                    {t("Last Page")}
                    <ChevronsRight />
                  </Button>
                </>
              )}
              <span className="flex-1" />
              <Button type="submit" size="xs" disabled={!cursor && !offsetValid}>
                {t("Go")}
              </Button>
            </div>
          </form>
          {onDefaultOrderChange && (
            <div className="border-border grid grid-cols-[auto_1fr] items-center gap-x-2 border-t pt-2">
              <label htmlFor={`${id}-order`} className="text-muted-foreground">
                {t("Default order")}
              </label>
              <Select
                value={defaultOrder ?? "none"}
                disabled={!hasPrimaryKey}
                onValueChange={(v) => {
                  setOpen(false);
                  onDefaultOrderChange(v as DefaultOrder);
                }}
              >
                <SelectTrigger
                  id={`${id}-order`}
                  size="sm"
                  aria-label={t("Default content order")}
                  title={t(
                    hasPrimaryKey
                      ? "How rows are ordered while no column is sorted (this table)"
                      : "This table has no primary key",
                  )}
                  className="w-full text-xs"
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {DEFAULT_ORDERS.map((o) => (
                    <SelectItem key={o} value={o} className="text-xs">
                      {t(ORDER_LABELS[o])}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}
          {countable && (
            <div className="border-border flex items-center border-t pt-2">
              <Button
                type="button"
                variant="ghost"
                size="xs"
                className="-ml-1"
                disabled={count?.exact === true || exactCounting}
                onClick={() => {
                  setOpen(false);
                  onCountExact();
                }}
              >
                {t("Count Rows Exactly")}
              </Button>
            </div>
          )}
        </PopoverContent>
      </Popover>
      <BarIconButton
        label={t("Next page")}
        action="grid.next-page"
        disabled={!hasNext}
        onPointerDown={keepCellEditorFocused}
        onClick={() => (cursor ? cursor.onTurn(1) : onChange({ offset: offset + limit, limit }))}
      >
        <ChevronRight />
      </BarIconButton>
    </div>
  );
}
