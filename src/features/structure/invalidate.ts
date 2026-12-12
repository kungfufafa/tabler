import type { Query, QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { hasCellDraft } from "@/features/datagrid/useDraftWork";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { pendingCount } from "@/features/staging/model";
import { tableKey, type TableRef } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { useTableTabsStore } from "@/stores/tableTabs";
import { isTableTab, sameTable, useTabsStore } from "@/stores/tabs";

export const ddlKey = (connectionId: string, table: TableRef) =>
  ["tableDdl", connectionId, table.schema ?? "", table.name] as const;

/**
 * The structure editor's choices (types, engines, charsets, collations): user-defined types
 * belong to the database, so DDL and a database switch refresh them too.
 */
export const structureChoicesKey = (connectionId: string) =>
  ["structureChoices", connectionId] as const;

/**
 * Refetches everything a schema change can affect: table lists, editor completion, DDL text, the
 * structure editor's type choices and, for `table`, its metadata, rows and counts.
 */
export function invalidateSchema(qc: QueryClient, connectionId: string, table?: TableRef): void {
  void qc.invalidateQueries({ queryKey: ["tables", connectionId] });
  void qc.invalidateQueries({ queryKey: schemaKeys.completion(connectionId) });
  void qc.invalidateQueries({ queryKey: ["tableDdl", connectionId] });
  void qc.invalidateQueries({ queryKey: ["objectPreview", connectionId] });
  void qc.invalidateQueries({ queryKey: structureChoicesKey(connectionId) });
  if (
    !table ||
    useTabsStore
      .getState()
      .tabs.some(
        (tab) =>
          isTableTab(tab) &&
          tab.connectionId === connectionId &&
          sameTable(tab.table, table) &&
          hasCellDraft(tab.id),
      )
  )
    return;
  void qc.invalidateQueries({ queryKey: schemaKeys.table(connectionId, table.schema, table.name) });
  void qc.invalidateQueries({ queryKey: ["rows", connectionId, tableKey(table)] });
  void qc.invalidateQueries({ queryKey: ["count", connectionId, tableKey(table)] });
}

/**
 * Tables whose tabs hold staged rows or unsubmitted cell drafts. Keep their pages while schema
 * changes refresh the workspace, so the user can finish editing on the page they started with.
 */
export function tablesWithPendingEdits(connectionId: string): TableRef[] {
  const out: TableRef[] = [];
  const slices = useTableTabsStore.getState().slices;
  for (const t of useTabsStore.getState().tabs) {
    if (!isTableTab(t) || t.connectionId !== connectionId) continue;
    const slice = slices[t.id];
    if (!hasCellDraft(t.id) && (!slice || pendingCount(slice.staging) === 0)) continue;
    if (!out.some((r) => tableKey(r) === tableKey(t.table))) out.push(t.table);
  }
  return out;
}

/**
 * Tells the user that tables with row edits or drafts were held after a schema change (see
 * `tablesWithPendingEdits`).
 */
export function reportHeldTables(held: readonly TableRef[]): void {
  if (held.length === 0) return;
  const names = held.map((t) => t.name);
  const list =
    names.length <= 3 ? names.join(", ") : `${names.slice(0, 3).join(", ")} +${names.length - 3}`;
  toast.message(`Unsaved edits in ${list}`, {
    description: `Not reloaded, so the edits stay on their columns. Commit or discard them, then press ${formatCombo(shortcutFor("workspace.reload") ?? "Mod+R")} to see the new structure.`,
  });
}

/** `tableKey` of the table a metadata (`["table", c, schema, name]`), rows or count query is for. */
function queryTable(query: Query): string | null {
  const [kind, , a, b] = query.queryKey;
  if (kind === "table") return typeof a === "string" && typeof b === "string" ? `${a}.${b}` : null;
  return typeof a === "string" ? a : null;
}

/**
 * After DDL of unknown reach (run in the SQL editor): refetches every schema-derived query of the
 * connection — schemas, databases, table lists, completion, DDL text, the structure editor's
 * type choices, and every table's metadata, rows and counts. Queries nobody shows are only marked
 * stale. Tables with row edits or drafts keep their page and are returned for the caller to report.
 */
export function invalidateConnectionSchema(qc: QueryClient, connectionId: string): TableRef[] {
  for (const queryKey of [
    ["tables", connectionId],
    schemaKeys.schemas(connectionId),
    schemaKeys.databases(connectionId),
    schemaKeys.completion(connectionId),
    ["tableDdl", connectionId],
    ["objectPreview", connectionId],
    structureChoicesKey(connectionId),
  ])
    void qc.invalidateQueries({ queryKey });
  const held = tablesWithPendingEdits(connectionId);
  const skip = new Set(held.map(tableKey));
  const predicate = (q: Query) => {
    const key = queryTable(q);
    return key === null || !skip.has(key);
  };
  for (const queryKey of [
    ["table", connectionId],
    ["rows", connectionId],
    ["count", connectionId],
  ])
    void qc.invalidateQueries({ queryKey, predicate });
  return held;
}

/**
 * The connection now points at another database (same connection id): nothing cached for the
 * old one may show again, not even while the new one loads. Metadata, rows, counts, DDL and
 * completion are dropped; the schema and table lists and the structure editor's type choices are
 * reset, so the sidebar shows its loading state (and picks the new database's default schema)
 * instead of the old lists; the list of databases (the same server) refetches.
 */
export function resetDatabaseCaches(qc: QueryClient, connectionId: string): void {
  for (const queryKey of [
    ["table", connectionId],
    ["rows", connectionId],
    ["count", connectionId],
    ["tableDdl", connectionId],
    ["objectPreview", connectionId],
    schemaKeys.completion(connectionId),
  ])
    qc.removeQueries({ queryKey });
  void qc.resetQueries({ queryKey: schemaKeys.schemas(connectionId) });
  void qc.resetQueries({ queryKey: ["tables", connectionId] });
  void qc.resetQueries({ queryKey: structureChoicesKey(connectionId) });
  void qc.invalidateQueries({ queryKey: schemaKeys.databases(connectionId) });
}
