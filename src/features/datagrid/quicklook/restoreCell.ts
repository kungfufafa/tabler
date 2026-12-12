import { rowShape } from "@/features/commit/rowContext";
import { buildGridColumns } from "@/features/datagrid/types";
import { rowKeyFor, rowKeyHasTruncatedBytes } from "@/features/staging/toPayload";
import { has } from "@/lib/caps";
import { ipc } from "@/lib/ipc";
import { valuesEqual } from "@/lib/values";
import { useConnectionsStore } from "@/stores/connections";
import { sameTable } from "@/stores/tabs";
import type { QuickLookWindowContext } from "./windowContext";

/** Reestablishes the detached editor's base values from an exact, database-bound primary key. */
export async function reloadQuickLookRestoreCell(
  context: QuickLookWindowContext,
  signal?: AbortSignal,
): Promise<QuickLookWindowContext | null> {
  const { connectionId, table, database, backendKey, columnIndex } = context;
  const connection = () => useConnectionsStore.getState().byId[connectionId];
  const before = connection();
  if (
    !context.editable ||
    !context.rowShape ||
    backendKey?.kind !== "pk" ||
    rowKeyHasTruncatedBytes(backendKey) ||
    !before ||
    before.switchingDatabase ||
    before.info.currentDatabase !== database ||
    before.info.readOnly ||
    !has(before.info, "editRows")
  )
    return null;

  const primaryKey = Object.entries(backendKey.value);
  if (
    primaryKey.length === 0 ||
    primaryKey.some(([, value]) => value.t === "null" || value.t === "default")
  )
    return null;

  signal?.throwIfAborted();
  const [meta, page] = await Promise.all([
    ipc.schema.table(connectionId, table, true),
    ipc.browse.rows(
      connectionId,
      {
        table,
        columns: null,
        filter: {
          conjunction: "and",
          items: primaryKey.map(([column, value]) => ({
            kind: "condition",
            column,
            op: "eq",
            values: [value],
          })),
        },
        sort: [],
        offset: 0,
        limit: 2,
      },
      { signal, databaseTarget: { database } },
    ),
  ]);
  signal?.throwIfAborted();
  const after = connection();
  if (
    after?.info !== before.info ||
    after.switchingDatabase ||
    meta.kind !== "table" ||
    !sameTable(meta.table, table) ||
    page.identity !== "pk" ||
    page.rows.length !== 1 ||
    page.pkColumns.length !== primaryKey.length ||
    rowShape(page) !== context.rowShape ||
    rowShape({ ...page, columns: meta.columns, pkColumns: meta.primaryKey }) !== context.rowShape
  )
    return null;

  const key = rowKeyFor(page, 0);
  if (
    key.kind !== "pk" ||
    primaryKey.some(
      ([name, value]) => !Object.hasOwn(key.value, name) || !valuesEqual(value, key.value[name]!),
    )
  )
    return null;

  const row = page.rows[0]!;
  const columns = buildGridColumns(page.columns, meta.foreignKeys);
  const column = columns[columnIndex];
  const value = row[columnIndex];
  if (
    !column?.editable ||
    column.name !== context.column.name ||
    !value ||
    row.length !== columns.length
  )
    return null;

  return {
    ...context,
    backendKey: key,
    readKey: key,
    columns,
    column,
    value,
    rowCells: row,
    original: row,
    needsRestoreRefresh: undefined,
  };
}
