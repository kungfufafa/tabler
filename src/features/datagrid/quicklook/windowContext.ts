import type { GridColumn } from "@/features/datagrid/types";
import type { TableRef, Value } from "@/lib/ipc";
import type { RowKey } from "@/lib/ipc/bindings/RowKey";

/** The stable row and editor snapshot transferred to a native Quick Look window. */
export interface QuickLookWindowContext {
  tabId: string;
  connectionId: string;
  /** Effective database that supplied the row, even when a switch reuses the connection id. */
  database: string | null;
  table: TableRef;
  /** Column layout, types and row identity of the page that opened this editor. */
  rowShape?: string;
  rowKey: string;
  /** Exact key kept by the owner for edits saved from Quick Look. */
  backendKey: RowKey | null;
  /** Optional read-specific key, including an explicit null when a full read is unavailable. */
  readKey?: RowKey | null;
  columnIndex: number;
  rowNumber: number;
  columns: GridColumn[];
  column: GridColumn;
  value: Value;
  /** The source driver distinguishes absent fields from SQL NULL. */
  lacksFields?: boolean;
  rowCells: Value[];
  original: Value[] | null;
  editable: boolean;
  /** The grid opened this snapshot while its cached rows were held for Restore. */
  needsRestoreRefresh?: true;
}

/** The cell snapshot the workspace currently authorizes this Quick Look to edit. */
export interface QuickLookSnapshot {
  id: string;
  context: QuickLookWindowContext;
  /** Presentation only. An off-page record keeps its editable snapshot. */
  rowPosition?: QuickLookRowPosition;
  waitingForRestore?: true;
}

export type QuickLookRowPosition = { rowNumber: number | null; revision: number };

export const QUICK_LOOK_HANDSHAKE_MS = 10_000;

/** Whether the native handoff happened, can use the floating panel, or must be retried. */
export type QuickLookWindowOpenResult = "opened" | "unavailable" | "blocked";

export type QuickLookStageResult = { ok: boolean; cellChanged?: true };

/** The owning window's context for each native cell editor. */
export const quickLookContexts = new Map<string, QuickLookSnapshot>();

export function hasEditableQuickLook(tabId: string): boolean {
  return [...quickLookContexts.values()].some(
    ({ context }) => context.tabId === tabId && context.editable,
  );
}

type Renderer = { rendererId: string };
type Cell = Renderer & { contextId: string };
type RestoreCheck = Cell & { requestId: string; reservationId: string };

export type QuickLookWindowMessage =
  | ({ type: "context-request" } & Renderer)
  | ({ type: "context"; requestId: string | null; snapshot: QuickLookSnapshot } & Renderer)
  | ({ type: "ready" } & Cell)
  | ({ type: "row-position"; position: QuickLookRowPosition } & Cell)
  | ({ type: "replace"; requestId: string } & Renderer)
  | ({ type: "replace-result"; requestId: string; ok: boolean } & Renderer)
  | ({ type: "dirty"; dirty: boolean; revision: number } & Cell)
  | ({ type: "restore-check" } & RestoreCheck)
  | ({ type: "restore-check-result"; status: "clean" | "dirty" | "unavailable" } & RestoreCheck)
  | ({ type: "restore-refresh"; snapshot: QuickLookSnapshot | null } & Cell)
  | ({ type: "stage"; requestId: string; value: Value } & Cell)
  | ({ type: "stage-result"; requestId: string } & QuickLookStageResult & Renderer)
  | ({ type: "open-referenced"; value: Value } & Cell)
  | { type: "destroyed" };
