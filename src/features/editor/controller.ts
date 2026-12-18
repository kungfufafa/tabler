import { toggleLineComment } from "@codemirror/commands";
import { diagnosticCount, setDiagnostics } from "@codemirror/lint";
import { EditorSelection, type EditorState } from "@codemirror/state";
import type { SqlLanguage } from "sql-formatter";
import { toast } from "sonner";
import {
  ipc,
  isMock,
  toIpcError,
  type DatabaseTarget,
  type ExplainMode,
  type QueryEvent,
  type SqlFileLink,
  type StatementResult,
} from "@/lib/ipc";
import { openExport, type ExportSourceSpec } from "@/features/export";
import { blockWhileChangingEncoding } from "@/features/connections/sessionChange";
import { runResultsOf } from "@/features/export/allResults";
import { resultTable } from "@/features/export/resultTable";
import { definitionOf } from "@/features/commit/definitions";
import { blockWhileCommitting } from "@/features/commit/store";
import { commitWorkspace, workspacePendingCount } from "@/features/commit/workspace";
import { hasPendingResultEdits } from "@/features/results/commit";
import { pinnedLabel } from "@/features/results/footer";
import { confirmRerunDiscard } from "@/features/results/rerunConfirm";
import {
  discardRunEdits,
  hasUnapprovedRunEdits,
  pendingForRun,
  pinsOf,
  useResultsStore,
} from "@/features/results/store";
import { guardExecution } from "@/features/safety/guard";
import { allowFeature, capsOf, connectionDialect } from "@/lib/caps";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { capturePickerFocus } from "@/lib/pickerFocus";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { getPrefs } from "@/stores/prefs";
import { getQueryTab, isBusy, updateQueryTab, type QueryTabState } from "@/stores/queryTabs";
import { dropResults, flushResultVersions, resultData } from "@/stores/resultData";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { toCurrentDoc, trackSubmission, type SubmissionKind } from "./docAnchors";
import { toggleBlockCommentSmart } from "./cmExtensions";
import {
  applyToEditor,
  focusEditor,
  getEditorState,
  getEditorView,
  markSaved,
} from "./editorStates";
import {
  clampRange,
  diagnostic,
  errorRange,
  runDiagnostics,
  type DocRange,
  type Submission,
} from "./errorPos";
import {
  baseName,
  pickOpenPath,
  pickSavePath,
  readSqlFileGuarded,
  sqlFileWorkspace,
  writeSqlBuffer,
} from "./files";
import {
  describeSqlFileWriteError,
  queueQueryFileWrite,
  watchQueryTabOpening,
  writeLinkedSqlFile,
} from "./fileAutoSave";
import {
  activateOpenQueryFileTab,
  linkTabToFile,
  openFileInNewQueryTab,
  withOpenQueryFileTab,
} from "./openSql";
import {
  applyEvent,
  failRun,
  finalizeRun,
  firstError,
  newRun,
  normalizeError,
  replayScopeOf,
  type RunState,
} from "./runModel";
import {
  coreLanguage,
  languageOf,
  splitWith,
  statementsWith,
  type EditorLanguage,
} from "./language";
import { findParams, paramFields, substituteParams, type Replacement } from "./params";
import { askParams, type ParamsAction } from "./paramsPrompt";
import { resolveResultPanes } from "./panes";
import { minifySql, statementAt } from "./scanner";
import { changesSchema } from "./schemaChange";
import { activeEditorKey, hasSplitDraft, splitKey } from "./split";
import { runSchemaFor, runSchemaOf } from "./runSchema";
import { recordSubmission, unsubstituteRange } from "./submissions";

/**
 * The cap sent for "No limit": the backend clamps `maxRows` to this (`MAX_ROWS_LIMIT` in
 * `commands/query.rs`), and 0 would mean its default (10,000), not "unlimited".
 */
export const NO_LIMIT_MAX_ROWS = 1_000_000;

/** The row limits the editor bar offers (null = no limit, the default of a new tab). */
export const ROW_LIMITS: readonly (number | null)[] = [null, 100, 300, 500, 1_000, 10_000];

/**
 * How long a run or explain goes before its running time shows (editor bar, Plan header, the
 * empty Messages pane): fast ones never flash a label.
 */
export const BUSY_LABEL_DELAY_MS = 1000;

/** `maxRows` of a run for the tab's row limit. */
export function maxRowsFor(limit: number | null): number {
  return limit === null ? NO_LIMIT_MAX_ROWS : Math.max(1, Math.min(limit, NO_LIMIT_MAX_ROWS));
}

/**
 * The options of an editor run: the row cap, "Return on Error", and the schema selected in the
 * sidebar when the session can resolve names against it (`runSchemaOf`), so the run really queries
 * the schema the workspace shows.
 */
export function runOptionsFor(
  connectionId: string,
  rowLimit: number | null,
  stopOnError: boolean,
  schema = runSchemaFor(connectionId),
): { maxRows: number; stopOnError: boolean; schema?: string } {
  return {
    maxRows: maxRowsFor(rowLimit),
    stopOnError,
    ...(schema !== null ? { schema } : {}),
  };
}

export interface ControllerHooks {
  /** A run / explain finished (the backend wrote history rows). */
  onHistoryChanged?: () => void;
  /**
   * A run included a statement that can change the schema (CREATE, ALTER, DROP…): cached table
   * lists, metadata, rows and completion are stale.
   */
  onSchemaChanged?: () => void;
}

function queryTab(tabId: string) {
  const tab = useTabsStore.getState().tabs.find((t) => t.id === tabId);
  if (!tab || tab.kind !== "query") return null;
  const connection = useConnectionsStore.getState().byId[tab.connectionId];
  // A core dialect, or the language of the session's lane (`languageOf`).
  const dialect = languageOf(connection?.info);
  // No editor for such a connection (`QueryTab` says so), or its lane is still loading:
  // nothing to run, format or save.
  if (!dialect) return null;
  return { tab, connectionId: tab.connectionId, connection, dialect };
}

function showQueryTargetChanged(connectionId: string): void {
  toast.error("The query target changed", {
    id: `safe-mode-target:${connectionId}`,
    description: "Review the selected database and schema, then run again.",
  });
}

function checkQueryTarget(tabId: string, opening: OpenConnection, schema: string | null): boolean {
  const { connectionId, profileId, currentDatabase, driver, readOnly } = opening.info;
  const current = queryTab(tabId);
  if (current?.connectionId !== connectionId || !current.connection) return false;
  const live = current.connection;
  if (live.switchingDatabase) {
    toast.error("Wait for the database switch to finish", {
      id: `safe-mode-target:${connectionId}`,
    });
    return false;
  }
  if (blockWhileChangingEncoding(connectionId)) return false;
  if (
    live.info.profileId !== profileId ||
    live.info.currentDatabase !== currentDatabase ||
    live.info.driver !== driver ||
    live.info.readOnly !== readOnly ||
    runSchemaOf(live) !== schema
  ) {
    showQueryTargetChanged(connectionId);
    return false;
  }
  return true;
}

async function queryDatabaseTarget(
  tabId: string,
  opening: OpenConnection,
  schema: string | null,
  signal: AbortSignal,
): Promise<DatabaseTarget | null> {
  if (signal.aborted || !checkQueryTarget(tabId, opening, schema)) return null;
  const { connectionId, profileId, driver, currentDatabase } = opening.info;
  if (currentDatabase !== null || !capsOf(opening.info).namespaces.databases)
    return { database: currentDatabase };
  // A workspace awaiting its first database selection can still have a maintenance session.
  try {
    const connections = await ipc.connections.list();
    if (signal.aborted || !checkQueryTarget(tabId, opening, schema)) return null;
    const live = connections.find(
      (info) =>
        info.connectionId === connectionId &&
        info.profileId === profileId &&
        info.driver === driver,
    );
    if (!live) throw new Error("Reconnect or choose a database, then run again.");
    return { database: live.currentDatabase };
  } catch (e) {
    if (!signal.aborted && checkQueryTarget(tabId, opening, schema))
      toast.error("Could not identify the query database", { description: toIpcError(e).message });
    return null;
  }
}

export type RunTarget = "auto" | "current" | (Submission & { databaseTarget?: DatabaseTarget });

/**
 * What to submit: the selection when there is one; otherwise the whole document ("auto") or the
 * statement under the cursor ("current").
 */
export function resolveTarget(
  state: EditorState,
  target: RunTarget,
  dialect: EditorLanguage,
): Submission | null {
  if (typeof target === "object") return target;
  const sel = state.selection.main;
  if (!sel.empty) return { sql: state.sliceDoc(sel.from, sel.to), baseOffset: sel.from };
  const text = state.doc.toString();
  if (target === "auto") return { sql: text, baseOffset: 0 };
  const st = statementAt(splitWith(dialect, text), text, sel.head, true);
  return st ? { sql: text.slice(st.start, st.end), baseOffset: st.start } : null;
}

/** Clears the error squiggles of the tab's editors (both panes when it is split). */
function clearDiagnostics(tabId: string) {
  for (const key of [tabId, splitKey(tabId)])
    applyToEditor(key, (s) => (diagnosticCount(s) > 0 ? setDiagnostics(s, []) : null));
}

function busyNotice(): void {
  toast.message("A query is already running", {
    description: `Stop it first with ${formatCombo(shortcutFor("query.cancel") ?? "Mod+.")}.`,
  });
}

const preparingQueries = new Map<string, AbortController>();

interface QueryPreparation {
  key: string;
  state: EditorState;
  signal: AbortSignal;
  anchor: (kind: SubmissionKind, id: string) => void;
  finish: () => void;
}

/** A closed tab must start over even when Reopen Closed Tab restores the same ID. */
export function cancelQueryPreparation(tabId: string): void {
  const preparation = preparingQueries.get(tabId);
  preparingQueries.delete(tabId);
  preparation?.abort();
}

/** Run and Explain share one preparation until canceled or published as running. */
async function withQueryPreparation(
  tabId: string,
  start: (preparation: QueryPreparation) => Promise<void>,
): Promise<void> {
  if (preparingQueries.has(tabId)) return;
  const key = activeEditorKey(tabId);
  const state = getEditorState(key);
  if (!state) return;
  const tracked = trackSubmission(key);
  const preparation = new AbortController();
  const { signal } = preparation;
  signal.addEventListener("abort", tracked.release, { once: true });
  preparingQueries.set(tabId, preparation);
  const finish = () => {
    signal.removeEventListener("abort", tracked.release);
    tracked.release();
    if (preparingQueries.get(tabId) === preparation) preparingQueries.delete(tabId);
  };
  try {
    await start({ key, state, signal, anchor: tracked.submit, finish });
  } finally {
    finish();
  }
}

/** SQL about to run, after its query parameters were filled in. */
export interface PreparedSql extends Submission {
  /** The variables replaced (empty when there were none); offsets of the submitted text. */
  replacements: Replacement[];
}

/**
 * Fills in the query parameters of `sub` when they are enabled and it has any: asks for their
 * values (null when the user cancels) and substitutes them as SQL text, as TablePlus does.
 */
export async function prepareSql(
  tabId: string,
  sub: Submission,
  language: EditorLanguage,
  action: ParamsAction = "Run",
): Promise<PreparedSql | null> {
  const prefs = getPrefs();
  // Parameters are read with the core lexers: a lane's text has none.
  const dialect = coreLanguage(language);
  if (!prefs.editorQueryParams || dialect === null) return { ...sub, replacements: [] };
  const occurrences = findParams(sub.sql, dialect, {
    syntax: prefs.editorQueryParamsRegex,
    inQuotes: prefs.editorQueryParamsInQuotes,
  });
  if (occurrences.length === 0) return { ...sub, replacements: [] };
  const values = await askParams(tabId, paramFields(occurrences), action);
  if (!values) return null;
  const { sql, replacements } = substituteParams(sub.sql, occurrences, values);
  return { sql, baseOffset: sub.baseOffset, replacements };
}

/** Maps a document range of the substituted text back to the variables it came from. */
function unsubstitute(range: DocRange, prepared: PreparedSql): DocRange {
  return unsubstituteRange(range, prepared.baseOffset, prepared.replacements);
}

const tick = (ms: number) => new Promise((r) => setTimeout(r, ms));

const nextFrame: (fn: () => void) => void =
  typeof requestAnimationFrame === "function"
    ? (fn) => void requestAnimationFrame(() => fn())
    : (fn) => void setTimeout(fn, 16);

/**
 * A run in flight. Streamed events fold into `state` here and reach the store at most once per
 * animation frame: a script of thousands of statements sends two events per statement, and
 * committing each one would re-render the results pane every time.
 */
interface LiveRun {
  tabId: string;
  state: RunState;
  scheduled: boolean;
  detached: boolean;
}

const liveRuns = new Map<string, LiveRun>();

function keepResultPane(tabId: string, state: Readonly<QueryTabState>): boolean {
  if (state.pane === "plan") return state.plan !== null;
  if (
    state.paneSelectedByUser &&
    (state.pane === "messages" || state.run?.results.some((result) => result.id === state.pane))
  )
    return true;
  return pinsOf(useResultsStore.getState(), tabId).some((pin) => pin.id === state.pane);
}

function commitLive(live: LiveRun): void {
  live.scheduled = false;
  const state = getQueryTab(live.tabId);
  const stored = state.run;
  // The tab closed, or another run replaced this one.
  if (stored?.id !== live.state.id || stored === live.state) return;
  const patch: Partial<QueryTabState> = { run: live.state };
  // If Stop removed the chosen empty result, keep commands on the pane the renderer now shows.
  if (
    stored.results.length > live.state.results.length &&
    stored.results.some((result) => result.id === state.pane) &&
    !live.state.results.some((result) => result.id === state.pane)
  ) {
    const pins = pinsOf(useResultsStore.getState(), live.tabId);
    patch.pane = resolveResultPanes(state.pane, live.state, state.plan, pins).active;
  } else if (
    // Show the first result set unless the user chose a pane while waiting.
    stored.results.length === 0 &&
    live.state.results.length > 0 &&
    !keepResultPane(live.tabId, state)
  )
    patch.pane = live.state.results[0]!.id;
  updateQueryTab(live.tabId, patch);
}

function updateLive(live: LiveRun, next: RunState, immediately = false): void {
  if (next !== live.state) live.state = next;
  if (immediately) return commitLive(live);
  if (live.scheduled || getQueryTab(live.tabId).run === live.state) return;
  live.scheduled = true;
  nextFrame(() => {
    if (live.scheduled) commitLive(live);
  });
}

/** Retires the old session's execution, keeping the data already received by this tab. */
export function retireQueryExecution(tabId: string): void {
  const live = liveRuns.get(tabId);
  if (live) {
    live.detached = true;
    live.scheduled = false;
    liveRuns.delete(tabId);
  }

  const { run, plan } = getQueryTab(tabId);
  const error = normalizeError({
    code: "CANCELLED",
    message: "Execution stopped when the connection was reopened.",
  });
  if (live && run?.id === live.state.id) {
    updateLive(live, failRun(live.state, error, resultData), true);
  } else if (run?.status === "running") {
    updateQueryTab(tabId, { run: failRun(run, error, resultData) });
  }
  if (plan?.status === "running") {
    updateQueryTab(tabId, {
      plan: { ...plan, status: "cancelled", cancelling: false, error, finishedAt: Date.now() },
    });
  }
}

/** Runs SQL in the tab: selection / whole document ("auto"), current statement, or given text. */
export function runQuery(
  tabId: string,
  target: RunTarget = "auto",
  hooks: ControllerHooks = {},
): Promise<void> {
  return withQueryPreparation(tabId, (preparation) => startRun(tabId, target, hooks, preparation));
}

async function startRun(
  tabId: string,
  target: RunTarget,
  hooks: ControllerHooks,
  { key, state, signal, anchor, finish }: QueryPreparation,
): Promise<void> {
  const info = queryTab(tabId);
  if (!info?.connection) return;
  const opening = info.connection;
  if (isBusy(getQueryTab(tabId))) return busyNotice();
  const target0 = resolveTarget(state, target, info.dialect);
  if (!target0 || splitWith(info.dialect, target0.sql).length === 0) {
    toast.message(target === "current" ? "No statement under the cursor" : "Nothing to run");
    return;
  }
  const schema = runSchemaOf(opening);
  const databaseTarget = await queryDatabaseTarget(tabId, opening, schema, signal);
  if (!databaseTarget || signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
  if (
    typeof target === "object" &&
    target.databaseTarget &&
    target.databaseTarget.database !== databaseTarget.database
  ) {
    showQueryTargetChanged(info.connectionId);
    return;
  }
  // Every entry point needs approval before replacing results with staged edits.
  const replaced = getQueryTab(tabId).run?.id ?? null;
  const openingEdits = useResultsStore.getState();
  const lost = replaced ? pendingForRun(openingEdits, tabId, replaced) : 0;
  let discardAgreed = false;
  if (lost > 0) {
    if (blockWhileCommitting(info.connectionId)) return;
    const answer = await confirmRerunDiscard(tabId, lost);
    if (answer !== "commit" && answer !== "discard") return;
    if (signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
    if (answer === "commit") {
      // ⌘S's commit, through its Preview sheet (it commits every pending change of the
      // connection, so the user sees them all first); the run follows once it committed.
      void commitWorkspace(info.connectionId, {
        onCommitted: () => {
          if (getQueryTab(tabId).run?.id !== replaced || !checkQueryTarget(tabId, opening, schema))
            return;
          if (
            typeof target !== "object" &&
            (activeEditorKey(tabId) !== key || !getEditorState(key)?.doc.eq(state.doc))
          ) {
            toast.message("The query changed while committing", {
              description: "Review the editor and run again.",
            });
            return;
          }
          // A caret move cannot change the statement the user requested before the commit.
          const resume = typeof target === "object" ? target : { ...target0, databaseTarget };
          void runQuery(tabId, resume, hooks);
        },
      });
      return;
    }
    discardAgreed = true;
  }
  const sub = await prepareSql(tabId, target0, info.dialect);
  if (!sub || signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
  const statements = statementsWith(info.dialect, sub.sql);
  if (statements.length === 0) {
    toast.message("Nothing to run");
    return;
  }
  // The connection's safe mode may ask first; declining is not an error.
  if (!(await guardExecution(info.connectionId, { kind: "query", statements }, signal))) return;
  if (signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
  const before = getQueryTab(tabId);
  // Another run may have started while the dialogs were open.
  if (isBusy(before)) return busyNotice();
  if (before.run) {
    const currentEdits = useResultsStore.getState();
    const runId = before.run.id;
    if (pendingForRun(currentEdits, tabId, runId) > 0 && blockWhileCommitting(info.connectionId))
      return;
    const approvedEdits = discardAgreed && runId === replaced ? openingEdits : null;
    if (hasUnapprovedRunEdits(currentEdits, tabId, runId, approvedEdits)) {
      toast.message("Result edits changed while preparing the query", {
        description: "Run again to review the current edits.",
      });
      return;
    }
  }

  clearDiagnostics(tabId);
  // Agreed to above: dropped silently (the results lifecycle would toast about them).
  if (discardAgreed && replaced !== null) discardRunEdits(replaced);
  const previous = before.run;
  if (previous) dropResults((id) => id.startsWith(`${previous.id}:`));
  const queryId = crypto.randomUUID();
  anchor("run", queryId);
  recordSubmission(tabId, "run", queryId, {
    key,
    baseOffset: sub.baseOffset,
    replacements: sub.replacements,
  });
  const live: LiveRun = {
    tabId,
    state: {
      ...newRun(queryId, sub.sql, sub.baseOffset),
      scope: { connection: opening, schema, databaseTarget },
    },
    scheduled: false,
    detached: false,
  };
  liveRuns.set(tabId, live);
  // A collapsed result pane (⌃`) opens again for the new run.
  updateQueryTab(tabId, {
    run: live.state,
    pane: "messages",
    paneSelectedByUser: false,
    resultsCollapsed: false,
  });
  finish();

  const alive = () => !live.detached && getQueryTab(tabId).run?.id === queryId;
  const onEvent = (e: QueryEvent) => {
    if (!alive()) return;
    // `done` ends the run: show it at once. Everything else is batched per frame.
    updateLive(live, applyEvent(live.state, e, resultData), e.event === "done");
  };

  // The statements that ran (or started): their DDL makes cached schema data stale.
  let ran: readonly { sql: string }[];
  try {
    const results: StatementResult[] = await ipc.query.run(
      info.connectionId,
      queryId,
      sub.sql,
      // "Return on Error" off: the statements after a failing one still run.
      runOptionsFor(info.connectionId, before.rowLimit, getPrefs().editorStopOnError, schema),
      onEvent,
      databaseTarget,
    );
    ran = results;
    // Channel messages can trail the command response in Tauri: give them a moment.
    if (!isMock && live.state.status === "running") await tick(80);
    if (alive()) updateLive(live, finalizeRun(live.state, results, resultData), true);
  } catch (e) {
    ran = live.state.statements;
    if (alive())
      updateLive(
        live,
        failRun(live.state, normalizeError(toIpcError(e).payload), resultData),
        true,
      );
  } finally {
    if (liveRuns.get(tabId) === live) liveRuns.delete(tabId);
  }
  if (!live.detached && ran.some((r) => changesSchema(r.sql))) hooks.onSchemaChanged?.();

  flushResultVersions();
  if (alive()) {
    commitLive(live);
    const run = live.state;
    applyToEditor(key, (s) => {
      const diagnostics = runDiagnostics(run, s.doc.length, (r) =>
        toCurrentDoc(key, run.id, unsubstitute(r, sub), { unlessEdited: true }),
      );
      return diagnostics.length > 0 || diagnosticCount(s) > 0
        ? setDiagnostics(s, diagnostics)
        : null;
    });
    if ((firstError(run) || run.results.length === 0) && !keepResultPane(tabId, getQueryTab(tabId)))
      updateQueryTab(tabId, { pane: "messages" });
  }
  hooks.onHistoryChanged?.();
}

/** Changes cancellation state only for the same execution while it is still running. */
function setCancelling(tabId: string, id: string, cancelling: boolean): boolean {
  const s = getQueryTab(tabId);
  if (s.run?.id === id) {
    const live = liveRuns.get(tabId);
    const run = live?.state.id === id ? live.state : s.run;
    if (run.status !== "running" || run.cancelling === cancelling) return false;
    const next = { ...run, cancelling };
    if (live?.state === run) updateLive(live, next, true);
    else updateQueryTab(tabId, { run: next });
    return true;
  }
  const plan = s.plan;
  if (plan?.id !== id || plan.status !== "running" || plan.cancelling === cancelling) return false;
  updateQueryTab(tabId, { plan: { ...plan, cancelling } });
  return true;
}

/** Stops the running statement (or explain) of the tab. */
export async function cancelQuery(tabId: string): Promise<void> {
  const info = queryTab(tabId);
  if (!info) return;
  const s = getQueryTab(tabId);
  const id =
    s.run?.status === "running" ? s.run.id : s.plan?.status === "running" ? s.plan.id : null;
  if (!id || !setCancelling(tabId, id, true)) return;
  try {
    await ipc.query.cancel(info.connectionId, id, true);
  } catch (e) {
    if (setCancelling(tabId, id, false))
      toast.error("Could not cancel the query", { description: toIpcError(e).message });
  }
}

/** EXPLAIN (or EXPLAIN ANALYZE) of the selection / statement under the cursor. */
export function explainQuery(
  tabId: string,
  mode: ExplainMode = "plan",
  hooks: ControllerHooks = {},
): Promise<void> {
  return withQueryPreparation(tabId, (preparation) =>
    startExplain(tabId, mode, hooks, preparation),
  );
}

async function startExplain(
  tabId: string,
  mode: ExplainMode,
  hooks: ControllerHooks,
  { key, state, signal, anchor, finish }: QueryPreparation,
): Promise<void> {
  const info = queryTab(tabId);
  if (!info?.connection) return;
  const opening = info.connection;
  if (isBusy(getQueryTab(tabId))) return busyNotice();
  if (!allowFeature(info.connectionId, mode === "analyze" ? "explainAnalyze" : "explain")) return;
  const target = resolveTarget(state, "current", info.dialect);
  if (!target || target.sql.trim() === "") {
    toast.message("No statement under the cursor");
    return;
  }
  const schema = runSchemaOf(opening);
  const databaseTarget = await queryDatabaseTarget(tabId, opening, schema, signal);
  if (!databaseTarget || signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
  const sub = await prepareSql(
    tabId,
    target,
    info.dialect,
    mode === "analyze" ? "Explain Analyze" : "Explain",
  );
  if (!sub || signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
  if (statementsWith(info.dialect, sub.sql).length === 0) {
    toast.message("No statement to explain");
    return;
  }
  const wrapped = `${mode === "analyze" ? "EXPLAIN ANALYZE" : "EXPLAIN"} ${sub.sql}`;
  if (!(await guardExecution(info.connectionId, { kind: "query", statements: [wrapped] }, signal)))
    return;
  if (signal.aborted || !checkQueryTarget(tabId, opening, schema)) return;
  if (isBusy(getQueryTab(tabId))) return busyNotice();
  clearDiagnostics(tabId);
  const id = crypto.randomUUID();
  anchor("plan", id);
  recordSubmission(tabId, "plan", id, {
    key,
    baseOffset: sub.baseOffset,
    replacements: sub.replacements,
  });
  const startedAt = Date.now();
  updateQueryTab(tabId, {
    pane: "plan",
    resultsCollapsed: false,
    plan: {
      id,
      mode,
      sql: sub.sql,
      baseOffset: sub.baseOffset,
      status: "running",
      cancelling: false,
      result: null,
      error: null,
      startedAt,
      finishedAt: null,
    },
  });
  finish();
  const settle = (patch: Partial<NonNullable<QueryTabState["plan"]>>): boolean => {
    const plan = getQueryTab(tabId).plan;
    if (plan?.id !== id || plan.status !== "running") return false;
    updateQueryTab(tabId, {
      plan: { ...plan, ...patch, cancelling: false, finishedAt: Date.now() },
    });
    return true;
  };
  try {
    const result = await ipc.query.explain(
      info.connectionId,
      sub.sql,
      mode,
      id,
      schema ?? undefined,
      databaseTarget,
    );
    settle({ status: "done", result });
  } catch (e) {
    const error = normalizeError(toIpcError(e).payload);
    const cancelled = error.code === "CANCELLED";
    if (settle({ status: cancelled ? "cancelled" : "error", error }) && !cancelled) {
      const range = errorRange(error, sub);
      const at = range && toCurrentDoc(key, id, unsubstitute(range, sub), { unlessEdited: true });
      if (at)
        applyToEditor(key, (s) =>
          setDiagnostics(s, [diagnostic(clampRange(at, s.doc.length), error)]),
        );
    }
  }
  hooks.onHistoryChanged?.();
}

/**
 * Edit ▸ Toggle Line Comment (⌘/) / Toggle Block Comment (⌥⌘/) on the tab's focused editor pane:
 * the native menu's items (the keys themselves are the editor's own keymap).
 */
export function toggleComment(tabId: string, kind: "line" | "block"): boolean {
  const key = activeEditorKey(tabId);
  const view = getEditorView(key);
  if (!view) return false;
  const done = kind === "line" ? toggleLineComment(view) : toggleBlockCommentSmart(view);
  focusEditor(key);
  return done;
}

/** `toggleComment` on the active tab, when it is a query tab. */
export function toggleCommentInActiveTab(kind: "line" | "block"): boolean {
  const { tabs, activeId } = useTabsStore.getState();
  const tab = tabs.find((t) => t.id === activeId);
  return tab?.kind === "query" ? toggleComment(tab.id, kind) : false;
}

const FORMAT_LANGUAGE = { postgres: "postgresql", mysql: "mysql", sqlite: "sqlite" } as const;

/** Where the cursor lands when `from..to` is replaced by `length` characters. */
function cursorAfterReplace(head: number, from: number, to: number, length: number): number {
  if (head <= from) return head;
  if (head >= to) return head + length - (to - from);
  return from + Math.min(head - from, length);
}

/**
 * Beautify / Uglify: rewrites the selection, or else the statement under the cursor (terminator
 * excluded), like TablePlus. Nothing happens when the document changed while `rewrite` ran.
 */
async function rewriteQuery(
  tabId: string,
  rewrite: (sql: string, dialect: EditorLanguage) => string | Promise<string>,
): Promise<void> {
  const info = queryTab(tabId);
  const key = activeEditorKey(tabId);
  const state = getEditorState(key);
  if (!info || !state) return;
  if (!allowFeature(info.connectionId, "format")) return;
  const sub = resolveTarget(state, "current", info.dialect);
  if (!sub || sub.sql.trim() === "") return;
  const view = getEditorView(key);
  const focused = document.activeElement;
  const canRefocus = () =>
    useTabsStore.getState().activeId === tabId &&
    activeEditorKey(tabId) === key &&
    getEditorView(key) === view &&
    document.activeElement === focused;
  // Closed tabs can retain their editor for Reopen Closed Tab. A pending format must not
  // modify that retained draft, even if the user reopens it before formatting finishes.
  let closed = false;
  const stop = useTabsStore.subscribe((next, previous) => {
    if (next.tabs !== previous.tabs && !next.tabs.some((tab) => tab.id === tabId)) closed = true;
  });
  let out: string;
  try {
    out = await rewrite(sub.sql, info.dialect);
  } finally {
    stop();
  }
  if (closed || queryTab(tabId)?.connectionId !== info.connectionId || out === sub.sql) return;
  const from = sub.baseOffset;
  const to = from + sub.sql.length;
  const applied = applyToEditor(key, (s) => {
    if (s.doc !== state.doc) return null;
    const sel = s.selection.main;
    const changes = s.changes({ from, to, insert: out });
    return {
      changes,
      selection: !s.selection.eq(state.selection)
        ? s.selection.map(changes)
        : sel.empty
          ? EditorSelection.cursor(cursorAfterReplace(sel.head, from, to, out.length))
          : EditorSelection.range(from, from + out.length),
      scrollIntoView: canRefocus(),
      userEvent: "input.format",
    };
  });
  if (applied && canRefocus()) focusEditor(key);
}

/** "Beautify SQL": formats the selection (or the statement under the cursor) with sql-formatter. */
export async function formatQuery(tabId: string): Promise<void> {
  const prefs = getPrefs();
  try {
    await rewriteQuery(tabId, async (sql, dialect) => {
      const language = typeof dialect === "string" ? FORMAT_LANGUAGE[dialect] : dialect.formatter;
      // A lane's language without a formatter is left as it is.
      if (language === null) return sql;
      const { format } = await import("sql-formatter");
      return format(sql, {
        language: language as SqlLanguage,
        keywordCase: prefs.editorUppercaseKeywords ? "upper" : "lower",
        tabWidth: prefs.editorTabSize,
        useTabs: prefs.editorIndentWithTabs,
      });
    });
  } catch (e) {
    toast.error("Could not format SQL", {
      description: e instanceof Error ? e.message.split("\n")[0] : String(e),
    });
  }
}

/** "Uglify SQL": puts the selection (or the statement under the cursor) on one line. */
export function minifyQuery(tabId: string): Promise<void> {
  // The core scanner finds the strings and comments to keep; a lane's text is left as it is.
  return rewriteQuery(tabId, (sql, dialect) => {
    const core = coreLanguage(dialect);
    return core === null ? sql : minifySql(sql, core);
  });
}

/** Inserts `sql` at the cursor on its own line; with `run`, selects it and runs it. */
export async function insertSql(
  tabId: string,
  sql: string,
  opts: { run?: boolean } & ControllerHooks = {},
): Promise<void> {
  let text = sql.trim();
  if (!text) return;
  if (!/;\s*$/.test(text)) text += ";";
  let inserted: Submission | null = null;
  const key = activeEditorKey(tabId);
  applyToEditor(key, (s) => {
    const sel = s.selection.main;
    const line = s.doc.lineAt(sel.from);
    const prefix = s.sliceDoc(line.from, sel.from).trim() ? "\n" : "";
    const after = s.doc.lineAt(sel.to);
    const suffix = s.sliceDoc(sel.to, after.to).trim() ? "\n" : "";
    const start = sel.from + prefix.length;
    inserted = { sql: text, baseOffset: start };
    return {
      changes: { from: sel.from, to: sel.to, insert: prefix + text + suffix },
      selection: opts.run
        ? EditorSelection.range(start, start + text.length)
        : EditorSelection.cursor(start + text.length),
      scrollIntoView: true,
      userEvent: "input.paste",
    };
  });
  focusEditor(key);
  if (opts.run && inserted) await runQuery(tabId, inserted, opts);
}

/** A picked copy may overwrite its destination, but the editor's own file uses its known version. */
function writePickedSqlFile(
  path: string,
  text: string,
  current: Readonly<QueryTabState>,
  original: Readonly<QueryTabState>,
): Promise<string> {
  const source = current.headOf ?? original.headOf;
  if (path === current.filePath) {
    return writeLinkedSqlFile(path, text, current.fileRevision, source);
  }
  const linkedSources: SqlFileLink[] = [];
  if (current.filePath) {
    linkedSources.push({ path: current.filePath, revision: current.fileRevision ?? null });
  }
  if (original.filePath && original.filePath !== current.filePath) {
    linkedSources.push({ path: original.filePath, revision: original.fileRevision ?? null });
  }
  return writeSqlBuffer(path, text, null, source, linkedSources);
}

async function pickQuerySavePath(
  tabId: string,
  connectionId: string,
  suggested: string,
  opening: ReturnType<typeof watchQueryTabOpening>,
): Promise<string | null> {
  const key = activeEditorKey(tabId);
  const editor = getEditorView(key);
  const view = useUiStore.getState().view;
  const originIsActive = () =>
    opening.isOpen() &&
    useUiStore.getState().view === view &&
    useConnectionsStore.getState().activeId === connectionId &&
    useTabsStore.getState().activeId === tabId &&
    activeEditorKey(tabId) === key &&
    getEditorView(key) === editor;
  if (!editor || !originIsActive()) return pickSavePath(suggested);

  const restore = capturePickerFocus(editor.contentDOM);
  try {
    return await pickSavePath(suggested);
  } finally {
    if (
      originIsActive() &&
      editor.contentDOM.isConnected &&
      !editor.contentDOM.closest("[inert]")
    ) {
      restore();
      // A menu item can disappear while the picker is open.
      const doc = editor.contentDOM.ownerDocument;
      if (doc.activeElement === doc.body) editor.focus();
    }
  }
}

/** Saves the buffer to its file (asking for a path the first time, or always with `saveAs`). */
export async function saveQuery(tabId: string, opts: { saveAs?: boolean } = {}): Promise<boolean> {
  // Results package: with staged edits in an editable result, ⌘S commits them instead of saving
  // the file (TablePlus) — with every other pending change of the workspace; Save As still saves.
  if (!opts.saveAs && hasPendingResultEdits(tabId)) {
    const connectionId = queryTab(tabId)?.connectionId;
    if (connectionId) return commitWorkspace(connectionId);
  }
  const info = queryTab(tabId);
  if (!info || !getEditorState(tabId)) return false;
  // A routine opened from the sidebar, or a New ▸ View / Function / Procedure template: its text
  // is a pending change of the workspace (not a file), so ⌘S commits it - with every other
  // pending change, through the Preview SQL and the safe mode; Save As still saves a file.
  if (!opts.saveAs && definitionOf(tabId)) {
    if (workspacePendingCount(info.connectionId) === 0) {
      toast.message("Nothing to commit", {
        description: "Edit the definition first. Save SQL as… saves it to a file instead.",
      });
      return false;
    }
    return commitWorkspace(info.connectionId);
  }
  const original = getQueryTab(tabId);
  const originalPath = original.filePath;
  const opening = watchQueryTabOpening(tabId, info.connectionId);
  try {
    let pickedPath: string | null = null;
    if (!originalPath || opts.saveAs) {
      // A title that already names a .sql file ("users.sql" from "Open in SQL") keeps its extension.
      const title = info.tab.title.replace(/[^\w.-]+/g, "-");
      const suggested = originalPath
        ? baseName(originalPath)
        : /\.sql$/i.test(title)
          ? title
          : `${title}.sql`;
      pickedPath = await pickQuerySavePath(tabId, info.connectionId, suggested, opening);
      if (!pickedPath || !opening.isOpen()) return false;
    }
    const saving = queueQueryFileWrite(tabId, async () => {
      const state = getEditorState(tabId);
      const current = getQueryTab(tabId);
      const path = pickedPath ?? current.filePath;
      if (!path || !state || !opening.isOpen()) return false;

      // A `.sql.gz` path is written compressed.
      const text = state.doc.toString();
      const fileRevision = pickedPath
        ? await writePickedSqlFile(path, text, current, original)
        : await writeLinkedSqlFile(
            path,
            text,
            current.fileRevision,
            current.headOf ?? original.headOf,
          );
      if (!opening.isOpen()) return false;
      const latest = getQueryTab(tabId);
      if (latest.filePath === current.filePath && latest.fileRevision === current.fileRevision) {
        markSaved(tabId, state.doc);
        // Saved: the tab now follows its own file (the head of a big file is a copy no more).
        updateQueryTab(tabId, { filePath: path, fileRevision, headNotice: null });
        useTabsStore.getState().rename(tabId, baseName(path));
      }
      toast.success(`Saved ${baseName(path)}`);
      return true;
    });
    return saving ? await saving : false;
  } catch (e) {
    if (opening.isOpen())
      toast.error("Could not save the file", { description: describeSqlFileWriteError(e) });
    return false;
  } finally {
    opening.stop();
  }
}

/** The selected text (every selection range, one per line), or "" when nothing is selected. */
function selectedText(state: EditorState): string {
  return state.selection.ranges
    .filter((r) => !r.empty)
    .map((r) => state.sliceDoc(r.from, r.to))
    .join("\n");
}

/**
 * The SQL a tab would save as a query ("Add to Queries…"): the selection, else the statement
 * under the cursor, else the whole document.
 */
export function sqlToKeep(tabId: string): string {
  const info = queryTab(tabId);
  const state = getEditorState(activeEditorKey(tabId));
  if (!info || !state) return "";
  const selected = selectedText(state);
  if (selected.trim()) return selected.trim();
  const current = resolveTarget(state, "current", info.dialect);
  return (current?.sql ?? state.doc.toString()).trim();
}

// Keep an open native picker registered with its window when the dev renderer reloads a module.
// The keyboard and native menu can briefly retain handlers from different module instances.
const selectionSaveKey = Symbol.for("tabler.query.selectionSave");
type PendingSelectionSaves = Map<string, ReturnType<typeof watchQueryTabOpening>>;
const selectionSaveWindow = globalThis as typeof globalThis & {
  [selectionSaveKey]?: PendingSelectionSaves;
};
const pendingSelectionSaves = (selectionSaveWindow[selectionSaveKey] ??= new Map());

/**
 * "Save Selected SQL Statements As…" (⇧⌘S): writes the selection, or the statement under the
 * cursor, to a new file. The tab keeps its own file and stays as it is.
 */
export async function saveSelectionAs(tabId: string): Promise<boolean> {
  // The native menu may deliver repeated activations without a keyboard repeat flag.
  if (pendingSelectionSaves.get(tabId)?.isOpen()) return false;
  const info = queryTab(tabId);
  const state = getEditorState(activeEditorKey(tabId));
  if (!info || !state) return false;
  const selected = selectedText(state);
  const text = selected.trim()
    ? selected
    : (resolveTarget(state, "current", info.dialect)?.sql ?? "");
  if (!text.trim()) {
    toast.message("Nothing to save", {
      description: "Select statements, or put the cursor in one.",
    });
    return false;
  }
  const title = info.tab.title.replace(/\.sql$/i, "").replace(/[^\w.-]+/g, "-");
  const original = getQueryTab(tabId);
  const opening = watchQueryTabOpening(tabId, info.connectionId);
  pendingSelectionSaves.set(tabId, opening);
  try {
    const path = await pickQuerySavePath(
      tabId,
      info.connectionId,
      `${title}-selection.sql`,
      opening,
    );
    if (!path || !opening.isOpen()) return false;
    const saving = queueQueryFileWrite(tabId, async () => {
      if (!opening.isOpen()) return false;
      await writePickedSqlFile(
        path,
        text.endsWith("\n") ? text : `${text}\n`,
        getQueryTab(tabId),
        original,
      );
      if (!opening.isOpen()) return false;
      toast.success(`Saved ${baseName(path)}`);
      return true;
    });
    return saving ? await saving : false;
  } catch (e) {
    if (opening.isOpen())
      toast.error("Could not save the file", { description: describeSqlFileWriteError(e) });
    return false;
  } finally {
    opening.stop();
    if (pendingSelectionSaves.get(tabId) === opening) pendingSelectionSaves.delete(tabId);
  }
}

let queryFilePickerOpen = false;

/**
 * Opens a .sql file: into an unused, clean query tab, otherwise into a new query tab (or the
 * tab that already shows that file). A big file asks first (`readSqlFileGuarded`): its head
 * opens in a tab that is NOT linked to the file, so saving can never truncate the original.
 */
export async function openQueryFile(tabId: string): Promise<void> {
  if (queryFilePickerOpen) return;
  const info = queryTab(tabId);
  if (!info) return;
  const { connectionId } = info;
  const connection = sqlFileWorkspace(connectionId);
  if (!connection) return;
  const view = useUiStore.getState().view;
  const opening = watchQueryTabOpening(tabId, connectionId);
  const originIsActive = () =>
    useTabsStore.getState().activeId === tabId &&
    useConnectionsStore.getState().activeId === connectionId &&
    useUiStore.getState().view === view;
  const currentQuery = () =>
    opening.isOpen() && sameConnectionTarget(connection, sqlFileWorkspace(connectionId))
      ? queryTab(tabId)
      : null;
  const restoreFocus = capturePickerFocus(
    getEditorView(activeEditorKey(tabId))?.contentDOM ?? null,
  );
  try {
    queryFilePickerOpen = true;
    const path = await pickOpenPath()
      .catch((error: unknown) => {
        if (currentQuery())
          toast.error("Could not open the file dialog", { description: toIpcError(error).message });
        return null;
      })
      .finally(() => {
        queryFilePickerOpen = false;
        if (originIsActive() && currentQuery()) restoreFocus();
      });
    if (!path || !currentQuery()) return;
    const options = { openingConnectionId: connectionId, isCurrent: () => currentQuery() !== null };
    const already = await withOpenQueryFileTab(path, options, (linked) => {
      if (!linked) return false;
      if (originIsActive()) activateOpenQueryFileTab(linked, path);
      return true;
    });
    if (already || !currentQuery()) return;
    // `.sql.gz` files open decompressed; a file that is not UTF-8 opens too.
    const file = await readSqlFileGuarded(path, {
      connectionId,
      isCurrent: () => currentQuery() !== null,
    }).catch((error: unknown) => {
      if (currentQuery())
        toast.error("Could not open the file", { description: toIpcError(error).message });
      return null;
    });
    // Cancelled, or sent to the SQL import wizard instead.
    if (!file) return;
    const finish = (linked: string | null) => {
      const current = currentQuery();
      // A later Open may have finished first. Leave its tab and the current focus alone.
      if (linked || !current) return;
      const text = file.text;
      const state = getEditorState(tabId);
      const { filePath, headOf, headNotice } = getQueryTab(tabId);
      const reuse =
        state !== null &&
        state.doc.length === 0 &&
        !current.tab.dirty &&
        !hasSplitDraft(tabId) &&
        !filePath &&
        !headOf &&
        !headNotice;
      if (!reuse) {
        openFileInNewQueryTab(connectionId, path, file, coreLanguage(current.dialect), {
          activate: originIsActive(),
        });
        return;
      }
      applyToEditor(tabId, (s) => ({
        changes: { from: 0, to: s.doc.length, insert: text },
        selection: EditorSelection.cursor(0),
        scrollIntoView: true,
      }));
      markSaved(tabId, getEditorState(tabId)?.doc ?? text);
      linkTabToFile(tabId, path, file);
    };
    if (file.readOnlyHead) finish(null);
    else await withOpenQueryFileTab(path, options, finish);
  } finally {
    opening.stop();
  }
}

function visibleResultForExport(tabId: string) {
  const { run, pane, plan } = getQueryTab(tabId);
  const { active, pin } = resolveResultPanes(
    pane,
    run,
    plan,
    pinsOf(useResultsStore.getState(), tabId),
  );
  const index = run ? run.results.findIndex((result) => result.id === active) : -1;
  return { run, pin, index, info: pin?.info ?? run?.results[index] };
}

/**
 * The finished result set the tab shows, as an export source of the rows it holds (copied, so
 * a later run cannot change what is exported); null when the pane shows no finished result.
 * A result whose statement was cancelled or failed after some rows arrived is marked `stopped`:
 * those rows are not the whole result.
 */
export function shownResultSource(
  tabId: string,
): Extract<ExportSourceSpec, { kind: "rows" }> | null {
  const { run, pin, index, info } = visibleResultForExport(tabId);
  if (!info?.done) return null;
  const buffer = resultData.get(info.id);
  if (!buffer) return null;
  const columns = buffer.columns.length > 0 ? buffer.columns : info.columns;
  const statement = pin ? null : run?.statements.find((s) => s.index === info.statementIndex);
  const sql = pin?.sql ?? statement?.sql ?? null;
  // Without its statement (the command itself failed), the run's outcome says how it ended.
  const status = statement?.status ?? (run?.status === "done" ? "ok" : run?.status);
  const label = pin
    ? pinnedLabel(pin.label, (message) => uiText(message, resolveUiLocale(getPrefs().uiLanguage)))
    : `Result ${index + 1}`;
  const tab = useTabsStore.getState().tabs.find((item) => item.id === tabId);
  const connection = tab && useConnectionsStore.getState().byId[tab.connectionId];
  const dialect = connection ? connectionDialect(connection.info) : null;
  const runResults = !pin && run && run.results.length > 1 ? runResultsOf(tabId, dialect) : [];
  const rerunScope = pin ? pin.scope : replayScopeOf(run, info.statementIndex);
  return {
    kind: "rows",
    columns: columns.map((c) => ({ ...c })),
    rows: buffer.rows.map((row) => [...row]),
    label,
    ...(runResults.length > 1 && { runResults }),
    table: resultTable(columns, sql, dialect),
    // Running the statement again exports its first result set only.
    sql: info.set === 0 ? sql : null,
    ...(rerunScope !== undefined && { rerunScope }),
    truncated: info.truncated,
    stopped: pin
      ? pin.stopped
      : status === "ok"
        ? null
        : status === "cancelled"
          ? "cancelled"
          : "error",
  };
}

/**
 * "Export results…" (⌘⇧E in a query tab): exports the result set the results pane shows, as it
 * is. Without one, opens the export dialog on the selection, or else the statement under the
 * cursor. An export streams exactly one statement that returns rows, so a selection spanning
 * several statements is refused here rather than by the backend.
 */
export function exportQuery(tabId: string): void {
  const info = queryTab(tabId);
  if (!info) return;
  const shown = shownResultSource(tabId);
  if (shown) {
    openExport({ connectionId: info.connectionId, source: shown });
    return;
  }
  const { info: visible, pin } = visibleResultForExport(tabId);
  if (visible) {
    const description = !visible.done
      ? "Wait for the result to finish before exporting."
      : pin
        ? "The pinned result is unavailable."
        : "The result is unavailable.";
    toast.message("Nothing to export", { description });
    return;
  }
  const state = getEditorState(activeEditorKey(tabId));
  if (!state) return;
  const sub = resolveTarget(state, "current", info.dialect);
  const statements = sub ? splitWith(info.dialect, sub.sql) : [];
  const only = statements.length === 1 ? statements[0]! : null;
  if (!sub || !only) {
    toast.message(
      statements.length > 1 ? "Select a single statement to export" : "Nothing to export",
      {
        description:
          statements.length > 1
            ? "An export runs one query that returns rows."
            : "Put the cursor in a query, or select one.",
      },
    );
    return;
  }
  openExport({
    connectionId: info.connectionId,
    source: { kind: "sql", sql: sub.sql.slice(only.start, only.end) },
  });
}

/** Collapses / expands the result pane below the editor (⌃`); `show` forces one way. */
export function toggleResults(tabId: string, show?: boolean): void {
  updateQueryTab(tabId, (s) => ({
    resultsCollapsed: show === undefined ? !s.resultsCollapsed : !show,
  }));
}

/**
 * The Plan tab's ×: drops the last explain (it stays through later runs otherwise, showing the
 * plan of SQL that may have changed since). A running explain is canceled with Stop instead.
 */
export function closePlan(tabId: string): void {
  updateQueryTab(tabId, (s) =>
    !s.plan || s.plan.status === "running"
      ? {}
      : { plan: null, pane: s.pane === "plan" ? (s.run?.results[0]?.id ?? "messages") : s.pane },
  );
}

/** Opens / closes the history sheet. */
export function toggleHistory(tabId: string, open?: boolean): void {
  updateQueryTab(tabId, (s) => ({ historyOpen: open ?? !s.historyOpen }));
}
