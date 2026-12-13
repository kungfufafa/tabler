import { useEffect, useMemo, useRef } from "react";
import { CellDraftTabContext, CellDraftTableContext } from "@/features/datagrid/useDraftWork";
import type { Value } from "@/lib/ipc";
import { windowsChrome } from "@/lib/platform";
import type { InspectedCell, InspectedRow, InspectorMode } from "@/stores/inspector";
import { DetailsSearchBar } from "./DetailsSearchBar";
import { FieldBlock } from "./FieldBlock";
import { matchesField } from "./fields";

const NULL: Value = { t: "null" };

/**
 * The Details view: a search box, then one block per column of the focused row
 * (hidden grid columns too, muted). On a table tab with an editable table the boxes stage edits
 * through `row.edit`; everywhere else they are read-only and copyable. With several rows selected
 * it reads "N rows selected": fields whose values differ show "Multiple values", and an edit
 * stages on every selected row.
 */
export function DetailsView({
  cell,
  onViewCell,
  query,
  onQuery,
  onMode,
}: {
  cell: InspectedCell;
  /** Shows source column `col` of the row in the Cell view. */
  onViewCell: (col: number) => void;
  /** The field filter, kept by the panel so it survives an empty selection. */
  query: string;
  onQuery: (query: string) => void;
  /** Switches the sidebar to Details / Cell View (the search row's options menu). */
  onMode: (mode: InspectorMode) => boolean;
}) {
  const row: InspectedRow = cell.row ?? {
    columns: [cell.column],
    cells: [cell.value],
    focused: 0,
  };
  const listRef = useRef<HTMLDivElement>(null);
  const hidden = useMemo(() => new Set(row.hidden ?? []), [row.hidden]);
  const bulk = row.bulk;
  const rowKey =
    row.identity ??
    (bulk ? `${cell.source}\u0000bulk\u0000${bulk.id}` : `${cell.source}\u0000${cell.rowIndex}`);
  const edit = row.status === "deleted" ? undefined : row.edit;
  const fields = row.columns
    .map((col, i) => ({ col, i }))
    .filter(({ col }) => matchesField(col, query));

  // Bring the grid's focused column into view when the focus moves (not on every re-publish).
  useEffect(() => {
    listRef.current
      ?.querySelector<HTMLElement>("[data-focused='true']")
      ?.scrollIntoView?.({ block: "nearest" });
  }, [row.focused, rowKey]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {bulk && (
        <div
          role="status"
          className="border-border text-foreground bg-brand-soft min-h-6 shrink-0 border-b px-3 py-1 text-xs font-medium tabular-nums"
        >
          {bulk.count.toLocaleString()} rows selected
          {edit && (
            <span className="text-muted-foreground font-normal"> · edits apply to all of them</span>
          )}
        </div>
      )}
      <DetailsSearchBar query={query} onQuery={onQuery} mode="row" onMode={onMode} />
      <div
        ref={listRef}
        role="list"
        aria-label="Row fields"
        className={`min-h-0 flex-1 overflow-y-auto pt-2 pb-2 ${windowsChrome ? "px-1" : "px-2"}`}
      >
        {fields.length === 0 && (
          <div className="text-muted-foreground px-3 py-2 text-xs">No matches</div>
        )}
        <CellDraftTabContext.Provider value={cell.owner?.tabId ?? null}>
          <CellDraftTableContext.Provider value={cell.draftTarget ?? null}>
            {fields.map(({ col, i }) => (
              <FieldBlock
                key={`${i}\u0000${col.id}`}
                col={col}
                value={row.cells[i] ?? NULL}
                rowKey={rowKey}
                focused={i === row.focused}
                hidden={hidden.has(col.id)}
                changed={row.changed?.has(i) ?? false}
                mixed={bulk?.mixed.has(i) ?? false}
                onEdit={edit && col.editable ? (value) => edit(i, value) : undefined}
                onViewCell={() => onViewCell(i)}
              />
            ))}
          </CellDraftTableContext.Provider>
        </CellDraftTabContext.Provider>
      </div>
    </div>
  );
}
