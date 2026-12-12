import { afterEach, expect, it, vi } from "vitest";
import { rowShape } from "@/features/commit/rowContext";
import { buildGridColumns } from "@/features/datagrid/types";
import { rowKeyFor } from "@/features/staging/toPayload";
import { ipc, type BrowsePage, type Value } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { reloadQuickLookRestoreCell } from "./restoreCell";
import type { QuickLookWindowContext } from "./windowContext";

afterEach(() => {
  vi.restoreAllMocks();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
});

async function openedCell() {
  const info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  const table = { schema: "public", name: "users" };
  const page = await ipc.browse.rows(info.connectionId, {
    table,
    columns: null,
    filter: null,
    sort: [],
    offset: 0,
    limit: 2,
  });
  const meta = await ipc.schema.table(info.connectionId, table);
  const row = page.rows[0]!;
  const columns = buildGridColumns(page.columns, meta.foreignKeys);
  const columnIndex = columns.findIndex((column) => column.name === "email");
  const context: QuickLookWindowContext = {
    tabId: "users-tab",
    connectionId: info.connectionId,
    database: info.currentDatabase,
    table,
    rowShape: rowShape(page),
    rowKey: "original-user",
    backendKey: rowKeyFor(page, 0),
    columnIndex,
    rowNumber: 1,
    columns,
    column: columns[columnIndex]!,
    value: row[columnIndex]!,
    rowCells: row,
    original: row,
    editable: true,
    needsRestoreRefresh: true,
  };
  vi.spyOn(ipc.schema, "table").mockResolvedValue(meta);
  return { context, page };
}

it("reads the original primary key, then replaces the baseline and cell value with the restored row", async () => {
  const { context, page } = await openedCell();
  const next: Value = { t: "text", v: "updated@example.test" };
  const row = [...page.rows[0]!];
  row[context.columnIndex] = next;
  const browse = vi.spyOn(ipc.browse, "rows").mockResolvedValue({ ...page, rows: [row] });
  const signal = new AbortController().signal;

  const fresh = await reloadQuickLookRestoreCell(context, signal);

  expect(fresh).toMatchObject({
    value: next,
    rowCells: row,
    original: row,
    backendKey: context.backendKey,
    readKey: context.backendKey,
    editable: true,
  });
  const key = context.backendKey;
  expect(key?.kind).toBe("pk");
  expect(browse).toHaveBeenCalledExactlyOnceWith(
    context.connectionId,
    {
      table: context.table,
      columns: null,
      sort: [],
      offset: 0,
      limit: 2,
      filter: {
        conjunction: "and",
        items: Object.entries(key?.kind === "pk" ? key.value : {}).map(([column, value]) => ({
          kind: "condition",
          column,
          op: "eq",
          values: [value],
        })),
      },
    },
    { signal, databaseTarget: { database: context.database } },
  );
});

it.each(["missing row", "different key", "changed structure"] as const)(
  "withholds edit authority after a %s",
  async (changed) => {
    const { context, page } = await openedCell();
    const response: BrowsePage = { ...page, rows: [page.rows[0]!] };
    if (changed === "missing row") response.rows = [];
    if (changed === "different key") response.rows = [page.rows[1]!];
    if (changed === "changed structure") response.columns = [...response.columns].reverse();
    vi.spyOn(ipc.browse, "rows").mockResolvedValue(response);

    await expect(reloadQuickLookRestoreCell(context)).resolves.toBeNull();
  },
);

it("discards a response when the same connection is changing databases", async () => {
  const { context, page } = await openedCell();
  vi.spyOn(ipc.browse, "rows").mockImplementation(async () => {
    useConnectionsStore.getState().setSwitchingDatabase(context.connectionId, true);
    return { ...page, rows: [page.rows[0]!] };
  });

  await expect(reloadQuickLookRestoreCell(context)).resolves.toBeNull();
});
