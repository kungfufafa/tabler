import type { RowStatus } from "@/features/datagrid/types";
import type { Value } from "@/lib/ipc";

export interface RowChange {
  status: RowStatus;
  /** Snapshot of the fetched row (absent for inserted rows). */
  original?: Value[];
  /** Column index → new value. */
  patch: ReadonlyMap<number, Value>;
  /** Document fields staged by name while absent from the sampled columns. */
  documentPatch?: ReadonlyMap<string, Value>;
  /** Last apply error for this row. */
  error?: string;
}

/**
 * One undo (or redo) step: the rows it touched, as they were before (several rows for batch edits).
 * Undoing a step pushes its inverse onto `redo`, and redoing pushes the inverse back onto `undo`.
 */
export interface UndoEntry {
  rows: Array<{ rowKey: string; before: RowChange | undefined }>;
  insertOrderBefore?: string[];
}

/** One cell of a batch edit. A field name here starts out missing from the sampled grid. */
export interface CellEdit {
  rowKey: string;
  col: number | string;
  /** An indexed edit can replace a named edit if the field is now in the sampled grid. */
  columnName?: string;
  value: Value;
  original: Value[] | undefined;
}

export interface StagingState {
  changes: ReadonlyMap<string, RowChange>;
  /** Display order of inserted rows (appended after the fetched page). */
  insertOrder: string[];
  undo: UndoEntry[];
  /** Steps undone since the last edit (most recent last); any new edit clears it. */
  redo: UndoEntry[];
  version: number;
}

export const MAX_UNDO = 200;
