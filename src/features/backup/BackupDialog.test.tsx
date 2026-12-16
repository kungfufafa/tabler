import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { profileKeys, useProfileChanges } from "@/features/connections/useConnections";
import {
  ipc,
  type BackupEvent,
  type BackupJobRequest,
  type BackupJobResult,
  type ConnectionProfile,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { NotifyHost } from "@/features/notify/NotifyHost";
import { MOCK_BINARIES, mockBrewInstalls } from "@/lib/ipc/mock/backup";
import { mockListen } from "@/lib/ipc/mock/transport";
import { REVEAL_LABEL } from "@/lib/platform";
import { BackupHost } from "./BackupHost";
import { BACKUP_OPTIONS_KEY, loadBackupOptions } from "./options";
import * as pickers from "./pickers";
import { MAX_LOG_LINES, openBackup, resetBackupStore, useBackupStore } from "./store";
import { backupKeys } from "./useBackupData";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  warning: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

const guard = vi.hoisted(() => ({
  guardExecution: vi.fn(async () => true),
  READ_ONLY_MESSAGE: "This connection is read-only",
}));
vi.mock("@/features/safety/guard", () => guard);

beforeAll(async () => {
  // cmdk scrolls the active option into view.
  Element.prototype.scrollIntoView ??= function scrollIntoView() {};
  await ipc.profiles.list();
});

function ProfileChanges() {
  useProfileChanges();
  return null;
}

function setup(listenForProfiles = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      {listenForProfiles && <ProfileChanges />}
      <BackupHost />
    </QueryClientProvider>,
  );
  return qc;
}

async function openWindow(request: Parameters<typeof openBackup>[0]) {
  act(() => openBackup(request));
  return screen.findByRole("dialog");
}

const runRequest = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls[0]![0] as BackupJobRequest;

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((deliver, fail) => {
    resolve = deliver;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  localStorage.clear();
  // The success toast; the "open containing folder" popup is tested on its own.
  resetPrefsForTests({ ...DEFAULT_PREFS, exportRevealPopup: false });
  resetBackupStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
  guard.guardExecution.mockReset();
  guard.guardExecution.mockImplementation(async () => true);
});

it.each(["backup", "restore"] as const)(
  "keeps keyboard focus in %s when retrying the database inventory",
  async (mode) => {
    const user = userEvent.setup();
    const profileId = "p-local-pg";
    const inventory = await ipc.backup.inspectTarget(profileId);
    const failedRetry = deferred<typeof inventory>();
    const retry = deferred<typeof inventory>();
    const inspect = vi
      .spyOn(ipc.backup, "inspectTarget")
      .mockRejectedValueOnce(new Error("Server is unreachable"))
      .mockReturnValueOnce(failedRetry.promise)
      .mockReturnValueOnce(retry.promise);
    setup();
    const dialog = within(await openWindow({ mode, profileId, database: "analytics" }));
    const retryButton = await dialog.findByRole("button", { name: "Try Again" });
    retryButton.focus();

    try {
      await user.keyboard("{Enter}");
      await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
      expect(retryButton).toHaveFocus();
      expect(retryButton).toHaveAccessibleName("Retrying…");
      expect(retryButton).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Enter}");
      expect(inspect).toHaveBeenCalledTimes(2);

      await act(async () => failedRetry.reject(new Error("Server is still unreachable")));
      expect(await dialog.findByRole("alert")).toHaveTextContent("Server is still unreachable");
      expect(retryButton).toHaveAccessibleName("Try Again");
      expect(retryButton).toHaveFocus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(inspect).toHaveBeenCalledTimes(3));

      await act(async () => retry.resolve(inventory));
      expect(
        await dialog.findByRole("option", { name: "analytics", selected: true }),
      ).toBeVisible();
      const search = dialog.getByRole("textbox", { name: "Search databases" });
      expect(search).toHaveFocus();
      await user.keyboard("tabler");
      expect(search).toHaveValue("tabler");
    } finally {
      await act(async () => {
        failedRetry.resolve(inventory);
        retry.resolve(inventory);
      });
    }
  },
);

describe("Backup window", () => {
  it("clears the database search when switching Backup connections", async () => {
    const user = userEvent.setup();
    const profiles = await ipc.profiles.list();
    const initialProfiles = deferred<typeof profiles>();
    vi.spyOn(ipc.profiles, "list").mockReturnValueOnce(initialProfiles.promise);
    setup();
    const dialog = within(
      await openWindow({ mode: "backup", profileId: "p-local-pg", database: null }),
    );
    expect(dialog.queryByRole("option", { name: /tabler_dev/ })).not.toBeInTheDocument();
    await act(async () => initialProfiles.resolve(profiles));
    // Profile selection mounts a fresh database list once the saved profiles are available.
    await dialog.findByRole("option", { name: /tabler_dev/, selected: true });
    const connections = await dialog.findByRole("listbox", { name: "Connections" });
    const databases = await dialog.findByRole("listbox", { name: "Databases" });
    const search = dialog.getByRole("textbox", { name: "Search databases" });
    const start = dialog.getByRole("button", { name: /Start Backup/ });

    await user.type(search, "analytics");
    await user.click(within(connections).getByRole("option", { name: /Local Postgres/ }));
    expect(search).toHaveValue("analytics");
    expect(within(databases).getByRole("option", { name: "analytics" })).toBeVisible();
    expect(databases).not.toHaveAttribute("aria-activedescendant");

    await user.click(within(connections).getByRole("option", { name: /Shop MySQL/ }));
    expect(dialog.getByRole("textbox", { name: "Search databases" })).toHaveValue("");
    const selected = await dialog.findByRole("option", {
      name: /tabler_dev/,
      selected: true,
    });
    const newDatabases = await dialog.findByRole("listbox", { name: "Databases" });
    expect(within(newDatabases).getByRole("option", { name: "shop" })).toBeVisible();
    expect(newDatabases).toHaveAttribute("aria-activedescendant", selected.id);
    await waitFor(() => expect(start).toBeEnabled());
  });

  it.each([
    { label: "a held shortcut", key: { repeat: true }, allowDefault: false },
    { label: "IME composition", key: { isComposing: true }, allowDefault: true },
  ])(
    "ignores Ctrl+Enter from $label after cancelling the Backup folder picker",
    async ({ key, allowDefault }) => {
      const pending = deferred<string | null>();
      const picker = vi
        .spyOn(pickers, "pickBackupFolder")
        .mockReturnValueOnce(pending.promise)
        .mockResolvedValue(null);
      const run = vi.spyOn(ipc.backup, "run");
      setup();
      const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
      const start = within(dialog).getByRole("button", { name: /Start Backup/ });
      const shortcut = { key: "Enter", ctrlKey: true };
      await waitFor(() => expect(start).toBeEnabled());

      try {
        fireEvent.keyDown(start, shortcut);
        expect(picker).toHaveBeenCalledOnce();
        await act(async () => pending.resolve(null));

        const allowed = fireEvent.keyDown(start, { ...shortcut, ...key });
        expect(picker).toHaveBeenCalledOnce();
        expect(allowed).toBe(allowDefault);

        fireEvent.keyDown(start, shortcut);
        expect(picker).toHaveBeenCalledTimes(2);
        expect(run).not.toHaveBeenCalled();
      } finally {
        await act(async () => pending.resolve(null));
      }
    },
  );

  it.each([
    ["backup", "cancel"],
    ["backup", "error"],
    ["restore", "cancel"],
    ["restore", "error"],
  ] as const)("returns focus to the %s picker after %s", async (mode, outcome) => {
    const user = userEvent.setup();
    const pending = deferred<string | null>();
    const run = vi.spyOn(ipc.backup, "run");
    const inspect = vi.spyOn(ipc.backup, "inspectFile");
    setup();
    const dialog = await openWindow({ mode, profileId: "p-local-pg", database: null });
    const opener = await within(dialog).findByRole("button", {
      name: mode === "backup" ? /Start Backup/ : /Choose File/,
    });
    await waitFor(() => expect(opener).toBeEnabled());
    const picker = vi
      .spyOn(pickers, mode === "backup" ? "pickBackupFolder" : "pickRestoreFile")
      .mockImplementationOnce(() => {
        opener.blur();
        return pending.promise;
      })
      .mockResolvedValueOnce(null);

    await user.click(opener);
    expect(picker).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(document.body);
    expect(opener.closest("form")?.querySelector("[inert]")).toBeInTheDocument();
    fireEvent.click(opener);
    expect(picker).toHaveBeenCalledOnce();

    // jsdom does not block focus under inert. Verify interactivity at the focus event itself.
    const checkFocus = vi.fn(() => !opener.closest("[inert]") && !opener.matches(":disabled"));
    opener.addEventListener("focus", checkFocus);
    try {
      await act(async () => {
        if (outcome === "cancel") pending.resolve(null);
        else pending.reject(new Error("The picker failed"));
      });
      if (outcome === "error") {
        expect(toast.error).toHaveBeenCalledWith(
          mode === "backup" ? "Could not open the folder dialog" : "Could not open the file dialog",
          { description: "The picker failed" },
        );
      }
      expect(opener).toHaveFocus();
      expect(checkFocus).toHaveReturnedWith(true);
      await user.keyboard("{Enter}");
      expect(picker).toHaveBeenCalledTimes(2);
      expect(run).not.toHaveBeenCalled();
      expect(inspect).not.toHaveBeenCalled();
    } finally {
      opener.removeEventListener("focus", checkFocus);
    }
  });

  it.each(["resolves", "rejects"] as const)(
    "leaves the reopened form alone when an earlier backup picker %s",
    async (outcome) => {
      const folder = deferred<string>();
      const pick = vi.spyOn(pickers, "pickBackupFolder").mockReturnValue(folder.promise);
      const run = vi.spyOn(ipc.backup, "run").mockReturnValue(new Promise(() => {}));
      setup();
      const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
      const start = within(dialog).getByRole("button", { name: /Start Backup/ });
      await waitFor(() => expect(start).toBeEnabled());
      fireEvent.click(start);
      expect(pick).toHaveBeenCalledOnce();
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      const request = { mode: "restore", profileId: "p-local-pg", database: null } as const;
      const reopened = await openWindow(request);
      const choose = await within(reopened).findByRole("button", { name: /Choose File/ });
      choose.focus();

      await act(async () => {
        if (outcome === "resolves") folder.resolve("/discarded-folder");
        else folder.reject(new Error("The earlier picker failed"));
      });

      expect(choose).toHaveFocus();
      expect(run).not.toHaveBeenCalled();
      expect(toast.error).not.toHaveBeenCalled();
      expect(localStorage.getItem(BACKUP_OPTIONS_KEY)).toBeNull();
      expect(useBackupStore.getState()).toMatchObject({ request, run: null });
    },
  );

  it("asks for another backup source when its database disappears while choosing a folder", async () => {
    const profile = await ipc.profiles.get("p-local-pg");
    const inventory = await ipc.backup.inspectTarget(profile.id);
    vi.spyOn(ipc.backup, "inspectTarget").mockResolvedValue(inventory);
    const folder = deferred<string>();
    const pick = vi
      .spyOn(pickers, "pickBackupFolder")
      .mockReturnValueOnce(folder.promise)
      .mockResolvedValueOnce("/retry-backups");
    const run = vi.spyOn(ipc.backup, "run");
    const qc = setup();
    const dialog = await openWindow({
      mode: "backup",
      profileId: "p-local-pg",
      database: "analytics",
    });
    const start = within(dialog).getByRole("button", { name: /Start Backup/ });
    await waitFor(() => expect(start).toBeEnabled());
    const gzip = within(dialog).getByRole("checkbox", { name: /Compress file using Gzip/ });
    fireEvent.click(gzip);
    fireEvent.click(start);
    expect(pick).toHaveBeenCalledOnce();

    await act(async () =>
      qc.setQueryData(backupKeys.target(profile.id, profile.updatedAt), {
        ...inventory,
        databases: inventory.databases.filter((name) => name !== "analytics"),
      }),
    );
    await act(async () => folder.resolve("/discarded-backups"));

    expect(run).not.toHaveBeenCalled();
    expect(localStorage.getItem(BACKUP_OPTIONS_KEY)).toBeNull();
    expect(toast.error).toHaveBeenCalledWith("Could not confirm the backup source", {
      description: "Review the connection and database, then start the backup again.",
    });
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /analytics.*choose another database/i,
    );
    expect(start).toBeDisabled();
    expect(gzip).toBeChecked();

    fireEvent.click(within(dialog).getByRole("option", { name: /tabler_dev/ }));
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(pick.mock.calls).toEqual([[null], [null]]);
    expect(run).toHaveBeenCalledOnce();
    expect(runRequest(run)).toMatchObject({ database: "tabler_dev", gzip: true });
    expect(runRequest(run).path).toMatch(/^\/retry-backups\//);
  });

  it("checks the reviewed backup binary again after the folder picker returns", async () => {
    const folder = deferred<string>();
    const pick = vi
      .spyOn(pickers, "pickBackupFolder")
      .mockReturnValueOnce(folder.promise)
      .mockResolvedValueOnce("/retry-backups");
    const binary = MOCK_BINARIES.postgres.find((item) => item.tool === "pg_dump")!;
    const replacement = { ...binary, path: "D:\\Tools\\pg_dump.exe" };
    vi.spyOn(ipc.backup, "binaries").mockResolvedValue([binary]);
    const run = vi.spyOn(ipc.backup, "run");
    const qc = setup();
    const dialog = within(
      await openWindow({ mode: "backup", profileId: "p-local-pg", database: "analytics" }),
    );
    const start = dialog.getByRole("button", { name: /Start Backup/ });
    const gzip = dialog.getByRole("checkbox", { name: /Compress file using Gzip/ });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(gzip);
    start.focus();
    fireEvent.click(start);
    expect(pick).toHaveBeenCalledOnce();
    start.blur();

    act(() => qc.setQueryData(backupKeys.binaries("postgres"), [replacement]));
    await act(async () => folder.resolve("/discarded-backups"));

    expect(run).not.toHaveBeenCalled();
    expect(localStorage.getItem(BACKUP_OPTIONS_KEY)).toBeNull();
    expect(toast.error).toHaveBeenCalledWith("Could not confirm the backup tool", {
      description: "Review the selected version, then start the backup again.",
    });
    expect(gzip).toBeChecked();
    expect(start).toHaveFocus();
    fireEvent.click(start);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(pick.mock.calls).toEqual([[null], [null]]);
    expect(run).toHaveBeenCalledOnce();
    expect(runRequest(run)).toMatchObject({
      binaryPath: replacement.path,
      database: "analytics",
      gzip: true,
    });
    expect(runRequest(run).path).toMatch(/^\/retry-backups\//);
  });

  it("discards the folder choice when the saved Backup source changes during the picker", async () => {
    const user = userEvent.setup();
    const profile = await ipc.profiles.get("p-local-pg");
    const revised = { ...profile, host: "different.example", updatedAt: "2026-12-09T00:00:00Z" };
    const inventory = await ipc.backup.inspectTarget(profile.id);
    const folder = deferred<string>();
    vi.spyOn(ipc.profiles, "list").mockResolvedValue([profile]);
    const inspect = vi.spyOn(ipc.backup, "inspectTarget").mockResolvedValue(inventory);
    const pick = vi.spyOn(pickers, "pickBackupFolder");
    const stamp = vi.spyOn(ipc.backup, "syncProfileStamp");
    const run = vi.spyOn(ipc.backup, "run");
    const qc = setup();
    const dialog = within(
      await openWindow({ mode: "backup", profileId: profile.id, database: "analytics" }),
    );
    const start = dialog.getByRole("button", { name: /Start Backup/ });
    pick
      .mockImplementationOnce(() => {
        start.blur();
        return folder.promise;
      })
      .mockResolvedValueOnce(null);
    try {
      await waitFor(() => expect(start).toBeEnabled());
      await user.click(start);
      expect(pick).toHaveBeenCalledOnce();

      await act(async () => qc.setQueryData(profileKeys.all, [revised]));
      await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
      await act(async () => folder.resolve("/old-destination"));
      expect(stamp).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(localStorage.getItem(BACKUP_OPTIONS_KEY)).toBeNull();
      expect(toast.error).toHaveBeenCalledWith("Could not confirm the backup source", {
        description: "Review the connection and database, then start the backup again.",
      });
      expect(start).toBeEnabled();
      expect(start).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(pick).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => folder.resolve("/old-destination"));
    }
  });

  it("backs up a database with pg_dump, options and a file name pattern", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    expect(within(dialog).getByText("Backup database")).toBeInTheDocument();

    // Column 1: PostgreSQL / MySQL connections only.
    const conns = await within(dialog).findByRole("listbox", { name: "Connections" });
    expect(await within(conns).findByText("Local Postgres")).toBeInTheDocument();
    expect(within(conns).getByText("Shop MySQL")).toBeInTheDocument();
    expect(within(conns).queryByText("Tabler Sample")).toBeNull();

    // Column 2: the databases (the profile's default one selected), with search.
    const dbs = await within(dialog).findByRole("listbox", { name: "Databases" });
    const selected = await within(dbs).findByRole("option", { selected: true });
    expect(selected).toHaveTextContent("tabler_dev");
    await user.type(within(dialog).getByLabelText("Search databases"), "ecom");
    expect(
      within(dbs)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["ecommerce_sales"]);
    await user.clear(within(dialog).getByLabelText("Search databases"));

    // Column 3: the version matching the server, options, gzip and the file name.
    expect(await within(dialog).findByText("PostgreSQL 17.6 — pg_dump")).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: /Add option/ }));
    await user.type(await screen.findByLabelText("Option"), "--no-ow");
    await user.click(await screen.findByText("--no-owner"));
    expect(within(dialog).getByRole("button", { name: "Remove --no-owner" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("checkbox", { name: /Compress file using Gzip/ }));
    expect(within(dialog).getByTestId("backup-file-preview").textContent).toMatch(
      /^tabler_dev_\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.sql\.gz$/,
    );

    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups");
    const run = vi.spyOn(ipc.backup, "run");
    await user.click(within(dialog).getByRole("button", { name: /Start Backup/ }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const req = runRequest(run);
    expect(req).toMatchObject({
      kind: "backup",
      profileId: "p-local-pg",
      database: "tabler_dev",
      binaryPath: "/opt/homebrew/opt/postgresql@17/bin/pg_dump",
      flags: ["--no-owner"],
      gzip: true,
    });
    expect(req.path).toMatch(/^\/Users\/me\/Backups\/tabler_dev_.*\.sql\.gz$/);
    expect(toast.success.mock.calls[0]![0]).toBe("Backed up tabler_dev");
    const action = (toast.success.mock.calls[0]![1] as { action: { label: string } }).action;
    expect(action.label).toBe(REVEAL_LABEL);
    // The window closed; the options are remembered for PostgreSQL.
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(loadBackupOptions("postgres")).toMatchObject({
      flags: ["--no-owner"],
      gzip: true,
      binaryPath: "/opt/homebrew/opt/postgresql@17/bin/pg_dump",
    });
    expect(localStorage.getItem(BACKUP_OPTIONS_KEY)).toContain("/Users/me/Backups");
  });

  it("custom-format archives are not gzipped and get .dump", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    await within(dialog).findByText("PostgreSQL 17.6 — pg_dump");
    await user.click(within(dialog).getByRole("checkbox", { name: /Compress file using Gzip/ }));
    await user.click(within(dialog).getByRole("button", { name: /Add option/ }));
    await user.click(await screen.findByText("--format=custom"));
    expect(
      within(dialog).getByRole("checkbox", { name: /Compress file using Gzip/ }),
    ).toBeDisabled();
    expect(within(dialog).getByTestId("backup-file-preview").textContent).toMatch(/\.dump$/);
  });

  it("shows a failure and its log, then goes back to the options", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-shop-mysql", database: "sys" });
    const dbs = await within(dialog).findByRole("listbox", { name: "Databases" });
    expect(await within(dbs).findByRole("option", { selected: true })).toHaveTextContent("sys");
    expect(await within(dialog).findByText("MySQL 9.6.0 — mysqldump")).toBeInTheDocument();
    // MySQL starts from --single-transaction.
    expect(
      within(dialog).getByRole("button", { name: "Remove --single-transaction" }),
    ).toBeInTheDocument();
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups");
    await user.click(within(dialog).getByRole("button", { name: /Start Backup/ }));

    const alert = await within(dialog).findByText(/mysqldump failed: Got error: 1044/);
    expect(alert).toBeInTheDocument();
    const log = within(dialog).getByRole("log");
    expect(log).toHaveTextContent("Access denied for user");
    expect(log).toHaveTextContent("--protocol=TCP");
    expect(toast.error).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: /Back/ }));
    expect(within(dialog).getByRole("button", { name: /Start Backup/ })).toBeInTheDocument();
  });

  it.each(["backup", "restore"] as const)(
    "returns from a failed %s log to the retained form by keyboard",
    async (mode) => {
      const user = userEvent.setup();
      setup();
      const dialog = within(
        await openWindow({ mode, profileId: "p-local-pg", database: "analytics" }),
      );
      const sourcePath = "/backup-qa/source.dump";
      vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/backup-qa");
      vi.spyOn(pickers, "pickRestoreFile").mockResolvedValue(sourcePath);
      if (mode === "restore") {
        await user.click(await dialog.findByRole("button", { name: /Choose File/ }));
        expect(await dialog.findByTestId("restore-file-name")).toHaveTextContent("source.dump");
      } else {
        await user.click(await dialog.findByRole("checkbox", { name: /Compress file using Gzip/ }));
      }

      const pending = deferred<BackupJobResult>();
      const run =
        mode === "backup"
          ? vi.spyOn(ipc.backup, "run")
          : vi.spyOn(ipc.backup, "runPreparedRestore");
      run.mockReturnValueOnce(pending.promise).mockResolvedValueOnce({
        path: sourcePath,
        bytes: 100,
        durationMs: 10,
        errors: 0,
      });
      const start = () => dialog.getByRole("button", { name: /Start (Backup|Restore)/ });
      await waitFor(() => expect(start()).toBeEnabled());
      await user.click(start());
      const cancel = await dialog.findByRole("button", { name: /Cancel (Backup|Restore)/ });
      const log = dialog.getByRole("log");
      (mode === "backup" ? cancel : log).focus();
      await act(async () => pending.reject(new Error("The operation failed")));

      expect(await dialog.findByRole("alert")).toHaveTextContent("The operation failed");
      const back = dialog.getByRole("button", { name: "Back" });
      if (mode === "backup") expect(back).toHaveFocus();
      else {
        expect(log).toHaveFocus();
        back.focus();
      }
      expect(fireEvent.keyDown(back, { key: "Enter", repeat: true })).toBe(false);
      await user.keyboard("{Enter}");
      expect(start()).toHaveFocus();
      expect(fireEvent.keyDown(start(), { key: "Enter", repeat: true })).toBe(false);
      expect(run).toHaveBeenCalledOnce();

      await user.keyboard("{Enter}");
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.lastCall?.[0]).toMatchObject({
        kind: mode,
        database: "analytics",
        ...(mode === "restore" ? { path: sourcePath } : { gzip: true }),
      });
    },
  );

  it("follows capped backup output until the user scrolls up to read it", async () => {
    const result = deferred<BackupJobResult>();
    let send!: (event: BackupEvent) => void;
    vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/test/Backups");
    vi.spyOn(ipc.backup, "run").mockImplementation((_request, onEvent) => {
      send = onEvent;
      return result.promise;
    });
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    const start = within(dialog).getByRole("button", { name: /Start Backup/ });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);

    try {
      const log = await within(dialog).findByRole("log", { name: "Output" });
      let height = 40_000;
      Object.defineProperties(log, {
        clientHeight: { value: 100 },
        scrollHeight: { get: () => height },
      });
      act(() =>
        send({
          event: "log",
          data: {
            lines: Array.from({ length: MAX_LOG_LINES }, (_, i) => ({
              stream: "stderr",
              text: `Progress line ${i}`,
            })),
          },
        }),
      );
      expect(log.scrollTop).toBe(height);
      const lastKept = within(log).getByText(`Progress line ${MAX_LOG_LINES - 1}`);

      height += 40;
      act(() => send({ event: "log", data: { lines: [{ stream: "stderr", text: "Next line" }] } }));
      expect(log.scrollTop).toBe(height);
      expect(within(log).getByText(`Progress line ${MAX_LOG_LINES - 1}`)).toBe(lastKept);
      expect(within(log).queryByText("Progress line 0")).not.toBeInTheDocument();

      log.focus();
      expect(log).toHaveFocus();
      log.scrollTop = 100;
      fireEvent.scroll(log);
      height += 40;
      act(() => send({ event: "log", data: { lines: [{ stream: "stderr", text: "Done" }] } }));
      expect(log.scrollTop).toBe(100);
    } finally {
      await act(async () =>
        result.resolve({ path: "/test/Backups/dump.sql", bytes: 100, durationMs: 10, errors: 0 }),
      );
    }
  });

  it("cancels a running backup", async () => {
    const user = userEvent.setup();
    setup();
    let dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    await within(dialog).findByText("PostgreSQL 17.6 — pg_dump");
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups");
    let reject: (e: unknown) => void = () => {};
    vi.spyOn(ipc.backup, "run").mockImplementation(
      (_req, onEvent) =>
        new Promise<BackupJobResult>((_resolve, rej) => {
          onEvent({
            event: "started",
            data: { command: "pg_dump --dbname=tabler_dev", path: "/x" },
          });
          onEvent({ event: "progress", data: { bytes: 2048, total: null } });
          reject = rej;
        }),
    );
    const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
    await user.click(within(dialog).getByRole("button", { name: /Start Backup/ }));
    expect(await within(dialog).findByText("Backing up tabler_dev")).toBeInTheDocument();
    expect(within(dialog).getByRole("status")).toHaveTextContent("2.0 KB written");
    // The output can be selected and copied.
    expect(within(dialog).getByRole("log")).toHaveClass("selectable");
    expect(within(dialog).getByRole("button", { name: /Copy Output/ })).toBeInTheDocument();

    // Closed while it runs, the window leaves a progress toast; Show brings it back.
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(toast.loading).toHaveBeenLastCalledWith(
      "Backing up tabler_dev",
      expect.objectContaining({ id: "backup-progress", description: "2.0 KB written" }),
    );
    const [, opts] = toast.loading.mock.lastCall as unknown as [
      string,
      { action: { onClick: () => void } },
    ];
    act(() => opts.action.onClick());
    dialog = await screen.findByRole("dialog");
    expect(toast.dismiss).toHaveBeenCalledWith("backup-progress");
    expect(within(dialog).getByText("Backing up tabler_dev")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("button", { name: "Cancel Backup" }));
    expect(cancel).toHaveBeenCalledWith(useBackupStore.getState().run!.jobId, true);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await act(async () => reject({ code: "CANCELLED", message: "query cancelled" }));
    await waitFor(() =>
      expect(toast.message).toHaveBeenCalledWith("Backup canceled", {
        description: "No new backup file was saved.",
      }),
    );
    expect(useBackupStore.getState().run).toBeNull();
  });

  it("allows retrying Cancel and shows a finished failure without stale cancel status or errors", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups");
    const jobFailure = deferred<Error>();
    const cancelFailure = deferred<Error>();
    vi.spyOn(ipc.backup, "run").mockImplementation(async () => {
      throw await jobFailure.promise;
    });
    const cancel = vi
      .spyOn(ipc.backup, "cancel")
      .mockRejectedValueOnce(new Error("Cancel request could not reach the process"))
      .mockImplementationOnce(async () => {
        throw await cancelFailure.promise;
      });

    const start = within(dialog).getByRole("button", { name: /Start Backup/ });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);
    const stop = await within(dialog).findByRole("button", { name: "Cancel Backup" });
    await user.click(stop);
    await waitFor(() => expect(stop).toBeEnabled());
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not cancel", {
      description: "Cancel request could not reach the process",
    });

    await user.click(stop);
    expect(stop).toBeDisabled();
    expect(cancel).toHaveBeenCalledTimes(2);
    expect(within(dialog).getByRole("status")).toHaveTextContent("cancelling…");
    await act(async () => jobFailure.resolve(new Error("Disk is full")));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Disk is full");
    expect.soft(within(dialog).getByRole("status")).not.toHaveTextContent("cancelling…");

    await act(async () => cancelFailure.resolve(new Error("Process already ended")));
    expect(toast.error).toHaveBeenCalledTimes(1);
    await user.click(within(dialog).getByRole("button", { name: /Back/ }));
    expect(within(dialog).getByRole("button", { name: /Start Backup/ })).toBeEnabled();
  });

  it("returns keyboard focus to Start Backup after a running job is canceled", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    const form = within(dialog);
    const picker = vi
      .spyOn(pickers, "pickBackupFolder")
      .mockResolvedValueOnce("C:/QA/Backups")
      .mockResolvedValueOnce(null);
    const result = deferred<{ code: string; message: string }>();
    const run = vi.spyOn(ipc.backup, "run").mockImplementation(async () => {
      throw await result.promise;
    });
    const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
    const start = form.getByRole("button", { name: /Start Backup/ });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);
    const stop = await form.findByRole("button", { name: "Cancel Backup" });
    stop.focus();
    await user.keyboard("{Enter}");
    expect(stop).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(run).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
    await act(async () => result.resolve({ code: "CANCELLED", message: "Job was canceled" }));

    const next = await form.findByRole("button", { name: /Start Backup/ });
    expect(next).toBeEnabled();
    expect(next).toHaveFocus();
    const status = form.getByRole("status");
    expect(status).toHaveTextContent("Backup canceled. No new backup file was saved.");
    expect(status).toBeVisible();
    expect(toast.message).not.toHaveBeenCalled();
    expect(fireEvent.keyDown(next, { key: "Enter", repeat: true })).toBe(false);
    expect(picker).toHaveBeenCalledOnce();
    await user.keyboard("{Enter}");
    expect(picker).toHaveBeenCalledTimes(2);
    expect(run).toHaveBeenCalledOnce();
    expect(status).toBeVisible();
  });

  it("allows retrying a SQLite backup after canceling the save picker", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({
      mode: "backup",
      profileId: "p-sample-sqlite",
      database: null,
    });
    expect(
      await within(dialog).findByText(
        "SQLite databases are backed up by copying the database file",
      ),
    ).toBeInTheDocument();
    vi.spyOn(window, "prompt")
      .mockReturnValueOnce(null)
      .mockReturnValueOnce("/Users/me/Backups/sample-copy.sqlite");
    const copy = vi.spyOn(ipc.backup, "copySqlite");
    const start = within(dialog).getByRole("button", { name: /Copy Database File/ });
    await user.click(start);
    await waitFor(() => expect(start).toBeEnabled());
    expect(copy).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    await user.click(start);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(copy).toHaveBeenCalledExactlyOnceWith(
      "p-sample-sqlite",
      "/Users/me/Backups/sample-copy.sqlite",
      (await ipc.profiles.get("p-sample-sqlite")).updatedAt,
      undefined,
    );
    await user.click(within(dialog).getByRole("button", { name: "Choose Another Connection" }));
    expect(await within(dialog).findByRole("listbox", { name: "Connections" })).toBeInTheDocument();
  });

  it("opens from File ▸ Backup… / Restore… on the active connection", async () => {
    setup();
    const info = await ipc.connections.connect("p-shop-mysql");
    useConnectionsStore.getState().add(info);
    useConnectionsStore.getState().setCurrentSchema(info.connectionId, "shop");
    await waitFor(() => expect(actions.has("restore.open")).toBe(true));
    await act(() => actions.run("restore.open"));
    expect(useBackupStore.getState().request).toEqual({
      mode: "restore",
      profileId: "p-shop-mysql",
      database: "shop",
    });
    expect(await screen.findByText("Restore database")).toBeInTheDocument();
  });
});

describe("Restore window", () => {
  it("blocks Restore when the target becomes read-only while a dump is selected", async () => {
    const qc = setup();
    const profileId = "p-local-pg";
    vi.spyOn(pickers, "pickRestoreFile").mockResolvedValue("/reviewed/app.dump");
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources");
    const run = vi.spyOn(ipc.backup, "runPreparedRestore");
    const surface = await openWindow({ mode: "restore", profileId, database: null });
    const dialog = within(surface);
    fireEvent.click(await dialog.findByRole("button", { name: /Choose File/ }));
    const start = dialog.getByRole("button", { name: /Start Restore/ });
    await waitFor(() => expect(start).toBeEnabled());

    const setReadOnly = (readOnly: boolean) =>
      act(() => {
        qc.setQueryData<ConnectionProfile[]>(profileKeys.all, (profiles) =>
          profiles?.map((profile) =>
            profile.id === profileId
              ? { ...profile, options: { ...profile.options, readOnly } }
              : profile,
          ),
        );
      });
    setReadOnly(true);
    expect(await dialog.findByRole("alert")).toHaveTextContent(
      "This target connection is read-only.",
    );
    expect(start).toBeDisabled();
    fireEvent.keyDown(dialog.getByRole("button", { name: /Choose File/ }), {
      key: "Enter",
      ctrlKey: true,
    });
    expect(prepare).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(dialog.getByTestId("restore-file-name")).toHaveTextContent("app.dump");

    setReadOnly(false);
    await waitFor(() => expect(start).toBeEnabled());
  });

  it("revalidates inventory after reopening Restore on a changed saved profile", async () => {
    const profile = await ipc.profiles.get("p-local-pg");
    const oldInventory = await ipc.backup.inspectTarget(profile.id);
    const moved = { ...profile, host: "different.example", updatedAt: "2026-12-09T00:00:00Z" };
    const newInventory = {
      ...oldInventory,
      currentDatabase: "reports_qa",
      databases: ["reports_qa"],
    };
    const pending = deferred<typeof newInventory>();
    vi.spyOn(ipc.profiles, "list").mockResolvedValue([profile]);
    const inspect = vi
      .spyOn(ipc.backup, "inspectTarget")
      .mockResolvedValueOnce(oldInventory)
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(newInventory);
    const restore = vi.spyOn(ipc.backup, "runPreparedRestore");
    vi.spyOn(pickers, "pickRestoreFile").mockResolvedValue("/reviewed/app.dump");
    const qc = setup();
    const request = { mode: "restore", profileId: profile.id, database: "analytics" } as const;

    try {
      const first = within(await openWindow(request));
      expect(await first.findByRole("option", { name: "analytics", selected: true })).toBeVisible();
      fireEvent.click(first.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(useBackupStore.getState().request).toBeNull());
      await act(async () => qc.setQueryData(profileKeys.all, [moved]));

      const next = within(await openWindow(request));
      fireEvent.click(next.getByRole("button", { name: /Choose File/ }));
      expect(await next.findByTestId("restore-file-name")).toHaveTextContent("app.dump");
      const start = next.getByRole("button", { name: /Start Restore/ });
      expect(start).toBeDisabled();
      expect(inspect.mock.calls).toEqual([[profile.id], [profile.id]]);
      expect(next.queryByRole("option", { name: "analytics" })).not.toBeInTheDocument();
      expect(restore).not.toHaveBeenCalled();

      await act(async () => pending.reject(new Error("Updated server is unreachable")));
      expect(await next.findByRole("alert")).toHaveTextContent("Updated server is unreachable");
      expect(next.queryByRole("option", { name: "analytics" })).not.toBeInTheDocument();
      expect(start).toBeDisabled();
      fireEvent.click(next.getByRole("button", { name: "Try Again" }));
      const newDatabase = await next.findByRole("option", { name: /reports_qa/ });
      expect(newDatabase).toHaveAttribute("aria-selected", "false");
      expect(next.getByRole("alert")).toHaveTextContent(/analytics.*Choose another database/i);
      expect(start).toBeDisabled();
      fireEvent.click(newDatabase);
      expect(start).toBeEnabled();
      expect(next.getByTestId("restore-file-name")).toHaveTextContent("app.dump");
    } finally {
      await act(async () => pending.resolve(newInventory));
    }
  });

  it.each(["p-local-pg", null])(
    "requires a deliberate new Restore connection after the displayed profile disappears (%s)",
    async (profileId) => {
      const profiles = await ipc.profiles.list();
      const original = profiles.find((item) => item.id === "p-local-pg")!;
      const alternate = {
        ...original,
        id: "p-alternate-pg",
        name: "Alternate Postgres",
        host: "another.example",
      };
      const inventory = await ipc.backup.inspectTarget(original.id);
      vi.spyOn(ipc.profiles, "list").mockResolvedValue([original, alternate]);
      vi.spyOn(ipc.backup, "inspectTarget").mockResolvedValue(inventory);
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/app.dump");
      const qc = setup();
      const dialog = await openWindow({ mode: "restore", profileId, database: null });
      const connections = await within(dialog).findByRole("listbox", { name: "Connections" });
      await within(connections).findByRole("option", { name: /Local Postgres/, selected: true });
      fireEvent.click(within(dialog).getByRole("button", { name: /Choose File/ }));
      const start = within(dialog).getByRole("button", { name: /Start Restore/ });
      await waitFor(() => expect(start).toBeEnabled());

      await act(async () => qc.setQueryData(profileKeys.all, [alternate]));
      const other = await within(connections).findByRole("option", { name: /Alternate Postgres/ });
      expect(other).toHaveAttribute("aria-selected", "false");
      expect(start).toBeDisabled();
      expect(within(dialog).getByRole("alert")).toHaveTextContent("Choose a connection");

      fireEvent.click(other);
      await waitFor(() => expect(other).toHaveAttribute("aria-selected", "true"));
      expect(within(dialog).queryByTestId("restore-file-name")).not.toBeInTheDocument();
      expect(start).toBeDisabled();
    },
  );

  it("requires a deliberate new Restore database when the selected one disappears from inventory", async () => {
    const profile = await ipc.profiles.get("p-local-pg");
    const inventory = await ipc.backup.inspectTarget(profile.id);
    vi.spyOn(ipc.backup, "inspectTarget").mockResolvedValue(inventory);
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/app.dump");
    const qc = setup();
    const dialog = await openWindow({ mode: "restore", profileId: "p-local-pg", database: null });
    const databases = await within(dialog).findByRole("listbox", { name: "Databases" });
    fireEvent.click(await within(databases).findByRole("option", { name: "analytics" }));
    fireEvent.click(within(dialog).getByRole("button", { name: /Choose File/ }));
    const start = within(dialog).getByRole("button", { name: /Start Restore/ });
    await waitFor(() => expect(start).toBeEnabled());

    await act(async () =>
      qc.setQueryData(backupKeys.target(profile.id, profile.updatedAt), {
        ...inventory,
        databases: inventory.databases.filter((name) => name !== "analytics"),
      }),
    );
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      /analytics.*choose another database/i,
    );
    const fallback = within(databases).getByRole("option", { name: /tabler_dev/ });
    expect(fallback).toHaveAttribute("aria-selected", "false");
    expect(start).toBeDisabled();
    expect(within(dialog).getByTestId("restore-file-name")).toHaveTextContent("app.dump");

    fireEvent.click(fallback);
    await waitFor(() => expect(start).toBeEnabled());
    expect(within(dialog).getByTestId("restore-file-name")).toHaveTextContent("app.dump");
  });

  async function pendingRestore() {
    useConnectionsStore.getState().add(await ipc.connections.connect("p-local-pg"));
    const approval = deferred<boolean>();
    const finished = deferred<BackupJobResult>();
    guard.guardExecution.mockReturnValue(approval.promise);
    const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockReturnValue(finished.promise);
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/app.dump");
    setup();
    const dialog = await openWindow({ mode: "restore", profileId: "p-local-pg", database: null });
    fireEvent.click(await within(dialog).findByRole("button", { name: /Choose File/ }));
    const start = within(dialog).getByRole("button", { name: /Start Restore/ });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(guard.guardExecution).toHaveBeenCalledOnce());
    return { approval, dialog, finished, run, start };
  }

  it("ignores a restore approval granted after closing the form", async () => {
    const { approval, dialog, run } = await pendingRestore();
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await act(async () => approval.resolve(true));
    expect(run).not.toHaveBeenCalled();
    expect(useBackupStore.getState()).toMatchObject({ request: null, run: null });
  });

  it("requires a fresh Ctrl+Enter to retry Restore after cancelling approval", async () => {
    const { approval, run, start } = await pendingRestore();
    const shortcut = { key: "Enter", ctrlKey: true };
    await act(async () => approval.resolve(false));
    expect(start).toBeEnabled();

    await act(async () => {
      fireEvent.keyDown(start, { ...shortcut, repeat: true });
      fireEvent.keyDown(start, { ...shortcut, isComposing: true });
    });
    expect(guard.guardExecution).toHaveBeenCalledOnce();

    fireEvent.keyDown(start, shortcut);
    await waitFor(() => expect(guard.guardExecution).toHaveBeenCalledTimes(2));
    expect(run).not.toHaveBeenCalled();
  });

  it("dispatches only one restore when Start is pressed twice during approval", async () => {
    const { approval, finished, run, start } = await pendingRestore();
    try {
      fireEvent.click(start);
      await act(async () => approval.resolve(true));

      expect(guard.guardExecution).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        finished.resolve({
          path: "/Users/me/Backups/app.dump",
          bytes: 10,
          durationMs: 5,
          errors: 0,
        });
      });
    }
  });

  it.each([
    { gesture: "click", profileId: "p-local-pg" },
    { gesture: "arrow key", profileId: null },
  ] as const)(
    "keeps the inspected dump when the $gesture selects the same Restore connection",
    async ({ gesture, profileId }) => {
      const profiles = await ipc.profiles.list();
      vi.spyOn(ipc.profiles, "list").mockResolvedValue(
        profiles.filter((profile) => profile.id === "p-local-pg" || profile.id === "p-shop-mysql"),
      );
      const user = userEvent.setup();
      const pick = vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/app.dump");
      const inspect = vi.spyOn(ipc.backup, "inspectFile");
      setup();
      const dialog = await openWindow({ mode: "restore", profileId, database: null });
      const connections = await within(dialog).findByRole("listbox", { name: "Connections" });
      const selected = await within(connections).findByRole("option", { selected: true });
      expect(selected).toHaveTextContent("Local Postgres");
      await user.click(within(dialog).getByRole("button", { name: /Choose File/ }));
      const start = within(dialog).getByRole("button", { name: /Start Restore/ });
      await waitFor(() => expect(start).toBeEnabled());

      if (gesture === "click") await user.click(selected);
      else {
        const first = within(connections).getAllByRole("option")[0];
        fireEvent.keyDown(connections, { key: first === selected ? "ArrowUp" : "ArrowDown" });
      }

      expect(within(dialog).getByTestId("restore-file-name")).toHaveTextContent("app.dump");
      expect(start).toBeEnabled();
      expect(inspect).toHaveBeenCalledOnce();
      expect(pick).toHaveBeenCalledOnce();

      await user.click(within(connections).getByRole("option", { name: /Shop MySQL/ }));
      expect(within(dialog).queryByTestId("restore-file-name")).not.toBeInTheDocument();
      expect(start).toBeDisabled();
    },
  );

  it("restores a pg_dump archive with pg_restore after the safe-mode check", async () => {
    const user = userEvent.setup();
    setup();
    // An open connection: the safe-mode check runs on it.
    const info = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(info);
    const dialog = await openWindow({
      mode: "restore",
      profileId: "p-local-pg",
      database: "analytics",
    });
    const dbs = await within(dialog).findByRole("listbox", { name: "Databases" });
    expect(await within(dbs).findByRole("option", { selected: true })).toHaveTextContent(
      "analytics",
    );
    // Without a file the start button waits.
    expect(within(dialog).getByRole("button", { name: /Start Restore/ })).toBeDisabled();

    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/app.dump");
    await user.click(within(dialog).getByRole("button", { name: /Choose File/ }));
    expect(await within(dialog).findByTestId("restore-file-name")).toHaveTextContent("app.dump");
    expect(within(dialog).getByText(/pg_dump custom archive/)).toBeInTheDocument();
    expect(await within(dialog).findByText("PostgreSQL 17.6 — pg_restore")).toBeInTheDocument();
    expect(within(dialog).getByText("Restores app.dump into")).toHaveTextContent("analytics");
    await user.click(within(dialog).getByRole("button", { name: /Add option/ }));
    await user.click(await screen.findByText("--clean"));

    // Declined: nothing runs.
    guard.guardExecution.mockResolvedValueOnce(false);
    const run = vi.spyOn(ipc.backup, "runPreparedRestore");
    await user.click(within(dialog).getByRole("button", { name: /Start Restore/ }));
    await waitFor(() => expect(guard.guardExecution).toHaveBeenCalledOnce());
    expect(guard.guardExecution).toHaveBeenCalledWith(
      info.connectionId,
      { kind: "operation", label: "Restore app.dump into analytics", write: true },
      expect.any(AbortSignal),
    );
    expect(run).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: /Start Restore/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(runRequest(run)).toMatchObject({
      kind: "restore",
      database: "analytics",
      binaryPath: "/opt/homebrew/opt/postgresql@17/bin/pg_restore",
      flags: ["--clean"],
      path: "/Users/me/Backups/app.dump",
    });
    expect(toast.success.mock.calls[0]![0]).toBe("Restored analytics");
  });

  it.each([
    {
      issue: "its bytes change",
      code: "RESTORE_SOURCE_CHANGED",
      filename: "app.dump",
      message: "Source revision differs",
      alert: /Choose the file again/,
    },
    {
      issue: "the gzip checksum fails",
      code: "RESTORE_SOURCE_CORRUPT",
      filename: "app.dump.gz",
      message:
        "The gzip dump app.dump.gz is damaged or incomplete. Choose a valid dump before restoring.",
      alert: /app\.dump\.gz is damaged or incomplete/,
    },
  ])("waits for a new dump selection when $issue", async ({ code, filename, message, alert }) => {
    const path = `/Users/me/Backups/${filename}`;
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources").mockRejectedValueOnce({
      code,
      message,
    });
    const release = vi.spyOn(ipc.backup, "releaseRestoreSources");
    const reserve = vi.spyOn(ipc.backup, "reserveRestore");
    const connect = vi.spyOn(ipc.connections, "connect");
    const run = vi.spyOn(ipc.backup, "runPreparedRestore");
    const pick = vi
      .spyOn(pickers, "pickRestoreFile")
      .mockResolvedValueOnce(path)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce(path);
    setup();
    const dialog = await openWindow({ mode: "restore", profileId: "p-local-pg", database: null });
    const choose = within(dialog).getByRole("button", { name: /Choose File/ });
    const start = within(dialog).getByRole("button", { name: /Start Restore/ });
    fireEvent.click(choose);
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);

    expect(await within(dialog).findByRole("alert")).toHaveTextContent(alert);
    expect(toast.error).not.toHaveBeenCalled();
    const [firstPreparation, reviewed] = prepare.mock.calls[0]!;
    expect(reviewed).toEqual([expect.objectContaining({ path, revision: expect.any(String) })]);
    expect(release).toHaveBeenCalledExactlyOnceWith(firstPreparation);
    expect(within(dialog).getByTestId("restore-file-name")).toHaveAttribute("title", path);
    expect(start).toBeDisabled();
    expect(reserve).not.toHaveBeenCalled();
    expect(connect).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    await act(async () => fireEvent.click(choose));
    expect(pick).toHaveBeenCalledTimes(2);
    expect(start).toBeDisabled();
    fireEvent.click(choose);
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);

    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const [nextPreparation] = prepare.mock.calls[1]!;
    expect(nextPreparation).not.toBe(firstPreparation);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ path }),
      expect.any(Function),
      expect.any(String),
      nextPreparation,
    );
    expect(release).toHaveBeenLastCalledWith(nextPreparation);
  });

  it("returns to Choose File after checking a dump so Enter can select a replacement", async () => {
    const user = userEvent.setup();
    const firstPath = "/reviewed/app.dump";
    const nextPath = "/reviewed/replacement.dump";
    const firstInfo = await ipc.backup.inspectFile(firstPath);
    const held = deferred<typeof firstInfo>();
    const inspect = vi.spyOn(ipc.backup, "inspectFile").mockReturnValueOnce(held.promise);
    const run = vi.spyOn(ipc.backup, "run");
    setup();
    const dialog = within(
      await openWindow({ mode: "restore", profileId: "p-local-pg", database: null }),
    );
    const choose = dialog.getByRole("button", { name: /Choose File/ });
    const pick = vi
      .spyOn(pickers, "pickRestoreFile")
      .mockImplementationOnce(async () => {
        choose.blur();
        return firstPath;
      })
      .mockResolvedValueOnce(nextPath);

    await user.click(choose);
    expect(await dialog.findByRole("button", { name: "Cancel file check" })).toBeInTheDocument();
    expect([document.body, choose.closest('[role="dialog"]')]).toContain(document.activeElement);
    expect(choose.closest("[inert]")).toBeInTheDocument();
    await act(async () => held.resolve(firstInfo));

    expect(choose.closest("[inert]")).toBeNull();
    expect(choose).toHaveFocus();
    expect(dialog.getByTestId("restore-file-name")).toHaveAttribute("title", firstPath);
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(dialog.getByTestId("restore-file-name")).toHaveAttribute("title", nextPath),
    );
    expect(pick.mock.calls).toEqual([[null], ["/reviewed"]]);
    expect(inspect.mock.calls.map(([path]) => path)).toEqual([firstPath, nextPath]);
    expect(run).not.toHaveBeenCalled();
  });

  it("cancels standalone file checking without replacing the reviewed dump", async () => {
    const firstPath = "/reviewed/app.dump";
    const nextPath = "/reviewed/pending.dump";
    const lateInfo = await ipc.backup.inspectFile(nextPath);
    const held = deferred<typeof lateInfo>();
    const pick = vi
      .spyOn(pickers, "pickRestoreFile")
      .mockResolvedValueOnce(firstPath)
      .mockResolvedValueOnce(nextPath);
    const inspect = vi.spyOn(ipc.backup, "inspectFile");
    setup();
    const dialog = within(
      await openWindow({ mode: "restore", profileId: "p-local-pg", database: null }),
    );
    const choose = dialog.getByRole("button", { name: /Choose File/ });
    fireEvent.click(choose);
    expect(await dialog.findByTestId("restore-file-name")).toHaveTextContent("app.dump");

    inspect.mockReturnValueOnce(held.promise);
    choose.focus();
    fireEvent.click(choose);
    const cancel = await dialog.findByRole("button", { name: "Cancel file check" });
    expect(dialog.getByText("Checking dump file…")).toHaveAttribute("role", "status");
    const [, signal] = inspect.mock.calls[1]!;
    expect(signal?.aborted).toBe(false);
    cancel.focus();
    fireEvent.click(cancel);

    expect(signal?.aborted).toBe(true);
    expect(choose).toHaveFocus();
    expect(dialog.getByRole("button", { name: /Start Restore/ })).toBeEnabled();
    await act(async () => held.resolve(lateInfo));
    expect(dialog.getByTestId("restore-file-name")).toHaveAttribute("title", firstPath);
    expect(pick).toHaveBeenCalledTimes(2);
    expect(toast.error).not.toHaveBeenCalled();
  });

  it.each(["same file", "different file"] as const)(
    "keeps the reviewed Restore file visible after inspecting a missing %s",
    async (selection) => {
      const user = userEvent.setup();
      const reviewedPath = "D:\\Reviewed\\Known.dump";
      const missingPath = selection === "same file" ? reviewedPath : "E:\\Incoming\\Missing.sql";
      const replacementPath = "E:\\Incoming\\Ready.sql";
      const archive = await ipc.backup.inspectFile("/fixture/Known.dump");
      const plain = await ipc.backup.inspectFile("/fixture/Ready.sql");
      const held = deferred<typeof archive>();
      const inspect = vi
        .spyOn(ipc.backup, "inspectFile")
        .mockResolvedValueOnce({ ...archive, path: reviewedPath })
        .mockReturnValueOnce(held.promise)
        .mockResolvedValueOnce({ ...plain, path: replacementPath });
      const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources");
      const restore = vi.spyOn(ipc.backup, "runPreparedRestore");
      setup();
      const surface = await openWindow({
        mode: "restore",
        profileId: "p-local-pg",
        database: null,
      });
      const dialog = within(surface);
      const choose = await dialog.findByRole("button", { name: /Choose File/ });
      const pick = vi
        .spyOn(pickers, "pickRestoreFile")
        .mockResolvedValueOnce(reviewedPath)
        .mockImplementationOnce(async () => {
          surface.focus();
          return missingPath;
        })
        .mockResolvedValueOnce(replacementPath);
      const start = dialog.getByRole("button", { name: /Start Restore/ });

      try {
        await user.click(choose);
        await waitFor(() => expect(start).toBeEnabled());
        expect(dialog.getByTestId("restore-file-name")).toHaveAttribute("title", reviewedPath);
        expect(dialog.getByRole("combobox", { name: "Choose version" })).toHaveTextContent(
          "PostgreSQL 17.6 — pg_restore",
        );

        await user.click(choose);
        await dialog.findByRole("button", { name: "Cancel file check" });
        await act(async () => held.reject(new Error("The selected dump disappeared.")));
        expect(await dialog.findByRole("alert")).toHaveTextContent(
          "The selected dump disappeared.",
        );
        expect(dialog.getByTestId("restore-file-name")).toHaveAttribute("title", reviewedPath);
        expect(dialog.getByRole("combobox", { name: "Choose version" })).toHaveTextContent(
          "PostgreSQL 17.6 — pg_restore",
        );
        expect(choose).toHaveFocus();
        expect(start).toBeDisabled();
        fireEvent.keyDown(choose, { key: "Enter", ctrlKey: true });
        expect(prepare).not.toHaveBeenCalled();
        expect(restore).not.toHaveBeenCalled();

        await user.keyboard("{Enter}");
        await waitFor(() => expect(start).toBeEnabled());
        expect(dialog.getByTestId("restore-file-name")).toHaveAttribute("title", replacementPath);
        expect(dialog.getByRole("combobox", { name: "Choose version" })).toHaveTextContent(
          "PostgreSQL 17.6 — psql",
        );
        expect(dialog.queryByRole("alert")).not.toBeInTheDocument();
        expect(pick.mock.calls).toEqual([[null], ["D:\\Reviewed"], ["D:\\Reviewed"]]);
        expect(inspect.mock.calls.map(([path]) => path)).toEqual([
          reviewedPath,
          missingPath,
          replacementPath,
        ]);
        expect(restore).not.toHaveBeenCalled();
      } finally {
        await act(async () => held.resolve(archive));
      }
    },
  );

  it("uses psql for plain SQL and keeps the log open when statements failed", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "restore", profileId: "p-local-pg", database: null });
    await within(dialog).findByRole("option", { selected: true });
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/broken.sql.gz");
    await user.click(within(dialog).getByRole("button", { name: /Choose File/ }));
    expect(await within(dialog).findByText(/Plain SQL \(gzip\)/)).toBeInTheDocument();
    expect(await within(dialog).findByText("PostgreSQL 17.6 — psql")).toBeInTheDocument();
    expect(
      within(dialog).getByText("This dump can target another database on this server."),
    ).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: /Start Restore/ }));
    // A silent profile without an open connection needs no safe-mode check.
    expect(guard.guardExecution).not.toHaveBeenCalled();
    expect(await within(dialog).findByText(/1 statement failed/)).toBeInTheDocument();
    expect(within(dialog).getByRole("log")).toHaveTextContent('relation "users" already exists');
    expect(toast.warning).toHaveBeenCalledOnce();
    await user.click(within(dialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("refuses a PostgreSQL archive for MySQL", async () => {
    const user = userEvent.setup();
    setup();
    const dialog = await openWindow({ mode: "restore", profileId: "p-shop-mysql", database: null });
    await within(dialog).findByRole("option", { selected: true });
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups/app.dump");
    await user.click(within(dialog).getByRole("button", { name: /Choose File/ }));
    expect(await within(dialog).findByText(/not a MySQL dump/)).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /Start Restore/ })).toBeDisabled();
  });
});

it.each(["delete source", "delete target", "duplicate target"] as const)(
  "updates the open Sync connection lists after a peer chooses %s",
  async (operation) => {
    const profile = await ipc.profiles.get("p-local-pg");
    const group = `QA sync ${crypto.randomUUID()}`;
    const save = (name: string) =>
      ipc.profiles.save({
        profile: { ...profile, id: crypto.randomUUID(), group, name, updatedAt: "" },
        password: null,
        sshPassword: null,
        sshPassphrase: null,
        clearPassword: false,
      });
    const inventory = await ipc.backup.inspectTarget(profile.id);
    const listProfiles = ipc.profiles.list;
    vi.spyOn(ipc.profiles, "list").mockImplementation(async () =>
      (await listProfiles()).filter((candidate) => candidate.group === group),
    );
    vi.spyOn(ipc.backup, "inspectTarget").mockResolvedValue(inventory);
    const compare = vi
      .spyOn(ipc.backup, "syncConnections")
      .mockResolvedValue([false, "source-stamp", "target-stamp"]);

    const changed = vi.fn();
    const stop = mockListen("profile:changed", changed);
    try {
      const source = await save("QA source");
      const target = await save("QA target");
      const alternate = await save("QA alternate");
      changed.mockClear();
      setup(true);
      await act(() => actions.run("sync.open"));
      const dialog = within(await screen.findByRole("dialog", { name: "Sync Database" }));
      const sourceSelect = within(dialog.getByText("Source connection").parentElement!).getByRole(
        "combobox",
      );
      const targetSelect = within(dialog.getByText("Target connection").parentElement!).getByRole(
        "combobox",
      );
      await waitFor(() => expect(sourceSelect).toHaveTextContent("QA source"));
      expect(targetSelect).toHaveTextContent("QA target");
      await waitFor(() => expect(compare).toHaveBeenCalledOnce());

      if (operation === "duplicate target") {
        const missing = crypto.randomUUID();
        await expect(ipc.profiles.duplicate(missing)).rejects.toMatchObject({ code: "NOT_FOUND" });
        await ipc.profiles.delete(missing);
        expect(changed).not.toHaveBeenCalled();

        let copyId: string | undefined;
        await act(async () => {
          copyId = (await ipc.profiles.duplicate(target.id)).id;
        });
        fireEvent.keyDown(targetSelect, { key: "ArrowDown" });
        expect(await screen.findByRole("option", { name: /QA target copy/ })).toBeVisible();
        expect(changed).toHaveBeenCalledExactlyOnceWith(copyId);

        let newId: string | undefined;
        await act(async () => {
          newId = (await save("QA new target")).id;
        });
        expect(await screen.findByRole("option", { name: /QA new target/ })).toBeVisible();
        expect(changed).toHaveBeenNthCalledWith(2, newId);
        expect(targetSelect).toHaveTextContent("QA target · postgres");
        expect(compare).toHaveBeenCalledOnce();
        return;
      }

      const removed = operation === "delete source" ? "source" : "target";
      const removedId = removed === "source" ? source.id : target.id;
      await act(() => ipc.profiles.delete(removedId));
      expect(
        await dialog.findByText(
          `The selected ${removed} connection is no longer available. Choose a connection.`,
        ),
      ).toBeInTheDocument();
      expect(changed).toHaveBeenCalledExactlyOnceWith(removedId);
      const replacementSelect = removed === "source" ? sourceSelect : targetSelect;
      expect(replacementSelect).toHaveTextContent(`Choose ${removed}`);
      expect(removed === "source" ? targetSelect : sourceSelect).toHaveTextContent(
        removed === "source" ? "QA target" : "QA source",
      );
      expect(dialog.getByRole("button", { name: "Sync" })).toBeDisabled();
      expect(compare).toHaveBeenCalledOnce();

      fireEvent.keyDown(replacementSelect, { key: "ArrowDown" });
      fireEvent.keyDown(await screen.findByRole("option", { name: /QA alternate/ }), {
        key: "Enter",
      });
      await waitFor(() =>
        expect(compare).toHaveBeenLastCalledWith(
          expect.objectContaining({
            sourceProfileId: removed === "source" ? alternate.id : source.id,
            targetProfileId: removed === "target" ? alternate.id : target.id,
          }),
        ),
      );
      expect(dialog.queryByText(/connection is no longer available/)).not.toBeInTheDocument();
    } finally {
      stop();
      for (const candidate of (await listProfiles()).filter((entry) => entry.group === group)) {
        await act(() => ipc.profiles.delete(candidate.id));
      }
    }
  },
);

it.each(["source", "target"] as const)(
  "reloads the %s database inventory when its saved Sync connection changes",
  async (changed) => {
    const profile = await ipc.profiles.get("p-local-pg");
    const source = { ...profile, name: "QA source" };
    const target = { ...profile, id: "qa-target", name: "QA target" };
    const profiles = [source, target];
    const changedProfile = changed === "source" ? source : target;
    const inventory = await ipc.backup.inspectTarget(source.id);
    const nextInventory = deferred<typeof inventory>();
    const originalDatabase = (id: string) =>
      id === source.id ? "qa_source_original" : "qa_target_original";
    const profilesRequest = vi.spyOn(ipc.profiles, "list").mockResolvedValue(profiles);
    let edited = false;
    const inspect = vi.spyOn(ipc.backup, "inspectTarget").mockImplementation(async (id) => {
      if (edited && id === changedProfile.id) return nextInventory.promise;
      const database = originalDatabase(id);
      return { ...inventory, currentDatabase: database, databases: [database] };
    });
    vi.spyOn(ipc.backup, "syncConnections").mockResolvedValue([false, "source", "target"]);

    try {
      const qc = setup();
      await act(() => actions.run("sync.open"));
      const dialog = within(await screen.findByRole("dialog", { name: "Sync Database" }));
      const changedSelect = within(
        dialog.getByText(changed === "source" ? "Source connection" : "Target connection")
          .parentElement!,
      ).getByRole("combobox");
      const oldDatabase = originalDatabase(changedProfile.id);
      expect(await dialog.findAllByText(oldDatabase)).not.toHaveLength(0);
      await waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));

      edited = true;
      const updated = {
        ...changedProfile,
        name: `Updated QA ${changed}`,
        updatedAt: "2026-12-10T11:00:00Z",
      };
      profilesRequest.mockResolvedValue(profiles.map((p) => (p.id === updated.id ? updated : p)));
      await act(async () => qc.invalidateQueries({ queryKey: profileKeys.all }));

      await waitFor(() => expect(changedSelect).toHaveTextContent(updated.name));
      await waitFor(() =>
        expect(inspect.mock.calls.map(([id]) => id)).toEqual([
          source.id,
          target.id,
          changedProfile.id,
        ]),
      );
      expect(dialog.queryAllByText(oldDatabase)).toHaveLength(0);
      expect(dialog.getByRole("button", { name: "Sync" })).toBeDisabled();
      await act(async () =>
        nextInventory.resolve({
          ...inventory,
          currentDatabase: "qa_replacement",
          databases: ["qa_replacement"],
        }),
      );
      expect(await dialog.findAllByText("qa_replacement")).not.toHaveLength(0);
      expect(dialog.queryAllByText(oldDatabase)).toHaveLength(0);
    } finally {
      await act(async () => nextInventory.resolve(inventory));
    }
  },
);

it("reopens the Sync Restore picker at the Windows drive root of the last dump", async () => {
  const root = "D:\\";
  const path = `${root}reports.sql`;
  const pick = vi
    .spyOn(pickers, "pickRestoreFiles")
    .mockResolvedValueOnce([path])
    .mockResolvedValueOnce(null);
  vi.spyOn(ipc.backup, "inspectFile").mockResolvedValue({
    path,
    name: "reports.sql",
    size: 128,
    kind: "sql",
    gzip: false,
  });
  setup();
  await act(() => actions.run("sync.open"));

  const dialog = await screen.findByRole("dialog", { name: "Sync Database" });
  fireEvent.click(within(dialog).getByRole("button", { name: /Restore dumps/ }));
  expect(await within(dialog).findByText("reports.sql")).toBeInTheDocument();

  await act(async () =>
    fireEvent.click(within(dialog).getByRole("button", { name: /Choose files/ })),
  );
  expect(pick.mock.calls).toEqual([[null], [root]]);
  expect(within(dialog).getByText("reports.sql")).toBeInTheDocument();
});

it.each(["Cancel file check", "Close"])(
  "can %s while Sync hashes a picked file",
  async (action) => {
    const firstPath = "/reviewed/app.dump";
    const nextPath = "/reviewed/pending.dump";
    const lateInfo = await ipc.backup.inspectFile(nextPath);
    const picker = deferred<string[] | null>();
    const check = deferred<typeof lateInfo>();
    vi.spyOn(pickers, "pickRestoreFiles")
      .mockResolvedValueOnce([firstPath])
      .mockReturnValueOnce(picker.promise);
    setup();
    await act(() => actions.run("sync.open"));
    const dialog = within(await screen.findByRole("dialog", { name: "Sync Database" }));
    fireEvent.click(dialog.getByRole("button", { name: /Restore dumps/ }));
    await dialog.findByText("app.dump");
    const choose = dialog.getByRole("button", { name: /Choose files/ });
    const close = dialog.getByText("Close", { selector: "button" });
    const inspect = vi.spyOn(ipc.backup, "inspectFile").mockReturnValueOnce(check.promise);
    choose.focus();
    fireEvent.click(choose);
    expect(close).toBeDisabled();
    expect(dialog.queryByRole("button", { name: "Cancel file check" })).not.toBeInTheDocument();

    await act(async () => picker.resolve([nextPath, "/reviewed/third.dump"]));
    expect(dialog.getByText("Checking dump files…")).toHaveAttribute("role", "status");
    expect(close).toBeEnabled();
    expect(inspect).toHaveBeenCalledExactlyOnceWith(nextPath, expect.any(AbortSignal));
    const [, signal] = inspect.mock.calls[0]!;
    expect(signal?.aborted).toBe(false);
    const button = action === "Close" ? close : dialog.getByRole("button", { name: action });
    button.focus();
    fireEvent.click(button);

    expect(signal?.aborted).toBe(true);
    await act(async () => check.resolve(lateInfo));
    expect(inspect).toHaveBeenCalledOnce();
    if (action === "Close") await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    else {
      expect(choose).toHaveFocus();
      expect(dialog.getByText("app.dump")).toHaveAttribute("title", firstPath);
      expect(dialog.queryByText("pending.dump")).not.toBeInTheDocument();
    }
    expect(toast.error).not.toHaveBeenCalled();
  },
);

it("checks all Sync Restore dumps before any recovery backup or database creation", async () => {
  const target = await ipc.profiles.get("p-local-pg");
  vi.spyOn(ipc.profiles, "list").mockResolvedValue([target]);
  const paths = ["/reviewed/analytics.dump", "/reviewed/new_db.dump"];
  vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(paths);
  vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/recovery");
  const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources").mockRejectedValueOnce({
    code: "RESTORE_SOURCE_CHANGED",
    message: "The second source changed",
  });
  const release = vi.spyOn(ipc.backup, "releaseRestoreSources");
  const reserve = vi.spyOn(ipc.backup, "reserveRestore");
  const connect = vi.spyOn(ipc.connections, "connect");
  const create = vi.spyOn(ipc.admin, "applyDdl");
  const run = vi.spyOn(ipc.backup, "run").mockImplementation(async ({ path }) => ({
    path,
    bytes: 10,
    durationMs: 5,
    errors: 0,
  }));
  const restore = vi
    .spyOn(ipc.backup, "runPreparedRestore")
    .mockImplementation(async ({ path }) => ({ path, bytes: 10, durationMs: 5, errors: 0 }));

  setup();
  await act(() => actions.run("sync.open"));
  const dialog = within(await screen.findByRole("dialog", { name: "Sync Database" }));
  fireEvent.click(dialog.getByRole("button", { name: /Restore dumps/ }));
  fireEvent.change(
    await dialog.findByRole("textbox", { name: "Target database for new_db.dump" }),
    {
      target: { value: "restored_ledger" },
    },
  );
  fireEvent.click(dialog.getByRole("button", { name: "Choose recovery folder…" }));
  await dialog.findByText("/recovery");
  const acknowledge = dialog.getByRole("checkbox", { name: /recovery backup/i });
  fireEvent.click(acknowledge);
  const start = dialog.getByRole("button", { name: "Restore files" });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);

  expect(await dialog.findByRole("alert")).toHaveTextContent(/Choose the file again/);
  const [firstPreparation, reviewed] = prepare.mock.calls[0]!;
  expect(reviewed).toEqual(
    paths.map((path) => expect.objectContaining({ path, revision: expect.any(String) })),
  );
  expect(release).toHaveBeenCalledExactlyOnceWith(firstPreparation);
  expect(start).toBeDisabled();
  expect(reserve).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();
  expect(restore).not.toHaveBeenCalled();

  await act(async () => fireEvent.click(dialog.getByRole("button", { name: /Choose files/ })));
  expect(dialog.getByRole("textbox", { name: "Target database for new_db.dump" })).toHaveValue(
    "restored_ledger",
  );
  expect(dialog.getByText("/recovery")).toBeInTheDocument();
  expect(start).toBeDisabled();
  fireEvent.click(acknowledge);
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);

  await waitFor(() =>
    expect(dialog.getByRole("status", { name: "Restore result" })).toHaveTextContent(
      "Dump restore completed",
    ),
  );
  expect(toast.success.mock.calls.map(([message]) => message)).not.toContain(
    "Dump restore completed",
  );
  const [nextPreparation] = prepare.mock.calls[1]!;
  expect(nextPreparation).not.toBe(firstPreparation);
  expect(prepare).toHaveBeenCalledTimes(2);
  expect(prepare.mock.invocationCallOrder[1]!).toBeLessThan(reserve.mock.invocationCallOrder[0]!);
  expect(run.mock.calls.map(([request]) => [request.kind, request.database])).toEqual([
    ["backup", "analytics"],
  ]);
  expect(create).toHaveBeenCalledOnce();
  expect(
    restore.mock.calls.map(([request, , , id]) => [request.path, request.database, id]),
  ).toEqual([
    [paths[0], "analytics", nextPreparation],
    [paths[1], "restored_ledger", nextPreparation],
  ]);
  expect(release).toHaveBeenLastCalledWith(nextPreparation);
});

describe("dump binaries and the done popup", () => {
  it("waits for Rescan before letting the user start a backup", async () => {
    const pending = deferred<typeof MOCK_BINARIES.postgres>();
    const binary = MOCK_BINARIES.postgres.find((item) => item.tool === "pg_dump")!;
    vi.spyOn(ipc.backup, "binaries")
      .mockResolvedValueOnce([binary])
      .mockReturnValueOnce(pending.promise);
    const pick = vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue(null);
    setup();
    const dialog = within(
      await openWindow({ mode: "backup", profileId: "p-local-pg", database: "analytics" }),
    );
    const start = dialog.getByRole("button", { name: /Start Backup/ });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(dialog.getByRole("button", { name: "Rescan for binaries" }));
    await waitFor(() => expect(start).toBeDisabled());
    fireEvent.click(start);
    expect(pick).not.toHaveBeenCalled();

    await act(async () => pending.resolve([binary]));
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(pick).toHaveBeenCalledOnce());
  });

  it("keeps Rescan available to the keyboard after another scan finds no tools", async () => {
    const user = userEvent.setup();
    const pending = deferred<Awaited<ReturnType<typeof ipc.backup.binaries>>>();
    const list = vi
      .spyOn(ipc.backup, "binaries")
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValue(MOCK_BINARIES.postgres);
    setup();
    const dialog = within(
      await openWindow({ mode: "backup", profileId: "p-local-pg", database: null }),
    );
    const note = await dialog.findByRole("note");
    const rescan = dialog.getByRole("button", { name: "Rescan for binaries" });
    try {
      await user.click(within(note).getByRole("button", { name: "Rescan" }));
      expect(list).toHaveBeenCalledTimes(2);
      expect(rescan).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(list).toHaveBeenCalledTimes(2);

      await act(async () => pending.resolve([]));
      await dialog.findByRole("note");
      expect(rescan).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(await dialog.findByText("PostgreSQL 17.6 — pg_dump")).toBeInTheDocument();
      expect(list).toHaveBeenCalledTimes(3);
      expect(rescan).toHaveFocus();
    } finally {
      await act(async () => pending.resolve([]));
    }
  });

  it("distinguishes Windows installs and preserves the chosen binary after Rescan", async () => {
    const bundledDirectory = "C:\\Program Files\\PostgreSQL\\17\\bin";
    const alternateDirectory = "D:\\Tools\\PostgreSQL\\17\\bin";
    const version = MOCK_BINARIES.postgres.find((item) => item.version?.text === "17.6")!;
    const installed = [bundledDirectory, alternateDirectory].map((directory) => ({
      ...version,
      path: `${directory}\\pg_dump.exe`,
    }));
    const newer = {
      ...version,
      version: { ...version.version!, text: "18.2", major: 18, minor: 2 },
      path: "C:\\Program Files\\PostgreSQL\\18\\bin\\pg_dump.exe",
    };
    vi.spyOn(ipc.backup, "binaries")
      .mockResolvedValueOnce(installed)
      .mockResolvedValue([newer, ...installed]);
    const run = vi.spyOn(ipc.backup, "run");
    vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/backup-qa");
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    const start = within(dialog).getByRole("button", { name: /Start Backup/ });
    await waitFor(() => expect(start).toBeEnabled());
    const chooseVersion = within(dialog).getByRole("combobox", { name: "Choose version" });
    fireEvent.keyDown(chooseVersion, { key: "ArrowDown" });

    const [bundled, alternate] = await screen.findAllByRole("option", { name: /PostgreSQL 17\.6/ });
    expect(within(bundled!).getByText(bundledDirectory)).toBeInTheDocument();
    expect(within(alternate!).getByText(alternateDirectory)).toBeInTheDocument();
    fireEvent.keyDown(alternate!, { key: "Enter" });
    const rescan = within(dialog).getByRole("button", { name: "Rescan for binaries" });
    fireEvent.click(rescan);
    await waitFor(() => expect(rescan).not.toHaveAttribute("aria-disabled", "true"));
    fireEvent.keyDown(chooseVersion, { key: "ArrowDown" });
    expect(await screen.findByRole("option", { name: /PostgreSQL 18\.2/ })).toBeVisible();
    fireEvent.keyDown(chooseVersion, { key: "Escape" });
    fireEvent.click(start);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(runRequest(run).binaryPath).toBe(`${alternateDirectory}\\pg_dump.exe`);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
  });

  it("offers Install with Homebrew… when no pg_dump is installed, then Rescan", async () => {
    const user = userEvent.setup();
    const list = vi.spyOn(ipc.backup, "binaries").mockResolvedValue([]);
    setup();
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    const note = await within(dialog).findByRole("note");
    expect(note).toHaveTextContent("No pg_dump found");
    expect(within(dialog).getByRole("button", { name: /Start Backup/ })).toBeDisabled();
    mockBrewInstalls.length = 0;
    await user.click(within(note).getByRole("button", { name: /Install with Homebrew/ }));
    await within(note).findByRole("status");
    expect(mockBrewInstalls).toEqual(["libpq"]);
    // The server's version as the alternative.
    await user.click(within(note).getByRole("button", { name: "postgresql@17" }));
    await waitFor(() => expect(mockBrewInstalls).toEqual(["libpq", "postgresql@17"]));
    // Installed meanwhile: Rescan finds it.
    list.mockRestore();
    await user.click(within(note).getByRole("button", { name: /Rescan/ }));
    expect(await within(dialog).findByText("PostgreSQL 17.6 — pg_dump")).toBeInTheDocument();
    expect(within(dialog).queryByRole("note")).toBeNull();
  });

  it("shows the open containing folder popup after a backup", async () => {
    const user = userEvent.setup();
    resetPrefsForTests(DEFAULT_PREFS);
    setup();
    render(<NotifyHost />);
    const dialog = await openWindow({ mode: "backup", profileId: "p-local-pg", database: null });
    expect(await within(dialog).findByText("PostgreSQL 17.6 — pg_dump")).toBeInTheDocument();
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Backups");
    await user.click(within(dialog).getByRole("button", { name: /Start Backup/ }));
    const popup = await screen.findByRole("alertdialog", {}, { timeout: 5000 });
    expect(within(popup).getByText("Backup completed")).toBeInTheDocument();
    expect(within(popup).getByText("Backed up tabler_dev")).toBeInTheDocument();
    expect(within(popup).getByRole("button", { name: REVEAL_LABEL })).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });
});
