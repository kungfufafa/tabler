import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import App from "@/App";
import { resetDoneStore } from "@/features/notify/done";
import { ipc } from "@/lib/ipc";
import { REVEAL_LABEL } from "@/lib/platform";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests } from "@/stores/prefs";
import { BackupWindow } from "./BackupWindow";
import { guardJob } from "./guard";
import * as pickers from "./pickers";
import { closeBackup, resetBackupStore, useBackupStore, type BackupRequest } from "./store";

const native = vi.hoisted(() => ({
  show: vi.fn(),
  setFocus: vi.fn(),
  close: vi.fn(),
  onCloseRequested: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => native,
}));
vi.mock("@/lib/windowKind", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/windowKind")>()),
  windowView: () => "backup",
}));
vi.mock("./BackupDialog", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./BackupDialog")>();
  return {
    ...actual,
    BackupForm: (props: Parameters<typeof actual.BackupForm>[0]) =>
      props.request.profileId === "p-sample-sqlite" ? (
        <actual.BackupForm {...props} />
      ) : (
        <>
          <p>{props.request.database}</p>
          <button type="button" onClick={closeBackup}>
            Cancel
          </button>
        </>
      ),
  };
});

const initial: BackupRequest = { mode: "restore", profileId: "fixture", database: "app" };

beforeEach(() => {
  resetBackupStore();
  resetDoneStore();
  resetPrefsForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  native.show.mockReset().mockResolvedValue(undefined);
  native.setFocus.mockReset().mockResolvedValue(undefined);
  native.close.mockReset().mockResolvedValue(undefined);
  native.onCloseRequested.mockReset().mockResolvedValue(() => undefined);
});
afterEach(() => vi.restoreAllMocks());

function requestNativeClose() {
  const preventDefault = vi.fn();
  act(() => native.onCloseRequested.mock.calls[0]![0]({ preventDefault }));
  return preventDefault;
}

it("opens and closes the native restore form normally from one request in StrictMode", async () => {
  const take = vi
    .spyOn(ipc.windows, "takeBackupRequest")
    .mockResolvedValueOnce(initial)
    .mockResolvedValue(null);
  render(
    <StrictMode>
      <BackupWindow />
    </StrictMode>,
  );

  expect(await screen.findByRole("heading", { name: "Restore database" })).toBeInTheDocument();
  expect(screen.getByText("app")).toBeInTheDocument();
  await waitFor(() => expect(native.show).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
  expect(take).toHaveBeenCalledOnce();
  expect(native.setFocus).toHaveBeenCalledOnce();
  expect(screen.queryByText(/window has expired/)).not.toBeInTheDocument();
});

it("restores focus to Copy Database File after canceling its save picker in the native route", async () => {
  vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue({
    mode: "backup",
    profileId: "p-sample-sqlite",
    database: null,
  });
  let finish!: (path: string | null) => void;
  const selection = new Promise<string | null>((resolve) => (finish = resolve));
  const pick = vi
    .spyOn(pickers, "pickSqliteCopyPath")
    .mockImplementationOnce(() => {
      // Model the OS taking focus while the save picker is open.
      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      return selection;
    })
    .mockResolvedValueOnce(null);
  const copy = vi.spyOn(ipc.backup, "copySqlite");
  const user = userEvent.setup();
  render(<App />);

  const button = await screen.findByRole("button", { name: /Copy Database File/ });
  try {
    await user.click(button);
    expect(pick).toHaveBeenCalledOnce();
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(document.body).toHaveFocus();

    await act(async () => finish(null));
    expect(button).not.toHaveAttribute("aria-disabled");
    expect(button).toHaveFocus();
    expect(copy).not.toHaveBeenCalled();

    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenCalledTimes(2);
    expect(pick.mock.calls[1]).toEqual(pick.mock.calls[0]);
    expect(copy).not.toHaveBeenCalled();
  } finally {
    await act(async () => finish(null));
  }
});

it("shows completion and the folder action for each SQLite copy in the native Backup route", async () => {
  const profile = await ipc.profiles.get("p-sample-sqlite");
  vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue({
    mode: "backup",
    profileId: profile.id,
    database: null,
  });
  const first = "D:\\Backups\\first.sqlite";
  const second = "D:\\Backups\\second.sqlite";
  vi.spyOn(pickers, "pickSqliteCopyPath")
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(second);
  const copy = vi.spyOn(ipc.backup, "copySqlite").mockResolvedValue(2048);
  const user = userEvent.setup();
  render(<App />);

  const opener = await screen.findByRole("button", { name: /Copy Database File/ });
  const checkCompletion = async (name: string) => {
    await user.click(opener);
    const completion = await screen.findByRole("alertdialog", { name: "Backup completed" });
    expect(within(completion).getByText(`Copied ${profile.name}`)).toBeVisible();
    expect(within(completion).getByText(`${name} · 2.0 KB`)).toBeVisible();
    expect(within(completion).getByRole("button", { name: REVEAL_LABEL })).toBeVisible();
    await user.click(within(completion).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(completion).not.toBeInTheDocument());
  };

  await checkCompletion("first.sqlite");
  await checkCompletion("second.sqlite");
  expect(copy.mock.calls).toEqual([
    [profile.id, first, profile.updatedAt, undefined],
    [profile.id, second, profile.updatedAt, undefined],
  ]);
  expect(native.close).not.toHaveBeenCalled();
});

it.each(["succeeds", "fails"] as const)(
  "keeps its native SQLite Backup window open until a dispatched copy %s",
  async (outcome) => {
    const request = { mode: "backup", profileId: "p-sample-sqlite", database: null } as const;
    vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue(request);
    vi.spyOn(pickers, "pickSqliteCopyPath").mockResolvedValue("/tmp/sqlite-copy.sqlite");
    const warning = vi.spyOn(toast, "warning");
    const error = vi.spyOn(toast, "error");
    let finish!: (size: number) => void;
    let fail!: (reason: Error) => void;
    const pendingCopy = new Promise<number>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const copy = vi
      .spyOn(ipc.backup, "copySqlite")
      .mockReturnValueOnce(pendingCopy)
      .mockResolvedValue(2048);
    render(<App />);
    const opener = await screen.findByRole("button", { name: /Copy Database File/ });

    try {
      fireEvent.click(opener);
      await waitFor(() => expect(copy).toHaveBeenCalledOnce());
      expect(requestNativeClose()).toHaveBeenCalledOnce();
      expect(warning).toHaveBeenCalledWith("SQLite backup is still running", {
        description: "Wait for the copy to finish before closing this window.",
      });
      expect(native.close).not.toHaveBeenCalled();
      expect(useBackupStore.getState().request).toEqual(request);
      expect(screen.getByRole("button", { name: "Choose Another Connection" })).toBeDisabled();
      expect(opener).toHaveAttribute("aria-disabled", "true");

      await act(async () => {
        if (outcome === "succeeds") finish(2048);
        else fail(new Error("The destination is unavailable"));
      });
      expect(opener).not.toHaveAttribute("aria-disabled");
      if (outcome === "fails") {
        expect(error).toHaveBeenCalledWith("Could not copy the database file", {
          description: "The destination is unavailable",
        });
        expect(screen.getByRole("button", { name: "Choose Another Connection" })).toBeEnabled();
        fireEvent.click(opener);
        await waitFor(() => expect(copy).toHaveBeenCalledTimes(2));
        await waitFor(() => expect(opener).not.toHaveAttribute("aria-disabled"));
      }
      const completion = await screen.findByRole("alertdialog", { name: "Backup completed" });
      fireEvent.click(within(completion).getByRole("button", { name: "OK" }));
      expect(screen.getByRole("button", { name: "Choose Another Connection" })).toBeEnabled();
      expect(requestNativeClose()).not.toHaveBeenCalled();
      await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    } finally {
      await act(async () => finish(2048));
    }
  },
);

it("lets native SQLite Backup close while only the save picker is pending", async () => {
  vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue({
    mode: "backup",
    profileId: "p-sample-sqlite",
    database: null,
  });
  let choose!: (path: string) => void;
  const picker = vi
    .spyOn(pickers, "pickSqliteCopyPath")
    .mockReturnValue(new Promise<string>((resolve) => (choose = resolve)));
  const copy = vi.spyOn(ipc.backup, "copySqlite");
  render(<App />);

  try {
    fireEvent.click(await screen.findByRole("button", { name: /Copy Database File/ }));
    await waitFor(() => expect(picker).toHaveBeenCalledOnce());
    expect(requestNativeClose()).not.toHaveBeenCalled();
    await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    await act(async () => choose("/tmp/ignored-copy.sqlite"));
    expect(copy).not.toHaveBeenCalled();
  } finally {
    await act(async () => choose("/tmp/ignored-copy.sqlite"));
  }
});

it("closes the visible Restore form after Windows refuses its initial focus request", async () => {
  let rejectFocus!: (error: Error) => void;
  native.setFocus.mockReturnValueOnce(new Promise<void>((_, reject) => (rejectFocus = reject)));
  vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue(initial);
  render(<BackupWindow />);
  const cancel = await screen.findByRole("button", { name: "Cancel" });
  await waitFor(() => expect(native.setFocus).toHaveBeenCalledOnce());

  const message = "Windows refused to change the foreground window";
  await act(async () => rejectFocus(new Error(message)));
  expect(screen.getByText("app")).toBeVisible();
  fireEvent.click(cancel);

  await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
  expect(native.show).toHaveBeenCalledOnce();
  expect(screen.queryByText(message)).not.toBeInTheDocument();
});

it("keeps a native Restore close failure visible and lets the user retry without reopening", async () => {
  let completeClose!: () => void;
  const pending = new Promise<void>((resolve) => (completeClose = resolve));
  native.close
    .mockRejectedValueOnce(new Error("The window service is busy"))
    .mockReturnValueOnce(pending);
  const take = vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue(initial);
  render(<BackupWindow />);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

  try {
    const error = await screen.findByRole("alert");
    expect(error).toHaveTextContent("The window service is busy");
    expect(screen.getByRole("heading", { name: "Restore database" })).toBeInTheDocument();
    expect(native.close).toHaveBeenCalledOnce();
    const retry = screen.getByRole("button", { name: "Close window" });
    fireEvent.click(retry);
    await waitFor(() => expect(native.close).toHaveBeenCalledTimes(2));
    expect(retry).toBeDisabled();
    fireEvent.click(retry);
    expect(native.close).toHaveBeenCalledTimes(2);

    await act(async () => completeClose());
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(take).toHaveBeenCalledOnce();
  } finally {
    await act(async () => completeClose());
  }
});

it("ignores an initial backup request that arrives after the window unmounted", async () => {
  let deliver!: (value: BackupRequest) => void;
  const take = vi.spyOn(ipc.windows, "takeBackupRequest").mockReturnValue(
    new Promise((resolve) => {
      deliver = resolve;
    }),
  );
  const view = render(
    <StrictMode>
      <BackupWindow />
    </StrictMode>,
  );
  view.unmount();
  await act(async () => deliver(initial));

  expect(useBackupStore.getState().request).toBeNull();
  expect(take).toHaveBeenCalledOnce();
  expect(native.show).not.toHaveBeenCalled();
});

it("handles SSH trust and Safe Mode for a restore in the standalone route", async () => {
  const original = await ipc.profiles.get("p-local-pg");
  const profile = { ...original, options: { ...original.options, safeMode: "alert" as const } };
  vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
  vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue(initial);
  const fingerprint = "SHA256:backup-test-key";
  const connect = vi.spyOn(ipc.connections, "connect").mockRejectedValueOnce({
    code: "SSH_HOST_KEY_UNKNOWN",
    message: "Unknown SSH host key",
    data: { host: "backup.test", port: 22, keyType: "ssh-ed25519", fingerprint },
  });
  const accept = vi.spyOn(ipc.connections, "acceptHostKey").mockResolvedValue(undefined);
  render(<App />);
  expect(await screen.findByRole("heading", { name: "Restore database" })).toBeInTheDocument();

  const approval = guardJob(profile, {
    kind: "operation",
    label: "Restore app.dump into app",
    write: true,
  });
  void approval.catch(() => {});
  fireEvent.click(await screen.findByRole("button", { name: "Trust and Connect" }));

  const safety = await screen.findByRole("alertdialog", { name: "Restore app.dump into app" });
  expect(accept).toHaveBeenCalledWith(profile.id, fingerprint, expect.any(Boolean));
  expect(connect).toHaveBeenCalledTimes(2);
  fireEvent.click(within(safety).getByRole("button", { name: "Continue" }));
  await expect(approval).resolves.toBe(true);
});
