import type { SqlDialect } from "@/features/editor/scanner";
import { tablesInStatement } from "@/features/editor/statementTables";
import { sameTable } from "@/features/results/editability";
import type { ResultColumn } from "@/lib/ipc";

const SOURCE_CLAUSES = new Set(["from", "join"]);

/**
 * The table a SQL editor result can be written back to with INSERTs (the export's default
 * target), or null when that is not known for sure:
 * - every column must come from the same table (a join, or a computed column, has no single
 *   target);
 * - if the server reports origins, every projected name must still name its original column,
 *   and the origins must identify the same schema and table;
 * - that name must appear in `sql` as a table after FROM / JOIN. MySQL reports a column's
 *   table as written in the query, so `FROM users u` reports `u` and a derived table
 *   `(…) AS t` reports `t`: aliases are not tables to insert into.
 */
export function resultTable(
  columns: readonly ResultColumn[],
  sql: string | null,
  dialect: SqlDialect | null = null,
): string | null {
  const table = columns[0]?.table ?? null;
  if (!table || !sql || columns.some((c) => c.table !== table)) return null;
  const source = columns.find((column) => column.origin)?.origin?.table;
  if (
    source &&
    (source.name !== table ||
      columns.some(
        ({ name, origin }) => !origin || origin.column !== name || !sameTable(source, origin.table),
      ))
  )
    return null;

  const wanted = table.toLowerCase();
  return tablesInStatement(sql, {
    starters: SOURCE_CLAUSES,
    mysqlSyntax: dialect === null || dialect === "mysql",
  }).some(({ parts }) => parts.at(-1)?.toLowerCase() === wanted)
    ? table
    : null;
}
