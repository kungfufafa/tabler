import { ipc, type ExportTablesRequest, type TableRef } from "@/lib/ipc";
import { setOwnedWindowFocused } from "@/features/notify/notify";
import { useLockStore } from "@/features/lock/store";
import { recordOwnedWindowActivity } from "@/features/lock/idle";
import { openSettings } from "@/features/settings/store";
import { listenWindowEvent } from "@/lib/ipc/events";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import type { TablesExportDraft } from "./TablesExportForm";
import { useTabsStore } from "@/stores/tabs";
import {
  cancelExport,
  closeExport,
  openExport,
  runExportTables,
  saveTablesExportDraft,
  useExportStore,
  type ExportRun,
  type OpenExportArgs,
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
};
/** What the Export window sends its owner: what the user did, and where the focus is. */
export type ChildMessage =
  | { type: "ready" }
  | { type: "shown" }
  | { type: "focus"; focused: boolean }
  | { type: "activity"; session: number }
  | { type: "draft"; session: number; draft: TablesExportDraft }
  | { type: "settings"; session: number }
  | { type: "close"; session: number }
  | { type: "cancel"; session: number }
  | { type: "single"; session: number; connectionId: string; table: TableRef }
  | {
      type: "run";
      session: number;
      connectionId: string;
      reqs: ExportTablesRequest[];
      labels: TablesGroupLabel[];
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
  let child: string | null = null;
  let opening = false;
  let ready = false;
  let shown = false;
  let stopped = false;
  let sequence = 0;
  let failedSession: number | null = null;
  let earlyDestroyed: string | null = null;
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
  const sendSnapshot = () => {
    const state = current();
    if (!state || !child || !ready || useLockStore.getState().status === "locked") return;
    const snapshot: ExportSnapshot = {
      type: "snapshot",
      sequence: ++sequence,
      session: state.s.session,
      target: state.target,
      tablesDraft: state.s.tablesDraft,
      connection: state.connection,
      run: state.s.run,
      error: state.s.error,
    };
    void ipc.windows.exportMessage(child, snapshot).catch(() => undefined);
  };
  const discardChild = () => {
    const old = child;
    if (opening && old) earlyDestroyed = old;
    child = null;
    ready = false;
    shown = false;
    stopReadyTimer();
    setOwnedWindowFocused(false);
    onNative(false);
    if (old) void ipc.windows.closeExport(old).catch(() => undefined);
  };
  const reconcile = () => {
    if (stopped) return;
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
        if (
          stopped ||
          !latest ||
          failedSession === latest.s.session ||
          useLockStore.getState().status === "locked"
        ) {
          if (child !== label) void ipc.windows.closeExport(label).catch(() => undefined);
          discardChild();
          return;
        }
        if (child && child !== label) {
          void ipc.windows.closeExport(label).catch(() => undefined);
          return;
        }
        child = label;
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
      if (!current() || (child !== from && !(opening && !child))) return;
      if (from === earlyDestroyed) return;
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
      if (opening) earlyDestroyed = from;
      child = null;
      ready = false;
      shown = false;
      stopReadyTimer();
      setOwnedWindowFocused(false);
      onNative(false);
      failedSession = useExportStore.getState().session;
      return;
    }
    const state = current();
    if (!state || msg.session !== state.s.session) return;
    if (useLockStore.getState().status === "locked") return;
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
      case "close":
        closeExport();
        break;
      case "cancel":
        void cancelExport();
        break;
      case "single":
        if (msg.connectionId === state.target.connectionId)
          openExport({
            connectionId: msg.connectionId,
            source: { kind: "table", table: msg.table },
          });
        break;
      case "run":
        if (msg.connectionId === state.target.connectionId && Array.isArray(msg.reqs))
          void runExportTables(msg.connectionId, msg.reqs, { labels: msg.labels });
        break;
    }
  });
  const offStore = useExportStore.subscribe((state, previous) => {
    if (
      state.open !== previous.open ||
      state.target !== previous.target ||
      state.session !== previous.session ||
      state.run !== previous.run ||
      state.error !== previous.error
    )
      reconcile();
  });
  const offConnections = useConnectionsStore.subscribe(reconcile);
  // The workspace lock screen owns the passcode prompt. Withhold snapshots and close any
  // visible child (including an open destination picker) until the workspace is unlocked.
  const offLock = useLockStore.subscribe((state, previous) => {
    if (state.status !== previous.status) reconcile();
  });
  // The workspace asks about unsaved work (closing tabs, the window, quitting): that prompt is in
  // this window, under an Export window that stays on top of it. The form gives way, also while
  // it is being built (a running export goes on, with its progress toast).
  const offTabs = useTabsStore.subscribe((state, previous) => {
    if (stopped || (!child && !opening) || state.closeRequest === previous.closeRequest) return;
    if (state.closeRequest && current()) closeExport();
  });
  reconcile();
  return () => {
    stopped = true;
    offMessage();
    offStore();
    offConnections();
    offLock();
    offTabs();
    discardChild();
  };
}
