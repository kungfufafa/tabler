import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type LocationInspection } from "@/lib/ipc";
import { resetMockLocations } from "@/lib/ipc/mock/locations";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { FILE_MANAGER, REVEAL_LABEL } from "@/lib/platform";
import {
  DEFAULT_PREFS,
  PREFS_KEY,
  resetPrefsForTests,
  setPref,
  usePrefsStore,
} from "@/stores/prefs";
import { LocationsHost } from "./LocationsHost";
import { LocationsSettings } from "./LocationsSettings";
import { locationPrompt } from "./model";
import { resetLocationsStore } from "./store";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

function renderWith(ui: React.ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}>{ui}</QueryClientProvider>);
}

function holdInspection() {
  let finish!: (value: LocationInspection) => void;
  const result = new Promise<LocationInspection>((resolve) => {
    finish = resolve;
  });
  const inspect = vi.spyOn(ipc.locations, "inspect").mockReturnValueOnce(result);
  return { inspect, finish };
}

beforeEach(() => {
  resetMockLocations();
  resetLocationsStore();
  resetPrefsForTests();
  Object.values(toast).forEach((f) => f.mockClear());
});
afterEach(() => vi.restoreAllMocks());

describe("location reveal controls", () => {
  it("uses the system file manager and updates accessible labels when the UI language changes", async () => {
    const reveal = vi.spyOn(ipc.locations, "reveal").mockResolvedValue(undefined);
    renderWith(<LocationsSettings />);
    const data = await screen.findByRole("button", {
      name: `Show the connections and settings file in ${FILE_MANAGER}`,
    });
    expect(data).toHaveAttribute("title", REVEAL_LABEL);
    fireEvent.click(data);
    fireEvent.click(
      screen.getByRole("button", { name: `Show the queries folder in ${FILE_MANAGER}` }),
    );
    expect(reveal.mock.calls).toEqual([["data"], ["queries"]]);

    act(() => setPref("uiLanguage", "id"));
    expect(
      screen.getByRole("button", { name: `Tampilkan folder kueri di ${FILE_MANAGER}` }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", {
        name: `Tampilkan file koneksi dan pengaturan di ${FILE_MANAGER}`,
      }),
    ).toBeInTheDocument();
  });
});

describe("locationPrompt", () => {
  const seen = {
    path: "/x/Tabler",
    isCurrent: false,
    hasData: false,
    queryFiles: 0,
    problem: null,
  };
  it("offers Move existing data / Start empty, or Use / Replace when data is there", () => {
    expect(locationPrompt("data", seen).choices.map((c) => c.change)).toEqual(["empty", "move"]);
    expect(locationPrompt("data", { ...seen, hasData: true }).choices.map((c) => c.change)).toEqual(
      ["replace", "useExisting"],
    );
    const q = locationPrompt("queries", { ...seen, hasData: true, queryFiles: 3 });
    expect(q.title).toContain("3 .sql files");
    expect(q.choices.map((c) => c.change)).toEqual(["useExisting", "move"]);
  });
});

describe("Settings ▸ Locations", () => {
  it("moves the connections and settings folder after a restart, and queries at once", async () => {
    const setData = vi.spyOn(ipc.locations, "setData");
    const setQueries = vi.spyOn(ipc.locations, "setQueries");
    renderWith(<LocationsSettings />);
    expect(await screen.findByText(/tabler\.sqlite/)).toBeInTheDocument();
    expect(screen.getByText(/stay in the macOS Keychain/)).toBeInTheDocument();

    vi.spyOn(window, "prompt").mockReturnValueOnce("/Users/me/Dropbox/Tabler");
    fireEvent.click(screen.getAllByRole("button", { name: "Choose…" })[0]!);
    fireEvent.click(await screen.findByRole("button", { name: "Move Existing Data" }));
    await waitFor(() => expect(setData).toHaveBeenCalledWith("/Users/me/Dropbox/Tabler", "move"));
    expect(
      await screen.findByText("After a restart: /Users/me/Dropbox/Tabler"),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Restart Now" })).toBeInTheDocument();

    // A folder that already holds data: Use Its Data / Replace It.
    vi.spyOn(window, "prompt").mockReturnValueOnce(
      "/Users/me/Library/Mobile Documents/com~apple~CloudDocs/Tabler",
    );
    fireEvent.click(screen.getAllByRole("button", { name: "Choose…" })[0]!);
    expect(await screen.findByRole("button", { name: "Replace It" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

    vi.spyOn(window, "prompt").mockReturnValueOnce("/Users/me/queries");
    fireEvent.click(screen.getAllByRole("button", { name: "Choose…" })[1]!);
    fireEvent.click(await screen.findByRole("button", { name: "Move Existing Queries" }));
    await waitFor(() => expect(setQueries).toHaveBeenCalledWith("/Users/me/queries", "move"));
    expect(await screen.findByText("/Users/me/queries")).toBeInTheDocument();
  });

  it("refuses folders that do not exist", async () => {
    renderWith(<LocationsSettings />);
    await screen.findByText(/tabler\.sqlite/);
    vi.spyOn(window, "prompt").mockReturnValueOnce("/Volumes/Gone");
    fireEvent.click(screen.getAllByRole("button", { name: "Choose…" })[0]!);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("That folder cannot be used", {
        description: "The folder does not exist.",
      }),
    );
  });

  it("holds a requested restart until the pending preference write succeeds", async () => {
    resetMockSettings();
    await ipc.settings.set(PREFS_KEY, DEFAULT_PREFS);
    const current = await ipc.locations.get();
    vi.spyOn(ipc.locations, "get").mockResolvedValue({
      ...current,
      pendingDataDir: "/Users/me/Dropbox/Tabler",
    });
    const restart = vi.spyOn(ipc.locations, "restart").mockResolvedValue(undefined);
    const save = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockRejectedValueOnce(new Error("App database is temporarily unavailable"));
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    renderWith(<LocationsSettings />);
    const restartButton = await screen.findByRole("button", { name: "Restart Now" });

    vi.useFakeTimers();
    try {
      setPref("connectTimeout", 90);
      await act(async () => {
        fireEvent.click(restartButton);
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(restart).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("Could not save preferences", expect.any(Object));
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({
        connectTimeout: DEFAULT_PREFS.connectTimeout,
      });

      await act(async () => {
        fireEvent.click(restartButton);
        await vi.advanceTimersByTimeAsync(500);
      });
      expect(save).toHaveBeenCalledTimes(2);
      expect(restart).toHaveBeenCalledOnce();
      expect((await ipc.settings.get())[PREFS_KEY]).toMatchObject({ connectTimeout: 90 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("accepts one folder choice until inspection ends and allows another after Cancel", async () => {
    const { inspect, finish } = holdInspection();
    const dataPath = "/Users/me/Dropbox/Tabler";
    const queriesPath = "/Users/me/queries";
    const pick = vi
      .spyOn(window, "prompt")
      .mockReturnValueOnce(dataPath)
      .mockReturnValueOnce(queriesPath);
    renderWith(<LocationsSettings />);
    const [data, queries] = await screen.findAllByRole("button", { name: "Choose…" });
    fireEvent.click(data!);
    await waitFor(() => expect(inspect).toHaveBeenCalledWith("data", dataPath));
    fireEvent.click(queries!);
    expect(pick).toHaveBeenCalledOnce();

    await act(async () =>
      finish({ path: dataPath, isCurrent: false, hasData: false, queryFiles: 0, problem: null }),
    );
    const confirmation = await screen.findByRole("alertdialog");
    expect(confirmation).toHaveTextContent(dataPath);
    fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
    fireEvent.click(queries!);
    expect(await screen.findByRole("alertdialog")).toHaveTextContent(queriesPath);
  });

  it("keeps a scheduled data folder change when its inspection finishes after leaving Locations", async () => {
    const current = await ipc.locations.get();
    const pendingDataDir = "/Users/me/Dropbox/Tabler";
    vi.spyOn(ipc.locations, "get").mockResolvedValue({ ...current, pendingDataDir });
    const { inspect, finish } = holdInspection();
    const pick = vi.spyOn(window, "prompt").mockReturnValue(current.dataDir);
    const change = vi.spyOn(ipc.locations, "setData");
    const view = renderWith(<LocationsSettings />);
    expect(await screen.findByText(`After a restart: ${pendingDataDir}`)).toBeVisible();
    fireEvent.click(screen.getAllByRole("button", { name: "Choose…" })[0]!);
    await waitFor(() => expect(inspect).toHaveBeenCalledWith("data", current.dataDir));
    expect(pick).toHaveBeenCalledOnce();

    view.unmount();
    await act(async () =>
      finish({
        path: current.dataDir,
        isCurrent: true,
        hasData: true,
        queryFiles: 0,
        problem: null,
      }),
    );
    expect(change).not.toHaveBeenCalled();
  });
});

describe("LocationsHost", () => {
  it("shows the startup warnings and prunes old history", async () => {
    resetMockLocations({ warnings: ["The queries folder /Volumes/X is not available."] });
    const clearBefore = vi.spyOn(ipc.history, "clearBefore");
    setPref("historyRetention", "1y");
    usePrefsStore.setState({ loaded: true });
    renderWith(<LocationsHost />);
    await waitFor(() =>
      expect(toast.warning).toHaveBeenCalledWith(
        "The queries folder /Volumes/X is not available.",
        expect.any(Object),
      ),
    );
    await waitFor(() => expect(clearBefore).toHaveBeenCalledOnce());
    const cutoff = new Date(clearBefore.mock.calls[0]![0]);
    expect(Date.now() - cutoff.getTime()).toBeGreaterThan(364 * 86_400_000);
  });
});
