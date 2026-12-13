import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installCrossWindowSync } from "@/features/settings/crossWindow";
import { ipc } from "@/lib/ipc";
import { RENDERER_ID } from "@/lib/ipc/events";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { mockListen } from "@/lib/ipc/mock/transport";
import {
  applyPrefsFromOtherWindow,
  changedPrefs,
  DEFAULT_PREFS,
  fileAutoSaveIntentStorageKey,
  flushPrefs,
  getPrefs,
  loadPrefs,
  PREFS_KEY,
  PREFS_LOCAL_KEY,
  resetPrefsForTests,
  sanitizePrefs,
  SAVE_DEBOUNCE_MS,
  setFileAutoSaveScope,
  setPref,
  usePrefsStore,
} from "./prefs";
import { useTableTabsStore } from "./tableTabs";

describe("sanitizePrefs", () => {
  it("returns the defaults for missing or non-object data", () => {
    for (const raw of [undefined, null, "prefs", 42, [], true]) {
      expect(sanitizePrefs(raw)).toEqual(DEFAULT_PREFS);
    }
    // A fresh copy, never the frozen defaults themselves.
    expect(sanitizePrefs(null)).not.toBe(DEFAULT_PREFS);
  });

  it("merges partial stored data over the defaults and drops unknown keys", () => {
    const out = sanitizePrefs({ pageSize: 500, editorTabSize: 4, theme: "dark", extra: { a: 1 } });
    expect(out).toEqual({ ...DEFAULT_PREFS, pageSize: 500, editorTabSize: 4 });
    expect(out).not.toHaveProperty("theme");
    expect(out).not.toHaveProperty("extra");
  });

  it("falls back per key when a value is invalid", () => {
    const out = sanitizePrefs({
      uiFontSize: "huge",
      pageSize: 300,
      confirmCommit: "no",
      editorFontSize: 30,
      editorTabSize: 3,
      editorLineWrap: 1,
      editorUppercaseKeywords: null,
      connectTimeout: 2.5,
    });
    expect(out).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs({ editorFontSize: 10.5, connectTimeout: 0 })).toEqual(DEFAULT_PREFS);
    expect(sanitizePrefs({ editorFontSize: "14", pageSize: "500" })).toEqual(DEFAULT_PREFS);
  });

  it("keeps valid boundary values and uses the given base for invalid ones", () => {
    expect(sanitizePrefs({ editorFontSize: 11, connectTimeout: 300 })).toMatchObject({
      editorFontSize: 11,
      connectTimeout: 300,
    });
    const base = { ...DEFAULT_PREFS, pageSize: 1000 as const };
    expect(sanitizePrefs({ pageSize: 7, uiFontSize: "large" }, base)).toEqual({
      ...base,
      uiFontSize: "large",
    });
  });
});

describe("prefs store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    localStorage.clear();
    resetMockSettings();
    resetPrefsForTests();
  });
  afterEach(() => {
    resetPrefsForTests();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("debounces saves to the app DB and mirrors to localStorage immediately", async () => {
    await loadPrefs();
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    setPref("pageSize", 500);
    setPref("editorFontSize", 15);
    expect(JSON.parse(localStorage.getItem(PREFS_LOCAL_KEY) ?? "{}")).toMatchObject({
      pageSize: 500,
      editorFontSize: 15,
    });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 1);
    setPref("editorLineWrap", true);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS - 1);
    expect(save).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith(
      { [PREFS_KEY]: null },
      {
        [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 500, editorFontSize: 15, editorLineWrap: true },
      },
    );
    // It reached the (mock) backend.
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ pageSize: 500 });
  });

  it("tells the other windows which keys a save changed (and nothing when it changed none)", async () => {
    const heard: unknown[] = [];
    const off = mockListen("prefs:changed", (p) => heard.push(p));
    setPref("pageSize", 500);
    setPref("editorLineWrap", true);
    await flushPrefs();
    await vi.advanceTimersByTimeAsync(0);
    expect(heard).toEqual([
      { from: RENDERER_ID, changed: { pageSize: 500, editorLineWrap: true } },
    ]);
    // Only what changed since the last save.
    setPref("confirmCommit", true);
    await flushPrefs();
    await vi.advanceTimersByTimeAsync(0);
    expect(heard[1]).toEqual({ from: RENDERER_ID, changed: { confirmCommit: true } });
    await flushPrefs();
    expect(heard).toHaveLength(2);
    off();
  });

  it("applies another window's changed keys without saving them again", async () => {
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    setPref("pageSize", 500);
    applyPrefsFromOtherWindow({ editorFontSize: 16, keymapOverrides: {}, pageSize: 7, bogus: 1 });
    // Valid keys apply (an invalid value keeps this window's), the local mirror follows.
    expect(getPrefs()).toMatchObject({ editorFontSize: 16, pageSize: 500 });
    expect(JSON.parse(localStorage.getItem(PREFS_LOCAL_KEY) ?? "{}")).toMatchObject({
      editorFontSize: 16,
    });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    // Only this window's own edit is saved; the applied key is not announced back.
    expect(save).toHaveBeenCalledTimes(1);
    applyPrefsFromOtherWindow("nonsense");
    expect(getPrefs().editorFontSize).toBe(16);
  });

  it("keeps separate preference edits when another window writes during a pending save", async () => {
    const write = ipc.settings.set;
    await write(PREFS_KEY, DEFAULT_PREFS);
    await loadPrefs();
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const compare = ipc.settings.compareAndSet;
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockImplementationOnce(async (expected, values) => {
        await held;
        return compare(expected, values);
      });

    setPref("editorFontSize", 16);
    const saving = flushPrefs();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(save).toHaveBeenCalledOnce();
      await write(PREFS_KEY, { ...DEFAULT_PREFS, pageSize: 1000 });
      applyPrefsFromOtherWindow({ pageSize: 1000 });
      expect(getPrefs()).toMatchObject({ editorFontSize: 16, pageSize: 1000 });
    } finally {
      release();
      await saving;
    }

    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({
      editorFontSize: 16,
      pageSize: 1000,
    });
    expect(save).toHaveBeenNthCalledWith(
      2,
      { [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 1000 } },
      {
        [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 1000, editorFontSize: 16 },
      },
    );
    resetPrefsForTests();
    await loadPrefs();
    expect(getPrefs()).toMatchObject({ editorFontSize: 16, pageSize: 1000 });
  });

  it("keeps a local edit when another window reports a value for the same key before saving", async () => {
    await ipc.settings.set(PREFS_KEY, DEFAULT_PREFS);
    await loadPrefs();
    setPref("editorFontSize", 16);
    await ipc.settings.set(PREFS_KEY, {
      ...DEFAULT_PREFS,
      editorFontSize: 15,
      uiFontSize: "large",
    });
    applyPrefsFromOtherWindow({ editorFontSize: 15, uiFontSize: "large" });

    expect(getPrefs()).toMatchObject({ editorFontSize: 16, uiFontSize: "large" });
    await flushPrefs();
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({
      editorFontSize: 16,
      uiFontSize: "large",
    });
  });

  it("checks the app DB even when a pending edit matches the old saved snapshot", async () => {
    await ipc.settings.set(PREFS_KEY, DEFAULT_PREFS);
    await loadPrefs();
    await ipc.settings.set(PREFS_KEY, { ...DEFAULT_PREFS, confirmCommit: true });
    applyPrefsFromOtherWindow({ confirmCommit: true });
    setPref("confirmCommit", DEFAULT_PREFS.confirmCommit);
    await flushPrefs();
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({
      confirmCommit: DEFAULT_PREFS.confirmCommit,
    });
  });

  it("lists the keys that differ", () => {
    const after = { ...DEFAULT_PREFS, pageSize: 500 as const, confirmCommit: true };
    expect(changedPrefs(DEFAULT_PREFS, after)).toEqual({ pageSize: 500, confirmCommit: true });
    expect(changedPrefs(after, after)).toEqual({});
  });

  it("ignores no-op and invalid updates", async () => {
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    setPref("pageSize", DEFAULT_PREFS.pageSize);
    setPref("editorFontSize", 99);
    usePrefsStore.getState().patchPrefs({ connectTimeout: -1 });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS * 2);
    expect(save).not.toHaveBeenCalled();
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
  });

  it("flushPrefs writes a pending save right away", async () => {
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    setPref("confirmCommit", true);
    await flushPrefs();
    expect(save).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS * 2);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it("flush waits for the save already started and drains edits made while it waits", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const compare = ipc.settings.compareAndSet;
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockImplementationOnce(async (expected, values) => {
        await pending;
        return compare(expected, values);
      });
    setPref("pageSize", 500);
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(save).toHaveBeenCalledOnce();

    const finished = vi.fn();
    const closing = flushPrefs().then(finished);
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).not.toHaveBeenCalled();
      setPref("pageSize", 1000);
    } finally {
      release();
      await Promise.all([closing, save.mock.results[0]?.value]);
    }

    expect(finished).toHaveBeenCalledOnce();
    expect(save).toHaveBeenCalledTimes(2);
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ pageSize: 1000 });
  });

  it("queues a newer debounced snapshot behind an older outstanding write", async () => {
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const compare = ipc.settings.compareAndSet;
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockImplementationOnce(async (expected, values) => {
        await pending;
        return compare(expected, values);
      });
    try {
      setPref("pageSize", 500);
      await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
      expect(save).toHaveBeenCalledExactlyOnceWith(
        { [PREFS_KEY]: null },
        {
          [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 500 },
        },
      );

      setPref("pageSize", 1000);
      await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
      expect(save).toHaveBeenCalledOnce();
    } finally {
      release();
      await Promise.all([flushPrefs(), save.mock.results[0]?.value]);
    }

    expect(save.mock.calls).toEqual([
      [{ [PREFS_KEY]: null }, { [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 500 } }],
      [
        { [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 500 } },
        { [PREFS_KEY]: { ...DEFAULT_PREFS, pageSize: 1000 } },
      ],
    ]);
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ pageSize: 1000 });
  });

  it("publishes a file autosave choice before persistence and corrects a delayed stale write", async () => {
    const scope = "settings-session";
    setFileAutoSaveScope(scope);
    const storageKey = fileAutoSaveIntentStorageKey(scope);
    const write = ipc.settings.set;
    const compare = ipc.settings.compareAndSet;
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockImplementationOnce(async (expected, values) => {
        await pending;
        return compare(expected, values);
      });

    setPref("editorAutoSaveFiles", false);
    expect(JSON.parse(localStorage.getItem(storageKey) ?? "null")).toEqual({
      scope,
      enabled: false,
      id: expect.any(String),
    });
    expect(save).not.toHaveBeenCalled();
    const saving = flushPrefs();
    try {
      await vi.advanceTimersByTimeAsync(0);
      expect(save).toHaveBeenCalledExactlyOnceWith(
        { [PREFS_KEY]: null },
        {
          [PREFS_KEY]: { ...DEFAULT_PREFS, editorAutoSaveFiles: false },
        },
      );
      localStorage.setItem(storageKey, JSON.stringify({ scope, enabled: true, id: "remote-on" }));
      await write(PREFS_KEY, DEFAULT_PREFS);
    } finally {
      release();
      await saving;
    }

    expect(save).toHaveBeenCalledTimes(2);
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ editorAutoSaveFiles: true });
    expect(JSON.parse(localStorage.getItem(storageKey) ?? "null")).toMatchObject({
      id: "remote-on",
    });
  });

  it("uses the shared choice over a delayed load, a stale storage event, or an old save echo", async () => {
    const scope = "editor-session";
    setFileAutoSaveScope(scope);
    const key = fileAutoSaveIntentStorageKey(scope);
    const off = JSON.stringify({ scope, enabled: false, id: "remote-off" });
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    const cleanup = installCrossWindowSync();
    let finish!: (settings: Awaited<ReturnType<typeof ipc.settings.get>>) => void;
    vi.spyOn(ipc.settings, "get").mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const loading = loadPrefs();
    try {
      localStorage.setItem(key, off);
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: off }));
      expect(getPrefs().editorAutoSaveFiles).toBe(false);
      finish({ [PREFS_KEY]: DEFAULT_PREFS });
      await loading;
      expect(getPrefs().editorAutoSaveFiles).toBe(false);

      localStorage.setItem(key, JSON.stringify({ scope, enabled: true, id: "remote-on" }));
      window.dispatchEvent(new StorageEvent("storage", { key, newValue: off }));
      applyPrefsFromOtherWindow({ editorAutoSaveFiles: false, editorFontSize: 16 });
      expect(getPrefs()).toMatchObject({ editorAutoSaveFiles: true, editorFontSize: 16 });
      expect(usePrefsStore.getState().fileAutoSaveIntentId).toBe("remote-on");
      await flushPrefs();
      expect(save).not.toHaveBeenCalled();
    } finally {
      finish({});
      await loading;
      cleanup();
    }
  });

  it("loads the selected app DB on restart even with an old process intent in WebView storage", async () => {
    const oldScope = "old-app-session";
    localStorage.setItem(
      fileAutoSaveIntentStorageKey(oldScope),
      JSON.stringify({ scope: oldScope, enabled: true, id: "old-choice" }),
    );
    setFileAutoSaveScope("new-app-session");
    await ipc.settings.set(PREFS_KEY, { editorAutoSaveFiles: false });
    await loadPrefs();

    expect(getPrefs().editorAutoSaveFiles).toBe(false);
    expect(usePrefsStore.getState().fileAutoSaveIntentId).toBeNull();
  });

  it("loads once from the app DB, sanitizing the stored object", async () => {
    await ipc.settings.set(PREFS_KEY, { pageSize: 1000, editorFontSize: "x", bogus: true });
    const get = vi.spyOn(ipc.settings, "get");
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    await Promise.all([loadPrefs(), loadPrefs()]);
    expect(get).toHaveBeenCalledTimes(1);
    expect(usePrefsStore.getState().loaded).toBe(true);
    expect(getPrefs()).toEqual({ ...DEFAULT_PREFS, pageSize: 1000 });
    expect(JSON.parse(localStorage.getItem(PREFS_LOCAL_KEY) ?? "{}")).toMatchObject({
      pageSize: 1000,
    });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS * 2);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps a language update from another window while the initial read is pending", async () => {
    let finish!: (settings: Awaited<ReturnType<typeof ipc.settings.get>>) => void;
    vi.spyOn(ipc.settings, "get").mockReturnValueOnce(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const save = vi.spyOn(ipc.settings, "compareAndSet");
    const loading = loadPrefs();
    applyPrefsFromOtherWindow({ uiLanguage: "id" });
    applyPrefsFromOtherWindow({ uiLanguage: "unsupported" });
    expect(getPrefs().uiLanguage).toBe("id");

    finish({ [PREFS_KEY]: { uiLanguage: "fr", editorFontSize: 17 } });
    await loading;
    expect(getPrefs()).toMatchObject({ uiLanguage: "id", editorFontSize: 17 });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps edits made before loading finished and saves them", async () => {
    await ipc.settings.set(PREFS_KEY, { pageSize: 1000 });
    const loading = loadPrefs();
    // 2 spaces: the default indent is 4, so only a change from it is an edit.
    setPref("editorTabSize", 2);
    await loading;
    expect(getPrefs()).toMatchObject({ editorTabSize: 2, pageSize: 1000 });
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({
      editorTabSize: 2,
      pageSize: 1000,
    });
  });

  it("pushes a local-only copy to an empty app DB", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiFontSize: "large" });
    await loadPrefs();
    expect(getPrefs().uiFontSize).toBe("large");
    await vi.advanceTimersByTimeAsync(SAVE_DEBOUNCE_MS);
    expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ uiFontSize: "large" });
  });

  it("survives a failing backend", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(ipc.settings, "get").mockRejectedValue(new Error("boom"));
    await loadPrefs();
    expect(usePrefsStore.getState().loaded).toBe(true);
    expect(getPrefs()).toEqual(DEFAULT_PREFS);
  });

  it("new table tabs start with the default page size preference", () => {
    setPref("pageSize", 500);
    expect(useTableTabsStore.getState().ensure("prefs-test-tab").limit).toBe(500);
    useTableTabsStore.getState().remove("prefs-test-tab");
  });
});
