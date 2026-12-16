import { useMemo, useState, type KeyboardEvent, type ReactNode } from "react";
import { AssistantPanel } from "@/features/assistant/AssistantPanel";
import { hideAssistant, showAssistant, useAssistantStore } from "@/features/assistant/store";
import { LacksFieldsContext } from "@/features/datagrid/lacksFields";
import { CellDraftTabContext, CellDraftTableContext } from "@/features/datagrid/useDraftWork";
import { rowsCanLackFields } from "@/features/drivers/catalog";
import { useDriverUi } from "@/features/drivers/registry";
import { ColumnsPane } from "@/features/structure/ColumnsPane";
import { useColumnSelectionStore } from "@/features/structure/columnSelection";
import { useUiText } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import {
  cellAtColumn,
  useInspectedCell,
  useInspectorStore,
  type InspectedCell,
  type InspectorMode,
  type InspectorOwner,
  type InspectorSlotRow,
} from "@/stores/inspector";
import { usePrefs } from "@/stores/prefs";
import { stageInspectorDrafts } from "@/stores/tabs";
import { CellView } from "./CellView";
import { DetailsSearchBar } from "./DetailsSearchBar";
import { DetailsView } from "./DetailsView";

/** Details | Cell, plus the AI Assistant tab (Settings ▸ AI Assistant). */
type SidebarView = InspectorMode | "assistant";

type ModeTab = { mode: SidebarView; label: string };
const DETAILS: ModeTab = { mode: "row", label: "Details" };
const CELL: ModeTab = { mode: "cell", label: "Cell" };
const ASSISTANT: ModeTab = { mode: "assistant", label: "Assistant" };

function sameGridSelection(previous: InspectedCell, current: InspectedCell): boolean {
  if (previous === current) return true;
  const before = previous.row;
  const row = current.row;
  if (!before || !row) return false;
  const sameRow =
    before.identity === row.identity &&
    (before.identity !== undefined ||
      (previous.rowIndex === current.rowIndex &&
        before.bulk?.id === row.bulk?.id &&
        before.cells === row.cells));
  return (
    sameRow &&
    previous.column.id === current.column.id &&
    previous.source === current.source &&
    previous.owner?.tabId === current.owner?.tabId &&
    previous.owner?.kind === current.owner?.kind &&
    previous.owner?.gridId === current.owner?.gridId &&
    previous.owner?.connectionId === current.owner?.connectionId &&
    previous.owner?.database === current.owner?.database
  );
}

/**
 * The right sidebar (⇧⌘I, Space in a grid), TablePlus's row detail: centred Details | Assistant
 * pills on top, then a "Search for field" row whose options menu switches to the Cell view and
 * closes the sidebar; Details lists every field of the focused row (editable on table tabs), Cell
 * shows one value in full. The Cell pill only shows while the Cell view is open.
 */
export function InspectorPanel() {
  const t = useUiText();
  const cell = useInspectedCell();
  const mode = useInspectorStore((s) => s.mode);
  const setMode = useInspectorStore((s) => s.setMode);
  // A field selected in Details survives another publication of the same grid selection.
  const [cellCol, setCellCol] = useState<{ of: InspectedCell; col: number } | null>(null);
  // The Details field filter: kept here so it survives an empty selection and the Cell view.
  const [query, setQuery] = useState("");
  const keepCellCol =
    cell &&
    cellCol &&
    sameGridSelection(cellCol.of, cell) &&
    cellCol.of.row?.columns[cellCol.col]?.id === cell.row?.columns[cellCol.col]?.id;
  if (cellCol && !keepCellCol) setCellCol(null);
  const shown = keepCellCol ? cellAtColumn(cell, cellCol.col) : cell;
  const columns = useColumnSelectionStore((s) => s.selection);
  const assistantEnabled = usePrefs((p) => p.assistantEnabled);
  const assistantActive = useAssistantStore((s) => s.active) && assistantEnabled;
  // The cells are the active connection's grid's: a missing field is one only on its session.
  const lacksFields = useConnectionsStore((s) =>
    rowsCanLackFields(s.activeId ? s.byId[s.activeId]?.info : null),
  );

  const switchMode = (next: SidebarView) => {
    if (next !== "row" && mode === "row" && !assistantActive && !stageInspectorDrafts())
      return false;
    setCellCol(null);
    if (next === "assistant") showAssistant();
    else {
      hideAssistant();
      setMode(next);
    }
    return true;
  };
  const modes: ModeTab[] = [
    DETAILS,
    ...(mode === "cell" && !assistantActive ? [CELL] : []),
    ...(assistantEnabled ? [ASSISTANT] : []),
  ];
  const viewCell = (of: InspectedCell) => (col: number) => {
    if (!stageInspectorDrafts()) return;
    setCellCol({ of, col });
    setMode("cell");
  };

  return (
    <LacksFieldsContext.Provider value={lacksFields}>
      <aside
        aria-label="Row details"
        data-row-details=""
        className="bg-sidebar text-sidebar-foreground flex h-full min-w-0 flex-col"
      >
        <div className="flex h-8 shrink-0 items-center justify-center px-2">
          <ModeSwitch
            mode={assistantActive ? "assistant" : mode}
            modes={modes}
            onChange={switchMode}
          />
        </div>
        {assistantActive ? (
          <AssistantPanel />
        ) : columns ? (
          // Columns selected in a structure view: their attributes, edited together.
          <ColumnsPane selection={columns} />
        ) : !cell || !shown ? (
          <>
            {mode === "row" && (
              <DetailsSearchBar query={query} onQuery={setQuery} mode="row" onMode={switchMode} />
            )}
            <div className="text-muted-foreground flex min-h-0 flex-1 items-center justify-center px-3 text-center text-[12px] leading-4 select-none">
              {t("Select a cell to inspect its row.")}
            </div>
          </>
        ) : mode === "row" && cell.slot ? (
          <LaneInspector
            slot={cell.slot}
            owner={cell.owner}
            key={JSON.stringify([
              cell.owner?.tabId,
              cell.slot.connectionId,
              cell.slot.table,
              cell.slot.identity ?? cell.row?.identity ?? cell.rowIndex,
            ])}
            onMode={switchMode}
            fallback={
              <DetailsView
                cell={cell}
                onViewCell={viewCell(cell)}
                query={query}
                onQuery={setQuery}
                onMode={switchMode}
              />
            }
          />
        ) : mode === "row" ? (
          <DetailsView
            cell={cell}
            onViewCell={viewCell(cell)}
            query={query}
            onQuery={setQuery}
            onMode={switchMode}
          />
        ) : (
          <CellView cell={shown} />
        )}
      </aside>
    </LacksFieldsContext.Provider>
  );
}

/**
 * Details of a row whose driver shows rows in a view of its own (`DriverUi.Inspector`: a
 * document editor): that view, with the row's fields and a way to stage changes to them; the
 * app's Details while there is none.
 */
function LaneInspector({
  slot,
  owner,
  onMode,
  fallback,
}: {
  slot: InspectorSlotRow;
  owner?: InspectorOwner;
  onMode: (mode: InspectorMode) => boolean;
  fallback: ReactNode;
}) {
  const driver = useConnectionsStore((s) => s.byId[slot.connectionId]?.info.driver ?? null);
  const Inspector = useDriverUi(driver)?.Inspector;
  const tabId = owner?.tabId ?? null;
  const database = owner?.database ?? null;
  const target = useMemo(
    () =>
      tabId === null ? null : { connectionId: slot.connectionId, table: slot.table, database },
    [tabId, slot.connectionId, slot.table, database],
  );
  if (!Inspector) return fallback;
  return (
    <>
      {/* No field list to filter here: only the options menu (Cell View, Close Row Details). */}
      <DetailsSearchBar mode="row" onMode={onMode} />
      <div data-slot="lane-inspector" className="flex min-h-0 flex-1 flex-col overflow-auto">
        <CellDraftTabContext.Provider value={tabId}>
          <CellDraftTableContext.Provider value={target}>
            <Inspector
              connectionId={slot.connectionId}
              table={slot.table}
              columns={slot.columns}
              row={slot.cells}
              onStage={slot.stage}
            />
          </CellDraftTableContext.Provider>
        </CellDraftTabContext.Provider>
      </div>
    </>
  );
}

/** Details (| Cell) (| Assistant) pills; ←/→ switch. */
function ModeSwitch({
  mode,
  modes,
  onChange,
}: {
  mode: SidebarView;
  modes: ModeTab[];
  onChange: (mode: SidebarView) => boolean;
}) {
  const t = useUiText();
  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const i = modes.findIndex((m) => m.mode === mode);
    const next = modes[(i + (e.key === "ArrowRight" ? 1 : modes.length - 1)) % modes.length]!;
    if (!onChange(next.mode)) return;
    e.currentTarget.parentElement
      ?.querySelector<HTMLButtonElement>(`[data-mode="${next.mode}"]`)
      ?.focus();
  };
  return (
    <div
      role="radiogroup"
      aria-label={t("Sidebar view")}
      className="flex min-w-0 items-center gap-[7px]"
    >
      {modes.map((m) => {
        const checked = m.mode === mode;
        return (
          <button
            key={m.mode}
            type="button"
            role="radio"
            data-mode={m.mode}
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => onChange(m.mode)}
            onKeyDown={onKeyDown}
            className={cn(
              "focus-visible:ring-ring/50 h-[18px] w-[66px] min-w-0 shrink truncate rounded-[4px] px-2 text-[12px] leading-[18px] font-normal transition-colors outline-none focus-visible:ring-2",
              checked
                ? "bg-pill text-foreground"
                : "text-muted-foreground hover:bg-pill/50 hover:text-foreground",
            )}
          >
            {t(m.label)}
          </button>
        );
      })}
    </div>
  );
}
