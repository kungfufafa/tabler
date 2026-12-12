import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RENDERER_ID } from "@/lib/ipc/events";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { useUiStore } from "@/stores/ui";
import { installCrossWindowSync, themeFromStorage, UI_STORAGE_KEY } from "./crossWindow";

let uninstall: () => void = () => {};

const receiverUi = {
  themePref: "light" as const,
  sidebarOpen: true,
  inspectorOpen: false,
  consoleOpen: false,
  railOrder: ["receiver-workspace"],
  railShowDatabase: false,
  railShowConnection: true,
};
const sharedUi = {
  themePref: "custom:shared-theme" as const,
  sidebarOpen: false,
  inspectorOpen: true,
  consoleOpen: true,
  railOrder: ["other-workspace", "receiver-workspace"],
  railShowDatabase: true,
  railShowConnection: false,
};
const uiSnapshot = (state: typeof receiverUi | typeof sharedUi) =>
  JSON.stringify({ state, version: 3 });

beforeEach(() => {
  localStorage.clear();
  resetPrefsForTests();
  useUiStore.setState({ themePref: "system" });
});
afterEach(() => {
  uninstall();
  resetPrefsForTests();
  vi.restoreAllMocks();
});

/** Messages reach the window once its (lazily loaded) listener is up: send until it applied. */
async function sendUntil(send: () => void, done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++) {
    send();
    await new Promise((r) => setTimeout(r, 5));
  }
  expect(done()).toBe(true);
}

describe("settings changed in another window", () => {
  it("applies the preferences it saved (the keyboard shortcuts included), not its own echo", async () => {
    uninstall = installCrossWindowSync();
    // Our own message coming back is not applied.
    mockEmit("prefs:changed", { from: RENDERER_ID, changed: { pageSize: 1000 } });
    await sendUntil(
      () =>
        mockEmit("prefs:changed", {
          from: "another-window",
          changed: { pageSize: 500, keymapOverrides: { "tab.new-query": ["Mod+Alt+T"] } },
        }),
      () => getPrefs().pageSize === 500,
    );
    expect(getPrefs().keymapOverrides).toEqual({ "tab.new-query": ["Mod+Alt+T"] });
    // Untouched by the other window: still the default (4 spaces, like TablePlus).
    expect(getPrefs().editorTabSize).toBe(4);
  });

  it("follows the theme another window picked (a storage event of the UI store)", () => {
    uninstall = installCrossWindowSync();
    const stored = (themePref: string) =>
      JSON.stringify({ state: { themePref, sidebarOpen: true }, version: 1 });
    const send = (key: string, newValue: string | null) =>
      window.dispatchEvent(new StorageEvent("storage", { key, newValue }));
    send(UI_STORAGE_KEY, stored("dark"));
    expect(useUiStore.getState().themePref).toBe("dark");
    // Other keys, invalid or empty values change nothing.
    send("tabler.prefs", stored("light"));
    send(UI_STORAGE_KEY, stored("neon"));
    send(UI_STORAGE_KEY, "{not json");
    send(UI_STORAGE_KEY, null);
    expect(useUiStore.getState().themePref).toBe("dark");
    expect(themeFromStorage(stored("light"))).toBe("light");
    expect(themeFromStorage(null)).toBeNull();
  });

  it.each([
    { arrival: "an older queued event", staleEvent: true },
    { arrival: "the latest event", staleEvent: false },
  ])(
    "follows the shared theme on $arrival without writing receiver panels back",
    ({ staleEvent }) => {
      useUiStore.setState(receiverUi);
      const latest = uiSnapshot(sharedUi);
      const eventValue = staleEvent
        ? JSON.stringify({ state: { ...receiverUi, themePref: "dark" }, version: 3 })
        : latest;
      localStorage.setItem(UI_STORAGE_KEY, latest);
      const write = vi.spyOn(Storage.prototype, "setItem");
      uninstall = installCrossWindowSync();

      window.dispatchEvent(
        new StorageEvent("storage", {
          key: UI_STORAGE_KEY,
          newValue: eventValue,
          storageArea: localStorage,
        }),
      );

      expect(useUiStore.getState()).toMatchObject({ ...receiverUi, themePref: sharedUi.themePref });
      expect(localStorage.getItem(UI_STORAGE_KEY)).toBe(latest);
      expect(write).not.toHaveBeenCalledWith(UI_STORAGE_KEY, expect.any(String));
    },
  );

  it("keeps the newer shared theme and panels when changing the local view before its event arrives", () => {
    useUiStore.setState({ ...receiverUi, view: "launcher" });
    const latest = uiSnapshot(sharedUi);
    localStorage.setItem(UI_STORAGE_KEY, latest);
    const write = vi.spyOn(Storage.prototype, "setItem");

    useUiStore.getState().setView("workspace");

    expect(useUiStore.getState().view).toBe("workspace");
    expect(localStorage.getItem(UI_STORAGE_KEY)).toBe(latest);
    expect(write).not.toHaveBeenCalledWith(UI_STORAGE_KEY, expect.any(String));
  });

  it("publishes the local sidebar toggle without overwriting newer shared fields", () => {
    useUiStore.setState({ ...receiverUi, sidebarOpen: false });
    localStorage.setItem(UI_STORAGE_KEY, uiSnapshot(sharedUi));

    useUiStore.getState().toggleSidebar();

    expect(useUiStore.getState().sidebarOpen).toBe(true);
    expect(JSON.parse(localStorage.getItem(UI_STORAGE_KEY)!)).toEqual({
      state: { ...sharedUi, sidebarOpen: true },
      version: 3,
    });
  });

  it.each(["dark", receiverUi.themePref] as const)(
    "publishes an intentional selection of %s without overwriting the latest shared panels",
    (themePref) => {
      useUiStore.setState(receiverUi);
      localStorage.setItem(UI_STORAGE_KEY, uiSnapshot(sharedUi));

      useUiStore.getState().setThemePref(themePref);

      expect(useUiStore.getState().themePref).toBe(themePref);
      expect(JSON.parse(localStorage.getItem(UI_STORAGE_KEY)!)).toEqual({
        state: { ...sharedUi, themePref },
        version: 3,
      });
    },
  );
});
