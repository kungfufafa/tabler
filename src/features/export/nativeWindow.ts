import { getAllWindows, getCurrentWindow, Window } from "@tauri-apps/api/window";
import { retireNativeModal } from "@/features/dialogs/nativeOwnerFocus";
import { ipc, type ExportTablesRequest, type TableRef } from "@/lib/ipc";
import { setOwnedWindowFocused } from "@/features/notify/notify";
import { useLockStore } from "@/features/lock/store";
import { recordOwnedWindowActivity } from "@/features/lock/idle";
import { openSettings } from "@/features/settings/store";
import { listenWindowEvent } from "@/lib/ipc/events";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import type { TablesExportDraft } from "./TablesExportForm";
import { onCancelledClose, useTabsStore, type CloseRequest } from "@/stores/tabs";
import {
  cancelExport,
  closeExport,
  closeTablesExportWindow,
  dismissTablesExportError,
  openExport,
  registerNativeExportModalCheck,
  retryRemainingTables,
  runExportTables,
  saveTablesExportDraft,
  useExportStore,
  type ExportRun,
  type OpenExportArgs,
  type TablesExportRecoveryInfo,
  type TablesGroupLabel,
} from "./store";

/** The owner's state of the export, sent to its Export window whenever it changes. */
export type ExportSnapshot = {
  type: "snapshot";
  sequence: number;
  session: number;
  target: OpenExportArgs;
  tablesDraft: TablesExportDraft | null;
  connection: OpenConnection;
  run: ExportRun | null;
  error: string | null;
  errorRevision: number;
  tablesRecovery?: TablesExportRecoveryInfo;
  settledExportId?: string;
  declinedExportId?: string;
};
/** What the Export window sends its owner: what the user did, and where the focus is. */
export type ChildMessage =
  | { type: "ready" }
  | { type: "shown" }
  | { type: "focus"; focused: boolean }
  | { type: "activity"; session: number }
  | { type: "draft"; session: number; draft: TablesExportDraft }
  | { type: "settings"; session: number }
  | { type: "close"; session: number; jobId?: string }
  | { type: "dismissError"; session: number; error: string; errorRevision: number }
  | { type: "cancel"; session: number; jobId: string; beforeAcceptance?: true }
  | { type: "single"; session: number; connectionId: string; table: TableRef }
  | { type: "retry"; session: number; recoveryId: string; exportId: string }
  | {
      type: "run";
      session: number;
      connectionId: string;
      reqs: ExportTablesRequest[];
      labels: TablesGroupLabel[];
      review?: string;
    };

/** How long a built child has to show before the in-window dialog takes over. */
export const EXPORT_WINDOW_READY_MS = 8000;

/**
 * Shows Export Tables in its own window (TablePlus's Export window), kept in step with the export
 * store of this workspace window. The workspace remains the sole owner of the connection and the
 * running export; the child only shows the form and sends back what the user asked for.
 *
 * `onNative(true)` from the moment a child is asked for, so the in-window dialog never flashes
 * while it is built; `false` again when there is none (closed, failed to open, never ready), which
 * is when the in-window dialog shows instead.
 */
export async function startExportWindowHost(
  onNative: (active: boolean) => void,
): Promise<() => void> {
  const ownerLabel = getCurrentWindow().label;
  let child: string | null = null;
  let childSession: number | null = null;
  let retiring: { destroyed: () => void } | null = null;
  let retirementFailed = false;
  let opening = false;
  let ready = false;
  let shown = false;
  let stopped = false;
  let sequence = 0;
  let errorRevision = 0;
  let settledExportId: string | null = null;
  let declinedExportId: string | null = null;
  const cancelledBeforeStart = new Set<string>();
  let failedSession: number | null = null;
  let earlyDestroyed: string | null = null;
  let suspended: {
    close: CloseRequest;
    connection: OpenConnection;
    snapshot: ReturnType<typeof useExportStore.getState>;
  } | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | undefined;
  const stopReadyTimer = () => {
    if (readyTimer) clearTimeout(readyTimer);
    readyTimer = undefined;
  };

  const current = () => {
    const s = useExportStore.getState();
    const connection = s.target && useConnectionsStore.getState().byId[s.target.connectionId];
    return s.open && s.target?.source.kind === "tables" && connection
      ? { s, target: s.target, connection }
      : null;
  };
  const activeConnection = (connection: OpenConnection) => {
    const { byId, disconnecting } = useConnectionsStore.getState();
    const id = connection.info.connectionId;
    const latest = byId[id];
    return (
      sameConnectionTarget(connection, latest) &&
      latest.status === "connected" &&
      !latest.switchingDatabase &&
      !disconnecting.includes(id)
    );
  };
  const sendSnapshot = () => {
    const state = current();
    if (!state || !child || !ready || retiring || useLockStore.getState().status === "locked")
      return;
    // A new session would make the child raise itself. Leave a failed close on its old session.
    if (retirementFailed && childSession !== state.s.session) return;
    const recovery = state.s.tablesRecovery;
    const snapshot: ExportSnapshot = {
      type: "snapshot",
      sequence: ++sequence,
      session: state.s.session,
      target: state.target,
      tablesDraft: state.s.tablesDraft,
      connection: state.connection,
      run: state.s.run,
      error: state.s.error,
      errorRevision,
      ...(recovery && {
        tablesRecovery: { id: recovery.id, review: recovery.review, paths: recovery.paths },
      }),
      ...(settledExportId !== null && { settledExportId }),
      ...(declinedExportId !== null && { declinedExportId }),
    };
    childSession = snapshot.session;
    void ipc.windows.exportMessage(child, snapshot).catch(() => undefined);
  };
  const declineIfUnaccepted = (exportId: string) => {
    const run = useExportStore.getState().run;
    if ((run?.jobId ?? run?.exportId) === exportId || settledExportId === exportId) return;
    declinedExportId = exportId;
    sendSnapshot();
  };
  const replyWithoutStarting = (exportId: string): boolean => {
    if (cancelledBeforeStart.has(exportId)) settledExportId = exportId;
    if (settledExportId !== exportId) return false;
    sendSnapshot();
    return true;
  };
  const clearChild = () => {
    if (opening && child) earlyDestroyed = child;
    child = null;
    childSession = null;
    retirementFailed = false;
    cancelledBeforeStart.clear();
    ready = false;
    shown = false;
    stopReadyTimer();
    setOwnedWindowFocused(false);
    onNative(false);
  };
  const discardChild = (closeSession?: number, displayedJobId?: string): void => {
    const label = child;
    if (!label) {
      clearChild();
      return;
    }
    if (retiring) return;
    const closing = closeSession === undefined ? null : current();
    const closingRun = closing?.s.session === closeSession ? closing?.s.run : null;
    // The child can request close just before the workspace publishes the final result.
    const closingJobId = displayedJobId ?? closingRun?.jobId ?? closingRun?.exportId;
    stopReadyTimer();
    const destroyed = new Promise<true>((resolve) => {
      retiring = { destroyed: () => resolve(true) };
    });
    // Use the owner-checked IPC to destroy; native enumeration is only confirmation and fallback.
    void retireNativeModal(
      ownerLabel,
      {
        label,
        destroy: () => ipc.windows.closeExport(label),
        hide: async () => (await Window.getByLabel(label))?.hide(),
        isVisible: async () => (await Window.getByLabel(label))?.isVisible() ?? false,
      },
      destroyed,
      getAllWindows,
    ).then((retired) => {
      if (!retired) {
        retiring = null;
        retirementFailed = true;
        console.warn("[export] native window could not close");
        // Leave a live child paired so its draft and next Close still reach this workspace.
        if (!stopped) sendSnapshot();
        return;
      }
      const shouldClose =
        !stopped && closeSession !== undefined && current()?.s.session === closeSession;
      if (shouldClose) closeTablesExportWindow(closingJobId);
      retiring = null;
      clearChild();
      if (!shouldClose) reconcile();
    });
  };
  const reconcile = (): void => {
    if (stopped || retiring) return;
    if (useLockStore.getState().status === "locked") {
      discardChild();
      return;
    }
    const state = current();
    if (!state) {
      const { open, target, session, run } = useExportStore.getState();
      // Its connection is gone (disconnected, dropped): the form goes with it, rather than coming
      // back as the dialog for a connection that is no longer there. A running export goes on
      // with its progress toast, which also shows how it ends.
      if (
        open &&
        target?.source.kind === "tables" &&
        !useConnectionsStore.getState().byId[target.connectionId]
      ) {
        if (run) {
          closeExport();
          return;
        }
        // A reconnect replaces the connection and retargets the draft in separate stores.
        queueMicrotask(() => {
          const latest = useExportStore.getState();
          if (
            !stopped &&
            latest.open &&
            latest.session === session &&
            latest.target === target &&
            !useConnectionsStore.getState().byId[target.connectionId]
          )
            closeExport();
        });
        return;
      }
      // Also while a child is still being built: `openExport`'s answer closes that one.
      discardChild();
      return;
    }
    if (child) {
      sendSnapshot();
      return;
    }
    // Reopened while the closed one is still being built: that one is adopted (its `ready` or
    // `openExport`'s answer), so the dialog does not show and then give way to it.
    if (opening) {
      onNative(true);
      return;
    }
    if (failedSession === state.s.session) return;
    opening = true;
    onNative(true);
    void ipc.windows
      .openExport()
      .then((label) => {
        opening = false;
        if (earlyDestroyed === label) {
          earlyDestroyed = null;
          reconcile();
          return;
        }
        const latest = current();
        if (child && child !== label) {
          void ipc.windows.closeExport(label).catch(() => undefined);
          return;
        }
        child = label;
        if (
          stopped ||
          !latest ||
          failedSession === latest.s.session ||
          useLockStore.getState().status === "locked"
        ) {
          discardChild();
          return;
        }
        if (retiring) return;
        if (ready) sendSnapshot();
        if (!shown) {
          readyTimer = setTimeout(() => {
            if (stopped || shown || child !== label) return;
            failedSession = useExportStore.getState().session;
            console.warn("[export] native window never became visible");
            discardChild();
          }, EXPORT_WINDOW_READY_MS);
        }
      })
      .catch((error: unknown) => {
        opening = false;
        failedSession = useExportStore.getState().session;
        console.warn("[export] native window unavailable", error);
        discardChild();
      });
  };
  const offMessage = await listenWindowEvent("export:message", ({ child: from, message }) => {
    if (stopped || !message || typeof message !== "object" || !("type" in message)) return;
    const msg = message as ChildMessage | { type: "destroyed" };
    if (msg.type === "ready") {
      if (child !== from && !(opening && !child)) return;
      if (from === earlyDestroyed || retiring) return;
      if (!current()) {
        // A suspended form cannot acknowledge Ready. Retire this child so Cancel can open
        // one whose handshake has not already been missed.
        if (suspended && opening) {
          child = from;
          discardChild();
        }
        return;
      }
      if (useLockStore.getState().status === "locked") {
        child = from;
        discardChild();
        return;
      }
      child = from;
      ready = true;
      onNative(true);
      sendSnapshot();
      return;
    }
    if (child !== from) return;
    if (msg.type === "shown") {
      shown = true;
      stopReadyTimer();
      return;
    }
    if (msg.type === "focus") {
      setOwnedWindowFocused(msg.focused === true);
      return;
    }
    if (msg.type === "destroyed") {
      if (retiring) {
        retiring.destroyed();
        return;
      }
      clearChild();
      failedSession = useExportStore.getState().session;
      return;
    }
    if (msg.type === "close") {
      if (childSession !== null && msg.session === childSession) {
        if (useLockStore.getState().status === "locked") discardChild();
        else discardChild(msg.session, msg.jobId);
      }
      return;
    }
    const state = current();
    if (!state || msg.session !== state.s.session) return;
    if (useLockStore.getState().status === "locked") return;
    if (retiring && msg.type !== "draft") return;
    switch (msg.type) {
      case "activity":
        if (shown) recordOwnedWindowActivity();
        break;
      case "draft":
        saveTablesExportDraft(msg.session, msg.draft);
        break;
      case "settings":
        openSettings();
        break;
      case "dismissError":
        if (msg.errorRevision === errorRevision) dismissTablesExportError(msg.session, msg.error);
        break;
      case "cancel": {
        const run = state.s.run;
        if (run && (run.jobId ?? run.exportId) === msg.jobId) void cancelExport();
        else if (
          msg.beforeAcceptance &&
          settledExportId !== msg.jobId &&
          declinedExportId !== msg.jobId
        )
          cancelledBeforeStart.add(msg.jobId);
        break;
      }
      case "single":
        if (msg.connectionId === state.target.connectionId)
          openExport({
            connectionId: msg.connectionId,
            source: { kind: "table", table: msg.table },
          });
        break;
      case "run": {
        const first = Array.isArray(msg.reqs) ? msg.reqs[0] : undefined;
        if (first && msg.connectionId === state.target.connectionId) {
          if (replyWithoutStarting(first.exportId)) break;
          void runExportTables(msg.connectionId, msg.reqs, {
            labels: msg.labels,
            ...(typeof msg.review === "string" && { review: msg.review }),
          });
          // Accepted runs synchronously publish progress. A busy workspace can decline silently.
          declineIfUnaccepted(first.exportId);
        }
        break;
      }
      case "retry": {
        if (typeof msg.exportId !== "string" || !msg.exportId) break;
        if (replyWithoutStarting(msg.exportId)) break;
        if (activeConnection(state.connection))
          void retryRemainingTables(msg.recoveryId, msg.exportId);
        declineIfUnaccepted(msg.exportId);
        break;
      }
    }
  });
  const offStore = useExportStore.subscribe((state, previous) => {
    // A later failure can have the same text after a new run clears the previous error.
    if (state.error !== previous.error) errorRevision += 1;
    if (state.session !== previous.session) {
      settledExportId = null;
      declinedExportId = null;
      cancelledBeforeStart.clear();
    } else if (state.run && declinedExportId === (state.run.jobId ?? state.run.exportId)) {
      declinedExportId = null;
    } else if (!state.run && previous.run) {
      settledExportId = previous.run.jobId ?? previous.run.exportId;
    }
    if (suspended && (state.session !== suspended.snapshot.session || state.open || state.run))
      suspended = null;
    if (
      state.open !== previous.open ||
      state.target !== previous.target ||
      state.session !== previous.session ||
      state.run !== previous.run ||
      state.tablesRecovery !== previous.tablesRecovery ||
      state.error !== previous.error
    )
      reconcile();
  });
  const offConnections = useConnectionsStore.subscribe(() => {
    if (suspended && !activeConnection(suspended.connection)) suspended = null;
    reconcile();
  });
  // The workspace lock screen owns the passcode prompt. Withhold snapshots and close any
  // visible child (including an open destination picker) until the workspace is unlocked.
  const offLock = useLockStore.subscribe((state, previous) => {
    if (state.status === "locked") suspended = null;
    if (state.status !== previous.status) reconcile();
  });
  // The workspace asks about unsaved work (closing tabs, the window, quitting): that prompt is in
  // this window, under an Export window that stays on top of it. Keep an idle draft available
  // for Cancel. A running export goes on with its progress toast.
  const offTabs = useTabsStore.subscribe((state, previous) => {
    const close = state.closeRequest;
    if (stopped || close === previous.closeRequest) return;
    if (close === null) {
      const waiting = suspended;
      // The explicit Cancel hook runs after the store clears the request.
      if (waiting)
        queueMicrotask(() => {
          if (suspended === waiting) suspended = null;
        });
      return;
    }
    if (suspended?.close === previous.closeRequest) suspended.close = close;
    const active = current();
    if ((!child && !opening) || !active) return;
    suspended =
      !active.s.run && activeConnection(active.connection)
        ? { close, connection: active.connection, snapshot: active.s }
        : null;
    closeExport();
  });
  const offCancel = onCancelledClose((close) => {
    if (suspended?.close !== close) return;
    const { snapshot, connection } = suspended;
    suspended = null;
    if (!activeConnection(connection) || useLockStore.getState().status === "locked") return;
    if (useTabsStore.getState().closeRequest !== null) return;
    useExportStore.setState((latest) =>
      latest.open || latest.run || latest.session !== snapshot.session ? latest : snapshot,
    );
  });
  const offModalCheck = registerNativeExportModalCheck(async () => {
    const label = child;
    if (!label) return false;
    const window = await Window.getByLabel(label);
    if (!window || child !== label) return false;
    // Windows disables the Export child while its own native destination picker is open.
    const enabled = await window.isEnabled();
    return child === label && !enabled;
  });
  reconcile();
  return () => {
    stopped = true;
    offMessage();
    offStore();
    offConnections();
    offLock();
    offTabs();
    offCancel();
    offModalCheck();
    discardChild();
  };
}
