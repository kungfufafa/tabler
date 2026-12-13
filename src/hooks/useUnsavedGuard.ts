import { useEffect } from "react";
import { toast } from "sonner";
import { create } from "zustand";
import {
  blockWhileWindowCommitting,
  hasCommitInProgress,
  useCommitStore,
} from "@/features/commit/store";
import { pauseFileAutoSavesForClose } from "@/features/editor/fileAutoSave";
import { useSplitStore } from "@/features/editor/split";
import { useResultsStore } from "@/features/results/store";
import { useStructureStore } from "@/features/structure/store";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import { ipc, isTauri } from "@/lib/ipc";
import { listenForQuitRequests } from "@/lib/ipc/events";
import { comboFromEvent, isMac } from "@/lib/keys/combo";
import { windowsChrome } from "@/lib/platform";
import { getPrefs } from "@/stores/prefs";
import { useQueryTabsStore } from "@/stores/queryTabs";
import {
  hasUnsaved,
  saveSessionBeforeClose,
  subscribeWindowWork,
  useTabsStore,
  type CloseRequest,
} from "@/stores/tabs";
import { useTableTabsStore } from "@/stores/tableTabs";

type Unlisten = () => void | Promise<void>;
type CloseHandler = (event: { preventDefault: () => void }) => void;

/** The slice of Tauri's `Window` the guard needs (injectable for tests). */
export interface GuardedWindow {
  onCloseRequested: (handler: CloseHandler) => Promise<Unlisten>;
  prepareClose: () => Promise<void>;
  destroy: () => Promise<void>;
}

export interface WindowCloseGuard {
  /** Waits for the listener to protect any unsaved work that is present now. */
  ensureReady: () => Promise<boolean>;
  /** Pins the native listener for an explicit close, even when no work is dirty yet. */
  requestClose: () => Promise<boolean>;
  /** Revalidates the approved work after close preparation. False means the attempt failed. */
  closeNow: (revalidate?: () => boolean) => Promise<boolean>;
  dispose: () => void;
}

export const WINDOW_CLOSE_PREPARE_TIMEOUT_MS = 2_000;

interface CloseAttempt {
  revalidate: (() => boolean) | undefined;
  timeout: ReturnType<typeof setTimeout>;
  result: Promise<boolean>;
  resolve: (handled: boolean) => void;
}

/**
 * Keeps a `closeRequested` listener while work needs protection or a close is preparing.
 *
 * Explicit closes save the frame and recheck the work after their own acknowledgement. The
 * untagged native event handles OS close requests independently of those acknowledgements.
 */
export function createWindowCloseGuard(
  win: GuardedWindow,
  opts: {
    isDirty: () => boolean;
    /** Asks the user; returns true when the window may close right away. */
    request: () => boolean;
    /** Waits for the session checkpoint or an explicit approval to close without it. */
    checkpoint?: () => Promise<boolean>;
    subscribe: (onChange: () => void) => () => void;
  },
): WindowCloseGuard {
  let listener: Promise<Unlisten | null> | null = null;
  let disposed = false;
  let closing = false;
  let closeAttempt: CloseAttempt | null = null;

  const attach = () => {
    if (listener) return listener;
    const pending = win
      .onCloseRequested((event) => {
        event.preventDefault();
        if (listener !== pending || disposed || closing || closeAttempt) return;
        if (opts.checkpoint) void startClose(opts.request, opts.checkpoint);
        else if (opts.request()) void destroyApproved();
      })
      .catch(() => {
        if (listener === pending) listener = null;
        return null;
      });
    listener = pending;
    return pending;
  };
  const detach = async () => {
    const pending = listener;
    listener = null;
    try {
      if (pending) await (await pending)?.();
    } catch {
      // A stale handler always vetoes the event until the listener can be removed natively.
    }
  };
  const sync = () => {
    if (closeAttempt) return;
    if (disposed) void detach();
    else if (closing) return;
    else if (opts.checkpoint || opts.isDirty()) attach();
    else void detach();
  };
  const finishClose = (attempt: CloseAttempt, handled = false) => {
    if (closeAttempt !== attempt) return;
    closeAttempt = null;
    clearTimeout(attempt.timeout);
    attempt.resolve(handled);
    sync();
  };
  const destroyApproved = async (attempt?: CloseAttempt, checkpoint?: () => Promise<boolean>) => {
    closing = true;
    let handled = false;
    let destroyed = false;
    try {
      if (attempt?.revalidate?.() === false) {
        handled = true;
        return;
      }
      // A checkpoint failure can ask the user. Check the live work again after the wait.
      if (checkpoint && (!(await checkpoint()) || disposed || !opts.request())) {
        handled = !disposed;
        return;
      }
      if (!disposed) {
        await win.destroy();
        handled = true;
        destroyed = true;
      }
    } catch {
      // A failed native close can be retried.
    } finally {
      if (!destroyed) closing = false;
      if (attempt) finishClose(attempt, handled);
      else sync();
    }
  };
  const startClose = (
    revalidate?: () => boolean,
    checkpoint?: () => Promise<boolean>,
  ): Promise<boolean> => {
    if (disposed) return Promise.resolve(false);
    if (closeAttempt) return closeAttempt.result;
    if (closing) return Promise.resolve(false);
    let resolve!: (handled: boolean) => void;
    const result = new Promise<boolean>((done) => {
      resolve = done;
    });
    const attempt: CloseAttempt = {
      revalidate,
      timeout: setTimeout(() => finishClose(attempt), WINDOW_CLOSE_PREPARE_TIMEOUT_MS),
      result,
      resolve,
    };
    closeAttempt = attempt;
    void attach().then(async (unlisten) => {
      if (closeAttempt !== attempt) return;
      if (!unlisten) return finishClose(attempt);
      try {
        await win.prepareClose();
      } catch {
        finishClose(attempt);
        return;
      }
      if (closeAttempt !== attempt) return;
      clearTimeout(attempt.timeout);
      await destroyApproved(attempt, checkpoint);
    });
    return result;
  };

  const unsubscribe = opts.subscribe(sync);
  sync();
  return {
    ensureReady: async () => {
      if (disposed || closing || closeAttempt) return false;
      if (!opts.isDirty()) return true;
      attach();
      const pending = listener;
      const unlisten = await pending;
      return !!unlisten && pending === listener && !disposed && !closing && !closeAttempt;
    },
    requestClose: () => startClose(opts.request, opts.checkpoint),
    closeNow: (revalidate) => startClose(revalidate),
    dispose: () => {
      disposed = true;
      unsubscribe();
      if (closeAttempt) finishClose(closeAttempt);
      else sync();
    },
  };
}

/** Retains the native close guard after staged work clears and its commit is still settling. */
function hasCloseWork(): boolean {
  return hasCommitInProgress() || hasUnsaved();
}

/** Browser / mock mode: let the browser show its own "Leave site?" prompt. */
export function attachBeforeUnload(
  target: Window,
  isDirty: () => boolean = hasCloseWork,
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
  const broadcast = opts.broadcast ?? ipc.app.requestQuit;
  const fallback = opts.fallback ?? (() => void requestWindowClose());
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
    if (!e.repeat) void broadcast().catch(fallback);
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
 * Reports work so the native quit knows the renderer answered. A clean window agrees to this
 * attempt after its report. A window with work brings the guard forward and finishes via the
 * normal guarded close once its work has been saved or discarded.
 */
export function handleQuitRequest(
  attempt: string,
  request: () => boolean = () => useTabsStore.getState().requestWindowClose(),
  quit: (attempt: string) => Promise<void> = ipc.app.quit,
  acknowledge: () => Promise<void> = () => ipc.app.setUnsaved(hasCloseWork()),
  bringForward: () => Promise<void> = bringWindowForward,
): void {
  if (quitCancellation?.id === attempt) {
    void sendQuitCancellation(quitCancellation);
    return;
  }
  if (quitRequest?.id === attempt || cancelledQuits.has(attempt)) return;
  quitRequestGeneration++;
  quitRequest = { id: attempt, previousClose: useTabsStore.getState().closeRequest };
  dismissCheckpointWarning();
  const report = acknowledge();
  if (declineQuitWhileCommitting() || !request()) {
    void report.catch(() => undefined);
    void bringForward().catch(() => undefined);
    return;
  }
  void report
    .then(async () => {
      if (pendingQuitRequest() !== attempt) return;
      const saved = await saveSessionBeforeClose().catch(() => false);
      if (pendingQuitRequest() !== attempt) return;
      if (declineQuitWhileCommitting() || !request()) return bringForward().catch(() => undefined);
      if (saved) return quit(attempt);

      void bringForward().catch(() => undefined);
      const approved = await confirmWithoutCheckpoint("quit", attempt);
      if (pendingQuitRequest() !== attempt) return;
      if (!approved) return cancelPendingQuit();
      if (!declineQuitWhileCommitting() && request()) return quit(attempt);
      return bringForward().catch(() => undefined);
    })
    .catch(() => {
      if (pendingQuitRequest() === attempt) quitRequest = null;
    });
}

interface WorkspaceCheckpointWarning {
  kind: "close" | "quit";
  attempt: string;
  complete(approved: boolean): void;
}

export const useWorkspaceCheckpointWarning = create<{ prompt: WorkspaceCheckpointWarning | null }>(
  () => ({ prompt: null }),
);

function dismissCheckpointWarning(kind?: WorkspaceCheckpointWarning["kind"]): void {
  const prompt = useWorkspaceCheckpointWarning.getState().prompt;
  if (prompt && (kind === undefined || prompt.kind === kind)) prompt.complete(false);
}

function confirmWithoutCheckpoint(
  kind: WorkspaceCheckpointWarning["kind"],
  attempt: string,
): Promise<boolean> {
  return new Promise((resolve) => {
    const prompt: WorkspaceCheckpointWarning = {
      kind,
      attempt,
      complete(approved) {
        if (useWorkspaceCheckpointWarning.getState().prompt !== prompt) return;
        useWorkspaceCheckpointWarning.setState({ prompt: null });
        resolve(approved);
      },
    };
    useWorkspaceCheckpointWarning.setState({ prompt });
  });
}

let quitRequest: { id: string; previousClose: CloseRequest | null } | null = null;
let quitRequestGeneration = 0;
const cancelledQuits = new Set<string>();
interface QuitCancellation {
  id: string;
  sending: boolean;
  failed: boolean;
}
let quitCancellation: QuitCancellation | null = null;

const quitCancellationNotice = (id: string) => `quit-cancellation:${id}`;

function finishQuitCancellation(id: string): void {
  if (quitCancellation?.id !== id) return;
  const { failed } = quitCancellation;
  quitCancellation = null;
  if (failed) toast.dismiss(quitCancellationNotice(id));
}

async function sendQuitCancellation(cancellation: QuitCancellation): Promise<void> {
  if (quitCancellation !== cancellation || cancellation.sending) return;
  cancellation.sending = true;
  try {
    await ipc.windows.cancelQuit(cancellation.id);
    finishQuitCancellation(cancellation.id);
  } catch {
    if (quitCancellation !== cancellation) return;
    cancellation.sending = false;
    cancellation.failed = true;
    toast.error("Could not cancel Quit", {
      id: quitCancellationNotice(cancellation.id),
      description: "Your work is still open. Try cancelling Quit again.",
      action: { label: "Retry", onClick: () => void sendQuitCancellation(cancellation) },
    });
  }
}

export function pendingQuitRequest(): string | null {
  return quitRequest?.id ?? null;
}

/** The user kept their work: the quit this window was asked for is off. */
export function forgetQuitRequest(): string | null {
  const attempt = pendingQuitRequest();
  if (attempt !== null) cancelledQuits.add(attempt);
  quitRequest = null;
  dismissCheckpointWarning("quit");
  return attempt;
}

/** Declines an active quit locally, then delivers its cancellation to the other windows. */
export function cancelPendingQuit(): void {
  const previousClose = quitRequest?.previousClose ?? null;
  const id = forgetQuitRequest();
  if (id === null) return;
  dismissQuitPrompt(previousClose);
  if (quitCancellation) finishQuitCancellation(quitCancellation.id);
  const cancellation = { id, sending: false, failed: false };
  quitCancellation = cancellation;
  void sendQuitCancellation(cancellation);
}

function declineQuitWhileCommitting(): boolean {
  if (!blockWhileWindowCommitting()) return false;
  cancelPendingQuit();
  return true;
}

function dismissQuitPrompt(previous: CloseRequest | null): void {
  const tabs = useTabsStore.getState();
  if (tabs.closeRequest?.kind === "window" && tabs.closeRequest !== previous) tabs.cancelClose();
}

export function handleQuitCancelled(attempt: string): void {
  cancelledQuits.add(attempt);
  finishQuitCancellation(attempt);
  if (quitRequest?.id !== attempt) return;
  const previous = quitRequest.previousClose;
  forgetQuitRequest();
  dismissQuitPrompt(previous);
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

/** The destination cannot take ownership until native close and app quit know about its work. */
export async function ensureNativeUnsavedGuard(): Promise<boolean> {
  if (!isTauri() || !hasCloseWork()) return true;
  try {
    if (!(await activeGuard?.ensureReady())) return false;
    await ipc.app.setUnsaved(hasCloseWork());
    return true;
  } catch {
    return false;
  }
}

/**
 * Finishes a confirmed close after revalidating the approved work. The native Destroyed
 * event counts this window as gone if a quit is still waiting on it.
 */
export async function closeWindowNow(revalidate?: () => boolean): Promise<void> {
  const guard = activeGuard;
  if (!guard) return;
  const attempt = pendingQuitRequest();
  const isCurrent = () =>
    activeGuard === guard && (attempt === null || pendingQuitRequest() === attempt);
  const resumeFileAutoSaves = pauseFileAutoSavesForClose();
  let approved = false;
  let handled = false;
  try {
    handled = await guard.closeNow(() => {
      approved = isCurrent() && !declineQuitWhileCommitting() && revalidate?.() !== false;
      return approved;
    });
    if (!handled && isCurrent()) {
      reportWindowCloseFailure(new Error("The confirmed native close did not complete"));
    }
  } finally {
    if (!approved || !handled) resumeFileAutoSaves();
  }
}

async function tauriWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

function reportWindowCloseFailure(error: unknown): void {
  console.warn("[window] could not close the window", error);
  toast.error(uiText("Could not close the window", resolveUiLocale(getPrefs().uiLanguage)));
}

/**
 * File ▸ Close / ⌘W with no tab to close: asks this window to close, like its red button. The
 * guard is installed before preparation and checks the current work after it completes.
 * Resolves with false when there is no window to close (the browser mock) or it could not be asked.
 */
export async function requestWindowClose(): Promise<boolean> {
  if (!isTauri() || blockWhileWindowCommitting()) return false;
  try {
    if (!activeGuard) throw new Error("The close guard is unavailable");
    if (!(await activeGuard.requestClose()))
      throw new Error("The native close request did not complete");
    return true;
  } catch (error) {
    reportWindowCloseFailure(error);
    return false;
  }
}

/**
 * Every store the close guard reads, including commit settlement and work outside the tab bar.
 */
export const subscribeUnsaved = (onChange: () => void) => {
  const a = useTabsStore.subscribe(onChange);
  const b = useTableTabsStore.subscribe(onChange);
  const c = useStructureStore.subscribe(onChange);
  const d = useResultsStore.subscribe(onChange);
  const e = subscribeWindowWork(onChange);
  // A run starting or finishing changes whether a query tab counts (`registerRunningSource`).
  const f = useQueryTabsStore.subscribe(onChange);
  const g = useSplitStore.subscribe((next, previous) => {
    if (next.drafts !== previous.drafts || next.open !== previous.open) onChange();
  });
  const h = useCommitStore.subscribe((next, previous) => {
    if (next.committing !== previous.committing || next.restoreHolds !== previous.restoreHolds)
      onChange();
  });
  return () => {
    a();
    b();
    c();
    d();
    e();
    f();
    g();
    h();
  };
};

/**
 * Guards closing the window while tabs hold unsaved work: in Tauri the close is intercepted and the
 * shared unsaved-changes dialog asks; in the browser a `beforeunload` prompt is used. A form can
 * supply its own confirmation for a manual close. App Quit still uses the shared dialog. Mount once.
 */
export function useUnsavedGuard(requestClose?: () => boolean, checkpointWindowClose = false): void {
  useEffect(() => {
    if (!isTauri()) return attachBeforeUnload(window);
    let owner: Awaited<ReturnType<typeof tauriWindow>> | null = null;
    const checkpoint = async (): Promise<boolean> => {
      const generation = quitRequestGeneration;
      // A newer app Quit supersedes this local close, even if another window then cancels Quit.
      const current = (): boolean =>
        activeGuard === guard &&
        pendingQuitRequest() === null &&
        quitRequestGeneration === generation;
      if (!current()) return false;
      const saved = await saveSessionBeforeClose().catch(() => false);
      if (!current()) return false;
      const approved = saved || (await confirmWithoutCheckpoint("close", crypto.randomUUID()));
      return approved && current();
    };
    const guard = createWindowCloseGuard(
      {
        onCloseRequested: async (handler) => {
          owner = await tauriWindow();
          return owner.onCloseRequested(handler);
        },
        prepareClose: () => ipc.windows.saveCloseState(),
        destroy: async () => {
          if (!owner) throw new Error("The window is unavailable");
          await owner.destroy();
        },
      },
      {
        isDirty: hasCloseWork,
        request: () =>
          !declineQuitWhileCommitting() &&
          (requestClose ?? useTabsStore.getState().requestWindowClose)(),
        checkpoint: checkpointWindowClose ? checkpoint : undefined,
        subscribe: subscribeUnsaved,
      },
    );
    activeGuard = guard;
    const reportUnsaved = createUnsavedReporter(hasCloseWork, ipc.app.setUnsaved);
    const unsubscribeReport = subscribeUnsaved(reportUnsaved);
    const unsubscribeCommit = useCommitStore.subscribe((next, previous) => {
      if (
        (next.committing !== previous.committing || next.restoreHolds !== previous.restoreHolds) &&
        pendingQuitRequest() !== null
      )
        declineQuitWhileCommitting();
    });
    reportUnsaved();
    const detachQuit =
      isMac || windowsChrome
        ? attachQuitShortcut(window, { isDirty: hasCloseWork, ownTitleBar: windowsChrome })
        : undefined;
    const unlistenQuit = listenForQuitRequests(handleQuitRequest, handleQuitCancelled);
    return () => {
      unlistenQuit();
      unsubscribeReport();
      unsubscribeCommit();
      detachQuit?.();
      guard.dispose();
      if (activeGuard === guard) {
        activeGuard = null;
        forgetQuitRequest();
        dismissCheckpointWarning("close");
      }
    };
  }, [requestClose, checkpointWindowClose]);
}
