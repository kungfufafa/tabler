import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Dialog } from "@/components/ui/dialog";
import { AppearanceHost } from "@/features/appearance";
import { LockHost } from "@/features/lock/LockHost";
import { ACTIVITY_EVENTS } from "@/features/lock/idle";
import { useLockStore } from "@/features/lock/store";
import { useAction } from "@/features/palette/actions";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";
import { attachQuitShortcut } from "@/hooks/useUnsavedGuard";
import { ipc, toIpcError } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { windowsChrome } from "@/lib/platform";
import { currentWindowLabel } from "@/lib/windowKind";
import { useConnectionsStore } from "@/stores/connections";
import { type ChildMessage, type ExportSnapshot } from "./nativeWindow";
import {
  TablesExportForm,
  type TablesExportActions,
  type TablesExportDraft,
} from "./TablesExportForm";
import { dismissTablesExportError, useExportStore } from "./store";

/** This window's label: what the backend pairs with the workspace window that opened it. */
const ownLabel = () => currentWindowLabel() ?? "";
/** To that workspace window (the backend only lets the pair talk). */
const send = (message: ChildMessage) => ipc.windows.exportMessage(ownLabel(), message);
/** The same, for messages nothing waits on (the owner may be closing: then there is no one to tell). */
const tell = (message: ChildMessage) => void send(message).catch(() => undefined);
const tellDraft = (session: number, draft: TablesExportDraft) =>
  tell({ type: "draft", session, draft });

/** Whether this window has the focus: the owner counts it as Tabler being in front. */
const focusedNow = () => {
  try {
    return document.visibilityState === "visible" && document.hasFocus();
  } catch {
    return false;
  }
};

/**
 * Native Export Tables window (TablePlus's Export window). The workspace window that opened it
 * holds the export and its connection: this one shows the form from the snapshots it is sent and
 * sends back what the user asked for.
 */
export function ExportWindow() {
  const [ready, setReady] = useState(false);
  const lastSequence = useRef(0);
  /** The request awaiting its owner to publish a run or a final result. */
  const pending = useRef<{ session: number; exportId: string } | null>(null);
  /** The owner's last error: any other one in this window's store is this window's own. */
  const ownerError = useRef<{ message: string | null; revision: number }>({
    message: null,
    revision: 0,
  });
  const dismissedOwnerError = useRef<{ session: number; revision: number } | null>(null);
  const requestClose = useRef<((session: number) => Promise<void>) | null>(null);
  useUiStoreFollowsOtherWindows();
  const target = useExportStore((s) => s.target);
  const session = useExportStore((s) => s.session);
  const locked = useLockStore((s) => s.status === "locked");

  /** Close from the form or keyboard once the user has finished or canceled any export. */
  const askToClose = useCallback((expectedSession?: number) => {
    const { session, run } = useExportStore.getState();
    if (!run && (expectedSession === undefined || session === expectedSession))
      void requestClose.current?.(session);
  }, []);

  useEffect(() => {
    let gone = false;
    let offMessage: (() => void) | undefined;
    let offClose: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The session shown last: the window comes to the front for a new one only. */
    let shown: number | null = null;
    let closingSession: number | null = null;
    const close = async (session: number) => {
      if (gone || shown !== session || closingSession === session) return;
      closingSession = session;
      try {
        // The owner decides whether this session is still open and closes only its current child.
        const { run } = useExportStore.getState();
        const jobId = run?.jobId ?? run?.exportId;
        await send({ type: "close", session, ...(jobId && { jobId }) });
      } catch (error) {
        if (!gone && useExportStore.getState().session === session)
          toast.error("Could not close the export window", {
            description: toIpcError(error).message,
          });
      } finally {
        if (closingSession === session) closingSession = null;
      }
    };
    requestClose.current = close;
    const label = ownLabel();
    const reportFocus = () => tell({ type: "focus", focused: focusedNow() });
    let lastActivity = -Infinity;
    const reportActivity = () => {
      if (shown === null || useLockStore.getState().status === "locked") return;
      const now = Date.now();
      if (now - lastActivity < 250) return;
      lastActivity = now;
      tell({ type: "activity", session: shown });
    };
    const activityOptions = { capture: true, passive: true } as const;
    for (const event of ACTIVITY_EVENTS)
      window.addEventListener(event, reportActivity, activityOptions);
    window.addEventListener("focus", reportFocus);
    window.addEventListener("blur", reportFocus);
    document.addEventListener("visibilitychange", reportFocus);
    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      if (gone) return;
      const win = getCurrentWindow();
      // A reloaded window can get a snapshot before it announces readiness. Start the fallback
      // timer before listening so even that first successful show can clear it.
      timer = setTimeout(() => void win.destroy().catch(() => undefined), 5000);
      offMessage = await listenWindowEvent("export:message", ({ child, message }) => {
        if (
          gone ||
          child !== label ||
          !message ||
          typeof message !== "object" ||
          !("type" in message) ||
          message.type !== "snapshot"
        )
          return;
        const snapshot = message as ExportSnapshot;
        if (snapshot.sequence <= lastSequence.current) return;
        lastSequence.current = snapshot.sequence;
        useConnectionsStore.setState({
          byId: { [snapshot.target.connectionId]: snapshot.connection },
          order: [snapshot.target.connectionId],
          activeId: snapshot.target.connectionId,
        });
        const request = pending.current;
        const currentRequest = request?.session === snapshot.session ? request : null;
        const runningJobId = snapshot.run?.jobId ?? snapshot.run?.exportId;
        const declined = currentRequest && currentRequest.exportId === snapshot.declinedExportId;
        if (
          request !== currentRequest ||
          declined ||
          (currentRequest &&
            (currentRequest.exportId === runningJobId ||
              currentRequest.exportId === snapshot.settledExportId))
        )
          pending.current = null;
        // The owner can send the dismissed error again while it processes the format change.
        const dismissed = dismissedOwnerError.current;
        const wasDismissed =
          dismissed?.session === snapshot.session && dismissed.revision === snapshot.errorRevision;
        if (!wasDismissed) dismissedOwnerError.current = null;
        const nextOwnerError = wasDismissed ? null : snapshot.error;
        useExportStore.setState((s) => {
          // An error of this window's own (building the request, sending it) stays up until the
          // owner has one to show, or the session changes.
          const own =
            snapshot.session === s.session && s.error !== ownerError.current.message
              ? s.error
              : null;
          return {
            open: true,
            session: snapshot.session,
            target: snapshot.target,
            tablesDraft: snapshot.tablesDraft,
            tablesRecovery: snapshot.tablesRecovery ?? null,
            run: pending.current !== null ? s.run : snapshot.run,
            error:
              nextOwnerError ??
              (declined ? "The workspace is busy. Try starting the export again." : own),
          };
        });
        ownerError.current = { message: nextOwnerError, revision: snapshot.errorRevision };
        // Progress and other updates leave the focus where the user put it.
        if (shown !== snapshot.session) {
          shown = snapshot.session;
          setReady(true);
          void win.show().then(
            () => {
              if (gone || shown !== snapshot.session) return;
              if (timer) clearTimeout(timer);
              tell({ type: "shown" });
              void win.setFocus().catch(() => undefined);
            },
            () => {
              if (!gone && shown === snapshot.session) void win.destroy().catch(() => undefined);
            },
          );
        }
      });
      if (gone) {
        offMessage();
        return;
      }
      offClose = await win.onCloseRequested(async (event) => {
        event.preventDefault();
        if (gone) return;
        if (shown === null) {
          await win.destroy().catch(() => undefined);
          return;
        }
        await close(useExportStore.getState().session);
      });
      if (gone) {
        offMessage();
        offClose();
        return;
      }
      await send({ type: "ready" });
      reportFocus();
    })().catch((error: unknown) => console.warn("[export] child startup failed", error));
    return () => {
      gone = true;
      requestClose.current = null;
      window.removeEventListener("focus", reportFocus);
      window.removeEventListener("blur", reportFocus);
      for (const event of ACTIVITY_EVENTS)
        window.removeEventListener(event, reportActivity, activityOptions);
      document.removeEventListener("visibilitychange", reportFocus);
      if (timer) clearTimeout(timer);
      offMessage?.();
      offClose?.();
    };
  }, []);

  // File ▸ Close (⌘W) with this window focused closes it, not a tab of the workspace behind.
  useAction("tab.close", askToClose);
  useAction("settings.open", windowsChrome ? askForSettings : null);
  useEffect(() => {
    if (!windowsChrome) return;
    return attachQuitShortcut(window, {
      ownTitleBar: true,
      isDirty: () => false,
      fallback: () => undefined,
    });
  }, []);

  // Escape closes the form like the dialog it replaces; a running export keeps its progress up
  // (Cancel Export is the way out), and an open menu or popover takes the key first. ⌘/Ctrl+Enter
  // exports wherever the focus is: a window, unlike a dialog, starts with it on the page. Neither
  // while the window is locked.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      if (useLockStore.getState().status === "locked") return;
      if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
        const form = document.querySelector("form");
        // Inside the form its own handler submits.
        if (!form || (event.target instanceof Node && form.contains(event.target))) return;
        event.preventDefault();
        form.requestSubmit();
        return;
      }
      if (event.key !== "Escape" || useExportStore.getState().run) return;
      event.preventDefault();
      askToClose();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [askToClose]);

  const startRequest = (
    message: Extract<ChildMessage, { type: "run" | "retry" }>,
    exportId: string,
    connectionId: string,
    path: string,
  ) => {
    if (pending.current !== null || useExportStore.getState().run) return;
    const request = { session, exportId };
    pending.current = request;
    // The owner's progress takes over when it accepts the request.
    useExportStore.setState({
      error: null,
      run: {
        exportId,
        connectionId,
        path,
        startedAt: Date.now(),
        expectedRows: null,
        rows: 0,
        bytes: 0,
        cancelling: false,
      },
    });
    void send(message).catch((error: unknown) => {
      if (pending.current !== request) return;
      pending.current = null;
      useExportStore.setState({ run: null, error: String(error) });
    });
  };

  const actions: TablesExportActions = {
    close: () => askToClose(session),
    dismissError: (error) => {
      const owner = ownerError.current;
      if (!dismissTablesExportError(session, error) || owner.message !== error) return;
      dismissedOwnerError.current = { session, revision: owner.revision };
      tell({ type: "dismissError", session, error, errorRevision: owner.revision });
    },
    cancel: (jobId) => {
      const current = useExportStore.getState();
      if (
        current.session !== session ||
        (current.run?.jobId ?? current.run?.exportId) !== jobId ||
        current.run?.cancelling
      )
        return;
      const request = pending.current;
      const beforeAcceptance = request?.session === session && request.exportId === jobId;
      void send({
        type: "cancel",
        session,
        jobId,
        ...(beforeAcceptance && { beforeAcceptance: true }),
      }).catch((error: unknown) => {
        const latest = useExportStore.getState();
        if (
          latest.session === session &&
          (latest.run?.jobId ?? latest.run?.exportId) === jobId &&
          !latest.run?.cancelling
        )
          toast.error("Could not cancel the export", { description: toIpcError(error).message });
      });
    },
    single: (connectionId, table) => tell({ type: "single", session, connectionId, table }),
    run: (connectionId, reqs, labels, review) => {
      const first = reqs[0];
      if (first)
        startRequest(
          { type: "run", session, connectionId, reqs, labels, review },
          first.exportId,
          connectionId,
          first.target,
        );
    },
    retry: (recoveryId) => {
      if (!target || useExportStore.getState().tablesRecovery?.id !== recoveryId) return;
      const exportId = crypto.randomUUID();
      startRequest(
        { type: "retry", session, recoveryId, exportId },
        exportId,
        target.connectionId,
        "",
      );
    },
  };
  return (
    <div
      className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden"
      style={locked ? { visibility: "hidden" } : undefined}
    >
      {ready && target?.source.kind === "tables" && (
        <Dialog open modal={false}>
          <TablesExportForm
            key={session}
            target={target}
            actions={actions}
            onDraftChange={tellDraft}
          />
        </Dialog>
      )}
      {/* The user's preferences, theme, fonts and colours, as in the workspace it belongs to. */}
      <AppearanceHost />
      <LockHost manageIdle={false} />
    </div>
  );
}

function askForSettings(): void {
  if (useLockStore.getState().status !== "locked")
    tell({ type: "settings", session: useExportStore.getState().session });
}
