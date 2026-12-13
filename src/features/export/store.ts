import { toast, type ExternalToast } from "sonner";
import { create } from "zustand";
import { allowFeature, connectionCaps } from "@/lib/caps";
import {
  ipc,
  isMock,
  toIpcError,
  type ExportRequest,
  type ExportResult,
  type ExportResultsRequest,
  type ExportResultsResult,
  type ExportTablesRequest,
  type ExportTablesResult,
  type ResultColumn,
  type TableRef,
  type Value,
} from "@/lib/ipc";
import { announceFileDone } from "@/features/notify/done";
import { exportInBackground, notifyInBackground } from "@/features/notify/notify";
import type { RunScope } from "@/features/editor/runModel";
import { useLockStore } from "@/features/lock/store";
import { guardExecution } from "@/features/safety/guard";
import { isWindows } from "@/lib/platform";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import type { RunResult } from "./allResults";
import { exportDestinationPending } from "./destination";
import type { TablesExportDraft } from "./TablesExportForm";
import {
  basename,
  exportsQueries,
  formatBytes,
  formatCount,
  formatDuration,
  type ExportOptions,
  type ResultsScope,
  type RowScope,
} from "./options";

/**
 * What to export: a table (with the tab's filter / sort / page when `tabId` is given), SQL, or
 * rows the renderer already holds (a result shown in the SQL editor).
 */
export type ExportSourceSpec =
  | {
      kind: "table";
      table: TableRef;
      /** Table tab whose filter, sort, visible columns and page apply; null = the whole table. */
      tabId?: string | null;
    }
  | { kind: "sql"; sql: string }
  | {
      kind: "rows";
      columns: ResultColumn[];
      rows: Value[][];
      /** Shown as the dialog's title, e.g. "Result 2". */
      label: string;
      /** The finished results of the source run, captured together when export opens. */
      runResults?: readonly RunResult[];
      /** Default INSERT target (the result's source table, when the server reported one). */
      table: string | null;
      /**
       * The statement that produced the rows, to export all of them by running it again (when
       * the rows held are not the whole result, or a binary value was cut to its preview).
       */
      sql: string | null;
      /** The originating session and namespace an editor result can be replayed in. */
      rerunScope?: RunScope | null;
      /** The row cap cut the result: more rows exist than the ones held. */
      truncated: boolean;
      /**
       * The statement did not finish: it was cancelled, or failed after some rows arrived. The
       * rows held are only those that arrived before it stopped. Null when it completed.
       */
      stopped: "cancelled" | "error" | null;
    }
  | {
      /**
       * Several tables in full, chosen in the dialog from every database of the connection (the
       * current one open, with the tables of `schema` checked).
       */
      kind: "tables";
      schema: string | null;
      /** Checked when the dialog opens; with `all`, every table of the schema is. */
      tables: TableRef[];
      all?: boolean;
    };

export interface OpenExportArgs {
  connectionId: string;
  source: ExportSourceSpec;
  /** A cell-menu export of the current page is fixed to that page and titled "Export result". */
  intent?: "currentPage";
  /** The control that takes focus: "fields" for Export this Table with Column Selection…. */
  focus?: "fields";
}

export interface ExportRun {
  exportId: string;
  /** The first request ID of a tables export, shared by each database in that job. */
  jobId?: string;
  connectionId: string;
  path: string;
  startedAt: number;
  /** Rows the export is expected to write (for the progress bar); null = unknown. */
  expectedRows: number | null;
  rows: number;
  bytes: number;
  cancelling: boolean;
  /** Multi-table exports: the table being written (`database` when several are exported). */
  table?: { index: number; count: number; name: string; rows: number; database?: string };
}

/** The dialog's choices, kept for the session so the form reopens as it was (e.g. mid-export). */
export interface ExportDraft {
  options: ExportOptions;
  scope: RowScope;
  visibleOnly: boolean;
  /** "Fields": names typed, comma-separated (empty = all, or the grid's visible fields). */
  fieldsText?: string;
  /** The editable file name without its extension. */
  fileNameText?: string;
  fileNameTouched?: boolean;
  /** The TablePlus-style pattern applied by Customize. */
  namePattern?: string;
  tableName: string;
  batchText: string;
  /** A cut-off editor result: export all its rows by running its statement again. */
  allRows: boolean;
  /** A result of a run holding several: this one, or every result. */
  resultsScope?: ResultsScope;
  /**
   * The user picked the file encoding in the form: it then no longer follows the connection's
   * View Using Encoding. Absent in a draft written from outside the form (a pre-set dialog such
   * as Export Current Page…), which still follows it.
   */
  encodingTouched?: boolean;
  /** The remembered encoding while the form shows the connection's one instead (`options.encoding`). */
  rememberedEncoding?: ExportOptions["encoding"];
}

interface ExportState {
  open: boolean;
  /** Kept while the dialog closes so its content does not change during the exit animation. */
  target: OpenExportArgs | null;
  /** Bumped on every open so the form starts from the remembered options again. */
  session: number;
  /** The form's state in this session; null until the form first renders. */
  draft: ExportDraft | null;
  tablesDraft: TablesExportDraft | null;
  tablesRecovery: TablesExportRecovery | null;
  /** The exact picker path to suggest for an unchanged single-file export after a failure. */
  failedSave: { choice: string; path: string } | null;
  run: ExportRun | null;
  /** Failure of the last run, shown inline in the dialog. */
  error: string | null;
}

export const useExportStore = create<ExportState>()(() => ({
  open: false,
  target: null,
  session: 0,
  draft: null,
  tablesDraft: null,
  tablesRecovery: null,
  failedSave: null,
  run: null,
  error: null,
}));

const switchingDatabase = new Set<string>();
let exportRequest = 0;
let checkNativeExportModal: (() => Promise<boolean>) | null = null;

/** The native Export host knows the exact child that may be waiting for a system picker. */
export function registerNativeExportModalCheck(check: () => Promise<boolean>): () => void {
  checkNativeExportModal = check;
  return () => {
    if (checkNativeExportModal === check) checkNativeExportModal = null;
  };
}

/** An in-place switch replaces the session the export would read from. */
export function beginExportDatabaseSwitch(connectionId: string): (() => void) | null {
  if (
    useExportStore.getState().run?.connectionId === connectionId ||
    switchingDatabase.has(connectionId)
  )
    return null;
  switchingDatabase.add(connectionId);
  return () => void switchingDatabase.delete(connectionId);
}

function canStartExport(connectionId: string): boolean {
  return !useExportStore.getState().run && canPrepareExport(connectionId);
}

function canPrepareExport(connectionId: string): boolean {
  return useLockStore.getState().status !== "locked" && !switchingDatabase.has(connectionId);
}

/**
 * Opens the export dialog. Public entry point, e.g. for the SQL editor:
 * `openExport({ connectionId, source: { kind: "sql", sql } })`. While an export runs, the dialog
 * reopens on its progress instead.
 */
export function openExport(args: OpenExportArgs, draft: ExportDraft | null = null): void {
  if (!canPrepareExport(args.connectionId)) return;
  const state = useExportStore.getState();
  if (state.run) {
    reopenExport();
    return;
  }
  if (exportDestinationPending()) return;
  // Every export reads through the session's export (rows held by a result included).
  if (!allowFeature(args.connectionId, "exportTables")) return;
  // A statement exported runs as written: core sessions only (`exportsQueries`).
  if (args.source.kind === "sql" && !exportsQueries(connectionCaps(args.connectionId))) {
    toast.error("Exporting a query is not available for this connection", {
      description: "Run it, then export the result it shows, or export a table.",
    });
    return;
  }
  const request = ++exportRequest;
  const start = () =>
    useExportStore.setState((s) => ({
      open: true,
      target: args,
      session: s.session + 1,
      draft,
      tablesDraft: null,
      tablesRecovery: null,
      failedSave: null,
      error: null,
    }));
  if (!state.open || !isWindows || isMock) {
    start();
    return;
  }

  // Replacing the session would invalidate the outcome of an editor that already has a draft.
  const lockCount = useLockStore.getState().lockCount;
  const isCurrent = () => {
    const current = useExportStore.getState();
    return (
      exportRequest === request &&
      current.open &&
      current.session === state.session &&
      !current.run &&
      !exportDestinationPending() &&
      useLockStore.getState().lockCount === lockCount &&
      !!useConnectionsStore.getState().byId[args.connectionId] &&
      canPrepareExport(args.connectionId)
    );
  };
  void (async () => {
    if ((await ipc.windows.focusExportPattern()) || !isCurrent()) return;
    if ((await checkNativeExportModal?.()) || !isCurrent()) return;
    start();
  })().catch((error: unknown) => {
    if (isCurrent())
      toast.error("Could not reopen Export", { description: toIpcError(error).message });
  });
}

/**
 * Closes the dialog; a running export keeps going, shows its progress in a toast
 * (`exportProgressToast`) and reports through a toast when it ends.
 */
export function closeExport(): void {
  useExportStore.setState({ open: false, tablesRecovery: null });
}

/** A native close can finish after the export that was running when Close was requested. */
export function closeTablesExportWindow(closingJobId: string | undefined): void {
  const state = useExportStore.getState();
  const recovery = state.tablesRecovery;
  const attempt = recovery && currentTablesRecovery(state, recovery.id);
  if (state.run || !recovery || !attempt || attempt.jobId !== closingJobId) {
    closeExport();
    return;
  }

  useExportStore.setState({ open: false });
  const notice = detachedRecoveryNotice(recovery.id);
  if (state.error !== null) {
    toast.error("Could not export", { ...notice, description: state.error });
  } else {
    toast.message("Export canceled", {
      ...notice,
      description: keptTablesExportFiles(attempt.job.completed.length),
    });
  }
}

export function saveTablesExportDraft(session: number, tablesDraft: TablesExportDraft): void {
  const state = useExportStore.getState();
  if (state.open && state.session === session && state.target?.source.kind === "tables")
    useExportStore.setState({ tablesDraft });
}

export function dismissTablesExportError(session: number, error: string): boolean {
  const state = useExportStore.getState();
  if (
    !state.open ||
    state.session !== session ||
    state.target?.source.kind !== "tables" ||
    state.run ||
    state.error !== error
  )
    return false;
  useExportStore.setState({ error: null });
  return true;
}

export function reconcileTablesExportReconnect(oldId: string, connectionId: string | null): void {
  useExportStore.setState((s) => {
    if (!s.open || s.run || s.target?.connectionId !== oldId || s.target.source.kind !== "tables")
      return s;
    return connectionId
      ? { target: { ...s.target, connectionId }, session: s.session + 1, tablesRecovery: null }
      : { open: false, tablesDraft: null, tablesRecovery: null };
  });
}

/** A picker result belongs only to the session that opened it, before any intervening lock. */
export function currentExportSelection(): () => boolean {
  const session = useExportStore.getState().session;
  const lockCount = useLockStore.getState().lockCount;
  return () => {
    const state = useExportStore.getState();
    const lock = useLockStore.getState();
    const connectionId = state.target?.connectionId;
    return (
      state.open &&
      state.session === session &&
      connectionId !== undefined &&
      !!useConnectionsStore.getState().byId[connectionId] &&
      canPrepareExport(connectionId) &&
      lock.lockCount === lockCount
    );
  };
}

/** "Show" on the progress toast: the dialog again, on the running export's progress. */
export function reopenExport(): void {
  useExportStore.setState((s) =>
    s.run && !useConnectionsStore.getState().disconnecting.includes(s.run.connectionId)
      ? { open: true }
      : s,
  );
}

/** The progress toast while the dialog is closed during an export; null = no toast. */
export function exportProgressToast(
  s: Pick<ExportState, "open" | "run">,
): { title: string; description: string } | null {
  const run = s.run;
  if (s.open || !run) return null;
  const rows =
    run.expectedRows !== null && run.expectedRows > 0
      ? `${formatCount(run.rows)} of ${rowsLabel(run.expectedRows)}`
      : rowsLabel(run.rows);
  const table =
    run.table && run.table.count > 1
      ? `${run.table.name} (${formatCount(run.table.index + 1)} of ${formatCount(run.table.count)}) · `
      : "";
  return {
    title: `Exporting ${basename(run.path)}`,
    description: `${table}${rows} · ${formatBytes(run.bytes)}${run.cancelling ? " · canceling…" : ""}`,
  };
}

/**
 * Lets go of the closed dialog's source once nothing shows it any more (after the exit
 * animation, or when an export the closed dialog started ends): a shown result's rows are a
 * copy of up to the editor's row cap, which would otherwise stay reachable until the next export.
 */
export function releaseExportTarget(): void {
  useExportStore.setState((s) =>
    s.open ||
    s.run ||
    !s.target ||
    (s.tablesRecovery && currentTablesRecovery(s, s.tablesRecovery.id))
      ? s
      : { target: null, draft: null, tablesDraft: null, tablesRecovery: null, failedSave: null },
  );
}

/**
 * Exports several tables at once (sidebar "Export…" on a selection, File ▸ Export… without a
 * table): the dialog lists the schema's tables with these checked.
 */
export function openExportTables(connectionId: string, tables: TableRef[]): void {
  const schema =
    tables[0]?.schema ?? useConnectionsStore.getState().byId[connectionId]?.currentSchema ?? null;
  openExport({ connectionId, source: { kind: "tables", schema, tables } });
}

/**
 * Opens the multi-table export with every table of the connection's current schema checked.
 * Returns false when no connection is active.
 */
function openExportCurrentSchema(): boolean {
  const { activeId: connectionId, byId } = useConnectionsStore.getState();
  if (connectionId && byId[connectionId]) {
    openExport({
      connectionId,
      source: {
        kind: "tables",
        schema: byId[connectionId].currentSchema ?? null,
        tables: [],
        all: true,
      },
    });
    return true;
  }
  toast.message("Nothing to export here", {
    description: "Connect to a database, or export a query from the SQL editor.",
  });
  return false;
}

/**
 * The table and structure tabs' Export buttons: exports the active table tab (its filter, sort
 * and page), or the table behind a structure tab. Anywhere else on a connection it opens the
 * multi-table export with every table of the current schema checked. Returns false when there
 * is nothing to export.
 */
export function openExportForActiveTab(): boolean {
  const { tabs, activeId } = useTabsStore.getState();
  const tab = tabs.find((t) => t.id === activeId);
  if (tab && (tab.kind === "table" || tab.kind === "structure")) {
    // The tab's filter, sort and page apply in both views, once its data view has been shown.
    const hasRows = useTableTabsStore.getState().slices[tab.id] !== undefined;
    openExport({
      connectionId: tab.connectionId,
      source: { kind: "table", table: tab.table, tabId: hasRows ? tab.id : null },
    });
    return true;
  }
  return openExportCurrentSchema();
}

/**
 * `export.open` (⌘⇧E, File ▸ Export…) outside the SQL editor: the multi-table export ("Export
 * tables"). With a table or structure tab active its table is checked and its schema selected;
 * anywhere else on a connection every table of the current schema is. The filtered export of one
 * table is the table tab's own Export button (`openExportForActiveTab`). Returns false when there
 * is nothing to export.
 */
export function openExportTablesForActiveTab(): boolean {
  const { tabs, activeId } = useTabsStore.getState();
  const tab = tabs.find((t) => t.id === activeId);
  if (tab && (tab.kind === "table" || tab.kind === "structure")) {
    openExport({
      connectionId: tab.connectionId,
      source: { kind: "tables", schema: tab.table.schema ?? null, tables: [tab.table] },
    });
    return true;
  }
  return openExportCurrentSchema();
}

function rowsLabel(n: number): string {
  return `${formatCount(n)} row${n === 1 ? "" : "s"}`;
}

/** " · 3 characters written as ?" when the encoding could not hold some. */
function replacedLabel(n: number | undefined): string {
  return n ? ` · ${formatCount(n)} character${n === 1 ? "" : "s"} written as ?` : "";
}

/** A failure: inline while the dialog is open, a toast otherwise; a notification in background. */
function reportFailure(message: string, open: boolean, recoveryNotice?: ExternalToast): void {
  void notifyInBackground({ title: "Could not export", body: message });
  if (open || recoveryNotice) useExportStore.setState({ error: message });
  if (!open) toast.error("Could not export", { ...recoveryNotice, description: message });
}

/** Saves the form's state for the current session (see `ExportDraft`). */
export function setExportDraft(draft: ExportDraft): void {
  useExportStore.setState({ draft });
}

/**
 * Streams `req` to its file, tracking progress in the store. Success closes the dialog and shows
 * the "open containing folder" popup (or a toast, see `announceFileDone`); a cancel is reported
 * neutrally; a failure shows inline while the dialog is open (a toast otherwise). Resolves with
 * the result, or null when it did not complete.
 */
export async function runExport(
  connectionId: string,
  req: ExportRequest,
  {
    expectedRows = null,
    isCurrent,
    now = Date.now,
  }: { expectedRows?: number | null; isCurrent?: () => boolean; now?: () => number } = {},
): Promise<ExportResult | null> {
  if (!canStartExport(connectionId)) return null;
  // A query export sends the user's SQL to the server: the safety guard decides first.
  if (req.source.kind === "sql") {
    const approved = await guardExecution(connectionId, {
      kind: "query",
      statements: [req.source.sql],
    });
    if (!approved || !canStartExport(connectionId) || isCurrent?.() === false) return null;
  }
  useExportStore.setState({
    error: null,
    run: {
      exportId: req.exportId,
      connectionId,
      path: req.path,
      startedAt: now(),
      expectedRows,
      rows: 0,
      bytes: 0,
      cancelling: false,
    },
  });
  try {
    const result = await ipc.exports.run(connectionId, req, (p) =>
      useExportStore.setState((s) =>
        s.run?.exportId === req.exportId ? { run: { ...s.run, rows: p.rows, bytes: p.bytes } } : s,
      ),
    );
    const wasOpen = useExportStore.getState().open;
    useExportStore.setState({ run: null, open: false });
    // An open dialog lets go of its source once it has closed (`ExportDialog`); a closed one now.
    if (!wasOpen) releaseExportTarget();
    announceFileDone({
      title: `Exported ${rowsLabel(result.rows)}`,
      popupTitle: "Export completed",
      description: `${basename(result.path)} · ${formatBytes(result.bytes)} · ${formatDuration(result.durationMs)}${replacedLabel(result.replaced)}`,
      path: result.path,
    });
    return result;
  } catch (err) {
    const e = toIpcError(err);
    const open = useExportStore.getState().open;
    useExportStore.setState({ run: null });
    if (!open) releaseExportTarget();
    if (e.code === "CANCELLED") {
      toast.message("Export canceled", { description: "No file was written." });
    } else {
      reportFailure(e.message, open);
    }
    return null;
  }
}

function tablesLabel(n: number): string {
  return `${formatCount(n)} table${n === 1 ? "" : "s"}`;
}

function keptTablesExportFiles(databases: number): string {
  return `The files of the ${formatCount(databases)} database${databases === 1 ? "" : "s"} exported before stay.`;
}

/** The database of a multi-database group (for the progress line and the result). */
export interface TablesGroupLabel {
  /** Shown as "database · table" while several databases are exported. */
  database: string | null;
}

/** The information shown in the Export window after part of a batch has been saved. */
export interface TablesExportRecoveryInfo {
  id: string;
  review: string;
  paths: string[];
}

interface TablesExportAttempt {
  requests: ExportTablesRequest[];
  labels: TablesGroupLabel[];
  completed: ExportTablesResult[];
  review?: string;
}

interface TablesExportRecovery extends TablesExportRecoveryInfo {
  /** Only the workspace that ran the export holds the requests and completed results. */
  attempt?: {
    connection: OpenConnection;
    session: number;
    jobId: string;
    job: TablesExportAttempt;
  };
}

function tablesExportSourceIsConnected(connection: OpenConnection): boolean {
  const { byId, disconnecting } = useConnectionsStore.getState();
  const { connectionId } = connection.info;
  const latest = byId[connectionId];
  return (
    sameConnectionTarget(connection, latest) &&
    latest.status === "connected" &&
    !latest.switchingDatabase &&
    !disconnecting.includes(connectionId)
  );
}

function currentTablesRecovery(state: ExportState, recoveryId: string) {
  const recovery = state.tablesRecovery;
  const attempt = recovery?.id === recoveryId ? recovery.attempt : undefined;
  if (
    !attempt ||
    state.session !== attempt.session ||
    state.target?.source.kind !== "tables" ||
    state.target.connectionId !== attempt.connection.info.connectionId ||
    !tablesExportSourceIsConnected(attempt.connection)
  )
    return;
  return attempt;
}

function detachedRecoveryNotice(recoveryId: string): ExternalToast {
  return {
    id: recoveryId,
    duration: Number.POSITIVE_INFINITY,
    closeButton: true,
    action: {
      label: "Show",
      onClick: (event) => {
        const state = useExportStore.getState();
        const attempt = currentTablesRecovery(state, recoveryId);
        if (!attempt || state.open) return;
        if (
          !canStartExport(attempt.connection.info.connectionId) ||
          exportDestinationPending() ||
          useTabsStore.getState().closeRequest
        ) {
          event.preventDefault();
          return;
        }
        useExportStore.setState({ open: true });
      },
    },
    onDismiss: () => {
      const state = useExportStore.getState();
      if (state.open || state.tablesRecovery?.id !== recoveryId) return;
      closeExport();
      releaseExportTarget();
    },
  };
}

/**
 * Exports several tables (see `runExport`): progress per table in the store; success closes the
 * dialog and announces the (first) file. Several requests (one per database of a
 * multi-database export) run one after the other as one export: one progress, one cancel; the
 * files of the databases done before a failure or a cancel stay.
 */
export async function runExportTables(
  connectionId: string,
  reqs: ExportTablesRequest | ExportTablesRequest[],
  {
    now = Date.now,
    labels = [],
    review,
  }: { now?: () => number; labels?: TablesGroupLabel[]; review?: string } = {},
): Promise<ExportTablesResult | null> {
  const requests = Array.isArray(reqs) ? reqs : [reqs];
  return runTablesExportAttempt(connectionId, { requests, labels, review, completed: [] }, now);
}

/** Resume the saved batch in its original workspace and keep the completed files. */
export function retryRemainingTables(
  recoveryId: string,
  exportId: string = crypto.randomUUID(),
): Promise<ExportTablesResult | null> | null {
  const state = useExportStore.getState();
  const attempt = currentTablesRecovery(state, recoveryId);
  if (!attempt || !state.open) return null;
  const { connection, job } = attempt;
  const { connectionId } = connection.info;
  if (
    !canStartExport(connectionId) ||
    exportDestinationPending() ||
    useTabsStore.getState().closeRequest
  )
    return null;

  const firstRemaining = job.completed.length;
  const requests = job.requests.map((request, i) =>
    i < firstRemaining
      ? request
      : {
          ...request,
          exportId: i === firstRemaining ? exportId : crypto.randomUUID(),
          preserveExisting: true,
        },
  );
  return runTablesExportAttempt(connectionId, { ...job, requests }, Date.now);
}

async function runTablesExportAttempt(
  connectionId: string,
  job: TablesExportAttempt,
  now: () => number,
): Promise<ExportTablesResult | null> {
  const { requests: list, labels, completed, review } = job;
  const firstRemaining = completed.length;
  const first = list[firstRemaining];
  if (!first || !canStartExport(connectionId)) return null;
  const { session } = useExportStore.getState();
  const connection = useConnectionsStore.getState().byId[connectionId];
  const count = list.reduce((n, r) => n + r.tables.length, 0);
  const several = list.length > 1;
  const databaseOf = (i: number) => (several ? (labels[i]?.database ?? undefined) : undefined);
  const results = [...completed];
  let offset = list.slice(0, firstRemaining).reduce((n, req) => n + req.tables.length, 0);
  let rowsBefore = results.reduce((n, result) => n + result.rows, 0);
  let bytesBefore = results.reduce((n, result) => n + result.bytes, 0);
  useExportStore.setState({
    error: null,
    tablesRecovery: null,
    run: {
      exportId: first.exportId,
      jobId: first.exportId,
      connectionId,
      path: first.target,
      startedAt: now(),
      expectedRows: null,
      rows: rowsBefore,
      bytes: bytesBefore,
      cancelling: false,
      table: {
        index: offset,
        count,
        name: first.tables[0]?.name ?? "",
        rows: 0,
        database: databaseOf(firstRemaining),
      },
    },
  });
  try {
    for (let i = firstRemaining; i < list.length; i++) {
      const req = list[i]!;
      if (i > firstRemaining) {
        // A cancel asked for between two databases stops before the next one starts.
        if (useExportStore.getState().run?.cancelling)
          throw { code: "CANCELLED", message: "export cancelled" };
        useExportStore.setState((s) =>
          s.run ? { run: { ...s.run, exportId: req.exportId, path: req.target } } : s,
        );
      }
      const base = { offset, rows: rowsBefore, bytes: bytesBefore };
      const result = await ipc.exports.runTables(connectionId, req, (p) =>
        useExportStore.setState((s) =>
          s.run?.exportId === req.exportId
            ? {
                run: {
                  ...s.run,
                  rows: base.rows + p.rows,
                  bytes: base.bytes + p.bytes,
                  table: {
                    index: base.offset + p.tableIndex,
                    count,
                    name: p.table,
                    rows: p.tableRows,
                    database: databaseOf(i),
                  },
                },
              }
            : s,
        ),
      );
      results.push(result);
      offset += req.tables.length;
      rowsBefore += result.rows;
      bytesBefore += result.bytes;
    }
    const background = await exportInBackground();
    const wasOpen = useExportStore.getState().open;
    useExportStore.setState({ run: null, open: false });
    if (!wasOpen) releaseExportTarget();
    const tables = results.reduce((n, r) => n + r.tables.length, 0);
    const paths = results.flatMap((r) => r.paths);
    const duration = results.reduce((n, r) => n + r.durationMs, 0);
    const replaced = results.reduce((n, r) => n + (r.replaced ?? 0), 0);
    const firstTarget = list[0]?.target ?? first.target;
    const firstPath = paths[0] ?? firstTarget;
    const where = paths.length === 1 ? basename(firstPath) : basename(firstTarget);
    const databases = several ? ` from ${formatCount(list.length)} databases` : "";
    announceFileDone(
      {
        title: `Exported ${tablesLabel(tables)}${databases}`,
        popupTitle: "Export completed",
        description: `${where} · ${rowsLabel(rowsBefore)} · ${formatBytes(bytesBefore)} · ${formatDuration(duration)}${replacedLabel(replaced)}`,
        path: firstPath,
      },
      background,
    );
    return results.length === 1
      ? results[0]!
      : {
          tables: results.flatMap((r) => r.tables),
          paths,
          rows: rowsBefore,
          bytes: bytesBefore,
          durationMs: duration,
          ...(replaced > 0 ? { replaced } : {}),
        };
  } catch (err) {
    const e = toIpcError(err);
    const state = useExportStore.getState();
    const open = state.open;
    const tablesRecovery =
      results.length > 0 &&
      results.length < list.length &&
      review !== undefined &&
      connection &&
      state.session === session &&
      state.target?.connectionId === connectionId &&
      state.target.source.kind === "tables" &&
      (open || tablesExportSourceIsConnected(connection))
        ? {
            id: crypto.randomUUID(),
            review,
            paths: results.flatMap((result) => result.paths),
            attempt: {
              session,
              connection,
              jobId: first.exportId,
              job: { ...job, completed: results },
            },
          }
        : null;
    useExportStore.setState({ run: null, tablesRecovery });
    if (!open) releaseExportTarget();
    const recoveryNotice =
      !open && tablesRecovery ? detachedRecoveryNotice(tablesRecovery.id) : undefined;
    const kept = results.length > 0 ? keptTablesExportFiles(results.length) : null;
    if (e.code === "CANCELLED") {
      toast.message("Export canceled", {
        ...(tablesRecovery && { id: tablesRecovery.id }),
        ...recoveryNotice,
        description: kept ?? "No file was written.",
      });
    } else {
      const database = several ? labels[results.length]?.database : null;
      const summary = tablesRecovery && database ? `Could not export ${database}.\n` : "";
      reportFailure(`${summary}${e.message}${kept ? ` ${kept}` : ""}`, open, recoveryNotice);
    }
    return null;
  }
}

/**
 * Exports every result of a run (see `runExport`): progress per result in the store; success
 * closes the dialog and announces the (first) file.
 */
export async function runExportResults(
  connectionId: string,
  req: ExportResultsRequest,
  { now = Date.now }: { now?: () => number } = {},
): Promise<ExportResultsResult | null> {
  if (!canStartExport(connectionId)) return null;
  useExportStore.setState({
    error: null,
    run: {
      exportId: req.exportId,
      connectionId,
      path: req.target,
      startedAt: now(),
      expectedRows: req.results.reduce((n, r) => n + r.rows.length, 0),
      rows: 0,
      bytes: 0,
      cancelling: false,
      table: { index: 0, count: req.results.length, name: req.results[0]?.label ?? "", rows: 0 },
    },
  });
  try {
    const result = await ipc.exports.runResults(connectionId, req, (p) =>
      useExportStore.setState((s) =>
        s.run?.exportId === req.exportId
          ? {
              run: {
                ...s.run,
                rows: p.rows,
                bytes: p.bytes,
                table: {
                  index: p.tableIndex,
                  count: p.tableCount,
                  name: p.table,
                  rows: p.tableRows,
                },
              },
            }
          : s,
      ),
    );
    const wasOpen = useExportStore.getState().open;
    useExportStore.setState({ run: null, open: false });
    if (!wasOpen) releaseExportTarget();
    const firstPath = result.paths[0] ?? req.target;
    const where = result.paths.length === 1 ? basename(firstPath) : basename(req.target);
    announceFileDone({
      title: `Exported ${formatCount(result.results.length)} result${result.results.length === 1 ? "" : "s"}`,
      popupTitle: "Export completed",
      description: `${where} · ${rowsLabel(result.rows)} · ${formatBytes(result.bytes)} · ${formatDuration(result.durationMs)}${replacedLabel(result.replaced)}`,
      path: firstPath,
    });
    return result;
  } catch (err) {
    const e = toIpcError(err);
    const open = useExportStore.getState().open;
    useExportStore.setState({ run: null });
    if (!open) releaseExportTarget();
    if (e.code === "CANCELLED") {
      toast.message("Export canceled", { description: "No file was written." });
    } else {
      reportFailure(e.message, open);
    }
    return null;
  }
}

/** Asks the backend to stop the running export (its partial file is removed). */
export async function cancelExport(): Promise<void> {
  const run = useExportStore.getState().run;
  if (!run || run.cancelling) return;
  useExportStore.setState({ run: { ...run, cancelling: true } });
  try {
    await ipc.exports.cancel(run.exportId, true);
  } catch (err) {
    const current = useExportStore.getState().run;
    if (current?.exportId !== run.exportId) return;
    useExportStore.setState({ run: { ...current, cancelling: false } });
    toast.error("Could not cancel the export", { description: toIpcError(err).message });
  }
}

/** Test helper. */
export function resetExportStore(): void {
  useExportStore.setState({
    open: false,
    target: null,
    session: 0,
    draft: null,
    tablesDraft: null,
    tablesRecovery: null,
    failedSave: null,
    run: null,
    error: null,
  });
}
