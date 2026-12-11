import { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { usePaletteStore } from "@/features/palette/store";
import { MAIN_WINDOW, resetWindowLabelForTests } from "@/features/tabs/windowHandoff";
import { ipc } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { SESSION_KEY, SESSION_VERSION, type Session } from "@/stores/session";
import { linkOpening, startupDone, useWindowShape } from "@/stores/windowShape";
import { openStartupConnection, resetStartupConnection } from "./startup";
import { useConnectionDialog } from "./store";
import { profileKeys } from "./useConnections";

const PG = SEED_PROFILES[0]!;

function deps(label = MAIN_WINDOW) {
  const qc = new QueryClient();
  qc.setQueryData(profileKeys.all, SEED_PROFILES);
  const openProfile = vi.fn();
  return {
    qc,
    openProfile,
    run: () =>
      openStartupConnection({
        qc,
        openProfile,
        prefsLoaded: () => Promise.resolve(),
        windowLabel: () => Promise.resolve(label),
      }),
  };
}

function delayProfiles(qc: QueryClient) {
  qc.removeQueries({ queryKey: profileKeys.all });
  let resolve!: (value: Awaited<ReturnType<typeof ipc.profiles.list>>) => void;
  const pending = new Promise<Awaited<ReturnType<typeof ipc.profiles.list>>>((done) => {
    resolve = done;
  });
  return {
    list: vi.spyOn(ipc.profiles, "list").mockReturnValue(pending),
    finish: () => resolve(SEED_PROFILES),
  };
}

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});

beforeEach(() => {
  resetMockSettings();
  resetPrefsForTests();
  resetStartupConnection();
  useWindowShape.setState({ decided: false, opening: false, linking: 0 });
});

afterEach(() => {
  useConnectionDialog.setState({ open: false, profile: null });
  usePaletteStore.setState({ connecting: [] });
  vi.restoreAllMocks();
});

describe("At launch: specific connection startup (§10.1 Connection startup)", () => {
  it("leaves default previous-workspace restore to the session host", async () => {
    const d = deps();
    expect(await d.run()).toBe("welcome");
    expect(d.openProfile).not.toHaveBeenCalled();
  });

  it("opens the chosen connection, once", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    const d = deps();
    expect(await d.run()).toBe("opened");
    expect(d.openProfile).toHaveBeenCalledWith(PG.id);
    // The window takes the workspace shape while it connects, not the Welcome one.
    expect(useWindowShape.getState().opening).toBe(true);
    expect(await d.run()).toBe("welcome");
    expect(d.openProfile).toHaveBeenCalledTimes(1);
  });

  it("keeps the workspace window while the launch connection is still pending", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    const d = deps();
    d.openProfile.mockImplementation((id: string) => usePaletteStore.getState().beginConnect(id));

    const startup = d.run().finally(startupDone);
    await vi.waitFor(() => expect(d.openProfile).toHaveBeenCalledWith(PG.id));
    expect(useWindowShape.getState()).toMatchObject({ decided: true, opening: true });

    usePaletteStore.getState().endConnect(PG.id);
    await startup;
    expect(useWindowShape.getState()).toMatchObject({ decided: true, opening: false });
  });

  it.each([
    ["connection", () => usePaletteStore.getState().beginConnect(SEED_PROFILES[1]!.id)],
    ["file link", () => linkOpening()],
  ])("does not start the saved connection after a %s is already opening", async (_, begin) => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    setPref("startupPromptForm", true);
    const d = deps();
    const profiles = delayProfiles(d.qc);

    const startup = d.run();
    await vi.waitFor(() => expect(profiles.list).toHaveBeenCalledOnce());
    begin();
    profiles.finish();

    expect(await startup).toBe("restored");
    expect(d.openProfile).not.toHaveBeenCalled();
    expect(useConnectionDialog.getState().open).toBe(false);
  });

  it("honors a change to the Welcome preference while saved profiles are loading", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    const d = deps();
    const profiles = delayProfiles(d.qc);

    const startup = d.run();
    await vi.waitFor(() => expect(profiles.list).toHaveBeenCalledOnce());
    setPref("startupAction", "welcome");
    profiles.finish();

    expect(await startup).toBe("welcome");
    expect(d.openProfile).not.toHaveBeenCalled();
  });

  it("Prompt the input form: opens the connection's form instead", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    setPref("startupPromptForm", true);
    const d = deps();
    expect(await d.run()).toBe("form");
    expect(d.openProfile).not.toHaveBeenCalled();
    expect(useConnectionDialog.getState()).toMatchObject({ open: true, profile: { id: PG.id } });
  });

  it("retries a temporary profile-list failure before opening the startup form", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    setPref("startupPromptForm", true);
    const d = deps();
    d.qc.removeQueries({ queryKey: profileKeys.all });
    const list = vi
      .spyOn(ipc.profiles, "list")
      .mockRejectedValueOnce(new Error("Temporary profile list failure"))
      .mockResolvedValueOnce(SEED_PROFILES);

    expect(await d.run()).toBe("form");

    expect(list).toHaveBeenCalledTimes(2);
    expect(d.openProfile).not.toHaveBeenCalled();
    expect(useConnectionDialog.getState()).toMatchObject({ open: true, profile: { id: PG.id } });
  });

  it("reports the startup load failure without clearing the chosen connection", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
    setPref("uiLanguage", "id");
    const d = deps();
    d.qc.removeQueries({ queryKey: profileKeys.all });
    const list = vi.spyOn(ipc.profiles, "list").mockRejectedValue(new Error("Profile list denied"));
    const error = vi.spyOn(toast, "error").mockReturnValue("notice");

    expect(await d.run()).toBe("load-failed");

    expect(list).toHaveBeenCalledTimes(2);
    expect(error).toHaveBeenCalledWith("Koneksi tersimpan tidak dapat dimuat.", {
      description: "Profile list denied",
    });
    expect(d.openProfile).not.toHaveBeenCalled();
    expect(getPrefs()).toMatchObject({ startupAction: "connection", startupProfileId: PG.id });
  });

  it("opens the chosen connection even if another workspace was open at quit", async () => {
    const chosen = SEED_PROFILES[1]!;
    await ipc.settings.set(SESSION_KEY, {
      version: SESSION_VERSION,
      workspaces: [
        { profileId: PG.id, open: true, database: null, schema: null, tabs: [], activeTab: null },
      ],
      activeProfileId: PG.id,
    } satisfies Session);
    setPref("startupAction", "connection");
    setPref("startupProfileId", chosen.id);
    const d = deps();
    expect(await d.run()).toBe("opened");
    expect(d.openProfile).toHaveBeenCalledExactlyOnceWith(chosen.id);
  });

  it("does nothing for the saved profile when the launch action is to reopen workspaces", async () => {
    setPref("startupAction", "workspaces");
    setPref("startupProfileId", PG.id);
    const d = deps();
    await d.run();
    expect(d.openProfile).not.toHaveBeenCalled();
  });

  it("opens nothing when the chosen connection was deleted", async () => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", "gone");
    const d = deps();
    expect(await d.run()).toBe("missing");
    expect(d.openProfile).not.toHaveBeenCalled();
  });
});

describe("At launch: only the main window runs it", () => {
  beforeEach(() => {
    setPref("startupAction", "connection");
    setPref("startupProfileId", PG.id);
  });

  it("does nothing in a window opened later (File ▸ New Window, Open in New Window)", async () => {
    const d = deps("w-2");
    expect(await d.run()).toBe("other-window");
    expect(d.openProfile).not.toHaveBeenCalled();
    expect(useConnectionDialog.getState().open).toBe(false);
  });

  it("does not pop the connection form in another window either", async () => {
    setPref("startupPromptForm", true);
    expect(await deps("w-3").run()).toBe("other-window");
    expect(useConnectionDialog.getState().open).toBe(false);
  });

  it("still opens the chosen connection once in the main window", async () => {
    const d = deps(MAIN_WINDOW);
    expect(await d.run()).toBe("opened");
    expect(d.openProfile).toHaveBeenCalledTimes(1);
  });

  it("asks the backend for this window's label by default", async () => {
    vi.spyOn(ipc.windows, "label").mockResolvedValue("w-2");
    resetWindowLabelForTests();
    const qc = new QueryClient();
    qc.setQueryData(profileKeys.all, SEED_PROFILES);
    const openProfile = vi.fn();
    const outcome = await openStartupConnection({
      qc,
      openProfile,
      prefsLoaded: () => Promise.resolve(),
    });
    expect(outcome).toBe("other-window");
    expect(openProfile).not.toHaveBeenCalled();
    resetWindowLabelForTests();
  });
});
