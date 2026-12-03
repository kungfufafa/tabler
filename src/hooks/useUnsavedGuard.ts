import { useEffect } from "react";
import { useResultsStore } from "@/features/results/store";
import { useStructureStore } from "@/features/structure/store";
import { ipc, isTauri } from "@/lib/ipc";
import { broadcastEvent, listenEvent } from "@/lib/ipc/events";
import { comboFromEvent, isMac } from "@/lib/keys/combo";
import { windowsChrome } from "@/lib/platform";
import { useQueryTabsStore } from "@/stores/queryTabs";
import { hasUnsaved, subscribeWindowWork, useTabsStore } from "@/stores/tabs";
import { useTableTabsStore } from "@/stores/tableTabs";

type Unlisten = () => void | Promise<void>;

/** The slice of Tauri's `Window` the guard needs (injectable for tests). */
export interface GuardedWindow {
  onCloseRequested: (handler: (event: { preventDefault: () => void }) => void) => Promise<Unlisten>;
  close: () => Promise<void>;
}

export interface WindowCloseGuard {
  /** Closes the window for real, bypassing the guard (after the user chose to discard). */
  closeNow: () => Promise<void>;
  dispose: () => void;
}

/**
 * Keeps a `closeRequested` listener on the native window only while something is unsaved.
 *
 * Tauri prevents the native close whenever a JS listener exists and expects JS to call
 * `destroy()`, which needs an extra capability. Attaching on demand (and always handling the close
 * ourselves) means a clean window closes natively, and a confirmed close detaches the listener and
 * calls `close()` again (covered by `core:window:allow-close`).
 */
export function createWindowCloseGuard(
  win: GuardedWindow,
  opts: {
    isDirty: () => boolean;
    /** Asks the user; returns true when the window may close right away. */
    request: () => boolean;
    subscribe: (onChange: () => void) => () => void;
  },
): WindowCloseGuard {
  let listener: Promise<Unlisten> | null = null;
  let disposed = false;
  let closing = false;

  const attach = () => {
    if (listener) return;
    listener = win
      .onCloseRequested((event) => {
        event.preventDefault();
        if (closing) return;
        if (opts.request()) void closeNow();
      })
      .catch(() => () => {});
  };
  const detach = async () => {
    const pending = listener;
    listener = null;
    if (pending) await (await pending)();
  };
  const sync = () => {
    if (disposed || closing) return;
    if (opts.isDirty()) attach();
    else void detach();
  };
  const closeNow = async () => {
    closing = true;
    try {
      await detach();
      await win.close();
    } catch {
      // The window stayed open: re-arm the guard.
      closing = false;
      sync();
    }
  };

  const unsubscribe = opts.subscribe(sync);
  sync();
  return {
    closeNow,
    dispose: () => {
      disposed = true;
      unsubscribe();
      void detach();
    },
  };
}

/** Browser / mock mode: let the browser show its own "Leave site?" prompt. */
export function attachBeforeUnload(
  target: Window,
  isDirty: () => boolean = hasUnsaved,
): () => void {
  const onBeforeUnload = (e: BeforeUnloadEvent) => {
    if (!isDirty()) return;
    e.preventDefault();
    e.returnValue = "";
  };
  target.addEventListener("beforeunload", onBeforeUnload);
  return () => target.removeEventListener("beforeunload", onBeforeUnload);
}

/**
 * macOS ⌘Q while something is unsaved: WKWebView offers key equivalents to the page first, and a
 * prevented keydown keeps the menu from firing, so ⌘Q is swallowed here and does what the menu's
 * "Quit Tabler" does: it tells every window (`app:quit-requested`), so each runs
 * `handleQuitRequest` (a clean window answers `quit_app`, a dirty one opens its dialog) and the
 * backend's quit handshake decides when the app exits. Closing only this window instead would leave
 * the app running when Discard is chosen with other windows open. A clean window lets the key
 * through to the menu.
 *
 * The app menu's "Quit Tabler" is a custom item (not NSApp `terminate:`, which exits without any
 * `CloseRequested`): it emits `app:quit-requested`, handled by `handleQuitRequest` with the same
 * dialog, and the backend turns exit requests made while the window is open into that event too.
 * Quit from the Dock (and logout / shutdown) sends `terminate:`; the backend adds the
 * `applicationShouldTerminate:` that tao 0.37 lacks and, while `createUnsavedReporter` says
 * something is unsaved, cancels it and emits `app:quit-requested` as well (see docs/qa-macos.md).
 *
 * `ownTitleBar` (Windows and Linux): Ctrl+Q, also in a clean window. Neither OS fires the
 * accelerators of the hidden native menu (`own_title_bar`), so the key would do nothing otherwise.
 * It matches the typed Q (`key`, like a menu accelerator), not the physical key: on AZERTY the
 * physical Q key types A. A layout that types a non-Latin letter there (Cyrillic `й`) falls back
 * to the physical Q key, as GTK does; punctuation there (Dvorak `'`) is not Q.
 */
export function attachQuitShortcut(
  target: Pick<Window, "addEventListener" | "removeEventListener">,
  opts: {
    isDirty: () => boolean;
    /** Sends `app:quit-requested` to every window, the way the native Quit item does. */
    broadcast?: () => Promise<void>;
    /** When the broadcast failed: this window handles the quit alone. */
    fallback?: () => void;
    ownTitleBar?: boolean;
  },
): () => void {
  const broadcast = opts.broadcast ?? (() => broadcastEvent("app:quit-requested", null));
  const fallback = opts.fallback ?? (() => handleQuitRequest());
  const isQuit = (e: KeyboardEvent) =>
    opts.ownTitleBar
      ? e.ctrlKey &&
        !e.shiftKey &&
        !e.altKey &&
        !e.metaKey &&
        (e.key.toLowerCase() === "q" ||
          (/^\p{L}$/u.test(e.key) && !/^[a-z]$/i.test(e.key) && e.code === "KeyQ"))
      : comboFromEvent(e, true) === "Mod+Q" && opts.isDirty();
  const onKeyDown = (e: KeyboardEvent) => {
    if (!isQuit(e)) return;
    e.preventDefault();
    e.stopPropagation();
    void broadcast().catch(fallback);
  };
  target.addEventListener("keydown", onKeyDown, { capture: true });
  return () => target.removeEventListener("keydown", onKeyDown, { capture: true });
}

/**
 * Brings this window to the front (a quit asked its user something while another window, or none,
 * had the focus): un-minimises, shows and focuses it, each step best effort. Tauri only.
 */
export async function bringWindowForward(): Promise<void> {
  if (!isTauri()) return;
  let win: Awaited<ReturnType<typeof tauriWindow>>;
  try {
    win = await tauriWindow();
  } catch {
    return;
  }
  for (const step of [() => win.unminimize(), () => win.show(), () => win.setFocus()]) {
    try {
      await step();
    } catch {
      // Best effort: the dialog is up whether or not the window came forward.
    }
  }
}

/**
 * Answers the backend's `app:quit-requested`: acknowledges it (so the backend does not take a
 * later request for a hung renderer's), then quits right away when nothing is unsaved, otherwise
 * opens the unsaved-changes dialog (kind "window"), whose Discard closes the window; the backend
 * then lets the app exit because no window is left. The window that asks is brought forward: the
 * request goes to every window, so it may be a background one whose dialog nobody sees.
 */
export function handleQuitRequest(
  request: () => boolean = () => useTabsStore.getState().requestWindowClose(),
  quit: () => Promise<void> = ipc.app.quit,
  acknowledge: () => Promise<void> = () => ipc.app.setUnsaved(hasUnsaved()),
  bringForward: () => Promise<void> = bringWindowForward,
): void {
  void acknowledge().catch(() => undefined);
  if (request()) {
    quitAsked = false;
    void quit().catch(() => undefined);
  } else {
    quitAsked = true;
    void bringForward().catch(() => undefined);
  }
}

/**
 * A quit is waiting on this window (`handleQuitRequest` could not answer right away): its dialog
 * is up, or its auto-saved query text is being written. Closing the window then answers the quit
 * (`closeWindowNow`), so the last workspace window does not give way to the Welcome window.
 */
let quitAsked = false;

/** The user kept their work: the quit this window was asked for is off. */
export function forgetQuitRequest(): void {
  quitAsked = false;
}

/**
 * Keeps the backend told whether anything is unsaved (`ipc.app.setUnsaved`), so a Dock / system
 * quit with nothing to lose is answered right away instead of waiting on (and cancelling a logout
 * for) the renderer. Returns the sync function: call it on every store change; it only reports
 * changes, and retries after a failed report.
 */
export function createUnsavedReporter(
  isDirty: () => boolean,
  report: (unsaved: boolean) => Promise<void>,
): () => void {
  let reported: boolean | null = null;
  return () => {
    const unsaved = isDirty();
    if (unsaved === reported) return;
    reported = unsaved;
    void report(unsaved).catch(() => {
      if (reported === unsaved) reported = null;
    });
  };
}

let activeGuard: WindowCloseGuard | null = null;

/**
 * Called by the unsaved-changes dialog once the user chose to discard and quit. During a quit it
 * tells the backend first that this window is ready (`quit_app`), so the app exits instead of
 * showing the Welcome window in place of the last workspace window.
 */
export async function closeWindowNow(quit: () => Promise<void> = ipc.app.quit): Promise<void> {
  if (quitAsked) {
    quitAsked = false;
    await quit().catch(() => undefined);
  }
  await activeGuard?.closeNow();
}

async function tauriWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

/**
 * File ▸ Close / ⌘W with no tab to close: asks this window to close, like its red button. The
 * native close request goes through the guard above (installed while something is unsaved), so a
 * window holding unsaved work shows the unsaved-changes dialog first; a clean one just closes.
 * Resolves with false when there is no window to close (the browser mock) or it could not be asked.
 */
export async function requestWindowClose(
  close: () => Promise<void> = async () => (await tauriWindow()).close(),
): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    await close();
    return true;
  } catch (e) {
    console.warn("[window] could not close the window", e);
    return false;
  }
}

/**
 * Every store `hasUnsaved` reads: tabs (dirty query tabs), staged rows and staged DDL, and the
 * window-level work (the standalone SQL Viewer).
 */
export const subscribeUnsaved = (onChange: () => void) => {
  const a = useTabsStore.subscribe(onChange);
  const b = useTableTabsStore.subscribe(onChange);
  const c = useStructureStore.subscribe(onChange);
  const d = useResultsStore.subscribe(onChange);
  const e = subscribeWindowWork(onChange);
  // A run starting or finishing changes whether a query tab counts (`registerRunningSource`).
  const f = useQueryTabsStore.subscribe(onChange);
  return () => {
    a();
    b();
    c();
    d();
    e();
    f();
  };
};

/**
 * Guards closing the window while tabs hold unsaved work: in Tauri the close is intercepted and the
 * shared unsaved-changes dialog asks; in the browser a `beforeunload` prompt is used. Mount once.
 */
export function useUnsavedGuard(): void {
  useEffect(() => {
    if (!isTauri()) return attachBeforeUnload(window);
    const guard = createWindowCloseGuard(
      {
        onCloseRequested: async (handler) => (await tauriWindow()).onCloseRequested(handler),
        close: async () => (await tauriWindow()).close(),
      },
      {
        isDirty: hasUnsaved,
        request: () => useTabsStore.getState().requestWindowClose(),
        subscribe: subscribeUnsaved,
      },
    );
    activeGuard = guard;
    const reportUnsaved = createUnsavedReporter(hasUnsaved, ipc.app.setUnsaved);
    const unsubscribeReport = subscribeUnsaved(reportUnsaved);
    reportUnsaved();
    const detachQuit =
      isMac || windowsChrome
        ? attachQuitShortcut(window, { isDirty: hasUnsaved, ownTitleBar: windowsChrome })
        : undefined;
    let unlistenQuit: (() => void) | undefined;
    let disposed = false;
    void listenEvent("app:quit-requested", () => handleQuitRequest()).then((u) => {
      if (disposed) u();
      else unlistenQuit = u;
    });
    return () => {
      disposed = true;
      unlistenQuit?.();
      unsubscribeReport();
      detachQuit?.();
      guard.dispose();
      if (activeGuard === guard) activeGuard = null;
    };
  }, []);
}
