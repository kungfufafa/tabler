import { Search, X } from "lucide-react";
import { useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import type { CellPos, GridColumn, ViewRow } from "@/features/datagrid/types";
import { compileQuery, searchText, type FindOptions } from "@/features/editor/search/model";
import { compileSearch } from "@/features/objects/search";
import { useSidebarPrefs } from "@/features/sidebar/sidebarPrefs";
import { cn } from "@/lib/utils";

const MAX_ROWS = 1_000;

type JumpItem =
  | { kind: "column"; key: string; columnId: string; label: string; detail: string }
  | {
      kind: "row";
      key: string;
      rowNumber: number;
      scope: "page" | "table";
      label: string;
      detail?: string;
    }
  | { kind: "value"; key: string; pos: CellPos; label: string; detail: string };

function normalize(value: string, matchCase: boolean): string {
  const stripped = value.normalize("NFD").replace(/\p{M}/gu, "");
  return matchCase ? stripped : stripped.toLocaleLowerCase();
}

/** Spaces mean every word must occur in the row; double quotes keep a phrase together. */
function valueTerms(query: string, regex: boolean): string[] {
  const text = query.trim();
  if (!text) return [];
  if (regex) return [text];
  const terms: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (/\s/.test(text[i]!)) {
      i++;
      continue;
    }
    if (text[i] === '"') {
      const close = text.indexOf('"', i + 1);
      const end = close < 0 ? text.length : close;
      const phrase = text.slice(i + 1, end);
      if (phrase) terms.push(phrase);
      i = end + 1;
      continue;
    }
    let end = i + 1;
    while (end < text.length && !/\s/.test(text[end]!)) end++;
    terms.push(text.slice(i, end));
    i = end;
  }
  return terms;
}

/** TablePlus-style Jump: column names, row numbers, or values in loaded visible cells. */
export function JumpBar({
  open,
  onOpenChange,
  columns,
  hidden,
  rowCount,
  getRow,
  visibleColumns,
  rowOffset = 0,
  totalRows = null,
  canJumpWholeTable = false,
  onSelectColumn,
  onJumpCell,
  onJumpRow,
  onClose,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  columns: readonly GridColumn[];
  hidden: readonly string[];
  rowCount: number;
  getRow: (index: number) => ViewRow | undefined;
  /** Source-column indexes in the order the grid displays them. */
  visibleColumns: readonly number[];
  /** One-based table position of the first loaded row, expressed as a zero-based offset. */
  rowOffset?: number;
  totalRows?: number | null;
  canJumpWholeTable?: boolean;
  onSelectColumn: (columnId: string) => void;
  onJumpCell: (cell: CellPos) => void;
  /** `rowNumber` is one-based. */
  onJumpRow: (rowNumber: number, scope: "page" | "table") => void;
  onClose?: () => void;
}) {
  const inputRef = useRef<HTMLInputElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const itemRefs = useRef<Array<HTMLDivElement | null>>([]);
  const listboxId = useId();
  const resumeSearch = useRef(false);
  const columnStrategy = useSidebarPrefs((state) => state.matchStrategy);
  const [query, setQuery] = useState("");
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [optionsOpen, setOptionsOpen] = useState(false);
  const [options, setOptions] = useState<FindOptions>({
    matchCase: false,
    wholeWord: false,
    regex: false,
  });

  useEffect(() => {
    if (!open) return;
    inputRef.current?.focus({ preventScroll: true });
    inputRef.current?.select();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutside = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      if (rootRef.current?.contains(target)) return;
      if (target.closest("[data-slot='dropdown-menu-content']")) return;
      onOpenChange(false);
    };
    document.addEventListener("pointerdown", closeOnOutside, true);
    return () => document.removeEventListener("pointerdown", closeOnOutside, true);
  }, [open, onOpenChange]);

  const results = useMemo(() => {
    if (!open) return [] as JumpItem[];
    const text = query.trim();
    const items: JumpItem[] = [];
    const hiddenIds = new Set(hidden);
    const valueKeys = new Map<string, number>();

    // Typing a number offers both the row on this page and, on offset pages, the same-numbered
    // row in the whole table. On page one those are the same destination, so show it once.
    if (/^\d+$/.test(text)) {
      const rowNumber = Number(text);
      if (Number.isSafeInteger(rowNumber) && rowNumber > 0) {
        if (rowNumber <= rowCount) {
          const label =
            rowOffset > 0 ? `Go to row ${rowNumber} on this page` : `Go to row ${rowNumber}`;
          items.push({
            kind: "row",
            key: `row:page:${rowNumber}`,
            rowNumber,
            scope: "page",
            label,
          });
        }
        if (canJumpWholeTable && rowOffset > 0 && (totalRows === null || rowNumber <= totalRows)) {
          items.push({
            kind: "row",
            key: `row:table:${rowNumber}`,
            rowNumber,
            scope: "table",
            label: `Go to row ${rowNumber} in table`,
          });
        } else if (
          canJumpWholeTable &&
          rowOffset === 0 &&
          rowNumber > rowCount &&
          (totalRows === null || rowNumber <= totalRows)
        ) {
          items.push({
            kind: "row",
            key: `row:table:${rowNumber}`,
            rowNumber,
            scope: "table",
            label: `Go to row ${rowNumber}`,
          });
        }
      }
    }

    const normalizeLiteral = (value: string) => normalize(value, options.matchCase);
    let matchesColumn: (value: string) => boolean = () => true;
    let invalidPattern: string | null = null;
    if (text) {
      if (options.regex) {
        const compiled = compileQuery({ ...options, text });
        if (compiled.kind === "invalid") invalidPattern = compiled.error;
        else if (compiled.kind === "ok") matchesColumn = compiled.matcher.test;
      } else if (columnStrategy === "regex") {
        matchesColumn = compileSearch(text, columnStrategy);
      } else {
        const matchesLiteral = compileSearch(normalizeLiteral(text), columnStrategy);
        matchesColumn = (value) => matchesLiteral(normalizeLiteral(value));
      }
    }

    if (!invalidPattern) {
      for (const column of columns) {
        if (!matchesColumn(column.name)) continue;
        items.push({
          kind: "column",
          key: `column:${column.id}`,
          columnId: column.id,
          label: column.name,
          detail:
            hiddenIds.has(column.id) || hiddenIds.has(column.name) ? "Hidden" : column.dataType,
        });
      }

      const terms = valueTerms(text, options.regex);
      const matchers = terms.map((term) =>
        compileQuery({ ...options, text: options.regex ? term : normalizeLiteral(term) }),
      );
      const invalidValue = matchers.find((matcher) => matcher.kind === "invalid");
      if (invalidValue) {
        // An unparsable pattern matches nothing.
      } else if (matchers.length > 0 && matchers.every((matcher) => matcher.kind === "ok")) {
        const ready = matchers.map((matcher) => (matcher.kind === "ok" ? matcher.matcher : null));
        let found = 0;
        for (let r = 0; r < rowCount && found < MAX_ROWS; r++) {
          const row = getRow(r);
          if (!row) continue;
          const first: { match: { c: number; text: string } | null } = { match: null };
          const containsTerm = (matcher: (value: string) => boolean) => {
            for (const c of visibleColumns) {
              const value = row.cells[c];
              const valueText = value ? searchText(value) : null;
              if (
                valueText !== null &&
                matcher(options.regex ? valueText : normalizeLiteral(valueText))
              ) {
                if (!first.match) first.match = { c, text: valueText };
                return true;
              }
            }
            return false;
          };
          if (!ready.every((matcher) => matcher !== null && containsTerm(matcher.test))) continue;
          const match = first.match;
          if (!match) continue;
          const rowNumber = rowOffset + r + 1;
          const column = columns[match.c];
          const preview = match.text.length > 96 ? `${match.text.slice(0, 96)}…` : match.text;
          const key = JSON.stringify([row.key, column?.id ?? match.c]);
          valueKeys.set(key, (valueKeys.get(key) ?? 0) + 1);
          items.push({
            kind: "value",
            key,
            pos: { r, c: match.c },
            label: `Row ${rowNumber}`,
            detail: column ? `${column.name}: ${preview}` : preview,
          });
          found++;
        }
      }
    }

    // Tables without a unique row key can have equal rows. Keep each result selectable.
    return items
      .slice(0, MAX_ROWS + columns.length)
      .map((item) =>
        item.kind === "value" && (valueKeys.get(item.key) ?? 0) > 1
          ? { ...item, key: `duplicate:${item.key}:${item.pos.r}` }
          : item,
      );
  }, [
    open,
    query,
    columns,
    hidden,
    rowCount,
    getRow,
    visibleColumns,
    rowOffset,
    totalRows,
    canJumpWholeTable,
    options,
    columnStrategy,
  ]);

  useEffect(() => {
    setActiveKey(null);
  }, [query, options, open]);

  const active = activeKey === null ? 0 : results.findIndex((item) => item.key === activeKey);
  useEffect(() => {
    itemRefs.current[active]?.scrollIntoView?.({ block: "nearest" });
  }, [active, results.length]);

  const close = (restoreFocus: boolean) => {
    onOpenChange(false);
    if (restoreFocus) onClose?.();
  };

  const choose = (item: JumpItem | undefined) => {
    if (!item) return;
    if (item.kind === "column") onSelectColumn(item.columnId);
    else if (item.kind === "row") onJumpRow(item.rowNumber, item.scope);
    else onJumpCell(item.pos);
    close(true);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
    } else if (event.key === "ArrowDown" || (event.ctrlKey && event.key.toLowerCase() === "n")) {
      if (results.length === 0) return;
      event.preventDefault();
      setActiveKey(results[Math.min(active + 1, results.length - 1)]!.key);
    } else if (event.key === "ArrowUp" || (event.ctrlKey && event.key.toLowerCase() === "p")) {
      if (results.length === 0) return;
      event.preventDefault();
      setActiveKey(results[Math.max(active - 1, 0)]!.key);
    } else if (event.key === "Enter") {
      if (results.length === 0) return;
      event.preventDefault();
      choose(results[active]);
    }
  };

  if (!open) return null;

  return (
    <div
      ref={rootRef}
      data-scope="find"
      data-jump-bar
      className="border-border bg-surface relative z-20 flex h-8 shrink-0 items-center gap-1.5 border-b px-2"
    >
      <Search className="text-muted-foreground size-3.5 shrink-0" aria-hidden />
      <input
        ref={inputRef}
        type="search"
        role="combobox"
        aria-autocomplete="list"
        aria-haspopup="listbox"
        aria-expanded={results.length > 0}
        aria-controls={results.length > 0 ? `${listboxId}-results` : undefined}
        aria-activedescendant={results[active] ? `${listboxId}-option-${active}` : undefined}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onKeyDown}
        placeholder="Column, row, or value"
        aria-label="Jump to a column, row, or value"
        autoComplete="off"
        spellCheck={false}
        className="text-foreground placeholder:text-muted-foreground focus-visible:ring-ring/50 h-7 min-w-0 flex-1 bg-transparent text-xs outline-none focus-visible:ring-2 focus-visible:ring-inset"
      />
      <DropdownMenu open={optionsOpen} onOpenChange={setOptionsOpen}>
        <DropdownMenuTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-xs"
            aria-label="Jump search options"
            title="Search options"
            className={cn(
              "size-6",
              (options.matchCase || options.wholeWord || options.regex) && "text-brand-foreground",
            )}
          >
            <Search className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent
          align="end"
          className="w-52"
          onEscapeKeyDown={() => {
            resumeSearch.current = true;
          }}
          onCloseAutoFocus={(event) => {
            if (!resumeSearch.current) return;
            resumeSearch.current = false;
            const input = inputRef.current;
            if (!input?.isConnected) return;
            event.preventDefault();
            input.focus({ preventScroll: true });
          }}
        >
          <DropdownMenuCheckboxItem
            checked={options.matchCase}
            onCheckedChange={(matchCase) => setOptions((current) => ({ ...current, matchCase }))}
            onSelect={(event) => event.preventDefault()}
          >
            Match Case
          </DropdownMenuCheckboxItem>
          <DropdownMenuCheckboxItem
            checked={options.wholeWord}
            onCheckedChange={(wholeWord) => setOptions((current) => ({ ...current, wholeWord }))}
            onSelect={(event) => event.preventDefault()}
          >
            Match Whole Word
          </DropdownMenuCheckboxItem>
          <DropdownMenuCheckboxItem
            checked={options.regex}
            onCheckedChange={(regex) => setOptions((current) => ({ ...current, regex }))}
            onSelect={(event) => event.preventDefault()}
          >
            Use Regular Expression
          </DropdownMenuCheckboxItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {query && (
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label="Clear Jump search"
          className="size-6"
          onClick={() => {
            setQuery("");
            inputRef.current?.focus({ preventScroll: true });
          }}
        >
          <X className="size-3.5" />
        </Button>
      )}
      {results.length === 0 ? (
        <span
          role="status"
          className="text-muted-foreground sr-only shrink-0 text-[11px] sm:not-sr-only sm:inline"
        >
          No matches
        </span>
      ) : (
        <span
          aria-hidden="true"
          className="text-muted-foreground hidden shrink-0 text-[11px] tabular-nums sm:inline"
        >
          {`${Math.min(active + 1, results.length)} of ${results.length}`}
        </span>
      )}
      {results.length > 0 && (
        <div
          id={`${listboxId}-results`}
          role="listbox"
          aria-label="Jump results"
          className="border-border bg-popover text-popover-foreground absolute top-full right-2 z-50 max-h-72 w-[min(30rem,calc(100vw-1rem))] overflow-y-auto rounded-md border p-1 shadow-md"
        >
          {results.map((item, index) => (
            <div
              key={item.key}
              id={`${listboxId}-option-${index}`}
              ref={(element) => {
                itemRefs.current[index] = element;
              }}
              role="option"
              aria-selected={index === active}
              className={cn(
                "flex min-h-7 w-full cursor-default items-center gap-2 rounded-sm px-2 text-left text-xs select-none",
                index === active && "bg-accent",
              )}
              onPointerMove={() => setActiveKey(item.key)}
              onClick={() => choose(item)}
            >
              <span className="min-w-0 flex-1 truncate font-mono">{item.label}</span>
              <span className="text-muted-foreground max-w-[55%] truncate text-[11px]">
                {item.detail}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
