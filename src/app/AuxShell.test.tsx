import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { LOCK_LOCAL_KEY, resetLockForTests, useLockStore } from "@/features/lock/store";
import { actions } from "@/features/palette/actions";
import { useSettingsDialog } from "@/features/settings/store";
import { ipc } from "@/lib/ipc";
import { resetMockPasscode } from "@/lib/ipc/mock/security";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { mockEmit, mockListen } from "@/lib/ipc/mock/transport";
import { resetMockSettingsWindow } from "@/lib/ipc/mock/windows";
import { DEFAULT_PREFS, getPrefs, PREFS_KEY, resetPrefsForTests } from "@/stores/prefs";
import { AuxShell } from "./AuxShell";
import { Providers } from "./providers";

/** The Settings window's native window, as `@tauri-apps/api/window` hands it out. */
const native = vi.hoisted(() => ({
  /** `isTauri()` as the Settings window sees it (its close button and ⌘W act only in the app). */
  inTauri: false,
  isWindows: undefined as boolean | undefined,
  close: vi.fn(() => Promise.resolve()),
  destroy: vi.fn(() => Promise.resolve()),
  closeRequested: null as ((event: { preventDefault: () => void }) => Promise<void>) | null,
}));
vi.mock("@/lib/ipc", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/ipc")>();
  return { ...mod, isTauri: () => native.inTauri };
});
vi.mock("@/lib/platform", async (importOriginal) => {
  const mod = await importOriginal<typeof import("@/lib/platform")>();
  return {
    ...mod,
    get isWindows() {
      return native.isWindows ?? mod.isWindows;
    },
  };
});
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    close: native.close,
    destroy: native.destroy,
    show: () => Promise.resolve(),
    setFocus: () => Promise.resolve(),
    setTheme: () => Promise.resolve(),
    startDragging: () => Promise.resolve(),
    onCloseRequested: async (handler: NonNullable<typeof native.closeRequested>) => {
      native.closeRequested = handler;
      return () => {
        if (native.closeRequested === handler) native.closeRequested = null;
      };
    },
  }),
}));

const setUrl = (search: string) => window.history.replaceState(null, "", `/${search}`);

function renderSettingsWindow(strict = false) {
  const shell = (
    <Providers aux>
      <AuxShell />
    </Providers>
  );
  return render(strict ? <StrictMode>{shell}</StrictMode> : shell);
}

describe("the Settings window (AuxShell)", () => {
  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => {};
    Element.prototype.scrollIntoView ??= () => {};
  });
  beforeEach(() => {
    localStorage.clear();
    resetMockSettings();
    resetPrefsForTests();
    resetMockSettingsWindow();
    resetMockPasscode();
    resetLockForTests();
    useSettingsDialog.setState({ open: false, section: "general", query: "" });
    native.inTauri = false;
    native.isWindows = undefined;
    native.close.mockClear();
    native.destroy.mockClear();
    native.closeRequested = null;
  });
  afterEach(() => {
    setUrl("");
    resetPrefsForTests();
    resetLockForTests();
    document.documentElement.removeAttribute("style");
  });

  it("keeps the section it was opened on under StrictMode (effects run twice)", async () => {
    setUrl("?view=settings&section=security");
    renderSettingsWindow(true);
    const security = await screen.findByRole("tab", { name: /Security/ });
    await waitFor(() => expect(security).toHaveAttribute("aria-selected", "true"));
  });

  it("opens unlocked with a passcode set (opened from an unlocked window), and still locks", async () => {
    await ipc.security.setPasscode(null, "1234");
    localStorage.setItem(LOCK_LOCAL_KEY, "1");
    setUrl("?view=settings");
    resetLockForTests();
    renderSettingsWindow();
    await screen.findByRole("tab", { name: /General/ });
    // The passcode status is read: the window knows a passcode is set, and stays unlocked.
    await waitFor(() => expect(useLockStore.getState().checked).toBe(true));
    expect(useLockStore.getState()).toMatchObject({ enabled: true, status: "unlocked" });
    expect(screen.queryByRole("dialog", { name: "Tabler is locked" })).toBeNull();
    // Lock Tabler (and the system's lock) still lock it.
    act(() => mockEmit("lock:system", "screen-locked"));
    expect(await screen.findByRole("dialog", { name: "Tabler is locked" })).toBeInTheDocument();
  });

  it("shows the settings panel itself, on the section it was opened on", async () => {
    setUrl("?view=settings&section=security");
    renderSettingsWindow();
    const security = await screen.findByRole("tab", { name: /Security/ });
    await waitFor(() => expect(security).toHaveAttribute("aria-selected", "true"));
    // Not a dialog over a workspace: the window is Settings.
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("heading", { name: "Settings", level: 1 })).toBeInTheDocument();
    // The section list has the focus, so ⌘1…⌘9 and the arrows work at once.
    await waitFor(() => expect(security).toHaveFocus());
    // None of the app window's parts: no toolbar, connection list or workspace.
    expect(screen.queryByRole("button", { name: "New Connection" })).toBeNull();
    expect(document.title).toBe("Settings");
  });

  it("switches to the section another window asks for", async () => {
    setUrl("?view=settings");
    renderSettingsWindow();
    const general = await screen.findByRole("tab", { name: /General/ });
    await waitFor(() => expect(general).toHaveAttribute("aria-selected", "true"));
    act(() => mockEmit("settings:section", "shortcuts"));
    await waitFor(() =>
      expect(screen.getByRole("tab", { name: /Shortcuts/ })).toHaveAttribute(
        "aria-selected",
        "true",
      ),
    );
    // Something that is not a section is ignored.
    act(() => mockEmit("settings:section", "nope"));
    expect(useSettingsDialog.getState().section).toBe("shortcuts");
  });

  it("switches sections with Mod+digit, and Esc closes nothing", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    renderSettingsWindow();
    const general = await screen.findByRole("tab", { name: /General/ });
    await waitFor(() => expect(general).toHaveFocus());
    fireEvent.keyDown(general, { code: "Digit9", key: "9", ctrlKey: true });
    expect(useSettingsDialog.getState().section).toBe("appearance");
    fireEvent.keyDown(document.activeElement ?? general, { key: "Escape", code: "Escape" });
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape" });
    await act(() => new Promise((r) => setTimeout(r, 0)));
    expect(native.close).not.toHaveBeenCalled();
    expect(screen.getByRole("tab", { name: /Appearance/ })).toBeInTheDocument();
  });

  it("closes its window on ⌘W", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    renderSettingsWindow();
    await screen.findByRole("tab", { name: /General/ });
    act(() => void actions.run("tab.close"));
    await waitFor(() => expect(native.close).toHaveBeenCalledTimes(1));
  });

  it("persists the focused field's pending edit before destroying the native window", async () => {
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    renderSettingsWindow();
    const connections = await screen.findByRole("tab", { name: /Connections/ });
    await waitFor(() => expect(connections).toHaveFocus());
    const timeout = screen.getByRole("spinbutton", { name: "Connect timeout" });

    timeout.focus();
    fireEvent.change(timeout, { target: { value: "90" } });
    expect(timeout).toHaveFocus();
    expect(timeout).toHaveValue(90);
    expect(getPrefs().connectTimeout).toBe(DEFAULT_PREFS.connectTimeout);

    const preventDefault = vi.fn();
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));
    native.destroy.mockImplementationOnce(async () => {
      const persisted = (await ipc.settings.get())[PREFS_KEY];
      expect(persisted).toMatchObject({ connectTimeout: 90 });
    });
    await act(async () => {
      await native.closeRequested!({ preventDefault });
    });
    expect(preventDefault).toHaveBeenCalledOnce();
    expect(native.destroy).toHaveBeenCalledOnce();
  });

  it("uses the Windows manual close command only after persisting the focused field", async () => {
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    native.isWindows = true;
    renderSettingsWindow();
    const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));

    let finishSave!: () => void;
    const pending = new Promise<void>((resolve) => (finishSave = resolve));
    let persisted = false;
    const compareAndSet = ipc.settings.compareAndSet;
    const save = vi.spyOn(ipc.settings, "compareAndSet").mockImplementation(async (...args) => {
      await pending;
      const saved = await compareAndSet(...args);
      persisted = saved;
      return saved;
    });
    let persistedAtClose = false;
    const nativeCloseSettings = ipc.windows.closeSettings;
    const closeSettings = vi.spyOn(ipc.windows, "closeSettings").mockImplementation(() => {
      persistedAtClose = persisted;
      return nativeCloseSettings();
    });
    const event = { preventDefault: vi.fn() };
    let closing: Promise<void> | undefined;
    try {
      timeout.focus();
      fireEvent.change(timeout, { target: { value: "90" } });
      await act(async () => {
        closing = native.closeRequested!(event);
      });
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(closeSettings).not.toHaveBeenCalled();
      expect(native.destroy).not.toHaveBeenCalled();

      await act(async () => {
        finishSave();
        await closing;
      });
      expect(closeSettings).toHaveBeenCalledExactlyOnceWith();
      expect(persistedAtClose).toBe(true);
      expect(native.destroy).not.toHaveBeenCalled();
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
    } finally {
      finishSave();
      await closing;
      save.mockRestore();
      closeSettings.mockRestore();
    }
  });

  it("can close Settings on a Windows preview without the native focus command", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    native.isWindows = true;
    renderSettingsWindow();
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));
    const closeSettings = vi
      .spyOn(ipc.windows, "closeSettings")
      .mockRejectedValueOnce("Command window_close_settings not found");
    try {
      await act(async () => native.closeRequested!({ preventDefault: vi.fn() }));
      expect(closeSettings).toHaveBeenCalledOnce();
      expect(native.destroy).toHaveBeenCalledOnce();
    } finally {
      closeSettings.mockRestore();
    }
  });

  it("keeps Windows Settings open when its Settings shortcut interrupts a manual save", async () => {
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    native.isWindows = true;
    renderSettingsWindow();
    const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));

    let finishSave!: () => void;
    const pending = new Promise<void>((resolve) => (finishSave = resolve));
    const compareAndSet = ipc.settings.compareAndSet;
    const save = vi.spyOn(ipc.settings, "compareAndSet").mockImplementation(async (...args) => {
      await pending;
      return compareAndSet(...args);
    });
    const closeSettings = vi.spyOn(ipc.windows, "closeSettings");
    const event = { preventDefault: vi.fn() };
    let closing: Promise<void> | undefined;
    try {
      timeout.focus();
      fireEvent.change(timeout, { target: { value: "90" } });
      await act(async () => {
        closing = native.closeRequested!(event);
      });
      await waitFor(() => expect(save).toHaveBeenCalledOnce());
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(closeSettings).not.toHaveBeenCalled();

      await act(async () => {
        expect(await actions.run("settings.open")).toBe(true);
        finishSave();
        await closing;
      });

      expect(closeSettings).not.toHaveBeenCalled();
      expect(native.destroy).not.toHaveBeenCalled();
      expect(timeout).toHaveValue(90);
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });

      await act(async () => native.closeRequested!({ preventDefault: vi.fn() }));
      expect(closeSettings).toHaveBeenCalledExactlyOnceWith();
    } finally {
      finishSave();
      await closing;
      save.mockRestore();
      closeSettings.mockRestore();
    }
  });

  it("waits for the startup revision, and refreshes it when Windows vetoes a stale close", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    native.isWindows = true;
    let finishTake!: (activation: { section: string | null; revision: number }) => void;
    const take = vi
      .spyOn(ipc.windows, "takeSettingsSection")
      .mockReturnValueOnce(new Promise((resolve) => (finishTake = resolve)));
    const closeSettings = vi
      .spyOn(ipc.windows, "closeSettings")
      .mockResolvedValueOnce({ section: "shortcuts", revision: 2 })
      .mockResolvedValueOnce(null);
    renderSettingsWindow();
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));
    await waitFor(() => expect(take).toHaveBeenCalledOnce());

    let closing: Promise<void> | undefined;
    const event = { preventDefault: vi.fn() };
    try {
      await act(async () => {
        closing = native.closeRequested!(event);
      });
      expect(event.preventDefault).toHaveBeenCalledOnce();
      expect(closeSettings).not.toHaveBeenCalled();

      await act(async () => {
        finishTake({ section: "general", revision: 1 });
        await closing;
      });
      expect(closeSettings).toHaveBeenCalledExactlyOnceWith(1);
      expect(screen.getByRole("tab", { name: /^Shortcuts/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );
      expect(native.destroy).not.toHaveBeenCalled();

      await act(async () => native.closeRequested!({ preventDefault: vi.fn() }));
      expect(closeSettings.mock.calls).toEqual([[1], [2]]);
    } finally {
      finishTake({ section: "general", revision: 1 });
      await closing;
      take.mockRestore();
      closeSettings.mockRestore();
    }
  });

  it("does not retarget a posted Windows close to an activation that arrives before its callback", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    native.isWindows = true;
    const take = vi
      .spyOn(ipc.windows, "takeSettingsSection")
      .mockResolvedValueOnce({ section: "general", revision: 1 });
    const closeSettings = vi.spyOn(ipc.windows, "closeSettings");
    renderSettingsWindow();
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));
    await waitFor(() => expect(screen.getByRole("tab", { name: /^General/ })).toHaveFocus());
    try {
      await act(() => actions.run("tab.close"));
      await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
      act(() => mockEmit("settings:section", { section: "appearance", revision: 2 }));

      await act(async () => native.closeRequested!({ preventDefault: vi.fn() }));
      expect(closeSettings).not.toHaveBeenCalled();
      expect(native.destroy).not.toHaveBeenCalled();
      expect(screen.getByRole("tab", { name: /^Appearance/ })).toHaveAttribute(
        "aria-selected",
        "true",
      );

      await act(() => actions.run("tab.close"));
      await waitFor(() => expect(native.close).toHaveBeenCalledTimes(2));
      await act(async () => native.closeRequested!({ preventDefault: vi.fn() }));
      expect(closeSettings).toHaveBeenCalledExactlyOnceWith(2);
    } finally {
      take.mockRestore();
      closeSettings.mockRestore();
    }
  });

  it("waits for the outstanding preference write when native close is requested twice", async () => {
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    renderSettingsWindow();
    const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));

    let finishSave!: () => void;
    const pending = new Promise<void>((resolve) => (finishSave = resolve));
    const compareAndSet = ipc.settings.compareAndSet;
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockImplementation(async (expected, updates) => {
        if (Object.hasOwn(updates, PREFS_KEY)) await pending;
        return compareAndSet(expected, updates);
      });
    const close = native.closeRequested!;
    const first = { preventDefault: vi.fn() };
    const second = { preventDefault: vi.fn() };
    const attempts: Promise<void>[] = [];
    try {
      timeout.focus();
      fireEvent.change(timeout, { target: { value: "90" } });
      await act(async () => {
        attempts.push(close(first));
      });
      await waitFor(() =>
        expect(save).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ [PREFS_KEY]: expect.objectContaining({ connectTimeout: 90 }) }),
        ),
      );
      await act(async () => {
        attempts.push(close(second));
      });
      expect(first.preventDefault).toHaveBeenCalledOnce();
      expect(second.preventDefault).toHaveBeenCalledOnce();
      expect(native.destroy).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        finishSave();
        await Promise.all(attempts);
      });
      save.mockRestore();
    }

    expect(native.destroy).toHaveBeenCalledOnce();
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
  });

  it("keeps Settings open on a failed write and retries the same edit on the next close", async () => {
    await ipc.settings.set(PREFS_KEY, { ...DEFAULT_PREFS, connectTimeout: 10 });
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    renderSettingsWindow();
    const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
    await waitFor(() => expect(timeout).toHaveValue(10));
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));

    const failure = new Error("App database is temporarily unavailable");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const save = vi.spyOn(ipc.settings, "compareAndSet").mockRejectedValueOnce(failure);
    try {
      timeout.focus();
      fireEvent.change(timeout, { target: { value: "90" } });
      const first = { preventDefault: vi.fn() };
      await act(() => native.closeRequested!(first));
      expect(first.preventDefault).toHaveBeenCalledOnce();
      expect(save).toHaveBeenCalledOnce();
      expect(warn).toHaveBeenCalledWith("[prefs] save failed", failure);
      expect(native.destroy).not.toHaveBeenCalled();
      expect(timeout).toHaveValue(90);
      expect(timeout).toHaveFocus();
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 10 });

      await act(() => native.closeRequested!({ preventDefault: vi.fn() }));
      expect(save).toHaveBeenCalledTimes(2);
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
      expect(native.destroy).toHaveBeenCalledOnce();
    } finally {
      save.mockRestore();
      warn.mockRestore();
    }
  });

  it.each(["shortcuts", "connections", null])(
    "keeps Settings open when another window reopens it with section %s during a save",
    async (section) => {
      setUrl("?view=settings&section=connections");
      native.inTauri = true;
      renderSettingsWindow();
      const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
      await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));

      let finishSave!: () => void;
      const pending = new Promise<void>((resolve) => (finishSave = resolve));
      const compareAndSet = ipc.settings.compareAndSet;
      const save = vi
        .spyOn(ipc.settings, "compareAndSet")
        .mockImplementation(async (expected, updates) => {
          const saved = await compareAndSet(expected, updates);
          if (saved && Object.hasOwn(updates, PREFS_KEY)) await pending;
          return saved;
        });
      const close = native.closeRequested!;
      let attempt: Promise<void> | undefined;
      try {
        timeout.focus();
        fireEvent.change(timeout, { target: { value: "92" } });
        act(() => {
          attempt = close({ preventDefault: vi.fn() });
        });
        await waitFor(() =>
          expect(save).toHaveBeenCalledWith(
            expect.anything(),
            expect.objectContaining({
              [PREFS_KEY]: expect.objectContaining({ connectTimeout: 92 }),
            }),
          ),
        );
        act(() => mockEmit("settings:section", section));
        expect(useSettingsDialog.getState().section).toBe(section ?? "connections");
        await act(async () => {
          finishSave();
          await attempt;
        });
        expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 92 });
        expect(native.destroy).not.toHaveBeenCalled();

        await act(() => close({ preventDefault: vi.fn() }));
        expect(native.destroy).toHaveBeenCalledOnce();
      } finally {
        finishSave();
        await attempt;
        save.mockRestore();
      }
    },
  );

  it("lets another native close proceed after destroying the Settings window fails", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    renderSettingsWindow();
    await waitFor(() => expect(native.closeRequested).toBeTypeOf("function"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const failure = new Error("Could not destroy window");
    native.destroy.mockRejectedValueOnce(failure);
    try {
      const event = { preventDefault: vi.fn() };
      await act(() => native.closeRequested!(event));
      expect(warn).toHaveBeenCalledWith("[settings] could not close the window", failure);
      await act(() => native.closeRequested!(event));
      expect(event.preventDefault).toHaveBeenCalledTimes(2);
      expect(native.destroy).toHaveBeenCalledTimes(2);
    } finally {
      warn.mockRestore();
    }
  });

  it("handles Settings shortcuts and closes when the matching tagged Quit arrives", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    native.isWindows = true;
    const requested = vi.fn();
    const off = mockListen("app:quit-requested", requested);
    const lookup = vi.spyOn(ipc.app, "activeSettingsQuit");
    const closeSettings = vi.spyOn(ipc.windows, "closeSettings");
    try {
      renderSettingsWindow();
      await screen.findByRole("tab", { name: /General/ });
      await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      expect(actions.has("settings.open")).toBe(true);
      expect(actions.has("tab.close")).toBe(true);
      // Lock Tabler and Check for Updates… reach it from the menu while it has the focus.
      expect(actions.has("app.lock")).toBe(true);
      expect(actions.has("app.check-updates")).toBe(true);
      await act(() => ipc.app.requestQuit());
      expect(requested).toHaveBeenCalledExactlyOnceWith(expect.any(String));
      expect(native.destroy).not.toHaveBeenCalled();
      await act(async () => mockEmit("settings:quit-close", requested.mock.calls[0]![0]));
      await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
      expect(closeSettings).not.toHaveBeenCalled();
    } finally {
      off();
      lookup.mockRestore();
      closeSettings.mockRestore();
      const attempt = requested.mock.calls[0]?.[0];
      if (typeof attempt === "string") await ipc.windows.cancelQuit(attempt);
    }
  });

  it("cancels the matching app quit after a failed save and persists the edit on retry", async () => {
    await ipc.settings.set(PREFS_KEY, { ...DEFAULT_PREFS, connectTimeout: 10 });
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    const requested = vi.fn();
    const off = mockListen("app:quit-requested", requested);
    const lookup = vi.spyOn(ipc.app, "activeSettingsQuit");
    let finishCancellation!: () => void;
    const cancellationReply = new Promise<void>((resolve) => (finishCancellation = resolve));
    const cancelQuit = ipc.windows.cancelQuit;
    const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockImplementationOnce(async (quit) => {
      await cancelQuit(quit);
      // The backend can already accept another quit while the renderer waits for this reply.
      await cancellationReply;
    });
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockRejectedValueOnce(new Error("App database is temporarily unavailable"));

    try {
      renderSettingsWindow();
      const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
      await waitFor(() => expect(timeout).toHaveValue(10));
      await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      timeout.focus();
      fireEvent.change(timeout, { target: { value: "90" } });

      await act(() => ipc.app.requestQuit());
      const first = requested.mock.calls[0]![0];
      expect(save).not.toHaveBeenCalled();
      await act(async () => mockEmit("settings:quit-close", first));
      await waitFor(() => expect(cancel).toHaveBeenCalledExactlyOnceWith(first));
      expect(save).toHaveBeenCalledOnce();
      expect(native.destroy).not.toHaveBeenCalled();
      await waitFor(async () => expect(await ipc.app.activeQuit()).toBeNull());
      expect(timeout).toHaveValue(90);
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 10 });

      await act(() => ipc.app.requestQuit());
      const second = requested.mock.calls.at(-1)![0];
      expect(second).not.toBe(first);
      await act(async () => mockEmit("settings:quit-close", second));
      await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
      expect(save).toHaveBeenCalledTimes(2);
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
    } finally {
      finishCancellation();
      off();
      lookup.mockRestore();
      const current = await ipc.app.activeQuit();
      if (current) await ipc.windows.cancelQuit(current);
      save.mockRestore();
      cancel.mockRestore();
      warn.mockRestore();
    }
  });

  it("replays a Settings quit that arrived before the renderer mounted", async () => {
    setUrl("?view=settings");
    native.inTauri = true;
    await ipc.app.requestQuit();
    const quit = (await ipc.app.activeQuit())!;
    mockEmit("settings:quit-close", quit);
    try {
      renderSettingsWindow();
      await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
      await act(async () => mockEmit("settings:quit-close", quit));
      expect(native.destroy).toHaveBeenCalledOnce();
    } finally {
      await ipc.windows.cancelQuit(quit);
    }
  });

  it("ignores an old tagged close after cancellation and while a new quit is active", async () => {
    await ipc.settings.set(PREFS_KEY, { ...DEFAULT_PREFS, connectTimeout: 10 });
    setUrl("?view=settings&section=connections");
    native.inTauri = true;
    const lookup = vi.spyOn(ipc.app, "activeSettingsQuit");
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    const request = async () => {
      await act(() => ipc.app.requestQuit());
      return (await ipc.app.activeQuit())!;
    };
    try {
      renderSettingsWindow();
      const input = await screen.findByRole("spinbutton", { name: "Connect timeout" });
      await waitFor(() => expect(input).toHaveValue(10));
      await waitFor(() => expect(lookup).toHaveBeenCalledOnce());
      input.focus();
      fireEvent.change(input, { target: { value: "90" } });

      const first = await request();
      await act(() => ipc.windows.cancelQuit(first));
      await act(async () => mockEmit("settings:quit-close", first));
      expect(save).not.toHaveBeenCalled();
      expect(native.destroy).not.toHaveBeenCalled();
      expect(input).toHaveFocus();

      const second = await request();
      expect(second).not.toBe(first);
      await act(async () => mockEmit("settings:quit-close", first));
      expect(save).not.toHaveBeenCalled();
      expect(native.destroy).not.toHaveBeenCalled();
      expect(await ipc.app.activeQuit()).toBe(second);

      await act(async () => {
        mockEmit("settings:quit-close", second);
        mockEmit("settings:quit-close", second);
      });
      await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
      expect(save).toHaveBeenCalledOnce();
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
    } finally {
      const quit = await ipc.app.activeQuit();
      if (quit !== null) await ipc.windows.cancelQuit(quit);
      lookup.mockRestore();
      save.mockRestore();
    }
  });

  it.each(["quit", "manual", "replacement"] as const)(
    "rechecks whether a %s close may destroy Settings after a quit is cancelled",
    async (source) => {
      await ipc.settings.set(PREFS_KEY, { ...DEFAULT_PREFS, connectTimeout: 10 });
      setUrl("?view=settings&section=connections");
      native.inTauri = true;
      const lookup = vi.spyOn(ipc.app, "activeSettingsQuit");
      renderSettingsWindow();
      const timeout = await screen.findByRole("spinbutton", { name: "Connect timeout" });
      await waitFor(() => expect(timeout).toHaveValue(10));
      await waitFor(() => expect(lookup).toHaveBeenCalledOnce());

      let finishSave!: () => void;
      const pending = new Promise<void>((resolve) => (finishSave = resolve));
      const compareAndSet = ipc.settings.compareAndSet;
      const save = vi.spyOn(ipc.settings, "compareAndSet").mockImplementation(async (...args) => {
        await pending;
        return compareAndSet(...args);
      });
      let closing: Promise<void> | undefined;
      try {
        let quit: string | null = null;
        if (source !== "manual") {
          await act(() => ipc.app.requestQuit());
          quit = await ipc.app.activeQuit();
        }
        await act(async () => {
          timeout.focus();
          fireEvent.change(timeout, { target: { value: "90" } });
          if (quit !== null) mockEmit("settings:quit-close", quit);
          else closing = native.closeRequested!({ preventDefault: vi.fn() });
        });
        await waitFor(() => expect(save).toHaveBeenCalledOnce());
        expect(native.destroy).not.toHaveBeenCalled();

        if (source === "manual") {
          await act(() => ipc.app.requestQuit());
          const overlapping = await ipc.app.activeQuit();
          if (overlapping !== null)
            await act(async () => mockEmit("settings:quit-close", overlapping));
        }
        const attempt = await ipc.app.activeQuit();
        expect(attempt).not.toBeNull();
        if (attempt !== null) await act(() => ipc.windows.cancelQuit(attempt));
        if (source === "replacement") {
          await act(() => ipc.app.requestQuit());
          const replacement = await ipc.app.activeQuit();
          expect(replacement).not.toBe(attempt);
          if (replacement !== null)
            await act(async () => mockEmit("settings:quit-close", replacement));
        }
        await act(async () => {
          finishSave();
          await closing;
        });

        expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
        if (source === "quit") {
          await waitFor(() => expect(lookup).toHaveBeenCalledTimes(3));
          expect(native.destroy).not.toHaveBeenCalled();
          await act(() => native.closeRequested!({ preventDefault: vi.fn() }));
        }
        await waitFor(() => expect(native.destroy).toHaveBeenCalledOnce());
        expect(save).toHaveBeenCalledOnce();
      } finally {
        finishSave();
        await closing;
        const attempt = await ipc.app.activeQuit();
        if (attempt !== null) await ipc.windows.cancelQuit(attempt);
        lookup.mockRestore();
        save.mockRestore();
      }
    },
  );
});
