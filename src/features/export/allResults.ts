import type { SqlDialect } from "@/features/editor/scanner";
import { pinsOf, useResultsStore } from "@/features/results/store";
import { getQueryTab } from "@/stores/queryTabs";
import { resultData } from "@/stores/resultData";
import { resultTable } from "./resultTable";
import type { ResultsExportItem } from "./options";

/** A finished result set of a run, as the "All results" export takes it. */
export interface RunResult extends ResultsExportItem {
  /** The row cap cut the result: more rows exist than the ones held. */
  truncated: boolean;
  /** The statement was cancelled or failed after some rows arrived (null when it completed). */
  stopped: "cancelled" | "error" | null;
}

/**
 * The finished result sets of the run a query tab shows, in tab order, as export items. Modelled
 * on the controller's `shownResultSource`: the same buffers, labels ("Result 2") and tables, and
 * the same `stopped` reading of the statement's status. Finished results receive no more chunks,
 * and edits replace their rows, so keeping each rows array preserves the export snapshot.
 */
export function runResultsOf(tabId: string, dialect: SqlDialect | null = null): RunResult[] {
  const { run } = getQueryTab(tabId);
  if (!run) return [];
  const pinnedBuffers = new Map(
    pinsOf(useResultsStore.getState(), tabId).map((pin) => [pin.sourceId, pin.id]),
  );
  const out: RunResult[] = [];
  run.results.forEach((info, index) => {
    if (!info.done) return;
    // A pin replaces its original in the results pane and holds its own committed edits.
    const buffer = resultData.get(pinnedBuffers.get(info.id) ?? info.id);
    if (!buffer) return;
    const columns = buffer.columns.length > 0 ? buffer.columns : info.columns;
    const statement = run.statements.find((s) => s.index === info.statementIndex);
    // Without its statement (the command itself failed), the run's outcome says how it ended.
    const status = statement?.status ?? (run.status === "done" ? "ok" : run.status);
    out.push({
      label: `Result ${index + 1}`,
      columns: columns.map((c) => ({ ...c })),
      rows: buffer.rows,
      table: resultTable(columns, statement?.sql ?? null, dialect),
      truncated: info.truncated,
      stopped: status === "ok" ? null : status === "cancelled" ? "cancelled" : "error",
    });
  });
  return out;
}
