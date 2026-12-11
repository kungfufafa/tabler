import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { BackupDialog } from "./BackupDialog";
import { SqlitePanel } from "./SqlitePanel";
import * as pickers from "./pickers";
import { closeBackup, openBackup, resetBackupStore, useBackupStore } from "./store";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  warning: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

const DEST = "/Users/me/Backups/remote-copy.sqlite";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((deliver, fail) => {
    resolve = deliver;
    reject = fail;
  });
  return { promise, resolve, reject };
}

function renderWithQueries(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(ui, {
    wrapper: ({ children }) => (
      <QueryClientProvider client={client}>{children}</QueryClientProvider>
    ),
  });
}

async function remoteProfile(): Promise<ConnectionProfile> {
  const base = (await ipc.profiles.list()).find((p) => p.id === "p-sample-sqlite")!;
  return {
    ...base,
    sqlitePath: "/srv/app/data.sqlite",
    ssh: {
      host: "files.example.com",
      port: 22,
      user: "deploy",
      auth: "agent",
      keyPath: null,
      localPort: null,
      keepaliveSecs: null,
    },
  };
}

beforeEach(() => {
  resetPrefsForTests({ ...DEFAULT_PREFS, exportRevealPopup: false });
  resetBackupStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  vi.spyOn(window, "prompt").mockReturnValue(DEST);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("SQLite copy selection", () => {
  it("returns focus after a selected destination fails so Enter can reopen the picker", async () => {
    const user = userEvent.setup();
    const profile = await ipc.profiles.get("p-sample-sqlite");
    const copy = vi
      .spyOn(ipc.backup, "copySqlite")
      .mockRejectedValueOnce(new Error("The destination is the source database"))
      .mockResolvedValueOnce(2048);
    renderWithQueries(<SqlitePanel profile={profile} mode="backup" onChooseOther={null} />);
    const button = screen.getByRole("button", { name: /Copy Database File/ });
    const picker = vi
      .spyOn(pickers, "pickSqliteCopyPath")
      .mockImplementationOnce(async () => {
        button.blur();
        return profile.sqlitePath;
      })
      .mockResolvedValueOnce(DEST);

    await user.click(button);
    await waitFor(() => expect(toast.error).toHaveBeenCalledOnce());
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveFocus();

    await user.keyboard("{Enter}");
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(picker).toHaveBeenCalledTimes(2);
    expect(copy.mock.calls.map(([, path]) => path)).toEqual([profile.sqlitePath, DEST]);
  });

  it.each(["resolves", "rejects"] as const)(
    "keeps the reopened Backup picker active when the old picker %s",
    async (outcome) => {
      const profile = await ipc.profiles.get("p-sample-sqlite");
      const oldPicker = deferred<string>();
      const newPicker = deferred<string>();
      const picker = vi
        .spyOn(pickers, "pickSqliteCopyPath")
        .mockReturnValueOnce(oldPicker.promise)
        .mockReturnValueOnce(newPicker.promise);
      const copy = vi.spyOn(ipc.backup, "copySqlite").mockResolvedValue(2048);
      const request = { mode: "backup", profileId: profile.id, database: null } as const;
      renderWithQueries(<BackupDialog />);
      act(() => openBackup(request));
      fireEvent.click(await screen.findByRole("button", { name: /Copy Database File/ }));
      expect(picker).toHaveBeenCalledOnce();
      const oldPreparation = useBackupStore.getState().preparation;
      expect(oldPreparation).not.toBeNull();

      act(() => {
        closeBackup();
        openBackup(request);
      });
      const reopened = await screen.findByRole("button", { name: /Copy Database File/ });
      fireEvent.click(reopened);
      expect(picker).toHaveBeenCalledTimes(2);
      const newPreparation = useBackupStore.getState().preparation;
      expect(newPreparation).not.toBeNull();
      expect(newPreparation).not.toBe(oldPreparation);
      expect(reopened).toHaveAttribute("aria-disabled", "true");

      await act(async () => {
        if (outcome === "resolves") oldPicker.resolve("/discarded/copy.sqlite");
        else oldPicker.reject(new Error("The old save picker failed"));
      });
      expect(copy).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(toast.success).not.toHaveBeenCalled();
      expect(useBackupStore.getState().preparation).toBe(newPreparation);
      expect(reopened).toHaveAttribute("aria-disabled", "true");

      await act(async () => newPicker.resolve(DEST));
      expect(copy).toHaveBeenCalledExactlyOnceWith(profile.id, DEST, profile.updatedAt, undefined);
      expect(toast.success).toHaveBeenCalledExactlyOnceWith(
        `Copied ${profile.name}`,
        expect.objectContaining({ description: expect.stringContaining("remote-copy.sqlite") }),
      );
      expect(useBackupStore.getState().preparation).toBeNull();
      expect(reopened).toBeEnabled();
      expect(reopened).not.toHaveAttribute("aria-disabled");
    },
  );

  it("refreshes the source for retry if its saved profile changes while the picker is open", async () => {
    const template = await ipc.profiles.get("p-sample-sqlite");
    const credentials = {
      password: null,
      sshPassword: null,
      sshPassphrase: null,
      clearPassword: false,
    };
    const profile = await ipc.profiles.save({
      ...credentials,
      profile: {
        ...template,
        id: crypto.randomUUID(),
        sqlitePath: "/fixtures/old-source.sqlite",
        updatedAt: "",
      },
    });
    try {
      const delayed = deferred<string>();
      const picker = vi.spyOn(pickers, "pickSqliteCopyPath");
      picker.mockReturnValueOnce(delayed.promise).mockResolvedValue(DEST);
      const copy = vi.spyOn(ipc.backup, "copySqlite");
      renderWithQueries(<BackupDialog />);
      act(() => openBackup({ mode: "backup", profileId: profile.id, database: null }));
      fireEvent.click(await screen.findByRole("button", { name: /Copy Database File/ }));
      expect(picker.mock.calls[0]?.[0]).toMatch(/^old-source-/);

      const updated = await ipc.profiles.save({
        ...credentials,
        profile: { ...profile, sqlitePath: "/fixtures/new-source.sqlite" },
      });
      await act(async () => delayed.resolve(DEST));
      expect(toast.success).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("Could not copy the database file", {
        description: expect.stringContaining("The saved connection changed"),
      });
      expect(await screen.findByText("/fixtures/new-source.sqlite")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /Copy Database File/ }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(picker.mock.calls[1]?.[0]).toMatch(/^new-source-/);
      expect(copy).toHaveBeenLastCalledWith(profile.id, DEST, updated.updatedAt, undefined);
    } finally {
      await ipc.profiles.delete(profile.id);
    }
  });

  it.each(["profile", "mode"])(
    "ignores a standalone picker after its %s changes",
    async (change) => {
      const profile = await ipc.profiles.get("p-sample-sqlite");
      const delayed = deferred<string>();
      vi.spyOn(pickers, "pickSqliteCopyPath").mockReturnValue(delayed.promise);
      const copy = vi.spyOn(ipc.backup, "copySqlite").mockResolvedValue(2048);
      const view = renderWithQueries(
        <SqlitePanel profile={profile} mode="backup" onChooseOther={null} />,
      );
      fireEvent.click(screen.getByRole("button", { name: /Copy Database File/ }));
      view.rerender(
        <SqlitePanel
          profile={change === "profile" ? { ...profile, id: "another-profile" } : profile}
          mode={change === "mode" ? "restore" : "backup"}
          onChooseOther={null}
        />,
      );
      await act(async () => delayed.resolve("/discarded/copy.sqlite"));
      expect(copy).not.toHaveBeenCalled();
    },
  );

  it("opens one cached or fresh picker at a time and reports a started copy after closing", async () => {
    const profile = await remoteProfile();
    const info = await ipc.connections.connect(profile.id);
    act(() => useConnectionsStore.getState().add(info));
    const delayed = deferred<string>();
    const copied = deferred<number>();
    const picker = vi.spyOn(pickers, "pickSqliteCopyPath").mockReturnValue(delayed.promise);
    const copy = vi.spyOn(ipc.backup, "copySqlite").mockReturnValue(copied.promise);
    const view = renderWithQueries(
      <SqlitePanel profile={profile} mode="backup" onChooseOther={null} />,
    );
    const fresh = screen.getByRole("button", { name: /Download Fresh Copy First/ });
    const cached = screen.getByRole("button", { name: /Copy Cached File/ });
    act(() => {
      fireEvent.click(fresh);
      fireEvent.click(cached);
    });
    expect(picker).toHaveBeenCalledOnce();
    expect(fresh).toHaveAttribute("aria-disabled", "true");
    expect(cached).toHaveAttribute("aria-disabled", "true");

    await act(async () => delayed.resolve(DEST));
    expect(copy).toHaveBeenCalledExactlyOnceWith(profile.id, DEST, profile.updatedAt, true);
    view.unmount();
    await act(async () => copied.resolve(2048));
    expect(toast.success).toHaveBeenCalledWith(`Copied ${profile.name}`, expect.anything());
  });
});

describe("SqlitePanel over SSH", () => {
  it("warns that an open connection's backup is the cached copy, and offers a fresh one", async () => {
    const user = userEvent.setup();
    const profile = await remoteProfile();
    const info = await ipc.connections.connect(profile.id);
    act(() => useConnectionsStore.getState().add(info));
    const copy = vi.spyOn(ipc.backup, "copySqlite");
    renderWithQueries(<SqlitePanel profile={profile} mode="backup" onChooseOther={null} />);

    expect(screen.getByRole("note")).toHaveTextContent(/cached copy/);
    expect(screen.getByText("files.example.com:/srv/app/data.sqlite")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Copy Cached File/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(copy).toHaveBeenLastCalledWith(profile.id, DEST, profile.updatedAt, false);
    expect(JSON.stringify(toast.success.mock.calls[0])).toContain("cached copy");

    toast.success.mockClear();
    await user.click(screen.getByRole("button", { name: /Download Fresh Copy First/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(copy).toHaveBeenLastCalledWith(profile.id, DEST, profile.updatedAt, true);
    expect(JSON.stringify(toast.success.mock.calls[0])).not.toContain("cached copy");
  });

  it("requests a fresh download when the renderer cannot see a cache", async () => {
    const user = userEvent.setup();
    const profile = await remoteProfile();
    const copy = vi.spyOn(ipc.backup, "copySqlite");
    renderWithQueries(<SqlitePanel profile={profile} mode="backup" onChooseOther={null} />);
    expect(screen.getByRole("note")).toHaveTextContent(/downloaded for the backup/);
    expect(screen.queryByRole("button", { name: /Download Fresh Copy First/ })).toBeNull();
    await user.click(screen.getByRole("button", { name: /Download and Copy/ }));
    await waitFor(() =>
      expect(copy).toHaveBeenCalledWith(profile.id, DEST, profile.updatedAt, true),
    );
  });

  it("passes the saved revision for a local file without requesting an SSH download", async () => {
    const user = userEvent.setup();
    const profile = (await ipc.profiles.list()).find((p) => p.id === "p-sample-sqlite")!;
    const copy = vi.spyOn(ipc.backup, "copySqlite");
    renderWithQueries(<SqlitePanel profile={profile} mode="backup" onChooseOther={null} />);
    expect(screen.queryByRole("note")).toBeNull();
    await user.click(screen.getByRole("button", { name: /Copy Database File/ }));
    await waitFor(() =>
      expect(copy).toHaveBeenCalledWith(profile.id, DEST, profile.updatedAt, undefined),
    );
  });
});
