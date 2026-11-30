import { useEffect, useRef, useState } from "react";
import { Dialog } from "@/components/ui/dialog";
import { AppearanceHost } from "@/features/appearance";
import { LockHost } from "@/features/lock/LockHost";
import { ACTIVITY_EVENTS } from "@/features/lock/idle";
import { useLockStore } from "@/features/lock/store";
import { useAction } from "@/features/palette/actions";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";
import { PrefsLoader } from "@/features/settings/SettingsPanel";
import { attachQuitShortcut } from "@/hooks/useUnsavedGuard";
import { ipc } from "@/lib/ipc";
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
import { useExportStore } from "./store";

/** This window's label: what the backend pairs with the workspace window that opened it. */
const ownLabel = () => currentWindowLabel() ?? "";
/** To that workspace window (the backend only lets the pair talk). */
const send = (message: ChildMessage) => ipc.windows.exportMessage(ownLabel(), message);
/** The same, for messages nothing waits on (the owner may be closing: then there is no one to tell). */
const tell = (message: ChildMessage) => void send(message).catch(() => undefined);
const tellDraft = (session: number, draft: TablesExportDraft) =>
  tell({ type: "draft", session, draft });

/** Close from the form, Escape or the menu: never while an export runs (Cancel Export first). */
function askToClose(): void {
  const state = useExportStore.getState();
  if (state.run) return;
  tell({ type: "close", session: state.session });
}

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
  /** The session an export was asked for in, until the owner's snapshot shows it running. */
  const pending = useRef<number | null>(null);
  /** The owner's last error: any other one in this window's store is this window's own. */
  const ownerError = useRef<string | null>(null);
  useUiStoreFollowsOtherWindows();
  const target = useExportStore((s) => s.target);
  const session = useExportStore((s) => s.session);
  const locked = useLockStore((s) => s.status === "locked");

  useEffect(() => {
    let gone = false;
    let offMessage: (() => void) | undefined;
    let offClose: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The session shown last: the window comes to the front for a new one only. */
    let shown: number | null = null;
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
      const win = getCurrentWindow();
      offMessage = await listenWindowEvent("export:message", ({ child, message }) => {
        if (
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
        // Running, or the owner moved to another session (it did not take that request).
        if (snapshot.run || (pending.current !== null && pending.current !== snapshot.session))
          pending.current = null;
        useExportStore.setState((s) => {
          // An error of this window's own (building the request, sending it) stays up until the
          // owner has one to show, or the session changes.
          const own =
            snapshot.session === s.session && s.error !== ownerError.current ? s.error : null;
          return {
            open: true,
            session: snapshot.session,
            target: snapshot.target,
            tablesDraft: snapshot.tablesDraft,
            run: pending.current !== null && !snapshot.run ? s.run : snapshot.run,
            error: snapshot.error ?? own,
          };
        });
        ownerError.current = snapshot.error;
        // Progress and other updates leave the focus where the user put it.
        if (!gone && shown !== snapshot.session) {
          shown = snapshot.session;
          setReady(true);
          void win.show().then(
            () => {
              if (timer) clearTimeout(timer);
              if (!gone) {
                tell({ type: "shown" });
                void win.setFocus().catch(() => undefined);
              }
            },
            () => win.destroy().catch(() => undefined),
          );
        }
      });
      offClose = await win.onCloseRequested(async (event) => {
        event.preventDefault();
        const current = useExportStore.getState();
        await send({ type: "close", session: current.session }).catch(() => undefined);
        await win.destroy().catch(() => undefined);
      });
      if (gone) {
        offMessage();
        offClose();
        return;
      }
      // If the owner never responds, destruction lets it use the in-window fallback.
      timer = setTimeout(() => void win.destroy().catch(() => undefined), 5000);
      await send({ type: "ready" });
      reportFocus();
    })().catch((error: unknown) => console.warn("[export] child startup failed", error));
    return () => {
      gone = true;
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
      if (event.defaultPrevented || event.isComposing) return;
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
  }, []);

  const actions: TablesExportActions = {
    close: () => tell({ type: "close", session }),
    cancel: () => tell({ type: "cancel", session }),
    single: (connectionId, table) => tell({ type: "single", session, connectionId, table }),
    run: (connectionId, reqs, labels) => {
      const first = reqs[0];
      if (!first || pending.current !== null) return;
      pending.current = session;
      // Shown at once; the owner's snapshots take over once it runs.
      useExportStore.setState({
        error: null,
        run: {
          exportId: first.exportId,
          connectionId,
          path: first.target,
          startedAt: Date.now(),
          expectedRows: null,
          rows: 0,
          bytes: 0,
          cancelling: false,
        },
      });
      void send({ type: "run", session, connectionId, reqs, labels }).catch((error: unknown) => {
        pending.current = null;
        useExportStore.setState({ run: null, error: String(error) });
      });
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
      <PrefsLoader />
      <AppearanceHost />
      <LockHost manageIdle={false} />
    </div>
  );
}

function askForSettings(): void {
  if (useLockStore.getState().status !== "locked")
    tell({ type: "settings", session: useExportStore.getState().session });
}
