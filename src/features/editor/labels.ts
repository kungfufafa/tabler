import { formatCount, formatDuration } from "@/lib/format/time";
import type { StatementResult } from "@/lib/ipc";
import type { RunSummary } from "./runModel";

/** "0.4 s", "12.3 s", "1m 5s" — compact elapsed time for a running query. */
export function formatElapsed(ms: number): string {
  if (ms < 60_000) return `${(Math.max(0, ms) / 1000).toFixed(1)} s`;
  return formatDuration(ms);
}

/** "1 row", "1,204 rows". */
export const plural = (n: number, one: string, many = `${one}s`): string =>
  `${formatCount(n)} ${n === 1 ? one : many}`;

export function rowsLabel(
  n: number,
  t: (message: string) => string = (message) => message,
): string {
  return `${formatCount(n)} ${t(n === 1 ? "row" : "rows")}`;
}

/** What a finished statement did: "1,204 rows", "3 rows affected", "OK". */
export function statementOutcome(
  r: StatementResult,
  t: (message: string) => string = (message) => message,
): string {
  switch (r.kind) {
    case "rows":
    case "explain":
      return (
        rowsLabel(r.rowCount, t) +
        (r.resultSets > 1
          ? ` ${t("in {count} result sets").replace("{count}", formatCount(r.resultSets))}`
          : "")
      );
    case "affected":
      return `${formatCount(r.affected ?? 0)} ${t((r.affected ?? 0) === 1 ? "row affected" : "rows affected")}`;
    case "empty":
      return t("OK");
  }
}

/** First line of a statement, shortened for one-line lists. */
export function firstLine(sql: string, max = 140): string {
  const line = sql.trim().split(/\r?\n/, 1)[0] ?? "";
  const more = line.length < sql.trim().length;
  if (line.length > max) return `${line.slice(0, max - 1)}…`;
  return more ? `${line} …` : line;
}

/** "3 statements · 45 ms", "1 statement · 1 error · 4 ms", "Canceled · 1.20 s". */
export function runStatusText(s: RunSummary): string {
  const parts = [s.cancelled ? "Canceled" : plural(s.statements, "statement")];
  if (s.errors > 0) parts.push(plural(s.errors, "error"));
  if (s.totalMs !== null) parts.push(formatDuration(s.totalMs));
  return parts.join(" · ");
}

/**
 * The editor bar's run summary: "3 statements · 200 rows · 45 ms", "1 statement · 3 rows affected
 * · 4 ms", "2 statements · 1 error · 9 ms". `rows` is the row count of the result set the results
 * pane shows (null when it shows none: then the rows the run changed, if any).
 */
export function runSummaryText(
  s: RunSummary,
  rows: number | null,
  t: (message: string) => string = (message) => message,
): string {
  const count = (n: number, singular: string, plural: string) =>
    `${formatCount(n)} ${t(n === 1 ? singular : plural)}`;
  const parts = [s.cancelled ? t("Canceled") : count(s.statements, "statement", "statements")];
  if (rows !== null) parts.push(count(rows, "row", "rows"));
  else if (s.affected > 0) parts.push(count(s.affected, "row affected", "rows affected"));
  if (s.errors > 0) parts.push(count(s.errors, "error", "errors"));
  if (s.totalMs !== null) parts.push(formatDuration(s.totalMs));
  return parts.join(" · ");
}
