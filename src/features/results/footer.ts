import { formatCount, formatDuration } from "@/lib/format/time";

/**
 * The footer's row count when the row limit cut the result, as TablePlus words it:
 * "1,000 rows (auto limited 1,000 rows)". The plain count stays in it.
 */
export function autoLimitLabel(rows: number, t?: (message: string) => string): string {
  const n = `${formatCount(rows)} ${t ? t(rows === 1 ? "row" : "rows") : rows === 1 ? "row" : "rows"}`;
  if (!t) return `${n} (auto limited ${n})`;
  const template = t("Rows auto limited");
  return template.includes("{rows}")
    ? template.replaceAll("{rows}", n)
    : `${n} (auto limited ${n})`;
}

/** Execution time of the statement ("6 ms", "1.20 s"); empty while it runs. */
export function durationLabel(ms: number | null): string {
  return ms === null ? "" : formatDuration(ms);
}

/** A result tab: "Result 2 · 1,204 rows · 23 ms". */
export function resultTabText(
  label: string,
  rows: number,
  durationMs: number | null,
  t: (message: string) => string = (message) => message,
): string {
  const parts = [label, `${formatCount(rows)} ${t(rows === 1 ? "row" : "rows")}`];
  if (durationMs !== null) parts.push(formatDuration(durationMs));
  return parts.join(" · ");
}

/** What a pinned result is called outside its tab (sidebar, export): "Result 2 (pinned)". */
export function pinnedLabel(
  label: string,
  t: (message: string) => string = (message) => message,
): string {
  return `${label} (${t("pinned")})`;
}

/** Header of a result set stacked in "Append All Results in One Tab": "Result 2 · 1,204 rows · 6 ms". */
export function appendedHeader(
  n: number,
  rows: number,
  durationMs: number | null,
  t: (message: string) => string = (message) => message,
): string {
  const parts = [`${t("Result")} ${n}`, `${formatCount(rows)} ${t(rows === 1 ? "row" : "rows")}`];
  if (durationMs !== null) parts.push(formatDuration(durationMs));
  return parts.join(" · ");
}
