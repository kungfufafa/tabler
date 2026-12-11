import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { ipc } from "@/lib/ipc";
import { SqliteRestoreAction } from "./SqliteRestoreAction";
import * as pickers from "./pickers";
import { closeBackup, openBackup, resetBackupStore, useBackupStore } from "./store";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

const BACKUP = "C:\\Users\\me\\Backups\\snapshot.sqlite";
const request = { mode: "restore", profileId: "p-sample-sqlite", database: null } as const;

beforeEach(() => {
  resetBackupStore();
  openBackup(request);
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

const renderAction = () =>
  render(<SqliteRestoreAction session={useBackupStore.getState().session} />);
const button = () => screen.getByRole("button", { name: "Open Backup File…" });

describe("opening a SQLite backup from Restore", () => {
  it("restores focus after cancelling the picker and opens the backup on an Enter retry", async () => {
    const user = userEvent.setup();
    let cancel!: (path: null) => void;
    const pending = new Promise<null>((resolve) => (cancel = resolve));
    let focusedBeforePicker: Element | null = null;
    const open = vi.spyOn(ipc.deeplink, "openSqliteBackup").mockResolvedValue();
    renderAction();
    const opener = button();
    const picker = vi
      .spyOn(pickers, "pickSqliteBackupFile")
      .mockImplementationOnce(() => {
        focusedBeforePicker = document.activeElement;
        opener.blur();
        return pending;
      })
      .mockResolvedValueOnce(BACKUP);

    await user.click(opener);
    expect(picker).toHaveBeenCalledOnce();
    expect(opener).toHaveAttribute("aria-disabled", "true");
    expect(focusedBeforePicker).toBe(opener);
    expect(document.activeElement).toBe(document.body);
    await act(async () => cancel(null));
    expect(opener).not.toHaveAttribute("aria-disabled");
    expect(opener).toHaveFocus();
    expect(open).not.toHaveBeenCalled();
    expect(useBackupStore.getState().request).toEqual(request);

    await user.keyboard("{Enter}");
    await waitFor(() => expect(useBackupStore.getState().request).toBeNull());
    expect(picker).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenCalledExactlyOnceWith(BACKUP);
  });

  it("ignores a result from a closed Restore session", async () => {
    let choose!: (path: string) => void;
    const picker = vi
      .spyOn(pickers, "pickSqliteBackupFile")
      .mockReturnValue(new Promise((resolve) => (choose = resolve)));
    const open = vi.spyOn(ipc.deeplink, "openSqliteBackup").mockResolvedValue();
    renderAction();
    fireEvent.click(button());
    fireEvent.click(button());
    expect(picker).toHaveBeenCalledOnce();

    await act(async () => {
      closeBackup();
      openBackup(request);
      choose(BACKUP);
    });
    expect(open).not.toHaveBeenCalled();
    expect(useBackupStore.getState().request).toEqual(request);
  });

  it("reports a rejected open and leaves Restore available for another selection", async () => {
    vi.spyOn(pickers, "pickSqliteBackupFile").mockResolvedValue(BACKUP);
    vi.spyOn(ipc.deeplink, "openSqliteBackup").mockRejectedValue(
      new Error("File no longer exists"),
    );
    renderAction();
    fireEvent.click(button());
    await waitFor(() => expect(button()).not.toHaveAttribute("aria-disabled"));
    expect(toast.error).toHaveBeenCalledWith("Could not open the backup file", {
      description: "File no longer exists",
    });
    expect(useBackupStore.getState().request).toEqual(request);
  });
});
