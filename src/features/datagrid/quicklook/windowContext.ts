import type { GridColumn } from "@/features/datagrid/types";
import type { TableRef, Value } from "@/lib/ipc";
import type { RowKey } from "@/lib/ipc/bindings/RowKey";

/** The stable row and editor snapshot transferred to a native Quick Look window. */
export interface QuickLookWindowContext {
  tabId: string;
  connectionId: string;
  table: TableRef;
  rowKey: string;
  backendKey: RowKey | null;
  columnIndex: number;
  rowNumber: number;
  columns: GridColumn[];
  column: GridColumn;
  value: Value;
  rowCells: Value[];
  original: Value[] | null;
  editable: boolean;
}

export type QuickLookWindowMessage =
  | { type: "ready" }
  | { type: "replace"; requestId: string; context: QuickLookWindowContext }
  | { type: "replace-result"; requestId: string; ok: boolean }
  | { type: "dirty"; dirty: boolean; title: string }
  | { type: "stage"; requestId: string; value: Value }
  | { type: "stage-result"; requestId: string; ok: boolean }
  | { type: "open-referenced"; value: Value }
  | { type: "destroyed" };
