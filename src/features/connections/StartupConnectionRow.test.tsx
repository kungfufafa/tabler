import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { DEFAULT_PREFS, getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { StartupConnectionRow } from "./StartupConnectionRow";

beforeAll(async () => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  await import("@/lib/ipc/mock");
});

beforeEach(() => resetPrefsForTests());
afterEach(() => {
  resetPrefsForTests();
  vi.restoreAllMocks();
});

const pg = SEED_PROFILES[0]!;
const startupProfile = {
  startupAction: "connection",
  startupProfileId: pg.id,
  startupPromptForm: true,
} as const;

describe("Settings ▸ General ▸ At launch", () => {
  it("chooses a connection to open at startup, and the input form option", async () => {
    const user = userEvent.setup();
    render(<StartupConnectionRow />);
    const select = screen.getByRole("combobox", { name: "At launch" });
    expect(select).toHaveTextContent("Reopen previous workspaces");
    expect(screen.queryByRole("checkbox", { name: "Prompt the input form" })).toBeNull();
    select.focus();
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("option", { name: `Open connection ▸ ${pg.name}` }));
    expect(getPrefs()).toMatchObject({ startupAction: "connection", startupProfileId: pg.id });
    await user.click(screen.getByRole("checkbox", { name: "Prompt the input form" }));
    expect(getPrefs().startupPromptForm).toBe(true);
    await waitFor(() => expect(select).toHaveTextContent(pg.name));
  });

  it("shows a pending launch choice while saved connections are loading", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, ...startupProfile });
    let finish!: (profiles: ConnectionProfile[]) => void;
    vi.spyOn(ipc.profiles, "list").mockReturnValueOnce(
      new Promise((resolve) => (finish = resolve)),
    );
    render(<StartupConnectionRow />);
    const select = screen.getByRole("combobox", { name: "At launch" });
    expect(select).not.toHaveTextContent("(deleted)");
    expect(select).toHaveTextContent("(loading…)");
    await act(async () => finish([pg]));
    expect(select).toHaveTextContent(pg.name);
    expect(screen.getByRole("checkbox", { name: "Prompt the input form" })).toBeChecked();
  });

  it("preserves the startup choice and retries a failed list in place", async () => {
    const user = userEvent.setup();
    resetPrefsForTests({ ...DEFAULT_PREFS, ...startupProfile });
    const list = vi
      .spyOn(ipc.profiles, "list")
      .mockRejectedValueOnce(new Error("Temporary list error"))
      .mockResolvedValueOnce([pg]);
    await act(async () => {
      render(<StartupConnectionRow />);
    });
    const select = screen.getByRole("combobox", { name: "At launch" });
    expect(select).not.toHaveTextContent("(deleted)");
    expect(select).toHaveTextContent("(unavailable)");
    expect(getPrefs()).toMatchObject(startupProfile);
    await user.click(screen.getByRole("button", { name: "Retry loading connections" }));

    expect(list).toHaveBeenCalledTimes(2);
    expect(select).toHaveTextContent(pg.name);
    expect(select).toHaveFocus();
    expect(getPrefs()).toMatchObject(startupProfile);
  });

  it("localizes a pending Indonesian launch choice and its retry", async () => {
    const user = userEvent.setup();
    resetPrefsForTests({ ...DEFAULT_PREFS, ...startupProfile, uiLanguage: "id" });
    let fail!: (error: Error) => void;
    vi.spyOn(ipc.profiles, "list")
      .mockReturnValueOnce(new Promise((_, reject) => (fail = reject)))
      .mockResolvedValueOnce([pg]);
    render(<StartupConnectionRow />);

    const select = screen.getByRole("combobox", { name: "Saat aplikasi dibuka" });
    expect(select).toHaveTextContent("Buka koneksi ▸ (memuat…)");
    expect(select).toHaveAccessibleDescription("Memuat koneksi tersimpan…");
    await act(async () => fail(new Error("Temporary list error")));
    expect(select).toHaveTextContent("Buka koneksi ▸ (tidak tersedia)");
    expect(select).toHaveAccessibleDescription("Koneksi tersimpan tidak dapat dimuat.");
    await user.click(screen.getByRole("button", { name: "Coba lagi memuat koneksi" }));

    expect(select).toHaveTextContent(`Buka koneksi ▸ ${pg.name}`);
    expect(select).toHaveFocus();
    expect(screen.getByRole("checkbox", { name: "Tampilkan formulir koneksi" })).toBeChecked();
    expect(getPrefs()).toMatchObject(startupProfile);
  });

  it("identifies a missing launch connection after a successful list", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, ...startupProfile });
    vi.spyOn(ipc.profiles, "list").mockResolvedValueOnce([]);
    await act(async () => {
      render(<StartupConnectionRow />);
    });
    expect(screen.getByRole("combobox", { name: "At launch" })).toHaveTextContent("(deleted)");
    expect(
      screen.getByText("The chosen connection was deleted. Tabler opens the welcome screen."),
    ).toBeInTheDocument();
    expect(getPrefs()).toMatchObject(startupProfile);
  });
});
