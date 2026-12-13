import { toast } from "sonner";
import { refreshOpenTableTabs } from "@/features/commit/refreshTables";
import { replayScopeOf, type RunState } from "@/features/editor/runModel";
import { runSchemaOf } from "@/features/editor/runSchema";
import { charToUtf16 } from "@/features/editor/offsets";
import { skippedSpans, type SqlDialect } from "@/features/editor/scanner";
import { discardAll, dropApplied, setRowError } from "@/features/staging/model";
import type { StagingState } from "@/features/staging/types";
import { dialectFor } from "@/lib/caps";
import type { ApplyRequest, DatabaseTarget, RowResult } from "@/lib/ipc";
import { sameConnectionTarget, useConnectionsStore } from "@/stores/connections";
import { getQueryTab } from "@/stores/queryTabs";
import { resultData } from "@/stores/resultData";
import { useTabsStore } from "@/stores/tabs";
import { applyCommitted, bufferIndex, bufferKey, toResultChanges } from "./changes";
import { TARGET_CHANGED, sameTarget, type ResultEditTarget } from "./editability";
import {
  dirtyResultOf,
  settleResultStaging,
  stagedTargetOf,
  stagingOf,
  useResultsStore,
} from "./store";

/**
 * The staged edits of a SQL editor result are part of the workspace commit (⌘S commits every
 * pending change of the connection, `features/commit/workspace.ts`): this module plans a tab's
 * part (`planResultCommit`) and settles it afterwards. Committed rows are updated in place;
 * re-running the statement is offered.
 */

/** A statement to run again in the editor (`runQuery`'s submission). */
export interface Rerun {
  sql: string;
  baseOffset: number;
}

type RerunHandler = (tabId: string, sub: Rerun & { databaseTarget: DatabaseTarget }) => void;
let rerunHandler: RerunHandler | null = null;

/** Set by the results pane (which may import the editor controller; this module must not). */
export function setResultRerun(handler: RerunHandler | null): void {
  rerunHandler = handler;
}

function connectionOf(tabId: string): string | null {
  const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
  return tab?.kind === "query" ? tab.connectionId : null;
}

/** Whether ⌘S in this query tab commits result edits (rather than saving the file). */
export function hasPendingResultEdits(tabId: string): boolean {
  return dirtyResultOf(useResultsStore.getState(), tabId) !== null;
}

export interface PlannedResult {
  tabId: string;
  resultId: string;
  connectionId: string;
  target: ResultEditTarget;
  staging: StagingState;
  req: ApplyRequest;
}

/** A tab's part of the workspace commit, or why it cannot be committed. */
export type ResultPlan =
  | { ok: true; planned: PlannedResult }
  | { ok: false; problem: string; detail?: string; recovery?: string };

/**
 * What committing the tab's dirty result would send; null when it has nothing. The edits go to
 * the target they were staged against, and only while the result still has that target: if the
 * table's structure changed (its key, a failed reload…), the staged row keys may name other rows,
 * so nothing is sent.
 */
export function planResultCommit(tabId: string): ResultPlan | null {
  const st = useResultsStore.getState();
  const resultId = dirtyResultOf(st, tabId);
  const connectionId = connectionOf(tabId);
  if (!resultId || !connectionId) return null;
  const editability = st.editability[resultId];
  const openResult = "Open the result with staged edits to check its source table.";
  if (editability?.connectionId !== connectionId)
    return {
      ok: false,
      problem: "The result's source table has not been verified on this session",
      recovery: openResult,
    };
  if (editability.kind === "pending")
    return { ok: false, problem: "The result's source table is still loading" };
  if (editability.kind === "readOnly")
    return {
      ok: false,
      problem: "These changes cannot be committed",
      detail: editability.reason,
      recovery: openResult,
    };
  const target = stagedTargetOf(st, resultId);
  if (!target || !sameTarget(target, editability.target))
    return { ok: false, problem: TARGET_CHANGED };
  const staging = stagingOf(st, resultId);
  const changes = toResultChanges(staging, target);
  if (changes.length === 0) return null;
  return {
    ok: true,
    planned: {
      tabId,
      resultId,
      connectionId,
      target,
      staging,
      req: { table: target.table, changes, returning: true },
    },
  };
}

/** The statement a result came from, when running it again cannot change anything. */
export function rerunOf(run: RunState | null, resultId: string, dialect: SqlDialect): Rerun | null {
  const info = run?.results.find((r) => r.id === resultId);
  const st = info && run?.statements.find((s) => s.index === info.statementIndex);
  if (!run || !st) return null;
  const start = charToUtf16(run.sql, st.span.start);
  const end = charToUtf16(run.sql, st.span.end);
  const sql = run.sql.slice(start, end);
  return isReadOnlyQuery(sql, dialect) ? { sql, baseOffset: run.baseOffset + start } : null;
}

/** A plain read (SELECT / TABLE / VALUES / SHOW, or a WITH that writes nothing). */
export function isReadOnlyQuery(sql: string, dialect: SqlDialect): boolean {
  let code = sql;
  for (const span of skippedSpans(sql, dialect).reverse())
    code = code.slice(0, span.start) + " ".repeat(span.end - span.start) + code.slice(span.end);
  const lower = code.toLowerCase();
  const first = /[a-z]+/.exec(lower)?.[0];
  if (!first || !["select", "with", "table", "values", "show"].includes(first)) return false;
  return !/\b(insert|update|delete|merge|call|into|for\s+update|for\s+share)\b/.test(lower);
}

/** After a failed commit: the failed rows carry their error. */
export function failResultCommit(p: PlannedResult, rows: readonly RowResult[]): void {
  settleResultStaging(p.tabId, p.resultId, (s) =>
    rows.reduce((acc, r) => (r.error ? setRowError(acc, r.rowId, r.error.message) : acc), s),
  );
}

/**
 * The staging after the buffer rows `removed` left the buffer: the staged rows below them name
 * their rows by their new positions.
 */
function shiftedStaging(s: StagingState, removed: readonly number[]): StagingState {
  if (removed.length === 0) return s;
  const moved = (key: string) => {
    const idx = bufferIndex(key);
    return idx === null ? key : bufferKey(idx - removed.filter((r) => r < idx).length);
  };
  return {
    ...s,
    changes: new Map([...s.changes].map(([key, change]) => [moved(key), change])),
    insertOrder: s.insertOrder.map(moved),
  };
}

/**
 * After a commit that stopped partway (critique D2): the changes the server applied are settled
 * as committed (their rows updated in place, with whatever the server returned of them), the
 * others stay staged with their errors.
 */
export function settlePartialResultCommit(
  p: PlannedResult,
  rows: readonly RowResult[],
  applied: ReadonlySet<string>,
): void {
  const { staging } = p;
  const done: StagingState = {
    ...staging,
    changes: new Map([...staging.changes].filter(([key]) => applied.has(key))),
    insertOrder: staging.insertOrder.filter((key) => applied.has(key)),
  };
  const current = resultData.get(p.resultId)?.rows ?? [];
  resultData.replaceRows(p.resultId, applyCommitted(current, done, p.target, rows));
  const removed = [...done.changes]
    .filter(([, change]) => change.status === "deleted")
    .flatMap(([key]) => bufferIndex(key) ?? []);
  const errors = new Map(rows.flatMap((r) => (r.error ? [[r.rowId, r.error.message]] : [])));
  settleResultStaging(p.tabId, p.resultId, (s) =>
    shiftedStaging(dropApplied(s, applied, errors), removed),
  );
  refreshOpenTableTabs(p.connectionId, p.target.table);
}

/**
 * After a commit went through: the rows as they are now (edited in place, deleted ones gone, new
 * ones appended), the staged edits gone; re-running a plain read is offered.
 */
export function finishResultCommit(p: PlannedResult, rows: RowResult[]): void {
  const current = resultData.get(p.resultId)?.rows ?? [];
  resultData.replaceRows(p.resultId, applyCommitted(current, p.staging, p.target, rows));
  settleResultStaging(p.tabId, p.resultId, () => discardAll());
  // The table was written: its open table tabs (a split view, another tab) reload too.
  refreshOpenTableTabs(p.connectionId, p.target.table);
  // The session's core dialect, as result editing reads it (none for a Redshift session).
  const dialect = dialectFor(p.connectionId, "postgres");
  const run = getQueryTab(p.tabId).run;
  const scope = run?.scope;
  const rerun =
    p.resultId.startsWith("pin:") || !dialect ? null : rerunOf(run, p.resultId, dialect);
  if (rerun && rerunHandler && run && scope) {
    const result = run.results.find((item) => item.id === p.resultId);
    const replay = result && replayScopeOf(run, result.statementIndex);
    // Editor replay prepends the sidebar schema. A script can set an exact namespace order.
    if (replay === null || replay?.searchPath !== undefined) {
      toast.message("The result's rows were updated in place", {
        description: "Review and run the original script in the editor to use its search path.",
      });
      return;
    }
    toast.message("The result's rows were updated in place", {
      action: {
        label: "Re-run",
        onClick: () => {
          const current = useConnectionsStore.getState().byId[p.connectionId];
          if (
            connectionOf(p.tabId) !== p.connectionId ||
            getQueryTab(p.tabId).run?.id !== run.id ||
            !sameConnectionTarget(scope.connection, current) ||
            current.switchingDatabase ||
            runSchemaOf(current) !== scope.schema
          ) {
            toast.message("This result can no longer be re-run", {
              description:
                "Run the query again from the editor after checking its database and schema.",
            });
            return;
          }
          rerunHandler?.(p.tabId, { ...rerun, databaseTarget: scope.databaseTarget });
        },
      },
    });
  }
}
