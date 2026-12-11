import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { resetPrefsForTests, setPref } from "./prefs";
import { SESSION_KEY, SESSION_VERSION, type Session } from "./session";
import { flushSession, rememberedWorkspace, resetSessionForTests } from "./sessionPersist";
import { adoptSession, resetSessionRestoreForTests, restoreAtStartup } from "./sessionRestore";

const profileId = SEED_PROFILES[0]!.id;
const saved: Session = {
  version: SESSION_VERSION,
  workspaces: [
    {
      profileId,
      open: true,
      database: null,
      schema: null,
      tabs: [{ kind: "query", title: "Query 1", sql: "select 42", filePath: null, cursor: 5 }],
      activeTab: 0,
    },
  ],
  activeProfileId: profileId,
};

describe("session loading before persistence", () => {
  beforeEach(async () => {
    resetMockSettings();
    resetPrefsForTests();
    setPref("startupAction", "welcome");
    setPref("uiLanguage", "en-US");
    await ipc.settings.set(SESSION_KEY, saved);
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
  });

  afterEach(() => {
    resetSessionRestoreForTests();
    resetSessionForTests();
    vi.restoreAllMocks();
  });

  it("retains the saved workspace after a transient read failure on launch", async () => {
    const get = vi.spyOn(ipc.settings, "get").mockRejectedValueOnce(new Error("unavailable"));
    await restoreAtStartup({
      qc: new QueryClient(),
      openProfile: vi.fn(),
      prefsLoaded: async () => undefined,
    });

    expect(get).toHaveBeenCalledTimes(2);
    expect(rememberedWorkspace(profileId)).toEqual({ ...saved.workspaces[0], open: false });
  });

  it.each([
    [
      "launch",
      () =>
        restoreAtStartup({
          qc: new QueryClient(),
          openProfile: vi.fn(),
          prefsLoaded: async () => undefined,
        }),
    ],
    ["window promotion", () => adoptSession(new QueryClient())],
  ])("preserves the previous snapshot when session reading fails during %s", async (_, begin) => {
    const get = vi.spyOn(ipc.settings, "get").mockRejectedValue(new Error("unavailable"));
    const warn = vi.spyOn(toast, "warning");
    await begin();
    expect(await flushSession()).toBeNull();
    expect(warn).toHaveBeenCalledWith("Could not load the previous session", {
      description: "Save open queries to files until you can restart Tabler.",
    });

    get.mockRestore();
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(saved);
  });
});
