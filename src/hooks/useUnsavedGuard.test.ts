/// <reference types="node" />
import { renderHook } from "@testing-library/react";
import { readFileSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { holdRestoreEdits, releaseRestoreEdits, setCommitting } from "@/features/commit/store";
import { useStructureStore } from "@/features/structure/store";
import { ipc } from "@/lib/ipc";
import { listenEvent } from "@/lib/ipc/events";
import { hasUnsaved, setWindowCloseHooks, useTabsStore } from "@/stores/tabs";
import {
  attachBeforeUnload,
  attachQuitShortcut,
  closeWindowNow,
  createUnsavedReporter,
  createWindowCloseGuard,
  forgetQuitRequest,
  handleQuitCancelled,
  handleQuitRequest,
  pendingQuitRequest,
  requestWindowClose,
  subscribeUnsaved,
  useUnsavedGuard,
  useWorkspaceCheckpointWarning,
  WINDOW_CLOSE_PREPARE_TIMEOUT_MS,
  type GuardedWindow,
} from "./useUnsavedGuard";

const nativeWindow = vi.hoisted(() => ({ current: null as GuardedWindow | null }));
vi.mock("@tauri-apps/api/window", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@tauri-apps/api/window")>();
  return {
    ...actual,
    getCurrentWindow: () => nativeWindow.current ?? actual.getCurrentWindow(),
  };
});

type CloseHandler = Parameters<GuardedWindow["onCloseRequested"]>[0];

/** A stand-in for Tauri's window: tracks the close listener like the real event registry. */
function fakeWindow() {
  const handlers = new Set<CloseHandler>();
  const closed = vi.fn();
  const destroy = vi.fn(async () => {
    handlers.clear();
    closed();
  });
  /** An untagged close event from the OS, independent of close preparation. */
  const userCloses = () => {
    if (handlers.size === 0) {
      closed();
      return false;
    }
    let prevented = false;
    for (const handler of [...handlers]) handler({ preventDefault: () => (prevented = true) });
    return prevented;
  };
  const win: GuardedWindow = {
    onCloseRequested: vi.fn(async (h: CloseHandler) => {
      handlers.add(h);
      return async () => {
        handlers.delete(h);
      };
    }),
    prepareClose: vi.fn(async () => {}),
    destroy,
  };
  return {
    win,
    closed,
    destroy,
    listening: () => handlers.size > 0,
    userCloses,
  };
}

function harness(initialDirty: boolean, w = fakeWindow()) {
  let dirty = initialDirty;
  const listeners = new Set<() => void>();
  const request = vi.fn(() => !dirty);
  const guard = createWindowCloseGuard(w.win, {
    isDirty: () => dirty,
    request,
    subscribe: (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
  });
  return {
    ...w,
    guard,
    request,
    setDirty(v: boolean) {
      dirty = v;
      listeners.forEach((l) => l());
    },
  };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

function deferredPrepare() {
  let acknowledge!: () => void;
  const response = new Promise<void>((resolve) => {
    acknowledge = resolve;
  });
  return { response, acknowledge };
}

function installCheckpoint(saveBeforeClose: () => Promise<boolean>) {
  return setWindowCloseHooks({
    hasDraftsToSave: () => false,
    save: () => {},
    closeAfterSave: () => {},
    saveBeforeClose,
  });
}

describe("createWindowCloseGuard", () => {
  it("leaves a clean window alone so it closes natively", async () => {
    const h = harness(false);
    await flush();
    expect(h.listening()).toBe(false);
    expect(h.userCloses()).toBe(false);
    expect(h.closed).toHaveBeenCalledTimes(1);
    h.guard.dispose();
  });

  it("intercepts the close and asks while something is unsaved", async () => {
    const h = harness(false);
    h.setDirty(true);
    await flush();
    expect(h.listening()).toBe(true);
    expect(h.userCloses()).toBe(true);
    expect(h.request).toHaveBeenCalledTimes(1);
    expect(h.closed).not.toHaveBeenCalled();

    h.setDirty(false);
    await flush();
    expect(h.listening()).toBe(false);
    h.guard.dispose();
  });

  it("waits for native listener registration before it confirms the work is guarded", async () => {
    let register!: (unlisten: () => void) => void;
    const registration = new Promise<() => void>((resolve) => {
      register = resolve;
    });
    const guard = createWindowCloseGuard(
      { onCloseRequested: () => registration, prepareClose: vi.fn(), destroy: vi.fn() },
      { isDirty: () => true, request: () => false, subscribe: () => () => undefined },
    );
    const ready = vi.fn();
    const pending = guard.ensureReady().then(ready);
    await flush();
    expect(ready).not.toHaveBeenCalled();
    register(() => undefined);
    await pending;
    expect(ready).toHaveBeenCalledWith(true);
    guard.dispose();
  });

  it("closes for real after the user discards", async () => {
    const h = harness(true);
    await flush();
    await h.guard.closeNow();
    expect(h.win.prepareClose).toHaveBeenCalledTimes(1);
    expect(h.destroy).toHaveBeenCalledTimes(1);
    expect(h.request).not.toHaveBeenCalled();
    expect(h.listening()).toBe(false);
    expect(h.closed).toHaveBeenCalledTimes(1);
    // Store updates after confirming must not re-arm the guard.
    h.setDirty(true);
    await flush();
    expect(h.listening()).toBe(false);
  });

  it("closes right away when the work was saved between the click and the event", async () => {
    const h = harness(true);
    await flush();
    h.request.mockReturnValueOnce(true);
    expect(h.userCloses()).toBe(true);
    await flush();
    expect(h.closed).toHaveBeenCalledTimes(1);
  });

  it("revalidates only after its own close preparation, never on an OS close during it", async () => {
    const h = harness(true);
    const prepare = deferredPrepare();
    vi.mocked(h.win.prepareClose).mockReturnValueOnce(prepare.response);
    const revalidate = vi.fn(() => false);
    const closing = h.guard.closeNow(revalidate);
    await flush();
    expect(h.win.prepareClose).toHaveBeenCalledTimes(1);
    expect(h.listening()).toBe(true);
    expect(revalidate).not.toHaveBeenCalled();

    expect(h.userCloses()).toBe(true);
    expect(h.request).not.toHaveBeenCalled();
    expect(revalidate).not.toHaveBeenCalled();
    expect(h.destroy).not.toHaveBeenCalled();
    prepare.acknowledge();
    expect(await closing).toBe(true);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(h.destroy).not.toHaveBeenCalled();
    expect(h.listening()).toBe(true);
    h.guard.dispose();
  });

  it("keeps the listener pinned when the window becomes clean during preparation", async () => {
    const h = harness(true);
    const prepare = deferredPrepare();
    vi.mocked(h.win.prepareClose).mockReturnValueOnce(prepare.response);
    const revalidate = vi.fn(() => true);
    const closing = h.guard.closeNow(revalidate);
    await flush();
    h.setDirty(false);
    await flush();
    expect(h.listening()).toBe(true);

    prepare.acknowledge();
    await closing;
    expect(h.destroy).toHaveBeenCalledTimes(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(h.closed).toHaveBeenCalledTimes(1);
  });

  it("keeps the registration for an explicit close when the last draft is saved during setup", async () => {
    const w = fakeWindow();
    const nativeListen = vi.mocked(w.win.onCloseRequested).getMockImplementation()!;
    let allowRegistration!: () => void;
    const pendingRegistration = new Promise<void>((resolve) => (allowRegistration = resolve));
    vi.mocked(w.win.onCloseRequested).mockImplementationOnce(async (handler) => {
      await pendingRegistration;
      return nativeListen(handler);
    });
    const h = harness(true, w);
    try {
      const closing = h.guard.requestClose();
      const duplicateApproval = vi.fn(() => true);
      expect(h.guard.requestClose()).toBe(closing);
      expect(h.guard.closeNow(duplicateApproval)).toBe(closing);
      h.setDirty(false);
      await flush();
      expect(h.win.prepareClose).not.toHaveBeenCalled();

      allowRegistration();
      expect(await closing).toBe(true);
      expect(h.win.prepareClose).toHaveBeenCalledOnce();
      expect(h.request).toHaveBeenCalledOnce();
      expect(duplicateApproval).not.toHaveBeenCalled();
      expect(h.destroy).toHaveBeenCalledOnce();
    } finally {
      h.guard.dispose();
    }
  });

  it("pins a listener before preparation even when a clean window had none", async () => {
    const h = harness(false);
    const revalidate = vi.fn(() => true);
    await h.guard.closeNow(revalidate);
    expect(h.win.onCloseRequested).toHaveBeenCalledTimes(1);
    expect(revalidate).toHaveBeenCalledTimes(1);
    expect(h.destroy).toHaveBeenCalledTimes(1);
  });

  it("lets the next close retry when preparation or destroy failed", async () => {
    const h = harness(true);
    vi.mocked(h.win.prepareClose).mockRejectedValueOnce(new Error("close preparation failed"));
    const revalidate = vi.fn(() => true);
    await h.guard.closeNow(revalidate);
    expect(revalidate).not.toHaveBeenCalled();
    expect(h.listening()).toBe(true);

    h.destroy.mockRejectedValueOnce(new Error("destroy failed"));
    await h.guard.closeNow(revalidate);
    expect(h.closed).not.toHaveBeenCalled();
    expect(h.listening()).toBe(true);
    await h.guard.closeNow(revalidate);
    expect(h.closed).toHaveBeenCalledTimes(1);
  });

  it("fails closed when native listener registration fails", async () => {
    const h = harness(false);
    vi.mocked(h.win.onCloseRequested).mockRejectedValueOnce(new Error("listen failed"));
    await h.guard.closeNow();
    expect(h.win.prepareClose).not.toHaveBeenCalled();
    expect(h.destroy).not.toHaveBeenCalled();
    await h.guard.closeNow();
    expect(h.closed).toHaveBeenCalledTimes(1);
  });

  it("asks on the first genuine OS close after a preparation times out", async () => {
    vi.useFakeTimers();
    const h = harness(true);
    try {
      const prepare = deferredPrepare();
      vi.mocked(h.win.prepareClose).mockReturnValueOnce(prepare.response);
      const revalidate = vi.fn(() => true);
      const closing = h.guard.closeNow(revalidate);
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_PREPARE_TIMEOUT_MS);
      expect(await closing).toBe(false);
      expect(h.listening()).toBe(true);

      expect(h.userCloses()).toBe(true);
      expect(h.request).toHaveBeenCalledOnce();
      expect(revalidate).not.toHaveBeenCalled();
      expect(h.destroy).not.toHaveBeenCalled();
      prepare.acknowledge();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.request).toHaveBeenCalledOnce();
      expect(revalidate).not.toHaveBeenCalled();
      expect(h.destroy).not.toHaveBeenCalled();
      await h.guard.closeNow(revalidate);
      expect(h.closed).toHaveBeenCalledTimes(1);
    } finally {
      h.guard.dispose();
      vi.useRealTimers();
    }
  });

  it("closes a now-clean window on the first OS event after an abandoned preparation", async () => {
    vi.useFakeTimers();
    const h = harness(true);
    try {
      const prepare = deferredPrepare();
      vi.mocked(h.win.prepareClose).mockReturnValueOnce(prepare.response);
      const close = h.guard.closeNow();
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_PREPARE_TIMEOUT_MS);
      expect(await close).toBe(false);
      h.setDirty(false);
      await vi.advanceTimersByTimeAsync(0);

      expect(h.userCloses()).toBe(false);
      expect(h.closed).toHaveBeenCalledOnce();
      prepare.acknowledge();
      await vi.advanceTimersByTimeAsync(0);
      expect(h.destroy).not.toHaveBeenCalled();
      expect(h.closed).toHaveBeenCalledOnce();
    } finally {
      h.guard.dispose();
      vi.useRealTimers();
    }
  });

  it("ignores a late preparation while a new approved attempt is pending", async () => {
    vi.useFakeTimers();
    const h = harness(true);
    try {
      const expired = deferredPrepare();
      const current = deferredPrepare();
      vi.mocked(h.win.prepareClose).mockReturnValueOnce(expired.response);
      const expiredApproval = vi.fn(() => true);
      const closing = h.guard.closeNow(expiredApproval);
      await vi.advanceTimersByTimeAsync(WINDOW_CLOSE_PREPARE_TIMEOUT_MS);
      expect(await closing).toBe(false);

      expect(h.listening()).toBe(true);
      expect(await h.guard.requestClose()).toBe(true);
      expect(h.request).toHaveBeenCalledOnce();
      expect(expiredApproval).not.toHaveBeenCalled();
      expect(h.destroy).not.toHaveBeenCalled();

      const newApproval = vi.fn(() => true);
      vi.mocked(h.win.prepareClose).mockReturnValueOnce(current.response);
      const retry = h.guard.closeNow(newApproval);
      await vi.advanceTimersByTimeAsync(0);
      expired.acknowledge();
      await vi.advanceTimersByTimeAsync(0);
      expect(newApproval).not.toHaveBeenCalled();
      expect(expiredApproval).not.toHaveBeenCalled();
      expect(h.destroy).not.toHaveBeenCalled();

      current.acknowledge();
      expect(await retry).toBe(true);
      expect(newApproval).toHaveBeenCalledOnce();
      expect(expiredApproval).not.toHaveBeenCalled();
      expect(h.destroy).toHaveBeenCalledOnce();
    } finally {
      h.guard.dispose();
      vi.useRealTimers();
    }
  });

  it("ignores a preparation acknowledged after disposing its guard", async () => {
    const h = harness(true);
    const prepare = deferredPrepare();
    vi.mocked(h.win.prepareClose).mockReturnValueOnce(prepare.response);
    const revalidate = vi.fn(() => true);
    const closing = h.guard.closeNow(revalidate);
    await flush();
    h.guard.dispose();
    expect(await closing).toBe(false);
    prepare.acknowledge();
    await flush();
    expect(h.listening()).toBe(false);
    expect(revalidate).not.toHaveBeenCalled();
    expect(h.destroy).not.toHaveBeenCalled();
  });

  it("lets a remounted guard handle OS close without reusing an earlier preparation", async () => {
    const window = fakeWindow();
    const first = harness(true, window);
    const prepare = deferredPrepare();
    vi.mocked(window.win.prepareClose).mockReturnValueOnce(prepare.response);
    const oldApproval = vi.fn(() => true);
    const closing = first.guard.closeNow(oldApproval);
    await flush();
    first.guard.dispose();
    expect(await closing).toBe(false);
    const next = harness(true, window);
    try {
      await flush();
      prepare.acknowledge();
      await flush();
      expect(next.request).not.toHaveBeenCalled();
      expect(window.userCloses()).toBe(true);
      expect(oldApproval).not.toHaveBeenCalled();
      expect(next.request).toHaveBeenCalledTimes(1);
      expect(window.destroy).not.toHaveBeenCalled();

      await next.guard.closeNow(() => true);
      expect(window.destroy).toHaveBeenCalledTimes(1);
    } finally {
      next.guard.dispose();
    }
  });

  it("detaches on dispose", async () => {
    const h = harness(true);
    await flush();
    h.guard.dispose();
    await flush();
    expect(h.listening()).toBe(false);
  });
});

describe("attachBeforeUnload", () => {
  const fire = () => {
    const e = new Event("beforeunload", { cancelable: true });
    window.dispatchEvent(e);
    return e.defaultPrevented;
  };

  it("prompts only while something is unsaved", () => {
    let dirty = false;
    const detach = attachBeforeUnload(window, () => dirty);
    expect(fire()).toBe(false);
    dirty = true;
    expect(fire()).toBe(true);
    detach();
    expect(fire()).toBe(false);
  });
});

describe("attachQuitShortcut", () => {
  const press = (init: KeyboardEventInit) => {
    const e = new KeyboardEvent("keydown", { cancelable: true, bubbles: true, ...init });
    document.body.dispatchEvent(e);
    return e.defaultPrevented;
  };
  const cmdQ = { code: "KeyQ", key: "q", metaKey: true };

  function setup(dirty: boolean) {
    const opts = {
      isDirty: vi.fn(() => dirty),
      broadcast: vi.fn(async () => {}),
      fallback: vi.fn(),
    };
    return { opts, detach: attachQuitShortcut(window, opts) };
  }

  afterEach(() => {
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  });

  it("tells every window to quit, like the menu's Quit item, instead of closing this one", () => {
    const { opts, detach } = setup(true);
    expect(press(cmdQ)).toBe(true);
    expect(opts.broadcast).toHaveBeenCalledTimes(1);
    expect(opts.fallback).not.toHaveBeenCalled();
    detach();
    expect(press(cmdQ)).toBe(false);
    expect(opts.broadcast).toHaveBeenCalledTimes(1);
  });

  it("with unsaved work in the tabs: broadcasts once, asks nothing itself, closes nothing", () => {
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
    const id = useTabsStore.getState().newQuery("c1");
    useTabsStore.getState().setDirty(id, true);
    expect(hasUnsaved()).toBe(true);
    const broadcast = vi.fn(async () => {});
    const detach = attachQuitShortcut(window, { isDirty: hasUnsaved, broadcast });
    expect(press(cmdQ)).toBe(true);
    expect(broadcast).toHaveBeenCalledTimes(1);
    // The dialog and the close come from the broadcast's `app:quit-requested` (handleQuitRequest),
    // in every window: not from the key handler.
    expect(useTabsStore.getState().closeRequest).toBeNull();
    expect(useTabsStore.getState().tabs).toHaveLength(1);
    detach();
  });

  it("reaches every window's quit handler through the app:quit-requested event", async () => {
    await ipc.app.activeQuit();
    const heard = vi.fn();
    const unlisten = await listenEvent("app:quit-requested", heard);
    const detach = attachQuitShortcut(window, { isDirty: () => true });
    try {
      expect(press(cmdQ)).toBe(true);
      await vi.waitFor(() => expect(heard).toHaveBeenCalledExactlyOnceWith(expect.any(String)));
      expect(await ipc.app.activeQuit()).toBe(heard.mock.calls[0]?.[0]);
    } finally {
      detach();
      unlisten();
      const attempt = await ipc.app.activeQuit();
      if (attempt !== null) await ipc.windows.cancelQuit(attempt);
    }
  });

  it("handles the quit in this window alone when the broadcast fails", async () => {
    const opts = {
      isDirty: () => true,
      broadcast: vi.fn(async () => Promise.reject(new Error("emit refused"))),
      fallback: vi.fn(),
    };
    const detach = attachQuitShortcut(window, opts);
    expect(press(cmdQ)).toBe(true);
    await vi.waitFor(() => expect(opts.fallback).toHaveBeenCalledTimes(1));
    detach();
  });

  it("lets a clean window quit natively", () => {
    const { opts, detach } = setup(false);
    expect(press(cmdQ)).toBe(false);
    expect(opts.broadcast).not.toHaveBeenCalled();
    detach();
  });

  it("Windows and Linux: Ctrl+Q quits through the broadcast, also from a clean window", () => {
    const opts = {
      isDirty: vi.fn(() => false),
      broadcast: vi.fn(async () => {}),
      ownTitleBar: true,
    };
    const detach = attachQuitShortcut(window, opts);
    expect(press(cmdQ)).toBe(false);
    expect(press({ code: "KeyQ", key: "q", ctrlKey: true })).toBe(true);
    expect(opts.broadcast).toHaveBeenCalledTimes(1);
    // AZERTY: Ctrl+A on the physical Q key selects; Ctrl+Q on the physical A key quits.
    expect(press({ code: "KeyQ", key: "a", ctrlKey: true })).toBe(false);
    expect(press({ code: "KeyA", key: "q", ctrlKey: true })).toBe(true);
    expect(press({ code: "KeyQ", key: "Q", ctrlKey: true, shiftKey: true })).toBe(false);
    // Russian: the physical Q key types й.
    expect(press({ code: "KeyQ", key: "й", ctrlKey: true })).toBe(true);
    // Dvorak: the physical Q key types an apostrophe.
    expect(press({ code: "KeyQ", key: "'", ctrlKey: true })).toBe(false);
    expect(opts.broadcast).toHaveBeenCalledTimes(3);
    detach();
  });

  it("requires a new Ctrl+Q press after Cancel clears the current quit attempt", async () => {
    const shortcut = { code: "KeyQ", key: "q", ctrlKey: true };
    expect(await ipc.app.activeQuit()).toBeNull();
    const heard = vi.fn();
    const unlisten = await listenEvent("app:quit-requested", heard);
    const detach = attachQuitShortcut(window, { isDirty: () => true, ownTitleBar: true });
    try {
      expect(press(shortcut)).toBe(true);
      await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(1));
      const first = await ipc.app.activeQuit();
      expect(first).toBe(heard.mock.calls[0]?.[0]);
      await ipc.windows.cancelQuit(first!);
      expect(await ipc.app.activeQuit()).toBeNull();

      // The owner can receive the held key again as soon as the prompt closes.
      expect(press({ ...shortcut, repeat: true })).toBe(true);
      expect(press({ ...shortcut, repeat: true })).toBe(true);
      expect(await ipc.app.activeQuit()).toBeNull();
      expect(heard).toHaveBeenCalledTimes(1);

      expect(press(shortcut)).toBe(true);
      await vi.waitFor(() => expect(heard).toHaveBeenCalledTimes(2));
      const next = await ipc.app.activeQuit();
      expect(next).toBe(heard.mock.calls[1]?.[0]);
      expect(next).not.toBe(first);
    } finally {
      detach();
      unlisten();
      const attempt = await ipc.app.activeQuit();
      if (attempt !== null) await ipc.windows.cancelQuit(attempt);
    }
  });

  it("ignores other Q combos", () => {
    const { opts, detach } = setup(true);
    expect(press({ code: "KeyQ", key: "q" })).toBe(false);
    expect(press({ ...cmdQ, shiftKey: true })).toBe(false);
    expect(press({ code: "KeyQ", key: "q", ctrlKey: true })).toBe(false);
    expect(opts.broadcast).not.toHaveBeenCalled();
    detach();
  });
});

describe("handleQuitRequest", () => {
  afterEach(() => {
    forgetQuitRequest();
    useWorkspaceCheckpointWarning.setState({ prompt: null });
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  });

  function waitForQuitWarning(attempt: string) {
    return vi.waitFor(() => {
      const { prompt } = useWorkspaceCheckpointWarning.getState();
      expect(prompt?.kind).toBe("quit");
      expect(prompt?.attempt).toBe(attempt);
      return prompt!;
    });
  }

  it("reports before answering the same active attempt from a clean window", async () => {
    const order: string[] = [];
    const acknowledge = vi.fn(async () => void order.push("ack"));
    const quit = vi.fn(async (attempt: string) => void order.push(attempt));
    const request = () => {
      order.push("request");
      return true;
    };
    handleQuitRequest("clean-attempt", request, quit, acknowledge);
    handleQuitRequest("clean-attempt", request, quit, acknowledge);
    expect(order).toEqual(["ack", "request"]);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("clean-attempt"));
    expect(order).toEqual(["ack", "request", "request", "clean-attempt"]);
  });

  it("reports dirty work without approving quit and brings the dialog forward", () => {
    const acknowledge = vi.fn(async () => {});
    const quit = vi.fn(async () => {});
    const focus = vi.fn(async () => {});
    handleQuitRequest("dirty-attempt", () => false, quit, acknowledge, focus);
    expect(acknowledge).toHaveBeenCalledTimes(1);
    expect(quit).not.toHaveBeenCalled();
    expect(focus).toHaveBeenCalledTimes(1);
    expect(pendingQuitRequest()).toBe("dirty-attempt");
  });

  it("reports a pending commit and declines Quit without opening a discard prompt", async () => {
    const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
    const acknowledge = vi.spyOn(ipc.app, "setUnsaved").mockResolvedValue(undefined);
    const request = vi.fn(() => true);
    const quit = vi.fn(async () => {});
    const focus = vi.fn(async () => {});
    setCommitting("c1", true);
    try {
      handleQuitRequest("committing-attempt", request, quit, undefined, focus);
      expect(acknowledge).toHaveBeenCalledExactlyOnceWith(true);
      expect(cancel).toHaveBeenCalledExactlyOnceWith("committing-attempt");
      expect(request).not.toHaveBeenCalled();
      expect(focus).toHaveBeenCalledOnce();
      expect(pendingQuitRequest()).toBeNull();
      await flush();
      expect(quit).not.toHaveBeenCalled();

      setCommitting("c1", false);
      handleQuitRequest("after-commit-attempt", request, quit, undefined, focus);
      await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("after-commit-attempt"));
      expect(acknowledge).toHaveBeenLastCalledWith(false);
    } finally {
      setCommitting("c1", false);
      cancel.mockRestore();
      acknowledge.mockRestore();
    }
  });

  it("declines a clean Quit if a commit starts before its acknowledgement resolves", async () => {
    const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
    const quit = vi.fn(async () => {});
    const request = vi.fn(() => true);
    const focus = vi.fn(async () => {});
    let release!: () => void;
    const acknowledge = () => new Promise<void>((resolve) => (release = resolve));
    handleQuitRequest("acknowledging-before-commit", request, quit, acknowledge, focus);
    setCommitting("c1", true);
    try {
      release();
      await flush();
      expect(cancel).toHaveBeenCalledExactlyOnceWith("acknowledging-before-commit");
      expect(quit).not.toHaveBeenCalled();
      expect(request).toHaveBeenCalledOnce();
      expect(focus).toHaveBeenCalledOnce();
      expect(pendingQuitRequest()).toBeNull();
    } finally {
      setCommitting("c1", false);
      cancel.mockRestore();
    }
  });

  it("does not send readiness after a failed report and allows the same attempt to retry", async () => {
    const quit = vi.fn(async () => {});
    const acknowledge = vi.fn(async () => {}).mockRejectedValueOnce(new Error("gone"));
    handleQuitRequest("retry-attempt", () => true, quit, acknowledge);
    await vi.waitFor(() => expect(pendingQuitRequest()).toBeNull());
    expect(quit).not.toHaveBeenCalled();
    handleQuitRequest("retry-attempt", () => true, quit, acknowledge);
    await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("retry-attempt"));
  });

  it("rechecks work that arrived while the clean report was in flight", async () => {
    const quit = vi.fn(async () => {});
    const focus = vi.fn(async () => {});
    let finish!: () => void;
    const acknowledge = () => new Promise<void>((resolve) => void (finish = resolve));
    let dirty = false;
    handleQuitRequest("new-draft-attempt", () => !dirty, quit, acknowledge, focus);
    dirty = true;
    finish();
    await vi.waitFor(() => expect(focus).toHaveBeenCalledTimes(1));
    expect(quit).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "waits for the clean session checkpoint before agreeing to Quit (canceled: %s)",
    async (canceled) => {
      let finish!: (saved: boolean) => void;
      const saveBeforeClose = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
      const uninstall = installCheckpoint(saveBeforeClose);
      const attempt = `session-checkpoint-quit-${canceled}`;
      const quit = vi.fn(async () => {});
      try {
        handleQuitRequest(
          attempt,
          () => true,
          quit,
          async () => {},
        );
        await vi.waitFor(() => expect(saveBeforeClose).toHaveBeenCalledOnce());
        expect(quit).not.toHaveBeenCalled();
        if (canceled) handleQuitCancelled(attempt);
        finish(true);
        if (canceled) {
          await flush();
          expect(quit).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith(attempt));
        }
        expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
      } finally {
        finish?.(true);
        uninstall();
      }
    },
  );

  it("keeps a clean window open after checkpoint failure and allows a fresh Quit", async () => {
    const save = vi.fn(async () => true).mockResolvedValueOnce(false);
    const uninstall = installCheckpoint(save);
    const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
    const quit = vi.fn(async () => {});
    try {
      const attempt = "checkpoint-cancel";
      handleQuitRequest(
        attempt,
        () => true,
        quit,
        async () => {},
      );
      const prompt = await waitForQuitWarning(attempt);
      expect(pendingQuitRequest()).toBe(attempt);
      expect(quit).not.toHaveBeenCalled();

      prompt.complete(false);
      await vi.waitFor(() => expect(cancel).toHaveBeenCalledExactlyOnceWith(attempt));
      expect(pendingQuitRequest()).toBeNull();
      expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
      expect(quit).not.toHaveBeenCalled();

      handleQuitRequest(
        "checkpoint-retry",
        () => true,
        quit,
        async () => {},
      );
      await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("checkpoint-retry"));
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      uninstall();
      cancel.mockRestore();
    }
  });

  it.each([false, true])(
    "checks ordinary unsaved work after Quit Anyway (dirty: %s)",
    async (dirty) => {
      const uninstall = installCheckpoint(async () => false);
      const quit = vi.fn(async () => {});
      const attempt = `checkpoint-override-${dirty}`;
      try {
        handleQuitRequest(attempt, undefined, quit, async () => {});
        const prompt = await waitForQuitWarning(attempt);
        expect(quit).not.toHaveBeenCalled();

        if (dirty) {
          const tabs = useTabsStore.getState();
          tabs.setDirty(tabs.newQuery("c1"), true);
        }
        prompt.complete(true);

        if (dirty) {
          await vi.waitFor(() => expect(useTabsStore.getState().closeRequest?.kind).toBe("window"));
          expect(quit).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith(attempt));
        }
        expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
      } finally {
        uninstall();
      }
    },
  );

  it("ignores a stale Quit Anyway choice after another window cancels", async () => {
    const uninstall = installCheckpoint(async () => false);
    const quit = vi.fn(async () => {});
    try {
      handleQuitRequest(
        "checkpoint-peer-cancel",
        () => true,
        quit,
        async () => {},
      );
      const stale = await waitForQuitWarning("checkpoint-peer-cancel");
      handleQuitCancelled(stale.attempt);
      expect(pendingQuitRequest()).toBeNull();
      expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();

      handleQuitRequest(
        "checkpoint-peer-next",
        () => true,
        quit,
        async () => {},
      );
      const current = await waitForQuitWarning("checkpoint-peer-next");
      stale.complete(true);
      await flush();
      expect(pendingQuitRequest()).toBe(current.attempt);
      expect(useWorkspaceCheckpointWarning.getState().prompt).toBe(current);
      expect(quit).not.toHaveBeenCalled();

      current.complete(true);
      await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith(current.attempt));
    } finally {
      uninstall();
    }
  });

  it("ignores a late response and broadcast for an attempt that was canceled", async () => {
    const quit = vi.fn(async () => {});
    let finish!: () => void;
    const acknowledge = () => new Promise<void>((resolve) => void (finish = resolve));
    handleQuitRequest("old-attempt", () => true, quit, acknowledge);
    handleQuitCancelled("old-attempt");
    finish();
    handleQuitRequest(
      "old-attempt",
      () => true,
      quit,
      async () => {},
    );
    await flush();
    expect(pendingQuitRequest()).toBeNull();
    expect(quit).not.toHaveBeenCalled();

    handleQuitRequest(
      "new-attempt",
      () => true,
      quit,
      async () => {},
    );
    handleQuitCancelled("old-attempt");
    await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("new-attempt"));
  });

  it("dismisses a canceled quit's own prompt while leaving an earlier local prompt alone", () => {
    const tabs = useTabsStore.getState();
    const q = tabs.newQuery("c1");
    tabs.setDirty(q, true);
    const quit = vi.fn(async () => {});
    const acknowledge = vi.fn(async () => {});
    const focus = vi.fn(async () => {});

    handleQuitRequest("dismiss-quit-prompt", tabs.requestWindowClose, quit, acknowledge, focus);
    expect(useTabsStore.getState().closeRequest?.kind).toBe("window");
    handleQuitCancelled("dismiss-quit-prompt");
    expect(useTabsStore.getState().closeRequest).toBeNull();

    tabs.requestWindowClose();
    const close = useTabsStore.getState().closeRequest;
    handleQuitRequest("keep-local-prompt", tabs.requestWindowClose, quit, acknowledge, focus);
    handleQuitCancelled("keep-local-prompt");
    expect(useTabsStore.getState().closeRequest).toBe(close);
  });

  it("survives a failing focus", async () => {
    const focus = vi.fn(() => Promise.reject(new Error("no permission")));
    const quit = vi.fn(async () => {});
    expect(() =>
      handleQuitRequest(
        "focus-failure",
        () => false,
        quit,
        async () => {},
        focus,
      ),
    ).not.toThrow();
    await Promise.resolve();
    expect(quit).not.toHaveBeenCalled();
  });
});

describe("the window permissions the quit flow needs", () => {
  it("are granted to every window by the default capability", () => {
    const cap = JSON.parse(
      readFileSync(
        path.resolve(import.meta.dirname, "../../src-tauri/capabilities/default.json"),
        "utf8",
      ),
    ) as { permissions: string[]; windows: string[] };
    expect(cap.windows).toEqual(expect.arrayContaining(["main", "w-*"]));
    for (const permission of [
      "core:window:allow-set-focus",
      "core:window:allow-unminimize",
      "core:window:allow-show",
      "core:window:allow-close",
    ])
      expect(cap.permissions).toContain(permission);
  });
});

describe("createUnsavedReporter", () => {
  it("reports only changes of the unsaved state", () => {
    let dirty = false;
    const report = vi.fn(async (_unsaved: boolean) => {});
    const sync = createUnsavedReporter(() => dirty, report);
    sync();
    sync();
    dirty = true;
    sync();
    sync();
    dirty = false;
    sync();
    expect(report.mock.calls.map(([u]) => u)).toEqual([false, true, false]);
  });

  it("reports again after a failed report", async () => {
    const report = vi.fn(async (_unsaved: boolean) => {});
    report.mockRejectedValueOnce(new Error("ipc down"));
    const sync = createUnsavedReporter(() => true, report);
    sync();
    await vi.waitFor(() => expect(report).toHaveBeenCalledTimes(1));
    await Promise.resolve();
    sync();
    expect(report).toHaveBeenCalledTimes(2);
  });

  it("follows staged DDL too (subscribeUnsaved covers every store hasUnsaved reads)", () => {
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
    useStructureStore.setState({ byTab: {} });
    const id = useTabsStore
      .getState()
      .openTable("c1", { schema: "public", name: "t" }, "structure");
    const report = vi.fn(async (_unsaved: boolean) => {});
    const sync = createUnsavedReporter(hasUnsaved, report);
    const unsubscribe = subscribeUnsaved(sync);
    sync();
    useStructureStore
      .getState()
      .stage(id, (ops) => [
        ...ops,
        { op: "renameTable", table: { schema: "public", name: "t" }, newName: "u" },
      ]);
    useStructureStore.getState().remove([id]);
    unsubscribe();
    expect(report.mock.calls.map(([u]) => u)).toEqual([false, true, false]);
  });
});

describe("requestWindowClose (⌘W with no tab to close)", () => {
  const asTauri = (on: boolean) => {
    if (on) (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__ = {};
    else delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  };
  afterEach(() => {
    asTauri(false);
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  });

  function mountGuard(request = vi.fn(() => true), checkpointWindowClose = false) {
    asTauri(true);
    const h = fakeWindow();
    nativeWindow.current = h.win;
    const prepare = vi.spyOn(ipc.windows, "saveCloseState").mockImplementation(h.win.prepareClose);
    const { unmount } = renderHook(() => useUnsavedGuard(request, checkpointWindowClose));
    return {
      ...h,
      request,
      dispose: () => {
        unmount();
        prepare.mockRestore();
        nativeWindow.current = null;
      },
    };
  }

  function waitForCloseWarning() {
    return vi.waitFor(() => {
      const { prompt } = useWorkspaceCheckpointWarning.getState();
      expect(prompt?.kind).toBe("close");
      return prompt!;
    });
  }

  it("has no window to close in the browser", async () => {
    expect(await requestWindowClose()).toBe(false);
  });

  it("closes a clean window straight away, like its red button", async () => {
    const h = mountGuard();
    try {
      expect(await requestWindowClose()).toBe(true);
      expect(h.win.prepareClose).toHaveBeenCalledOnce();
      expect(h.closed).toHaveBeenCalledOnce();
    } finally {
      h.dispose();
    }
  });

  it.each(["caption button", "native close"] as const)(
    "waits for one checkpoint when closing a clean workspace by %s",
    async (source) => {
      let finish!: (saved: boolean) => void;
      const save = vi.fn(() => new Promise<boolean>((resolve) => (finish = resolve)));
      const uninstall = installCheckpoint(save);
      const h = mountGuard(undefined, true);
      const prepare = deferredPrepare();
      vi.mocked(h.win.prepareClose).mockReturnValueOnce(prepare.response);
      try {
        await vi.waitFor(() => expect(h.listening()).toBe(true));
        const initial = source === "caption button" ? requestWindowClose() : null;
        if (source === "native close") expect(h.userCloses()).toBe(true);
        await vi.waitFor(() => expect(h.win.prepareClose).toHaveBeenCalledOnce());

        expect(h.userCloses()).toBe(true);
        const repeated = requestWindowClose();
        expect(h.win.prepareClose).toHaveBeenCalledOnce();
        expect(save).not.toHaveBeenCalled();
        expect(h.destroy).not.toHaveBeenCalled();

        prepare.acknowledge();
        await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());
        expect(h.userCloses()).toBe(true);
        expect(h.destroy).not.toHaveBeenCalled();

        finish(true);
        expect(await repeated).toBe(true);
        if (initial) expect(await initial).toBe(true);
        expect(h.win.prepareClose).toHaveBeenCalledOnce();
        expect(save).toHaveBeenCalledOnce();
        expect(h.destroy).toHaveBeenCalledOnce();
        expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
      } finally {
        h.dispose();
        prepare.acknowledge();
        finish?.(false);
        uninstall();
      }
    },
  );

  it("keeps the workspace open after a failed close checkpoint and permits a new local attempt", async () => {
    const save = vi.fn(async () => true).mockResolvedValueOnce(false);
    const uninstall = installCheckpoint(save);
    const cancelQuit = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
    const quit = vi.spyOn(ipc.app, "quit").mockResolvedValue(undefined);
    const h = mountGuard(undefined, true);
    try {
      const closing = requestWindowClose();
      const warning = await waitForCloseWarning();
      expect(h.userCloses()).toBe(true);
      expect(useWorkspaceCheckpointWarning.getState().prompt).toBe(warning);
      expect(h.win.prepareClose).toHaveBeenCalledOnce();
      expect(h.destroy).not.toHaveBeenCalled();

      warning.complete(false);
      expect(await closing).toBe(true);
      expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
      expect(h.destroy).not.toHaveBeenCalled();
      expect(pendingQuitRequest()).toBeNull();

      expect(h.userCloses()).toBe(true);
      warning.complete(true);
      await vi.waitFor(() => expect(h.destroy).toHaveBeenCalledOnce());
      expect(h.win.prepareClose).toHaveBeenCalledTimes(2);
      expect(save).toHaveBeenCalledTimes(2);
      expect(cancelQuit).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
    } finally {
      h.dispose();
      cancelQuit.mockRestore();
      quit.mockRestore();
      uninstall();
    }
  });

  it.each([true, false])(
    "ignores a local close checkpoint after a later Quit starts and is canceled (saved: %s)",
    async (saved) => {
      let finish!: (saved: boolean) => void;
      const save = vi
        .fn(async () => true)
        .mockImplementationOnce(
          () =>
            new Promise<boolean>((resolve) => {
              finish = resolve;
            }),
        );
      const uninstall = installCheckpoint(save);
      const h = mountGuard(undefined, true);
      const handled = vi.fn();
      const quit = vi.fn(async () => {});
      const attempt = `quit-during-close-${saved}`;
      try {
        void requestWindowClose().then(handled);
        await vi.waitFor(() => expect(save).toHaveBeenCalledOnce());

        handleQuitRequest(
          attempt,
          () => false,
          quit,
          async () => {},
          async () => {},
        );
        expect(pendingQuitRequest()).toBe(attempt);
        handleQuitCancelled(attempt);
        expect(pendingQuitRequest()).toBeNull();

        finish(saved);
        await vi.waitFor(() => {
          expect(h.destroy).not.toHaveBeenCalled();
          expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
          expect(handled).toHaveBeenCalledExactlyOnceWith(true);
        });
        expect(quit).not.toHaveBeenCalled();

        expect(await requestWindowClose()).toBe(true);
        expect(save).toHaveBeenCalledTimes(2);
        expect(h.destroy).toHaveBeenCalledOnce();
      } finally {
        forgetQuitRequest();
        h.dispose();
        finish?.(false);
        uninstall();
      }
    },
  );

  it.each([false, true])(
    "checks ordinary unsaved work after Close Anyway (dirty: %s)",
    async (dirty) => {
      const save = vi.fn(async () => false);
      const uninstall = installCheckpoint(save);
      const h = mountGuard(
        vi.fn(() => useTabsStore.getState().requestWindowClose()),
        true,
      );
      try {
        const closing = requestWindowClose();
        const warning = await waitForCloseWarning();
        if (dirty) {
          const tabs = useTabsStore.getState();
          tabs.setDirty(tabs.newQuery("c1"), true);
        }
        warning.complete(true);
        expect(await closing).toBe(true);
        expect(save).toHaveBeenCalledOnce();
        expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();

        if (dirty) {
          expect(useTabsStore.getState().closeRequest?.kind).toBe("window");
          expect(h.destroy).not.toHaveBeenCalled();
        } else {
          expect(h.destroy).toHaveBeenCalledOnce();
        }
      } finally {
        h.dispose();
        uninstall();
      }
    },
  );

  it("does not checkpoint a close after the ordinary dirty-work confirmation", async () => {
    const save = vi.fn(async () => false);
    const uninstall = installCheckpoint(save);
    const h = mountGuard(
      vi.fn(() => false),
      true,
    );
    const approve = vi.fn(() => true);
    try {
      expect(await requestWindowClose()).toBe(true);
      expect(h.request).toHaveBeenCalledOnce();
      expect(h.destroy).not.toHaveBeenCalled();

      await closeWindowNow(approve);
      expect(approve).toHaveBeenCalledOnce();
      expect(h.destroy).toHaveBeenCalledOnce();
      expect(save).not.toHaveBeenCalled();
      expect(useWorkspaceCheckpointWarning.getState().prompt).toBeNull();
    } finally {
      h.dispose();
      uninstall();
    }
  });

  it("refuses to prepare a close until commit settlement has finished", async () => {
    const h = mountGuard();
    try {
      setCommitting("c1", true);
      expect(await requestWindowClose()).toBe(false);
      expect(h.win.prepareClose).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(h.win.onCloseRequested).toHaveBeenCalledOnce());
      setCommitting("c1", false);
      const closed = await requestWindowClose();
      expect(h.win.prepareClose).toHaveBeenCalledOnce();
      expect(h.request).toHaveBeenCalledOnce();
      expect(h.destroy).toHaveBeenCalledOnce();
      expect(closed).toBe(true);
    } finally {
      setCommitting("c1", false);
      h.dispose();
    }
  });

  it("intercepts a clean window's native close while Restore holds its workspace", async () => {
    const acknowledge = vi.spyOn(ipc.app, "setUnsaved").mockResolvedValue(undefined);
    const h = mountGuard();
    try {
      expect(h.listening()).toBe(false);
      holdRestoreEdits("restore-during-close", ["c1"]);
      await vi.waitFor(() => expect(h.listening()).toBe(true));
      expect(acknowledge).toHaveBeenLastCalledWith(true);
      expect(h.userCloses()).toBe(true);
      expect(h.win.prepareClose).not.toHaveBeenCalled();
      expect(h.destroy).not.toHaveBeenCalled();

      releaseRestoreEdits("restore-during-close");
      await vi.waitFor(() => expect(h.listening()).toBe(false));
      expect(acknowledge).toHaveBeenLastCalledWith(false);
      expect(h.userCloses()).toBe(false);
      expect(h.closed).toHaveBeenCalledOnce();
    } finally {
      releaseRestoreEdits("restore-during-close");
      acknowledge.mockRestore();
      h.dispose();
    }
  });

  it("withdraws a ready Quit vote if Restore starts holding the workspace", async () => {
    const h = mountGuard();
    const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
    const quit = vi.fn(async () => {});
    try {
      handleQuitRequest("quit-before-restore", undefined, quit, async () => {});
      await vi.waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("quit-before-restore"));

      holdRestoreEdits("restore-during-quit", ["c1"]);

      expect(cancel).toHaveBeenCalledExactlyOnceWith("quit-before-restore");
      expect(pendingQuitRequest()).toBeNull();
      expect(h.destroy).not.toHaveBeenCalled();
    } finally {
      releaseRestoreEdits("restore-during-quit");
      forgetQuitRequest();
      cancel.mockRestore();
      h.dispose();
    }
  });

  it("goes through the unsaved-work guard: a window with unsaved work asks first", async () => {
    const h = mountGuard(vi.fn(() => false));
    try {
      expect(await requestWindowClose()).toBe(true);
      expect(h.request).toHaveBeenCalledOnce();
      expect(h.closed).not.toHaveBeenCalled();
    } finally {
      h.dispose();
    }
  });

  it("reports a window that could not be asked", async () => {
    asTauri(true);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      expect(await requestWindowClose()).toBe(false);
      expect(warn).toHaveBeenCalledOnce();
    } finally {
      warn.mockRestore();
    }
  });
});
