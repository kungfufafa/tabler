import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as tauriWindow from "@tauri-apps/api/window";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ComponentProps } from "react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  resetCommitStore,
  RESTORE_BUSY_REASON,
  workspaceBusyReason,
} from "@/features/commit/store";
import { profileKeys } from "@/features/connections/useConnections";
import * as nativeFeature from "@/features/dialogs/nativeFeatureWindow";
import { actions } from "@/features/palette/actions";
import * as safety from "@/features/safety/guard";
import * as ipcApi from "@/lib/ipc";
import * as ipcEvents from "@/lib/ipc/events";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { useConnectionsStore } from "@/stores/connections";
import { useUiStore } from "@/stores/ui";
import { BackupHost } from "./BackupHost";
import * as backupGuard from "./guard";
import { BACKUP_OPTIONS_KEY, loadLastDir, saveLastDir } from "./options";
import * as pickers from "./pickers";
import {
  isSyncScheduleDue,
  loadSyncSchedules,
  saveSyncSchedules,
  saveSyncTaskRuns,
  syncRunNowRequest,
  SYNC_CONNECTION_CHANGED,
  type ScheduledSyncRequest,
  type SyncSchedule,
  type SyncTaskRun,
} from "./syncSchedule";
import { SyncDialog } from "./SyncDialog";
import type { RestoreWorkspace } from "./restoreWorkspaceBridge";
import { SyncScheduleForm, SyncSchedulesDialog } from "./SyncScheduleDialogs";
import { useSyncScheduleStore } from "./syncScheduleStore";
import { backupKeys } from "./useBackupData";

vi.mock("@tauri-apps/api/window", { spy: true });

function form(overrides: Partial<ComponentProps<typeof SyncScheduleForm>> = {}) {
  const props = {
    open: true,
    onOpenChange: vi.fn(),
    defaultName: "Source to Target",
    initialRecoveryFolder: null,
    needsRecovery: false,
    hasCreate: false,
    canReplaceCreatedTargets: true,
    inventoryLoading: false,
    inventoryError: null,
    onSave: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
  const { rerender } = render(<SyncScheduleForm {...props} />);
  return {
    ...props,
    update: (next: Partial<ComponentProps<typeof SyncScheduleForm>>) =>
      rerender(<SyncScheduleForm {...props} {...next} />),
  };
}

const submit = () =>
  fireEvent.click(screen.getByRole("button", { name: "Create paused schedule" }));

function deferredFolder() {
  let resolve!: (folder: string | null) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string | null>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

describe("Schedule Sync Database", () => {
  afterEach(() => vi.restoreAllMocks());

  it("keeps the approved recovery folder from the Sync Database plan", async () => {
    const folder = "C:\\QA\\Recovery";
    const { onSave, onOpenChange } = form({
      needsRecovery: true,
      initialRecoveryFolder: folder,
    });

    expect(screen.getByText(folder)).toBeInTheDocument();
    submit();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ recoveryFolder: folder }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it.each(["selection", "error"])(
    "ignores a late folder picker %s after closing and reopening the form",
    async (result) => {
      const pending = deferredFolder();
      const pick = vi.spyOn(pickers, "pickBackupFolder").mockReturnValueOnce(pending.promise);
      const currentFolder = "D:\\Recovery";
      const { onSave, onOpenChange, update } = form({
        needsRecovery: true,
        initialRecoveryFolder: "C:\\Recovery",
      });

      fireEvent.click(screen.getByRole("button", { name: "Choose…" }));
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
      update({ open: false });
      update({ open: true, initialRecoveryFolder: currentFolder });

      await act(async () => {
        if (result === "selection") pending.resolve("C:\\Old choice");
        else pending.reject(new Error("Could not open the old folder"));
      });

      expect(screen.getByText(currentFolder)).toBeInTheDocument();
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Choose…" })).toBeEnabled();
      expect(pick).toHaveBeenCalledOnce();
      submit();
      expect(onSave).toHaveBeenCalledWith(
        expect.objectContaining({ recoveryFolder: currentFolder }),
      );
      await waitFor(() => expect(onOpenChange).toHaveBeenCalledTimes(2));
    },
  );

  it("waits for the active folder picker and restores focus for an Enter retry after Cancel", async () => {
    const user = userEvent.setup();
    const pending = deferredFolder();
    const next = deferredFolder();
    const pick = vi
      .spyOn(pickers, "pickBackupFolder")
      .mockImplementationOnce(() => {
        // The native chooser takes focus away from the form.
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        return pending.promise;
      })
      .mockReturnValueOnce(next.promise);
    const initialFolder = "C:\\Recovery";
    const { onSave, onOpenChange } = form({
      needsRecovery: true,
      initialRecoveryFolder: initialFolder,
    });

    const choose = screen.getByRole("button", { name: "Choose…" });
    await user.click(choose);
    expect(document.body).toHaveFocus();
    expect(choose).toBeEnabled();
    expect(choose).toHaveAttribute("aria-disabled", "true");
    expect(screen.getByRole("button", { name: "Create paused schedule" })).toBeDisabled();
    fireEvent.click(choose);
    submit();
    expect(pick).toHaveBeenCalledOnce();
    expect(onSave).not.toHaveBeenCalled();

    await act(async () => pending.resolve(null));
    expect(choose).toBeEnabled();
    expect(choose).not.toHaveAttribute("aria-disabled");
    expect(choose).toHaveFocus();
    expect(screen.getByText(initialFolder)).toBeInTheDocument();

    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenCalledTimes(2);
    expect(pick).toHaveBeenLastCalledWith(initialFolder);
    const selectedFolder = "D:\\Recovery";
    await act(async () => next.resolve(selectedFolder));
    expect(choose).toBeEnabled();
    expect(screen.getByText(selectedFolder)).toBeInTheDocument();
    submit();
    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ recoveryFolder: selectedFolder }),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it.each([false, true])(
    "clears a recovered folder picker error (schedule validation pending: %s)",
    async (hasValidationError) => {
      const selectedFolder = "D:\\Recovery";
      vi.spyOn(pickers, "pickBackupFolder")
        .mockRejectedValueOnce(new Error("Could not open the folder"))
        .mockResolvedValueOnce(selectedFolder);
      form({ needsRecovery: true });

      if (hasValidationError) {
        fireEvent.change(screen.getByLabelText("Time (local)"), { target: { value: "" } });
        submit();
        expect(screen.getByRole("alert")).toHaveTextContent("Choose a valid local time.");
      }

      const choose = screen.getByRole("button", { name: "Choose…" });
      fireEvent.click(choose);
      await waitFor(() =>
        expect(screen.getByRole("alert")).toHaveTextContent("Could not open the folder"),
      );

      fireEvent.click(choose);
      expect(await screen.findByText(selectedFolder)).toBeInTheDocument();
      if (hasValidationError) {
        expect(screen.getByRole("alert")).toHaveTextContent("Choose a valid local time.");
      } else {
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      }
    },
  );

  it("defaults to Once when the backup tool needed for recurring Create is unavailable", async () => {
    const { onSave, onOpenChange } = form({ hasCreate: true, canReplaceCreatedTargets: false });

    expect(screen.getByRole("combobox")).toHaveTextContent("Once");
    fireEvent.change(screen.getByLabelText("Date (local)"), { target: { value: "2099-06-01" } });
    submit();

    expect(onSave).toHaveBeenCalledWith(
      expect.objectContaining({ frequency: "once", allowCreatedTargetReplacement: false }),
    );
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("keeps the form open if the recurring time is cleared and lets the user correct it", async () => {
    const { onSave, onOpenChange } = form();
    const time = screen.getByLabelText("Time (local)");

    fireEvent.change(time, { target: { value: "" } });
    submit();

    expect(screen.getByRole("alert")).toHaveTextContent("Choose a valid local time.");
    expect(onSave).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();

    fireEvent.change(time, { target: { value: "23:45" } });
    submit();

    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ hour: 23, minute: 45 }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });
});

const approvedStamps = { source: "approved-source-route", target: "approved-target-route" };

function scheduleFixture(overrides: Partial<SyncSchedule>): SyncSchedule {
  return {
    id: "once-reports",
    name: "One-time report sync",
    sourceProfileId: "p-local-pg",
    targetProfileId: "p-other-pg",
    approvedConnections: approvedStamps,
    sourceDatabases: ["reports"],
    conflictPolicy: "skip",
    approvedPlan: [{ source: "reports", target: "reports", action: "Create" }],
    frequency: "once",
    hour: 2,
    minute: 0,
    weekday: 1,
    monthday: 1,
    date: "2000-01-01",
    recoveryFolder: null,
    replaceCreatedTargets: false,
    createdTargets: [],
    approvedTargetTables: [],
    enabled: false,
    nextRunAt: null,
    createdAt: "1999-12-31T00:00:00.000Z",
    lastRunAt: null,
    ...overrides,
  };
}

async function schedulesDialog(overrides: Partial<SyncSchedule>) {
  const schedule = scheduleFixture(overrides);
  vi.spyOn(ipcApi.ipc.backup, "syncProfileStamp").mockImplementation(async (id) =>
    id === schedule.sourceProfileId ? approvedStamps.source : approvedStamps.target,
  );
  await saveSyncSchedules([schedule]);
  useSyncScheduleStore.setState({ schedules: [schedule], runs: [], hydrated: true });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onRunNow = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <SyncSchedulesDialog open onOpenChange={vi.fn()} onRunNow={onRunNow} />
    </QueryClientProvider>,
  );
  return { onRunNow, schedule };
}

describe("Schedules", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: false });
    resetMockSettings();
  });

  it("approves a paused one-time plan after its time passes for explicit manual execution", async () => {
    const { onRunNow, schedule } = await schedulesDialog({});
    expect(screen.getByText("No automatic run pending.")).toBeInTheDocument();
    expect(screen.getByText(/The scheduled time has passed/)).toHaveTextContent("Run now");
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Approve for manual run" }));
    const runNow = screen.getByRole("button", { name: "Run now" });
    await waitFor(() => expect(runNow).toBeEnabled());
    expect(screen.getByText("No automatic run pending.")).toBeInTheDocument();
    expect(onRunNow).not.toHaveBeenCalled();

    const saved = useSyncScheduleStore.getState().schedules[0]!;
    expect(isSyncScheduleDue(saved)).toBe(false);
    fireEvent.click(runNow);
    expect(onRunNow).toHaveBeenCalledWith({ ...schedule, enabled: true, nextRunAt: null });
  });

  it("shows a future one-time run and keeps the normal automatic approval", async () => {
    const plannedTime = new Date(2099, 5, 1, 2);
    await schedulesDialog({ date: "2099-06-01" });
    expect(screen.getByText(`After approval: ${plannedTime.toLocaleString()}`)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Approve & turn on" }));
    expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(screen.getByText(`Next: ${plannedTime.toLocaleString()}`)).toBeInTheDocument();
    expect(useSyncScheduleStore.getState().schedules[0]).toMatchObject({
      enabled: true,
      nextRunAt: plannedTime.toISOString(),
    });
  });

  it("shows a recurring schedule as paused until a new automatic run is approved", async () => {
    const retainedTime = new Date(2099, 5, 1, 2);
    await schedulesDialog({
      name: "Daily reports",
      frequency: "daily",
      enabled: true,
      nextRunAt: retainedTime.toISOString(),
    });
    expect(screen.getByText(`Next: ${retainedTime.toLocaleString()}`)).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Pause" }));
    const approve = await screen.findByRole("button", { name: "Approve & turn on" });
    expect(screen.getByText("Paused", { selector: "p" })).toBeVisible();
    const row = screen.getByRole("button", { name: /Daily reports/ });
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(row).toHaveAccessibleDescription("Paused");
    expect(screen.queryByText(`Next: ${retainedTime.toLocaleString()}`)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();

    fireEvent.click(approve);
    expect(await screen.findByRole("button", { name: "Pause" })).toBeVisible();
    expect(row).toHaveAttribute("aria-pressed", "true");
    expect(row).toHaveAccessibleDescription("Enabled");
    const next = useSyncScheduleStore.getState().schedules[0]!.nextRunAt;
    expect(next).toBeTruthy();
    expect(next).not.toBe(retainedTime.toISOString());
    expect(screen.getByText(`Next: ${new Date(next!).toLocaleString()}`)).toBeVisible();
  });

  it("does not approve a different plan saved by another window during connection checks", async () => {
    const { ipc } = ipcApi;
    const { schedule } = await schedulesDialog({ date: "2099-06-01" });
    const replacement = {
      ...schedule,
      name: "Revised report sync",
      targetProfileId: "p-revised-pg",
      approvedConnections: { ...approvedStamps, target: "revised-target-route" },
    };
    const unrelated = { ...schedule, id: "another-schedule", name: "Another paused plan" };
    let finishTargetCheck!: (stamp: string) => void;
    const oldTargetCheck = new Promise<string>((resolve) => (finishTargetCheck = resolve));
    const stamps = vi.mocked(ipc.backup.syncProfileStamp);
    stamps.mockImplementation(async (id) => {
      if (id === schedule.targetProfileId) return oldTargetCheck;
      return id === replacement.targetProfileId
        ? replacement.approvedConnections.target
        : approvedStamps.source;
    });
    const error = vi.spyOn(toast, "error");

    try {
      fireEvent.click(screen.getByRole("button", { name: "Approve & turn on" }));
      await waitFor(() => expect(stamps).toHaveBeenCalledWith(schedule.targetProfileId));
      await saveSyncSchedules([replacement, unrelated]);
      await act(async () => finishTargetCheck(approvedStamps.target));

      const persisted = await ipc.settings.get();
      expect(persisted["backup.syncSchedules"]).toEqual([replacement, unrelated]);
      expect(error).toHaveBeenCalledExactlyOnceWith("Could not update schedule", {
        description:
          "This schedule changed while waiting for approval. Review the current plan, then try again.",
      });

      await act(async () => useSyncScheduleStore.getState().refreshSchedules());
      expect(screen.getByRole("heading", { name: replacement.name })).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Approve & turn on" }));
      expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
      expect(stamps).toHaveBeenLastCalledWith(replacement.targetProfileId);
      expect(useSyncScheduleStore.getState().schedules).toEqual([
        { ...replacement, enabled: true, nextRunAt: new Date(2099, 5, 1, 2).toISOString() },
        unrelated,
      ]);
    } finally {
      await act(async () => finishTargetCheck(approvedStamps.target));
    }
  });

  it("allows approval to be retried after a temporary connection lookup failure", async () => {
    await schedulesDialog({ date: "2099-06-01" });
    const description = "Could not read saved connection settings";
    const stamps = vi.mocked(ipcApi.ipc.backup.syncProfileStamp);
    stamps.mockRejectedValueOnce({ code: "APP_DB", message: description });
    const error = vi.spyOn(toast, "error");
    const approval = screen.getByRole("button", { name: "Approve & turn on" });

    await act(async () => fireEvent.click(approval));
    expect(useSyncScheduleStore.getState().schedules[0]?.enabled).toBe(false);
    expect(approval).toBeEnabled();
    expect(screen.queryByText("Review required before running")).not.toBeInTheDocument();
    expect(error).toHaveBeenCalledWith("Could not update schedule", { description });

    fireEvent.click(approval);
    expect(await screen.findByRole("button", { name: "Pause" })).toBeInTheDocument();
    expect(useSyncScheduleStore.getState().schedules[0]?.enabled).toBe(true);
    expect(stamps).toHaveBeenCalledTimes(4);
  });

  it.each(["NOT_FOUND", "UNSUPPORTED"])(
    "still requires review when a saved profile check returns %s",
    async (code) => {
      await schedulesDialog({ date: "2099-06-01" });
      vi.mocked(ipcApi.ipc.backup.syncProfileStamp).mockRejectedValueOnce({
        code,
        message: "Saved connection unavailable",
      });
      const approval = screen.getByRole("button", { name: "Approve & turn on" });
      fireEvent.click(approval);

      expect(await screen.findByText("Review required before running")).toBeInTheDocument();
      expect(approval).toBeDisabled();
      expect(useSyncScheduleStore.getState().schedules[0]?.enabled).toBe(false);
    },
  );

  it("keeps the plan selected while an earlier schedule deletion is saving", async () => {
    const { schedule } = await schedulesDialog({ name: "Retired schedule" });
    const remaining = { ...schedule, id: "remaining-schedule", name: "First remaining schedule" };
    const selected = { ...schedule, id: "selected-schedule", name: "Plan to inspect" };
    await act(async () => {
      await saveSyncSchedules([schedule, remaining, selected]);
      await useSyncScheduleStore.getState().refreshSchedules();
    });
    const compareAndSet = ipcApi.ipc.settings.compareAndSet;
    let finishDelete!: () => void;
    const deletion = new Promise<void>((resolve) => (finishDelete = resolve));
    const save = vi
      .spyOn(ipcApi.ipc.settings, "compareAndSet")
      .mockImplementationOnce(async (expected, values) => {
        await deletion;
        return compareAndSet(expected, values);
      });

    try {
      fireEvent.click(screen.getByRole("button", { name: /Retired schedule/ }));
      fireEvent.click(screen.getByRole("button", { name: "Delete" }));
      fireEvent.click(await screen.findByRole("button", { name: "Delete schedule" }));
      await waitFor(() => expect(save).toHaveBeenCalledOnce());

      fireEvent.click(screen.getByRole("button", { name: /Plan to inspect/ }));
      expect(screen.getByRole("heading", { name: "Plan to inspect" })).toBeInTheDocument();

      await act(async () => finishDelete());
      await waitFor(() =>
        expect(screen.queryByRole("button", { name: /Retired schedule/ })).not.toBeInTheDocument(),
      );
      expect(screen.getByRole("heading", { name: "Plan to inspect" })).toBeInTheDocument();
    } finally {
      await act(async () => finishDelete());
    }
  });

  it("does not retarget Run now when the selected schedule disappears after a refresh", async () => {
    const user = userEvent.setup();
    const { onRunNow, schedule } = await schedulesDialog({ name: "Weekly reports", enabled: true });
    const removed = { ...schedule, id: "plan-warehouse", name: "Warehouse backup" };
    await act(async () => {
      await saveSyncSchedules([schedule, removed]);
      await useSyncScheduleStore.getState().refreshSchedules();
    });
    await user.click(screen.getByRole("button", { name: /Warehouse backup/ }));
    expect(screen.getByRole("heading", { name: removed.name })).toBeInTheDocument();
    const runNow = screen.getByRole("button", { name: "Run now" });
    act(() => runNow.focus());
    expect(runNow).toHaveFocus();

    await act(async () => {
      await saveSyncSchedules([schedule]);
      await useSyncScheduleStore.getState().refreshSchedules();
    });

    await user.keyboard("{Enter}");
    expect(onRunNow).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();

    await act(async () => {
      await saveSyncSchedules([schedule, removed]);
      await useSyncScheduleStore.getState().refreshSchedules();
    });
    expect(screen.queryByRole("button", { name: "Run now" })).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Weekly reports/ }));
    await user.click(screen.getByRole("button", { name: "Run now" }));
    expect(onRunNow).toHaveBeenCalledExactlyOnceWith(schedule);
  });

  it("keeps the initially displayed plan when a new schedule appears first in the list", async () => {
    const { schedule } = await schedulesDialog({ name: "Weekly reports" });
    const added = { ...schedule, id: "new-plan", name: "New warehouse backup" };
    expect(screen.getByRole("heading", { name: schedule.name })).toBeInTheDocument();

    await act(async () => {
      await saveSyncSchedules([added, schedule]);
      await useSyncScheduleStore.getState().refreshSchedules();
    });

    expect(screen.getByRole("heading", { name: schedule.name })).toBeInTheDocument();
  });

  it("requires a fresh confirmation when another window revises a schedule before deletion", async () => {
    const { ipc } = ipcApi;
    const { schedule } = await schedulesDialog({ name: "Original nightly plan" });
    const revised = { ...schedule, name: "Revised nightly plan", hour: 4 };
    const history: SyncTaskRun = {
      id: "latest-report-run",
      scheduleId: schedule.id,
      scheduleName: schedule.name,
      startedAt: "2025-10-01T02:00:00.000Z",
      finishedAt: "2025-10-01T02:01:00.000Z",
      status: "success",
      details: "Reports synced successfully.",
    };
    const error = vi.spyOn(toast, "error");

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    const confirm = await screen.findByRole("button", { name: "Delete schedule" });
    await act(async () => {
      await saveSyncSchedules([revised]);
      await saveSyncTaskRuns([history]);
    });
    fireEvent.click(confirm);

    await waitFor(() =>
      expect(
        error.mock.calls.length > 0 || useSyncScheduleStore.getState().schedules.length === 0,
      ).toBe(true),
    );
    expect(await ipc.settings.get()).toMatchObject({
      "backup.syncSchedules": [revised],
      "backup.syncTaskRuns": [history],
    });
    expect(error).toHaveBeenCalledWith("Could not delete schedule", {
      description:
        "This schedule changed while waiting for confirmation. Review the current plan, then try again.",
    });
    expect(await screen.findByRole("heading", { name: revised.name })).toBeInTheDocument();
    expect(await screen.findByText(history.details)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Delete" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete schedule" }));
    expect(
      await screen.findByText("No sync schedules yet. Create one from the Sync Database window."),
    ).toBeInTheDocument();
    expect(await ipc.settings.get()).toMatchObject({
      "backup.syncSchedules": [],
      "backup.syncTaskRuns": [],
    });
  });

  it("updates the open dialog when a paused one-time schedule reaches its time", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    try {
      vi.setSystemTime(new Date(2099, 5, 1, 1, 59));
      await schedulesDialog({ date: "2099-06-01" });
      expect(screen.getByRole("button", { name: "Approve & turn on" })).toBeEnabled();

      await act(() => vi.advanceTimersByTimeAsync(60_000));
      expect(screen.getByRole("button", { name: "Approve for manual run" })).toBeEnabled();
      expect(screen.getByText("No automatic run pending.")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("leaves an enabled one-time run eligible for automatic catch-up", async () => {
    const missedTime = new Date(2000, 0, 1, 2);
    const { schedule } = await schedulesDialog({
      enabled: true,
      nextRunAt: missedTime.toISOString(),
    });

    expect(isSyncScheduleDue(schedule)).toBe(true);
    expect(screen.getByText(`Next: ${missedTime.toLocaleString()}`)).toBeInTheDocument();
    expect(screen.queryByText("No automatic run pending.")).toBeNull();
    expect(screen.getByRole("button", { name: "Pause" })).toBeInTheDocument();
  });
});

describe("Sync Database host", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: false });
    resetMockSettings();
  });

  async function setupNativeSyncHost(
    overrides: Partial<SyncSchedule> = {},
    sessionOwner = true,
    configure?: () => void,
  ) {
    const schedule = scheduleFixture({ enabled: true, ...overrides });
    await saveSyncSchedules([schedule]);
    vi.spyOn(ipcApi.ipc.windows, "isSessionOwner").mockResolvedValue(sessionOwner);
    vi.spyOn(nativeFeature, "supportsNativeFeatureWindows").mockReturnValue(true);
    const message = vi.spyOn(toast, "message");
    let closeManual!: (result: unknown) => void;
    const manual = new Promise<unknown>((resolve) => {
      closeManual = resolve;
    });
    const open = vi
      .spyOn(nativeFeature, "openNativeFeatureWindow")
      .mockReturnValueOnce(manual)
      .mockReturnValue(new Promise(() => undefined));
    configure?.();
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    await act(async () => {
      render(
        <QueryClientProvider client={client}>
          <BackupHost />
        </QueryClientProvider>,
      );
    });
    return { closeManual, message, open, schedule };
  }

  it("persists one scheduled claim before opening the native Sync window", async () => {
    const { ipc } = ipcApi;
    const compareAndSet = ipc.settings.compareAndSet;
    let finishClaim!: () => void;
    const pendingClaim = new Promise<void>((resolve) => (finishClaim = resolve));
    const writeClaim = vi.fn(() => pendingClaim);
    vi.spyOn(ipc.settings, "compareAndSet").mockImplementation(async (expected, values) => {
      const schedules = values["backup.syncSchedules"];
      if (Array.isArray(schedules) && schedules.some((schedule) => schedule.runClaim))
        await writeClaim();
      return compareAndSet(expected, values);
    });
    const { open, schedule } = await setupNativeSyncHost({}, true, () => {
      vi.spyOn(ipc.windows, "label").mockResolvedValue("main");
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: "main-instance" });
    });

    try {
      await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
      await waitFor(() => expect(writeClaim.mock.calls.length + open.mock.calls.length).toBe(1));
      expect(open).not.toHaveBeenCalled();
      await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
      expect(writeClaim).toHaveBeenCalledOnce();
      expect(open).not.toHaveBeenCalled();

      await act(async () => finishClaim());
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const { scheduledSync: request } = open.mock.calls[0]![0].payload as {
        scheduledSync: ScheduledSyncRequest;
      };
      expect(request).toMatchObject({ manual: true, schedule: { id: schedule.id } });
      const persisted = await ipc.settings.get();
      expect(persisted["backup.syncSchedules"]).toEqual([
        expect.objectContaining({
          id: schedule.id,
          runClaim: {
            runId: request.runId,
            startedAt: request.startedAt,
            ownerLabel: "main",
            ownerInstance: "main-instance",
            ownerRenderer: ipcEvents.RENDERER_ID,
            manual: true,
          },
        }),
      ]);
    } finally {
      await act(async () => finishClaim());
    }
  });

  it.each(["before save", "after commit"] as const)(
    "reports the exact scheduled result once after a settings failure %s",
    async (failure) => {
      const { ipc } = ipcApi;
      const setInterval = globalThis.setInterval;
      let poll: (() => void) | undefined;
      vi.spyOn(globalThis, "setInterval").mockImplementation((handler, delay, ...args) => {
        if (delay === 10_000 && typeof handler === "function") poll = () => handler(...args);
        return setInterval(handler, delay, ...args);
      });
      const compareAndSet = ipc.settings.compareAndSet;
      const saveRun = vi.fn<(run: SyncTaskRun) => void>();
      vi.spyOn(ipc.settings, "compareAndSet").mockImplementation(async (expected, values) => {
        const runs = values["backup.syncTaskRuns"] as SyncTaskRun[] | undefined;
        if (runs?.[0]?.status === "success") {
          saveRun(runs[0]);
          if (saveRun.mock.calls.length === 1) {
            if (failure === "after commit") await compareAndSet(expected, values);
            throw new Error("Settings are temporarily unavailable");
          }
        }
        return compareAndSet(expected, values);
      });
      const error = vi.spyOn(toast, "error");
      const success = vi.spyOn(toast, "success");
      const {
        closeManual: complete,
        open,
        schedule,
      } = await setupNativeSyncHost({ frequency: "daily", nextRunAt: "2025-10-01T02:00:00.000Z" });
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const { scheduledSync: request } = open.mock.calls[0]![0].payload as {
        scheduledSync: ScheduledSyncRequest;
      };
      const completion = {
        kind: "scheduled-complete",
        request,
        outcome: { status: "success", details: "Scheduled data restored" },
      };
      await act(async () => complete(completion));
      await waitFor(() =>
        expect(error).toHaveBeenCalledWith(
          "Could not save sync schedule history",
          expect.anything(),
        ),
      );
      expect(saveRun).toHaveBeenCalledOnce();
      expect(success).not.toHaveBeenCalled();
      expect(poll).toBeDefined();
      const runsBeforeRetry = (await ipc.settings.get())["backup.syncTaskRuns"] as
        SyncTaskRun[] | undefined;
      expect(runsBeforeRetry?.some(({ id }) => id === request.runId) ?? false).toBe(
        failure === "after commit",
      );

      await act(async () => poll!());

      await waitFor(async () => {
        const persisted = await ipc.settings.get();
        expect(persisted["backup.syncTaskRuns"]).toEqual([
          expect.objectContaining({
            id: request.runId,
            scheduleId: schedule.id,
            startedAt: request.startedAt,
            status: "success",
            details: "Scheduled data restored",
          }),
        ]);
        expect(
          (persisted["backup.syncSchedules"] as Array<{ runClaim?: unknown }>)[0]?.runClaim,
        ).toBeFalsy();
        expect(success).toHaveBeenCalledExactlyOnceWith(
          "Scheduled Sync completed",
          expect.objectContaining({
            description: schedule.name,
          }),
        );
      });
      expect(saveRun).toHaveBeenCalledTimes(failure === "before save" ? 2 : 1);
      expect(saveRun.mock.calls.every(([run]) => run.id === request.runId)).toBe(true);
      await act(async () => {
        complete(completion);
        poll!();
      });
      expect(open).toHaveBeenCalledOnce();
      expect(success).toHaveBeenCalledOnce();

      const [completed] = (await ipc.settings.get())["backup.syncTaskRuns"] as SyncTaskRun[];
      const newerRun = {
        ...completed!,
        id: "newer-run",
        finishedAt: new Date(Date.parse(completed!.finishedAt) + 60_000).toISOString(),
        details: "A newer scheduled run also completed.",
      };
      await saveSyncTaskRuns([newerRun, completed!]);
      const action = success.mock.calls[0]?.[1]?.action;
      expect(action).toMatchObject({ label: "View history", onClick: expect.any(Function) });
      if (!action || typeof action !== "object" || !("onClick" in action))
        throw new Error("Expected the scheduled completion history action");
      render(<button onClick={action.onClick}>{action.label}</button>);
      fireEvent.click(screen.getByRole("button", { name: "View history" }));
      const history = within(await screen.findByRole("dialog", { name: "Schedule Task History" }));
      await waitFor(() => {
        const rows = within(
          history.getByRole("list", { name: "Scheduled task runs" }),
        ).getAllByRole("listitem");
        expect(rows).toHaveLength(2);
        expect(rows[0]).toHaveTextContent("Scheduled data restored");
        expect(rows[1]).toHaveTextContent(newerRun.details);
      });
      expect(open).toHaveBeenCalledOnce();
    },
  );

  it("does not announce a scheduled completion that can no longer be saved", async () => {
    const success = vi.spyOn(toast, "success");
    const save = vi.spyOn(useSyncScheduleStore.getState(), "completeRun");
    const {
      closeManual: complete,
      open,
      schedule,
    } = await setupNativeSyncHost({
      nextRunAt: "2099-06-01T00:00:00.000Z",
    });
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    const { scheduledSync: request } = open.mock.calls[0]![0].payload as {
      scheduledSync: ScheduledSyncRequest;
    };
    await saveSyncSchedules([]);

    await act(async () =>
      complete({
        kind: "scheduled-complete",
        request,
        outcome: { status: "success", details: "Schedule removed during the job" },
      }),
    );

    expect(save).toHaveBeenCalledOnce();
    await expect(save.mock.results[0]?.value).resolves.toBe(false);
    expect(success).not.toHaveBeenCalled();
    expect(
      ((await ipcApi.ipc.settings.get())["backup.syncTaskRuns"] as SyncTaskRun[] | undefined)?.some(
        ({ id }) => id === request.runId,
      ) ?? false,
    ).toBe(false);
    expect(open).toHaveBeenCalledOnce();
  });

  it("tells the owner when a successful mapped Copy pauses for plan review", async () => {
    const success = vi.spyOn(toast, "success");
    const {
      closeManual: complete,
      open,
      schedule,
    } = await setupNativeSyncHost({
      frequency: "manual",
      approvedPlan: [{ source: "reports", target: "archive", action: "Copy" }],
      approvedTargetTables: [{ database: "archive", tables: [] }],
      mappedScope: { destination: "archive", tables: ['["","intake","table"]'] },
    });
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    const { scheduledSync: request } = open.mock.calls[0]![0].payload as {
      scheduledSync: ScheduledSyncRequest;
    };
    const details = "The selected tables were copied. Review the plan to replace them.";
    await act(async () =>
      complete({
        kind: "scheduled-complete",
        request,
        outcome: { status: "success", details, pauseSchedule: true, mappedReviewRequired: true },
      }),
    );

    await waitFor(() =>
      expect(success).toHaveBeenCalledExactlyOnceWith(
        "Scheduled Sync completed and paused",
        expect.objectContaining({ description: schedule.name }),
      ),
    );
    expect(useSyncScheduleStore.getState().runs).toEqual([
      expect.objectContaining({ status: "success", details }),
    ]);
    expect(useSyncScheduleStore.getState().schedules).toEqual([
      expect.objectContaining({ id: schedule.id, enabled: false, mappedReviewRequired: true }),
    ]);
  });

  it.each([
    { status: "failed", title: "Scheduled Sync did not complete", level: "error" },
    { status: "cancelled", title: "Scheduled Sync canceled", level: "message" },
    { status: "skipped", title: "Scheduled Sync skipped", level: "message" },
  ] as const)(
    "reports a persisted $status run in the scheduled Sync owner",
    async ({ status, title, level }) => {
      const notice = vi.spyOn(toast, level);
      const {
        closeManual: complete,
        open,
        schedule,
      } = await setupNativeSyncHost({
        nextRunAt: "2099-06-01T00:00:00.000Z",
      });
      await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const { scheduledSync: request } = open.mock.calls[0]![0].payload as {
        scheduledSync: ScheduledSyncRequest;
      };

      await act(async () =>
        complete({
          kind: "scheduled-complete",
          request,
          outcome: { status, details: "Scheduled fixture result" },
        }),
      );

      await waitFor(() =>
        expect(notice).toHaveBeenCalledExactlyOnceWith(
          title,
          expect.objectContaining({
            description: schedule.name,
            action: expect.objectContaining({ label: "View history" }),
          }),
        ),
      );
      const saved = await ipcApi.ipc.settings.get();
      expect(saved["backup.syncTaskRuns"]).toEqual([
        expect.objectContaining({ id: request.runId, status, details: "Scheduled fixture result" }),
      ]);
      expect(open).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { scenario: "the previous owner closed", ownerLabel: "w-previous", ownerInstance: "old" },
    { scenario: "the window label was reused", ownerLabel: "main", ownerInstance: "old" },
    { scenario: "the owner renderer reloaded", ownerLabel: "main", ownerInstance: "live" },
  ])(
    "pauses an interrupted claim after $scenario without replaying it",
    async ({ ownerLabel, ownerInstance }) => {
      const { ipc } = ipcApi;
      const runClaim = {
        runId: "interrupted-native-run",
        startedAt: "2025-10-01T02:00:00.000Z",
        ownerLabel,
        ownerInstance,
        ownerRenderer: "previous-renderer",
      };
      const overrides = { frequency: "daily" as const, nextRunAt: runClaim.startedAt, runClaim };
      const { open, schedule } = await setupNativeSyncHost(overrides, false, () => {
        vi.spyOn(ipc.windows, "label").mockResolvedValue("main");
        vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: "live" });
      });
      expect(open).not.toHaveBeenCalled();

      vi.mocked(ipc.windows.isSessionOwner).mockResolvedValue(true);
      await act(async () => mockEmit("window:session-owner", null));

      await waitFor(() => {
        const { runs } = useSyncScheduleStore.getState();
        expect(runs.length + open.mock.calls.length).toBe(1);
      });
      expect(open).not.toHaveBeenCalled();
      await waitFor(async () => {
        const persisted = await ipc.settings.get();
        expect(persisted["backup.syncTaskRuns"]).toEqual([
          expect.objectContaining({
            id: runClaim.runId,
            scheduleId: schedule.id,
            startedAt: runClaim.startedAt,
            status: "failed",
            details: expect.stringContaining("closed before this scheduled sync reported a result"),
          }),
        ]);
        expect(persisted["backup.syncSchedules"]).toEqual([
          expect.objectContaining({
            id: schedule.id,
            enabled: false,
            nextRunAt: null,
            reviewAfterInterruption: true,
          }),
        ]);
        expect(
          (persisted["backup.syncSchedules"] as Array<{ runClaim?: unknown }>)[0]?.runClaim,
        ).toBeFalsy();
      });
    },
  );

  it("keeps Run Now queued until the new owner recovers the previous owner's claim", async () => {
    const { ipc } = ipcApi;
    const startedAt = "2025-10-01T02:00:00.000Z";
    const { closeManual, open, schedule } = await setupNativeSyncHost(
      {
        frequency: "daily",
        nextRunAt: startedAt,
        runClaim: {
          runId: "interrupted-before-manual-run",
          startedAt,
          ownerLabel: "previous",
          ownerInstance: "closed-window",
          ownerRenderer: "previous-renderer",
        },
      },
      false,
      () => {
        vi.spyOn(ipc.windows, "label").mockResolvedValue("main");
        vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: "current-instance" });
      },
    );
    const manual = scheduleFixture({
      id: "requested-during-owner-adoption",
      enabled: true,
      frequency: "manual",
      nextRunAt: null,
    });
    await act(async () => {
      await saveSyncSchedules([schedule, manual]);
      await useSyncScheduleStore.getState().refreshSchedules();
    });

    // The backend knows the new owner before its renderer receives the promotion event.
    vi.mocked(ipc.windows.isSessionOwner).mockResolvedValue(true);
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(manual)));
    expect(open).not.toHaveBeenCalled();
    expect(useSyncScheduleStore.getState().runs).toEqual([]);

    await act(async () => mockEmit("window:session-owner", null));
    await waitFor(() => {
      expect(useSyncScheduleStore.getState().runs).toEqual([
        expect.objectContaining({ id: schedule.runClaim?.runId, status: "failed" }),
      ]);
    });
    expect(useSyncScheduleStore.getState().schedules[0]).toMatchObject({
      id: schedule.id,
      enabled: false,
      nextRunAt: null,
      reviewAfterInterruption: true,
    });
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    const { scheduledSync: request } = open.mock.calls[0]![0].payload as {
      scheduledSync: ScheduledSyncRequest;
    };
    expect(request).toMatchObject({
      manual: true,
      schedule: { id: manual.id, nextRunAt: null },
    });
    await act(async () =>
      closeManual({
        kind: "scheduled-complete",
        request,
        outcome: { status: "success", details: "Requested manual sync completed" },
      }),
    );
    await waitFor(() => {
      expect(useSyncScheduleStore.getState().runs.map((run) => run.id)).toEqual([
        request.runId,
        schedule.runClaim?.runId,
      ]);
    });
    expect(open).toHaveBeenCalledOnce();
    expect(
      useSyncScheduleStore.getState().schedules.find((entry) => entry.id === manual.id),
    ).toMatchObject({ frequency: "manual", nextRunAt: null });
  });

  it("checks ownership after subscribing even when it missed the promotion event", async () => {
    const { ipc } = ipcApi;
    const listen = ipcEvents.listenWindowEvent;
    let finishAttach!: () => void;
    const pendingAttach = new Promise<void>((resolve) => (finishAttach = resolve));
    vi.spyOn(ipcEvents, "listenWindowEvent").mockImplementation(async (name, handler) => {
      if (name === "window:session-owner") await pendingAttach;
      return listen(name, handler);
    });
    let ownsSession = false;
    const { open, schedule } = await setupNativeSyncHost(
      { frequency: "daily", nextRunAt: "2025-10-01T02:00:00.000Z" },
      false,
      () => vi.mocked(ipc.windows.isSessionOwner).mockImplementation(async () => ownsSession),
    );

    try {
      expect(open).not.toHaveBeenCalled();
      ownsSession = true;
      await act(async () => mockEmit("window:session-owner", null));
      await act(async () => finishAttach());

      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      expect(open.mock.calls[0]?.[0].payload).toMatchObject({
        scheduledSync: { manual: false, schedule: { id: schedule.id } },
      });
    } finally {
      await act(async () => finishAttach());
    }
  });

  it("ignores a stale owner read after a newer promotion while refreshing due schedules", async () => {
    const { ipc } = ipcApi;
    let finishOldRead!: (owner: boolean) => void;
    const oldRead = new Promise<boolean>((resolve) => (finishOldRead = resolve));
    let finishRefresh!: () => void;
    const pendingRefresh = new Promise<void>((resolve) => (finishRefresh = resolve));
    let promoted = false;
    const { open, schedule } = await setupNativeSyncHost(
      { frequency: "daily", nextRunAt: "2025-10-01T02:00:00.000Z" },
      false,
      () =>
        vi
          .mocked(ipc.windows.isSessionOwner)
          .mockImplementation(async () => (promoted ? true : oldRead)),
    );
    const get = ipc.settings.get;
    const refresh = vi.spyOn(ipc.settings, "get").mockImplementationOnce(async () => {
      await pendingRefresh;
      return get();
    });

    try {
      await waitFor(() => expect(ipc.windows.isSessionOwner).toHaveBeenCalled());
      promoted = true;
      await act(async () => mockEmit("window:session-owner", null));
      await waitFor(() => expect(refresh).toHaveBeenCalled());
      expect(open).not.toHaveBeenCalled();

      await act(async () => finishOldRead(false));
      await act(async () => finishRefresh());
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      expect(open.mock.calls[0]?.[0].payload).toMatchObject({
        scheduledSync: { manual: false, schedule: { id: schedule.id } },
      });
    } finally {
      await act(async () => finishOldRead(false));
      await act(async () => finishRefresh());
    }
  });

  it.each(["another workspace", "this workspace"] as const)(
    "keeps a run completed in %s when an older history read arrives late",
    async (workspace) => {
      const { schedule } = await setupNativeSyncHost({}, false);
      const earlier: SyncTaskRun = {
        id: "earlier",
        scheduleId: schedule.id,
        scheduleName: schedule.name,
        startedAt: "2025-10-01T02:00:00.000Z",
        finishedAt: "2025-10-01T02:01:00.000Z",
        status: "success",
        details: "Earlier run completed.",
      };
      const latest: SyncTaskRun = {
        ...earlier,
        id: "latest",
        startedAt: "2025-10-02T02:00:00.000Z",
        finishedAt: "2025-10-02T02:01:00.000Z",
        details: "Latest run completed.",
      };
      await saveSyncTaskRuns([earlier]);
      const earlierSettings = await ipcApi.ipc.settings.get();
      let finishEarlierRead!: () => void;
      const pending = new Promise<void>((resolve) => (finishEarlierRead = resolve));
      const settings = vi.spyOn(ipcApi.ipc.settings, "get").mockImplementationOnce(async () => {
        await pending;
        return earlierSettings;
      });

      try {
        await act(() => actions.run("sync.task-history"));
        await waitFor(() => expect(settings).toHaveBeenCalledOnce());
        expect(screen.getByRole("dialog", { name: "Schedule Task History" })).toBeInTheDocument();
        if (workspace === "another workspace") {
          await saveSyncTaskRuns([latest, earlier]);
          await act(async () => mockEmit("sync:schedules-changed", { from: "other-workspace" }));
        } else {
          await act(async () => useSyncScheduleStore.getState().completeRun(latest));
        }
        expect(await screen.findByText(latest.details)).toBeInTheDocument();

        await act(async () => finishEarlierRead());
        expect(screen.getByText(latest.details)).toBeInTheDocument();
        expect(screen.getByText(earlier.details)).toBeInTheDocument();
      } finally {
        await act(async () => finishEarlierRead());
      }
    },
  );

  it.each(["rejected", "still pending"] as const)(
    "reopens Sync in the sender workspace after a terminal Run Now relay is %s",
    async (state) => {
      const { closeManual, message, open, schedule } = await setupNativeSyncHost({}, false);
      const broadcast = ipcEvents.broadcastEvent;
      let accept!: () => void;
      let reject!: (error: Error) => void;
      const pending = new Promise<void>((resolve, fail) => {
        accept = resolve;
        reject = fail;
      });
      const relay = vi
        .spyOn(ipcEvents, "broadcastEvent")
        .mockImplementation((...args) =>
          args[0] === "sync:run-scheduled" ? pending : broadcast(...args),
        );
      const error = vi.spyOn(toast, "error");
      await act(() => actions.run("sync.open"));
      expect(open).toHaveBeenCalledOnce();

      await act(async () => closeManual({ kind: "run-now", schedule }));
      expect(relay).toHaveBeenCalledWith("sync:run-scheduled", syncRunNowRequest(schedule));
      if (state === "rejected") {
        await act(async () => reject(new Error("The relay is unavailable")));
        expect(error).toHaveBeenCalledWith("Could not request the scheduled sync", {
          description: "The relay is unavailable",
        });
      }

      await act(() => actions.run("sync.open"));
      expect(open).toHaveBeenCalledTimes(2);
      const [replacement, signal] = open.mock.calls[1]!;
      expect(replacement.payload).toMatchObject({ scheduledSync: null });
      if (state === "still pending") {
        await act(async () => accept());
        expect(message).toHaveBeenCalledWith("Run Now sent to the session-owner window.");
        expect(signal?.aborted).toBe(false);
      }
    },
  );

  it.each(["native", "inline"] as const)(
    "relays Run now from standalone %s Sync Schedules in a peer workspace",
    async (mode) => {
      const {
        closeManual: closeSchedules,
        message,
        open,
        schedule,
      } = await setupNativeSyncHost({}, false);
      vi.mocked(nativeFeature.supportsNativeFeatureWindows).mockReturnValue(mode === "native");
      const relay = vi.spyOn(ipcEvents, "broadcastEvent");

      await act(() => useSyncScheduleStore.getState().refreshSchedules());
      await act(() => actions.run("sync.schedules"));
      if (mode === "native") {
        expect(open.mock.calls[0]?.[0].feature).toBe("sync-schedules");
        await act(async () => closeSchedules({ kind: "run-now", schedule }));
      } else {
        const run = await screen.findByRole("button", { name: "Run now" });
        expect(run).toBeEnabled();
        fireEvent.click(run);
      }

      await waitFor(() =>
        expect(relay).toHaveBeenCalledExactlyOnceWith(
          "sync:run-scheduled",
          syncRunNowRequest(schedule),
        ),
      );
      expect(message).toHaveBeenCalledWith("Run Now sent to the session-owner window.");
      expect(open).toHaveBeenCalledTimes(mode === "native" ? 1 : 0);
    },
  );

  it.each(["Run now", "Review plan"] as const)(
    "keeps reopened inline Sync Schedules after a previous %s settles",
    async (action) => {
      const { ipc } = ipcApi;
      const review = action === "Review plan";
      let finish!: () => void;
      const pending = new Promise<void>((resolve) => (finish = resolve));
      const beforeRead = ipc.settings.get;
      const broadcast = ipcEvents.broadcastEvent;
      const waitForReview = vi.fn(() => pending);
      let holdNextReview = false;
      const { message, open, schedule } = await setupNativeSyncHost(
        review ? { reviewAfterInterruption: true } : {},
        false,
        () => {
          vi.spyOn(ipc.settings, "get").mockImplementation(async (...args) => {
            if (holdNextReview) {
              holdNextReview = false;
              await waitForReview();
            }
            return beforeRead(...args);
          });
        },
      );
      vi.mocked(nativeFeature.supportsNativeFeatureWindows).mockReturnValue(false);
      const relay = vi
        .spyOn(ipcEvents, "broadcastEvent")
        .mockImplementation((...args) =>
          args[0] === "sync:run-scheduled" ? pending : broadcast(...args),
        );

      await act(() => useSyncScheduleStore.getState().refreshSchedules());
      await act(() => actions.run("sync.schedules"));
      const first = within(await screen.findByRole("dialog", { name: "Schedules" }));
      try {
        holdNextReview = review;
        fireEvent.click(first.getByRole("button", { name: action }));
        if (review) await waitFor(() => expect(waitForReview).toHaveBeenCalledOnce());
        else
          expect(relay).toHaveBeenCalledExactlyOnceWith(
            "sync:run-scheduled",
            syncRunNowRequest(schedule),
          );

        fireEvent.click(first.getByRole("button", { name: "Close" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Schedules" })).toBeNull());
        await act(() => actions.run("sync.schedules"));
        const reopened = await screen.findByRole("dialog", { name: "Schedules" });
        const currentAction = within(reopened).getByRole("button", { name: action });
        currentAction.focus();

        await act(async () => finish());
        expect(reopened).toBeVisible();
        expect(currentAction).toHaveFocus();
        expect(screen.queryByRole("dialog", { name: "Review Sync Schedule" })).toBeNull();
        expect(open).not.toHaveBeenCalled();
        if (!review)
          expect(message).toHaveBeenCalledWith("Run Now sent to the session-owner window.");
      } finally {
        await act(async () => finish());
      }
    },
  );

  it.each(["retired", "reopened"] as const)(
    "handles a pending native schedule review after Schedules is %s",
    async (state) => {
      const { ipc } = ipcApi;
      const { closeManual, open, schedule } = await setupNativeSyncHost(
        { reviewAfterInterruption: true },
        false,
      );
      await act(() => useSyncScheduleStore.getState().refreshSchedules());
      await act(() => actions.run("sync.schedules"));
      expect(open.mock.calls[0]?.[0].feature).toBe("sync-schedules");

      let finish!: () => void;
      const pending = new Promise<void>((resolve) => (finish = resolve));
      const get = ipc.settings.get;
      const heldRead = vi.fn(() => pending);
      vi.spyOn(ipc.settings, "get").mockImplementationOnce(async (...args) => {
        await heldRead();
        return get(...args);
      });
      try {
        await act(async () => closeManual({ kind: "review-schedule", scheduleId: schedule.id }));
        expect(heldRead).toHaveBeenCalledOnce();
        if (state === "reopened") {
          await act(() => actions.run("sync.schedules"));
          expect(open.mock.calls[1]?.[0].feature).toBe("sync-schedules");
        }

        await act(async () => finish());
        expect(open).toHaveBeenCalledTimes(2);
        const [next, signal] = open.mock.calls[1]!;
        expect(signal?.aborted).toBe(false);
        if (state === "retired") {
          expect(next.feature).toBe("sync");
          expect(next.payload).toMatchObject({ reviewSchedule: { id: schedule.id } });
        }
      } finally {
        await act(async () => finish());
      }
    },
  );

  it.each(["postgres", "mysql"] as const)(
    "opens and reopens native manual Sync on the active %s database",
    async (driver) => {
      const { closeManual, open, schedule } = await setupNativeSyncHost({}, false);
      const profileId = driver === "postgres" ? schedule.sourceProfileId : "p-shop-mysql";
      const store = useConnectionsStore.getState();
      const info = {
        connectionId: "sync-workspace-" + driver,
        profileId,
        name: "Active workspace",
        color: null,
        driver,
        serverVersion: "18.4",
        currentDatabase: "open_database",
        currentUser: null,
        tunnel: null,
        readOnly: false,
      };
      store.add(info);
      if (driver === "mysql") store.setCurrentSchema(info.connectionId, "sidebar_database");
      try {
        await act(() => actions.run("sync.open"));
        expect(open.mock.calls[0]?.[0].payload).toMatchObject({
          initialProfileId: profileId,
          initialSourceDatabase: driver === "mysql" ? "sidebar_database" : "open_database",
        });

        await act(async () => closeManual({ kind: "closed" }));
        store.setInfo({ ...info, currentDatabase: "next_database" });
        if (driver === "mysql") store.setCurrentSchema(info.connectionId, null);
        await act(() => actions.run("sync.open"));
        expect(open.mock.calls[1]?.[0].payload).toMatchObject({
          initialProfileId: profileId,
          initialSourceDatabase: "next_database",
        });
      } finally {
        store.remove(info.connectionId);
      }
    },
  );

  it("keeps the same native Sync child until it closes, then starts a queued schedule", async () => {
    const { closeManual, message, open, schedule } = await setupNativeSyncHost();
    await act(async () => {
      mockEmit("backup:open-sync", null);
      await actions.run("sync.open");
    });
    expect(open).toHaveBeenCalledOnce();
    const [manualSpec, manualSignal] = open.mock.calls[0]!;
    expect(manualSpec.payload).toMatchObject({ scheduledSync: null });

    act(() => mockEmit("backup:open-sync", null));
    expect(open).toHaveBeenCalledOnce();
    await act(() => actions.run("sync.open"));
    expect(open).toHaveBeenCalledOnce();
    expect(manualSignal?.aborted).toBe(false);

    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await waitFor(() =>
      expect(message).toHaveBeenCalledWith(
        "Run Now will start after the current sync window closes.",
      ),
    );
    expect(open).toHaveBeenCalledOnce();

    await act(async () => closeManual(null));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    const [scheduledSpec, scheduledSignal] = open.mock.calls[1]!;
    expect(scheduledSpec.payload).toMatchObject({
      initialProfileId: schedule.sourceProfileId,
      scheduledSync: { schedule, manual: true },
    });
    expect(scheduledSignal).not.toBe(manualSignal);

    act(() => mockEmit("backup:open-sync", null));
    expect(open).toHaveBeenCalledTimes(2);
    expect(scheduledSignal?.aborted).toBe(false);
  });

  it("runs distinct queued Run Now requests in order after the manual Sync child closes", async () => {
    const { closeManual, open, schedule } = await setupNativeSyncHost();
    const other = scheduleFixture({ id: "once-inventory", name: "Inventory sync", enabled: true });
    await saveSyncSchedules([schedule, other]);
    await act(() => actions.run("sync.open"));
    let finishFirst!: (result: unknown) => void;
    let finishSecond!: (result: unknown) => void;
    open
      .mockReturnValueOnce(new Promise((resolve) => (finishFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (finishSecond = resolve)));

    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(other)));
    expect(open).toHaveBeenCalledOnce();

    await act(async () => closeManual(null));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    const first = open.mock.calls[1]?.[0].payload as { scheduledSync: ScheduledSyncRequest };
    expect(first.scheduledSync).toMatchObject({ schedule, manual: true });
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    expect(open).toHaveBeenCalledTimes(2);

    await act(async () =>
      finishFirst({
        kind: "scheduled-complete",
        request: first.scheduledSync,
        outcome: { status: "success", details: "First Sync completed." },
      }),
    );
    await waitFor(() => expect(open).toHaveBeenCalledTimes(3));
    const second = open.mock.calls[2]?.[0].payload as { scheduledSync: ScheduledSyncRequest };
    expect(second.scheduledSync).toMatchObject({ schedule: other, manual: true });
    await act(async () =>
      finishSecond({
        kind: "scheduled-complete",
        request: second.scheduledSync,
        outcome: { status: "success", details: "Second Sync completed." },
      }),
    );
    expect(open).toHaveBeenCalledTimes(3);
  });

  it("skips a schedule deleted while queued and starts the next saved schedule", async () => {
    const { closeManual, open, schedule } = await setupNativeSyncHost();
    const other = scheduleFixture({ id: "once-inventory", name: "Inventory sync", enabled: true });
    const error = vi.spyOn(toast, "error");
    await saveSyncSchedules([schedule, other]);
    await act(() => actions.run("sync.open"));

    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(other)));
    await saveSyncSchedules([other]);
    await act(async () => closeManual(null));

    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(open.mock.calls[1]?.[0].payload).toMatchObject({
      scheduledSync: { schedule: other, manual: true },
    });
    expect(error).toHaveBeenCalledWith("This sync schedule no longer exists.");
  });

  it("does not run a newly approved destination for an older queued Run Now", async () => {
    const { closeManual, open, schedule } = await setupNativeSyncHost();
    const other = scheduleFixture({ id: "once-inventory", name: "Inventory sync", enabled: true });
    const changed: SyncSchedule = {
      ...schedule,
      conflictPolicy: "keepBoth",
      approvedPlan: [{ source: "reports", target: "reports_copy", action: "Create" }],
    };
    const warning = vi.spyOn(toast, "warning");
    await saveSyncSchedules([schedule, other]);
    await act(() => actions.run("sync.open"));

    // These are Run Now requests from the Schedules window while the owner's Sync is open.
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(other)));
    await saveSyncSchedules([changed, other]);
    await act(async () => closeManual(null));

    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(open.mock.calls[1]?.[0].payload).toMatchObject({
      scheduledSync: { schedule: other, manual: true },
    });
    expect(warning).toHaveBeenCalledWith(
      "This sync schedule changed after Run Now was requested.",
      { description: "Open Schedules, review the current plan, and select Run now again." },
    );
  });

  it("queues Run Now if a manual child opens while the native owner is taking focus", async () => {
    vi.spyOn(ipcApi, "isTauri").mockReturnValue(true);
    let finishFocus!: () => void;
    const focusing = new Promise<void>((resolve) => {
      finishFocus = resolve;
    });
    const setFocus = vi.fn(() => focusing);
    vi.spyOn(tauriWindow, "getCurrentWindow").mockReturnValue({
      show: vi.fn().mockResolvedValue(undefined),
      setFocus,
    } as unknown as ReturnType<typeof tauriWindow.getCurrentWindow>);
    const { closeManual, message, open, schedule } = await setupNativeSyncHost();

    await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
    await waitFor(() => expect(setFocus).toHaveBeenCalledOnce());
    expect(open).not.toHaveBeenCalled();
    await act(() => actions.run("sync.open"));
    expect(open).toHaveBeenCalledOnce();
    const [, manualSignal] = open.mock.calls[0]!;

    await act(async () => finishFocus());
    expect(open).toHaveBeenCalledOnce();
    expect(manualSignal?.aborted).toBe(false);
    expect(message).toHaveBeenCalledWith(
      "Run Now will start after the current sync window closes.",
    );

    await act(async () => closeManual(null));
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(open.mock.calls[1]?.[0].payload).toMatchObject({
      scheduledSync: { schedule, manual: true },
    });
  });

  it.each(["automatic", "mapped"] as const)(
    "records a failed run and pauses a recurring %s schedule when its child closes without a result",
    async (kind) => {
      const warning = vi.spyOn(toast, "warning");
      const {
        closeManual: closeScheduled,
        open,
        schedule,
      } = await setupNativeSyncHost({
        frequency: "daily",
        nextRunAt: "2099-06-01T00:00:00.000Z",
        ...(kind === "mapped"
          ? {
              approvedPlan: [{ source: "reports", target: "archive", action: "Copy" }],
              approvedTargetTables: [{ database: "archive", tables: [] }],
              mappedScope: { destination: "archive", tables: ['["","intake","table"]'] },
            }
          : {}),
      });

      await act(async () => mockEmit("sync:run-scheduled", syncRunNowRequest(schedule)));
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      expect(open.mock.calls[0]?.[0].payload).toMatchObject({
        scheduledSync: { schedule, manual: true },
      });
      await act(async () => closeScheduled(null));

      await waitFor(() =>
        expect(useSyncScheduleStore.getState().runs).toEqual([
          expect.objectContaining({
            scheduleId: schedule.id,
            status: "failed",
            details: expect.stringContaining("The Sync window closed before it reported a result."),
          }),
        ]),
      );
      expect(useSyncScheduleStore.getState().schedules).toEqual([
        expect.objectContaining({ id: schedule.id, enabled: false, nextRunAt: null }),
      ]);
      expect(useSyncScheduleStore.getState().schedules[0]?.mappedReviewRequired).toBe(
        kind === "mapped" ? true : undefined,
      );
      await waitFor(() =>
        expect(warning).toHaveBeenCalledExactlyOnceWith(
          "Scheduled Sync needs review",
          expect.objectContaining({
            action: expect.objectContaining({ label: "View history" }),
          }),
        ),
      );
      expect(open).toHaveBeenCalledOnce();

      await act(() => actions.run("sync.open"));
      expect(open).toHaveBeenCalledTimes(2);
      expect(open.mock.calls[1]?.[0].payload).toMatchObject({ scheduledSync: null });
    },
  );
});

describe("Scheduled Sync execution", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    resetCommitStore();
  });
  const targetConnections = ["target-workspace-connection"];

  async function setupExecution(
    replacesTarget = true,
    overrides: Partial<SyncSchedule> = {},
    sameServer = false,
  ) {
    const { ipc } = ipcApi;
    const schedule = scheduleFixture({
      ...(replacesTarget
        ? {
            conflictPolicy: "override",
            approvedPlan: [{ source: "reports", target: "reports", action: "Replace" }],
            recoveryFolder: "/tmp/sync-recovery",
            approvedTargetTables: [{ database: "reports", tables: [] }],
          }
        : {}),
      ...overrides,
    });
    const original = await ipc.profiles.get(schedule.sourceProfileId);
    const source = {
      ...original,
      host: "localhost",
      options: { ...original.options, safeMode: "silent" as const },
    };
    const target = {
      ...source,
      id: schedule.targetProfileId,
      name: "Target Postgres",
      host: sameServer ? "127.0.0.1" : "archive.example.test",
    };
    const inventory = await ipc.backup.inspectTarget(source.id);
    vi.spyOn(ipc.profiles, "list").mockResolvedValue([source, target]);
    const profileStamp = vi
      .spyOn(ipc.backup, "syncProfileStamp")
      .mockImplementation(async (id) =>
        id === source.id ? approvedStamps.source : approvedStamps.target,
      );
    const connections = vi
      .spyOn(ipc.backup, "syncConnections")
      .mockResolvedValue([sameServer, approvedStamps.source, approvedStamps.target]);
    const targetInventory = vi
      .spyOn(ipc.backup, "inspectTarget")
      .mockImplementation(async (profileId) => {
        const hasReports = replacesTarget || profileId === source.id;
        return {
          ...inventory,
          profileId,
          currentDatabase: hasReports ? "reports" : null,
          databases: hasReports ? ["reports"] : [],
        };
      });
    vi.spyOn(ipc.backup, "inspectDatabaseTables").mockResolvedValue([]);
    const result = (path: string) => ({
      path,
      bytes: 100,
      durationMs: 1,
      errors: 0,
    });
    const run = vi.spyOn(ipc.backup, "run").mockImplementation(async ({ path }) => result(path));
    const reservationId = crypto.randomUUID();
    let nextReservation = reservationId;
    const reserve = vi.spyOn(ipc.backup, "reserveRestore").mockImplementation(async () => {
      const current = nextReservation;
      nextReservation = crypto.randomUUID();
      return current;
    });
    const releaseReservation = vi.spyOn(ipc.backup, "releaseRestore").mockResolvedValue(undefined);
    const resolveConnections = vi
      .spyOn(ipc.backup, "restoreConnections")
      .mockResolvedValue(targetConnections);
    const onScheduledComplete = vi.fn();
    const request = { runId: "scheduled-run", schedule, manual: false, startedAt: "2000-01-01" };
    const mount = (
      workspace?: RestoreWorkspace,
      reviewSchedule?: SyncSchedule | null,
      windowed = false,
    ) => {
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const view = render(
        <QueryClientProvider client={client}>
          <SyncDialog
            open
            onOpenChange={vi.fn()}
            initialProfileId={source.id}
            workspace={workspace}
            scheduledSync={reviewSchedule === undefined ? request : null}
            reviewSchedule={reviewSchedule ?? undefined}
            onScheduledComplete={onScheduledComplete}
            windowed={windowed}
          />
        </QueryClientProvider>,
      );
      return { ...view, client };
    };
    return {
      connections,
      ipc,
      mount,
      onScheduledComplete,
      profileStamp,
      releaseReservation,
      request,
      reservationId,
      reserve,
      resolveConnections,
      result,
      run,
      source,
      target,
      targetInventory,
    };
  }

  it.each(["available", "unavailable"] as const)(
    "opens manual Sync when the workspace database is %s",
    async (status) => {
      const { ipc, source, target, targetInventory, run } = await setupExecution(false);
      const workspaceDatabase = "workspace_db";
      const savedDatabase = "reports";
      const inspect = targetInventory.getMockImplementation()!;
      vi.mocked(ipc.profiles.list).mockResolvedValue([
        { ...source, database: savedDatabase },
        target,
      ]);
      targetInventory.mockImplementation(async (profileId, ...args) => ({
        ...(await inspect(profileId, ...args)),
        ...(profileId === source.id
          ? {
              currentDatabase: savedDatabase,
              databases:
                status === "available" ? [savedDatabase, workspaceDatabase] : [savedDatabase],
            }
          : {}),
      }));
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <SyncDialog
            open
            onOpenChange={vi.fn()}
            initialProfileId={source.id}
            initialSourceDatabase={workspaceDatabase}
          />
        </QueryClientProvider>,
      );

      const saved = await screen.findByRole("checkbox", { name: savedDatabase });
      expect(saved).not.toBeChecked();
      if (status === "available") {
        expect(screen.getByRole("checkbox", { name: workspaceDatabase })).toBeChecked();
      } else {
        expect(screen.getByText(/The workspace database.*is unavailable/)).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
        fireEvent.click(saved);
        expect(saved).toBeChecked();
      }
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("does not inspect database inventory until Sync is opened", async () => {
    const { ipc, source, target, targetInventory } = await setupExecution();
    const profiles = vi.mocked(ipc.profiles.list).mockResolvedValue([]);
    const tableInventory = vi.mocked(ipc.backup.inspectDatabaseTables);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const dialog = (open: boolean) => (
      <QueryClientProvider client={client}>
        <SyncDialog open={open} onOpenChange={vi.fn()} initialProfileId={source.id} />
      </QueryClientProvider>
    );
    const { rerender } = render(dialog(false));
    await waitFor(() => expect(client.getQueryData(profileKeys.all)).toEqual([]));

    profiles.mockResolvedValue([source, target]);
    await act(() => client.invalidateQueries({ queryKey: profileKeys.all }));
    rerender(dialog(false));
    expect(client.getQueryData(profileKeys.all)).toEqual([source, target]);
    expect(targetInventory).not.toHaveBeenCalled();
    expect(tableInventory).not.toHaveBeenCalled();

    rerender(dialog(true));

    await waitFor(() => {
      expect(targetInventory).toHaveBeenCalledWith(source.id);
      expect(targetInventory).toHaveBeenCalledWith(target.id);
      expect(tableInventory).toHaveBeenCalledWith(source.id, "reports");
    });
  });

  it("pauses an older plan that would replace its source through a second profile", async () => {
    const { connections, ipc, mount, onScheduledComplete, request, reserve, run } =
      await setupExecution(true, {}, true);
    const path = vi.spyOn(ipc.backup, "syncTempPath");
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          details: "A database cannot replace itself on the same server. Choose Skip or Keep Both.",
        }),
      ),
    );
    expect(connections).toHaveBeenCalled();
    expect(path).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("rejects a same-server plan on the dispatch recheck without preparing a dump", async () => {
    const { connections, ipc, mount, onScheduledComplete, request, reserve, run } =
      await setupExecution();
    connections.mockResolvedValueOnce([false, approvedStamps.source, approvedStamps.target]);
    connections.mockResolvedValueOnce([true, approvedStamps.source, approvedStamps.target]);
    const path = vi.spyOn(ipc.backup, "syncTempPath");
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          details: "A database cannot replace itself on the same server. Choose Skip or Keep Both.",
        }),
      ),
    );
    expect(connections).toHaveBeenCalledTimes(2);
    expect(path).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("blocks Replace and Schedule for an alias, and lets Keep both target a different database", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { mount, run, targetInventory } = await setupExecution(true, {}, true);
    mount(undefined, null);
    await waitFor(() => expect(targetInventory).toHaveBeenCalledTimes(2));
    const sync = screen.getByRole("button", { name: "Sync" });
    const schedule = screen.getByRole("button", { name: "Schedule…" });
    const selectPolicy = async (name: string) => {
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
        key: "ArrowDown",
      });
      fireEvent.keyDown(await screen.findByRole("option", { name }), { key: "Enter" });
    };

    await selectPolicy("Replace duplicates");
    expect(
      await screen.findByText(/A database cannot replace itself on the same server/),
    ).toBeInTheDocument();
    expect(sync).toBeDisabled();
    expect(schedule).toBeDisabled();
    await selectPolicy("Keep both");
    await waitFor(() => expect(sync).toBeEnabled());
    expect(screen.getByText("reports_copy")).toBeInTheDocument();
    expect(screen.queryByText(/A database cannot replace itself/)).not.toBeInTheDocument();
    await selectPolicy("Skip duplicates");
    expect(sync).toBeDisabled();
    expect(screen.queryByText(/A database cannot replace itself/)).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();
  });

  it("blocks writes to a read-only Sync or Restore target until a writable target is selected", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { ipc, mount, reserve, run, source, target } = await setupExecution(false);
    const readOnlyTarget = {
      ...target,
      id: "read-only-sync-target",
      name: "Read-only PostgreSQL destination",
      options: { ...target.options, readOnly: true },
    };
    vi.mocked(ipc.profiles.list).mockResolvedValue([source, readOnlyTarget, target]);
    const syncPath = vi.spyOn(ipc.backup, "syncTempPath");
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources");
    vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(["/tmp/reports.sql"]);
    mount(undefined, null);

    expect(await screen.findByText("Create", { exact: true })).toBeVisible();
    expect(screen.getByText("This target connection is read-only.")).toBeVisible();
    expect(screen.getByRole("button", { name: "Save source dump…" })).toBeEnabled();
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Schedule…" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Restore dumps…" }));
    expect(
      await screen.findByRole("textbox", { name: "Target database for reports.sql" }),
    ).toHaveValue("reports");
    const restore = screen.getByRole("button", { name: "Restore files" });
    expect(restore).toBeDisabled();

    const targetPicker = within(screen.getByText("Target connection").parentElement!).getByRole(
      "combobox",
    );
    fireEvent.keyDown(targetPicker, { key: "ArrowDown" });
    fireEvent.keyDown(
      await screen.findByRole("option", { name: (name) => name.startsWith(target.name) }),
      { key: "Enter" },
    );
    await waitFor(() => expect(restore).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: "Back to Sync" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Sync" })).toBeEnabled());
    expect(screen.getByRole("button", { name: "Schedule…" })).toBeEnabled();
    expect(syncPath).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("pauses a scheduled Sync whose target is now read-only before preparing any dump", async () => {
    const { ipc, mount, onScheduledComplete, request, reserve, run, source, target } =
      await setupExecution();
    vi.mocked(ipc.profiles.list).mockResolvedValue([
      source,
      { ...target, options: { ...target.options, readOnly: true } },
    ]);
    const syncPath = vi.spyOn(ipc.backup, "syncTempPath");
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          details: expect.stringContaining("The scheduled target connection is read-only."),
        }),
      ),
    );
    expect(syncPath).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("opens one Sync recovery picker and returns focus for an Enter retry after Cancel", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const user = userEvent.setup();
    const { mount, run } = await setupExecution();
    const pending = deferredFolder();
    const folder = "/tmp/chosen-sync-recovery";
    const pick = vi
      .spyOn(pickers, "pickBackupFolder")
      .mockImplementationOnce(() => {
        if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
        return pending.promise;
      })
      .mockResolvedValue(folder);
    mount(undefined, null);
    fireEvent.keyDown(await screen.findByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    const choose = await screen.findByRole("button", { name: "Choose recovery folder…" });

    try {
      await user.click(choose);
      fireEvent.click(choose);
      expect(pick).toHaveBeenCalledOnce();
      expect(choose).toHaveAttribute("aria-disabled", "true");
      expect(document.body).toHaveFocus();

      await act(async () => pending.resolve(null));
      expect(choose).toHaveFocus();
      expect(choose).toBeEnabled();
      expect(choose).not.toHaveAttribute("aria-disabled");
      expect(screen.queryByText(folder)).toBeNull();

      await user.keyboard("{Enter}");
      expect(await screen.findByText(folder)).toBeInTheDocument();
      expect(pick).toHaveBeenCalledTimes(2);
      expect(run).not.toHaveBeenCalled();
    } finally {
      await act(async () => pending.resolve(null));
    }
  });

  it.each(["selection", "error"] as const)(
    "discards a stale recovery picker %s while a reopened Sync is choosing its folder",
    async (result) => {
      Element.prototype.scrollIntoView ??= () => {};
      const { source, run } = await setupExecution();
      const previousStorage = localStorage.getItem(BACKUP_OPTIONS_KEY);
      const remembered = "/tmp/original-recovery-folder";
      const oldChoice = "/tmp/closed-sync-folder";
      const newChoice = "/tmp/current-sync-folder";
      const old = deferredFolder();
      const active = deferredFolder();
      const pick = vi
        .spyOn(pickers, "pickBackupFolder")
        .mockReturnValueOnce(old.promise)
        .mockReturnValueOnce(active.promise);
      const error = vi.spyOn(toast, "error").mockImplementation(() => "toast");
      const close = vi.fn();
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const dialog = (key: number) => (
        <QueryClientProvider client={client}>
          <SyncDialog key={key} open onOpenChange={close} initialProfileId={source.id} />
        </QueryClientProvider>
      );
      const chooseRecovery = async () => {
        fireEvent.keyDown(
          await screen.findByRole("combobox", { name: "Database conflict policy" }),
          {
            key: "ArrowDown",
          },
        );
        fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
          key: "Enter",
        });
        fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
      };

      saveLastDir(remembered);
      const view = render(dialog(1));
      try {
        await chooseRecovery();
        expect(pick).toHaveBeenCalledOnce();
        const footer = screen
          .getByRole("dialog")
          .querySelector<HTMLElement>('[data-slot="dialog-footer"]')!;
        fireEvent.click(within(footer).getByRole("button", { name: "Close" }));
        expect(close).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledWith(false);

        view.rerender(dialog(2));
        await chooseRecovery();
        expect(pick.mock.calls).toEqual([[remembered], [remembered]]);
        await act(async () => {
          if (result === "selection") old.resolve(oldChoice);
          else old.reject(new Error("Old native picker failed"));
        });

        expect(loadLastDir()).toBe(remembered);
        expect(screen.queryByText(oldChoice)).toBeNull();
        expect(error).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();

        await act(async () => active.resolve(newChoice));
        expect(screen.getByText(newChoice)).toBeVisible();
        expect(loadLastDir()).toBe(newChoice);
        expect(run).not.toHaveBeenCalled();
      } finally {
        await act(async () => {
          old.resolve(null);
          active.resolve(null);
        });
        if (previousStorage === null) localStorage.removeItem(BACKUP_OPTIONS_KEY);
        else localStorage.setItem(BACKUP_OPTIONS_KEY, previousStorage);
      }
    },
  );

  it("reserves original database names before assigning Keep both names", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { mount, source, targetInventory } = await setupExecution();
    const inspect = targetInventory.getMockImplementation()!;
    targetInventory.mockImplementation(async (profileId, ...args) => ({
      ...(await inspect(profileId, ...args)),
      currentDatabase: "alpha",
      databases: profileId === source.id ? ["alpha", "alpha_copy"] : ["alpha"],
    }));
    mount(undefined, null);
    fireEvent.click(await screen.findByRole("checkbox", { name: "alpha_copy" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Keep both" }), { key: "Enter" });

    const mappings = screen.getAllByText("Create").map((action) => {
      const fields = action.parentElement!.querySelectorAll("span");
      return [fields[0]?.textContent, fields[1]?.textContent];
    });
    expect(mappings).toEqual([
      ["alpha", "alpha_copy2"],
      ["alpha_copy", "alpha_copy"],
    ]);
  });

  it("does not save a reviewed schedule if its endpoint pair is a self-Sync on recheck", async () => {
    const { connections, mount, request, run } = await setupExecution(true, { date: "2099-06-01" });
    mount(undefined, request.schedule);
    fireEvent.click(await screen.findByRole("checkbox", { name: /Replace the selected target/ }));
    const review = screen.getByRole("button", { name: "Review Schedule…" });
    await waitFor(() => expect(review).toBeEnabled());
    fireEvent.click(review);
    connections.mockResolvedValue([true, approvedStamps.source, approvedStamps.target]);

    fireEvent.click(await screen.findByRole("button", { name: "Save reviewed plan" }));
    expect(
      await screen.findByText(/A database cannot replace itself on the same server/),
    ).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save reviewed plan" })).toBeEnabled();
    expect(connections).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
  });

  function mockWorkspace() {
    return {
      checkPendingEdits: vi.fn<RestoreWorkspace["checkPendingEdits"]>().mockResolvedValue([]),
      refreshRestoredDatabase: vi
        .fn<RestoreWorkspace["refreshRestoredDatabase"]>()
        .mockResolvedValue(undefined),
    };
  }

  it.each(["Sync", "Restore", "Restore with another dump"] as const)(
    "offers Cancel during the target refresh only if %s has more writes",
    async (mode) => {
      Element.prototype.scrollIntoView ??= () => {};
      const { ipc, mount, result, run } = await setupExecution();
      const workspace = mockWorkspace();
      const sync = mode === "Sync";
      const moreDumps = mode === "Restore with another dump";
      let finishRefresh!: () => void;
      const pendingRefresh = new Promise<void>((resolve) => (finishRefresh = resolve));
      workspace.refreshRestoredDatabase.mockReturnValueOnce(pendingRefresh);
      const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
      const restoreDump = vi
        .spyOn(ipc.backup, "runPreparedRestore")
        .mockImplementation(async ({ path }) => result(path));
      vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/sync-recovery");
      vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(
        moreDumps ? ["/tmp/reports.sql", "/tmp/metrics.sql"] : ["/tmp/reports.sql"],
      );
      mount(workspace, null);

      try {
        if (sync) {
          await startManualMysqlReplacement();
        } else {
          fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
          fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
          await screen.findByText("/tmp/sync-recovery");
          fireEvent.click(
            screen.getByRole("checkbox", { name: /Replace existing target databases/ }),
          );
          const restore = screen.getByRole("button", { name: "Restore files" });
          await waitFor(() => expect(restore).toBeEnabled());
          fireEvent.click(restore);
        }

        await waitFor(() => expect(workspace.refreshRestoredDatabase).toHaveBeenCalledOnce());
        if (sync) expect(run.mock.calls.at(-1)?.[0].kind).toBe("restore");
        else expect(restoreDump).toHaveBeenCalledOnce();
        if (moreDumps) {
          const stop = screen.getByRole("button", { name: "Cancel job" });
          expect(stop).toBeEnabled();
          fireEvent.click(stop);
        } else {
          expect(screen.queryByRole("button", { name: "Cancel job" })).not.toBeInTheDocument();
          expect(screen.getByRole("button", { name: "Finishing…" })).toBeDisabled();
          expect(screen.getByText("Refreshing target workspaces…")).toBeVisible();
        }

        await act(async () => finishRefresh());
        const outcome = await screen.findByRole("status", {
          name: sync ? "Sync result" : "Restore result",
        });
        expect(outcome).toHaveTextContent(
          sync
            ? "Database sync completed"
            : moreDumps
              ? "Dump restore canceled"
              : "Dump restore completed",
        );
        if (!sync) expect(restoreDump).toHaveBeenCalledOnce();
        expect(cancel).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishRefresh());
      }
    },
  );

  it.each([false, true])(
    "uses the native Sync window's reservation for the final check with pending edits %s",
    async (pendingEdits) => {
      const { ipc, mount, run, target, request, reservationId, onScheduledComplete } =
        await setupExecution();
      const workspace = mockWorkspace();
      vi.spyOn(tauriWindow, "getCurrentWindow").mockReturnValue({
        onCloseRequested: async () => () => undefined,
      } as unknown as ReturnType<typeof tauriWindow.getCurrentWindow>);
      const peers = vi
        .spyOn(ipc.windows, "requestRestoreWorkspacePeers")
        .mockResolvedValue([{ ok: true, value: pendingEdits ? ["orders"] : [] }]);
      mount(workspace, undefined, true);

      await waitFor(() => expect(onScheduledComplete).toHaveBeenCalledOnce());
      expect(workspace.checkPendingEdits).toHaveBeenCalledExactlyOnceWith(
        { id: target.id, driver: target.driver, connectionIds: targetConnections },
        "reports",
        expect.any(AbortSignal),
      );
      expect(peers).toHaveBeenCalledExactlyOnceWith({
        op: "pending-edits",
        profileId: target.id,
        database: "reports",
        connectionIds: targetConnections,
        reservationId,
      });
      expect(run.mock.calls.filter(([job]) => job.kind === "restore")).toHaveLength(
        pendingEdits ? 0 : 1,
      );
      expect(onScheduledComplete).toHaveBeenCalledWith(
        request,
        expect.objectContaining(
          pendingEdits
            ? {
                status: "failed",
                details: expect.stringContaining("Commit or discard pending edits in orders"),
              }
            : { status: "success" },
        ),
      );
    },
  );

  function addLiveTarget(target: ipcApi.ConnectionProfile): string {
    const connectionId = "scheduled-sync-target";
    useConnectionsStore.getState().add({
      connectionId,
      profileId: target.id,
      name: target.name,
      color: null,
      driver: target.driver,
      serverVersion: "17.6",
      currentDatabase: target.database,
      currentUser: null,
      tunnel: null,
      readOnly: false,
    });
    return connectionId;
  }

  function table(name: string): ipcApi.TableSummary {
    return { name, schema: null, kind: "table", rowEstimate: null, sizeBytes: null, comment: null };
  }

  async function tableCheckbox(name: string) {
    const label = (await screen.findByText(name)).closest("label")!;
    return within(label).getByRole("checkbox");
  }

  async function setupMysqlReplacement(sourceNames = ["qa_rows"], databases = ["reports"]) {
    const targetNames = ["qa_rows", "qa_retained_child"];
    const fixture = await setupExecution(true, {
      sourceProfileId: "p-shop-mysql",
      sourceDatabases: databases,
      approvedPlan: databases.map((database) => ({
        source: database,
        target: database,
        action: "Replace",
      })),
      approvedTargetTables: databases.map((database) => ({
        database,
        tables: targetNames.map((name) => JSON.stringify([database, name, "table"])),
      })),
    });
    const { ipc, source, targetInventory } = fixture;
    const inspectTarget = targetInventory.getMockImplementation()!;
    targetInventory.mockImplementation(async (profileId, ...args) => ({
      ...(await inspectTarget(profileId, ...args)),
      databases,
    }));
    const tables = vi
      .mocked(ipc.backup.inspectDatabaseTables)
      .mockImplementation(async (profileId, database) =>
        (profileId === source.id ? sourceNames : targetNames).map((name) => ({
          ...table(name),
          schema: database,
        })),
      );
    vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
    const check = vi.spyOn(ipc.backup, "checkMysqlReplaceForeignKeys").mockResolvedValue([]);
    const sourceDump = "/tmp/mysql-replacement-source.sql";
    const temp = vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const create = vi.spyOn(ipc.admin, "applyDdl");
    vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/sync-recovery");
    return { ...fixture, check, cleanup, create, sourceDump, tables, temp };
  }

  async function startManualMysqlReplacement(deselectTable?: string) {
    Element.prototype.scrollIntoView ??= () => {};
    fireEvent.keyDown(await screen.findByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    if (deselectTable) {
      fireEvent.click(await screen.findByRole("button", { name: "Selected tables" }));
      fireEvent.click(await tableCheckbox(deselectTable));
    }
    fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
    await screen.findByText("/tmp/sync-recovery");
    fireEvent.click(screen.getByRole("checkbox", { name: /recovery backup/i }));
    const sync = screen.getByRole("button", { name: "Sync" });
    await waitFor(() => expect(sync).toBeEnabled());
    fireEvent.click(sync);
  }

  it("checks and refreshes the whole target profile for a generated MySQL SQL dump", async () => {
    const { mount, onScheduledComplete, request, reservationId, reserve, run, target } =
      await setupMysqlReplacement();
    const workspace = mockWorkspace();
    const endpoint = {
      id: target.id,
      driver: target.driver,
      connectionIds: targetConnections,
      wholeProfile: true,
    };
    mount(workspace);

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({ status: "success" }),
      ),
    );
    expect(reserve).toHaveBeenCalledWith(
      target.id,
      "reports",
      true,
      undefined,
      approvedStamps.target,
      expect.anything(),
    );
    expect(workspace.checkPendingEdits.mock.calls).toEqual([
      [endpoint, "reports", expect.any(AbortSignal)],
      [endpoint, "reports", expect.any(AbortSignal), reservationId],
    ]);
    expect(workspace.refreshRestoredDatabase).toHaveBeenCalledExactlyOnceWith(endpoint, "reports");
    expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup", "restore"]);
    expect(run.mock.invocationCallOrder[1]).toBeLessThan(
      workspace.checkPendingEdits.mock.invocationCallOrder[1]!,
    );
  });

  it("blocks manual MySQL Replace before recovery when a retained child refers to an incoming table", async () => {
    const { check, cleanup, create, mount, reserve, run, source, sourceDump, tables, target } =
      await setupMysqlReplacement();
    check.mockResolvedValue([["ledger", "qa_retained_child", "reports", "qa_rows", "requires"]]);
    const error = vi.spyOn(toast, "error");
    mount(undefined, null);

    await startManualMysqlReplacement();

    const summary = await screen.findByRole("status", { name: "Sync result" });
    expect(summary).toHaveTextContent("Database sync did not complete");
    expect(summary).toHaveTextContent(/ledger.*qa_retained_child.*reports.*qa_rows/s);
    expect(error.mock.calls.map(([message]) => message)).not.toContain(
      "Database sync did not complete",
    );
    expect(check).toHaveBeenCalledExactlyOnceWith(
      target.id,
      "reports",
      ["qa_rows"],
      approvedStamps.target,
    );
    const sourceRead = tables.mock.calls.findIndex(
      ([profileId, database, stamp]) =>
        profileId === source.id && database === "reports" && stamp === approvedStamps.source,
    );
    expect(sourceRead).toBeGreaterThanOrEqual(0);
    expect(tables.mock.invocationCallOrder[sourceRead]!).toBeLessThan(
      run.mock.invocationCallOrder[0]!,
    );
    expect(reserve.mock.invocationCallOrder[0]!).toBeLessThan(check.mock.invocationCallOrder[0]!);
    expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
      ["backup", source.id],
    ]);
    expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
    expect(create).not.toHaveBeenCalled();
  });

  it("checks the exact selected MySQL tables before recovery and before allowing Replace", async () => {
    const { check, cleanup, create, mount, run, source, sourceDump, target } =
      await setupMysqlReplacement(["qa_rows", "other_source_table"]);
    const success = vi.spyOn(toast, "success");
    mount(undefined, null);

    await startManualMysqlReplacement("reports.other_source_table");

    expect(await screen.findByRole("status", { name: "Sync result" })).toHaveTextContent(
      "Database sync completed",
    );
    expect(success.mock.calls.map(([message]) => message)).not.toContain("Database sync completed");
    const checkArgs = [target.id, "reports", ["qa_rows"], approvedStamps.target];
    expect(check.mock.calls).toEqual([checkArgs, checkArgs]);
    const [beforeRecovery, beforeRestore] = check.mock.invocationCallOrder;
    const [dumping, recovery, restoring] = run.mock.invocationCallOrder;
    expect(dumping!).toBeLessThan(beforeRecovery!);
    expect(beforeRecovery!).toBeLessThan(recovery!);
    expect(recovery!).toBeLessThan(beforeRestore!);
    expect(beforeRestore!).toBeLessThan(restoring!);
    expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
      ["backup", source.id],
      ["backup", target.id],
      ["restore", target.id],
    ]);
    expect(run.mock.calls[1]?.[0].flags).toContain("--set-gtid-purged=OFF");
    expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
    expect(create).not.toHaveBeenCalled();
  });

  it.each(["before recovery", "after recovery"] as const)(
    "skips and pauses scheduled MySQL Replace when a retained foreign key appears %s",
    async (phase) => {
      const {
        check,
        cleanup,
        create,
        mount,
        onScheduledComplete,
        request,
        result,
        run,
        source,
        sourceDump,
        target,
      } = await setupMysqlReplacement();
      const afterRecovery = phase === "after recovery";
      const recoveryPath = "/tmp/sync-recovery/actual-mysql-recovery.sql";
      let recovered = false;
      check.mockImplementation(async () =>
        !afterRecovery || recovered
          ? [["reports", "qa_retained_child", "reports", "qa_rows", "requires"]]
          : [],
      );
      run.mockImplementation(async (job) => {
        if (job.kind === "backup" && job.profileId === target.id) {
          recovered = true;
          return result(recoveryPath);
        }
        return result(job.path);
      });
      mount();

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "skipped",
            pauseSchedule: true,
            details: expect.stringMatching(/reports.*qa_retained_child.*reports.*qa_rows/s),
          }),
        ),
      );
      const details = onScheduledComplete.mock.calls[0]?.[1].details;
      if (afterRecovery) expect(details).toContain(`Recovery backups: ${recoveryPath}`);
      else expect(details).not.toContain("Recovery backups:");
      expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
        ["backup", source.id],
        ...(afterRecovery ? [["backup", target.id]] : []),
      ]);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
      expect(create).not.toHaveBeenCalled();
    },
  );

  it("reports prior MySQL progress when a retained foreign key blocks the next scheduled target", async () => {
    const { check, cleanup, mount, onScheduledComplete, request, run, source, target, temp } =
      await setupMysqlReplacement(["qa_rows"], ["reports", "ledger"]);
    temp.mockResolvedValueOnce("/tmp/my-reports.sql").mockResolvedValueOnce("/tmp/my-ledger.sql");
    check.mockImplementation(async (_profileId, database) =>
      database === "ledger"
        ? [["ledger", "qa_retained_child", "ledger", "qa_rows", "requires"]]
        : [],
    );
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "failed",
          pauseSchedule: true,
          details: expect.stringMatching(/ledger.*qa_retained_child.*ledger.*qa_rows/s),
        }),
      ),
    );
    expect(onScheduledComplete.mock.calls[0]?.[1].details).toContain("Restored: reports → reports");
    expect(run.mock.calls.map(([job]) => [job.kind, job.profileId, job.database])).toEqual([
      ["backup", source.id, "reports"],
      ["backup", target.id, "reports"],
      ["restore", target.id, "reports"],
      ["backup", source.id, "ledger"],
    ]);
    expect(cleanup.mock.calls).toEqual([["/tmp/my-reports.sql"], ["/tmp/my-ledger.sql"]]);
  });

  it("pauses a MySQL schedule before reserving its target when source tables change during export", async () => {
    const {
      check,
      cleanup,
      mount,
      onScheduledComplete,
      request,
      reserve,
      result,
      run,
      source,
      sourceDump,
      tables,
    } = await setupMysqlReplacement();
    const inspectTables = tables.getMockImplementation()!;
    let sourceDumped = false;
    tables.mockImplementation(async (profileId, database, stamp) => {
      const inventory = await inspectTables(profileId, database, stamp);
      return profileId === source.id && sourceDumped
        ? [...inventory, { ...table("qa_added_during_export"), schema: database }]
        : inventory;
    });
    run.mockImplementation(async (job) => {
      if (job.kind === "backup" && job.profileId === source.id) sourceDumped = true;
      return result(job.path);
    });
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          details: expect.stringContaining(
            "The MySQL table list in reports changed during export.",
          ),
        }),
      ),
    );
    expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
      ["backup", source.id],
    ]);
    expect(reserve).not.toHaveBeenCalled();
    expect(check).not.toHaveBeenCalled();
    expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
  });

  it.each([
    {
      engine: "MySQL",
      sourceProfileId: "p-shop-mysql",
      tables: [table("selected table"), table("--dash's rows"), table("excluded")],
      excluded: ["excluded"],
      mysqlTableNames: ["selected table", "--dash's rows"],
      path: "/tmp/sync-mysql.sql",
      flags: ["--single-transaction", "--add-drop-table", "--set-gtid-purged=OFF"],
    },
    {
      engine: "PostgreSQL",
      sourceProfileId: "p-local-pg",
      tables: [{ ...table("Mixed Table"), schema: "Case Schema" }, table("excluded")],
      excluded: ["excluded"],
      mysqlTableNames: undefined,
      path: "/tmp/sync-postgres.sql",
      flags: [
        "--format=plain",
        "--no-owner",
        "--no-privileges",
        "--clean",
        "--if-exists",
        String.raw`"--table=\"Case Schema\".\"Mixed Table\""`,
      ],
    },
  ])(
    "passes selected $engine table names without splitting identifiers",
    async ({ sourceProfileId, tables, excluded, path, flags, mysqlTableNames }) => {
      const { ipc, mount, run, target } = await setupExecution(false, { sourceProfileId });
      const connectionId = addLiveTarget(target);
      vi.mocked(ipc.backup.inspectDatabaseTables).mockResolvedValue(tables);
      vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
      vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(path);
      vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
      vi.spyOn(ipc.profiles, "get").mockResolvedValue(target);
      vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue({
        executed: ["CREATE DATABASE reports"],
        failedIndex: null,
        error: null,
        durationMs: 1,
      });
      const success = vi.spyOn(toast, "success");
      mount(undefined, null);

      try {
        fireEvent.click(await screen.findByRole("button", { name: "Selected tables" }));
        for (const name of excluded) fireEvent.click(await tableCheckbox(name));
        const sync = screen.getByRole("button", { name: "Sync" });
        await waitFor(() => expect(sync).toBeEnabled());
        fireEvent.click(sync);

        expect(await screen.findByRole("status", { name: "Sync result" })).toHaveTextContent(
          "Database sync completed",
        );
        expect(success.mock.calls.map(([message]) => message)).not.toContain(
          "Database sync completed",
        );
        expect(run.mock.calls[0]?.[0]).toMatchObject({ kind: "backup", flags });
        expect(run.mock.calls[0]?.[4]).toEqual(mysqlTableNames);
      } finally {
        useConnectionsStore.getState().remove(connectionId);
      }
    },
  );

  it("saves only the selected MySQL tables when another table appears during folder selection", async () => {
    const { ipc, mount, run, source } = await setupExecution(false, {
      sourceProfileId: "p-shop-mysql",
    });
    const selected = "selected table's rows";
    let inventory = [table(selected), table("excluded")];
    vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (profileId) =>
      profileId === source.id ? inventory : [],
    );
    vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
    const folder = deferredFolder();
    const pick = vi.spyOn(pickers, "pickBackupFolder").mockReturnValue(folder.promise);
    const success = vi.spyOn(toast, "success");
    mount(undefined, null);

    fireEvent.click(await screen.findByRole("button", { name: "Selected tables" }));
    fireEvent.click(await tableCheckbox("excluded"));
    const save = screen.getByRole("button", { name: "Save source dump…" });
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(pick).toHaveBeenCalledOnce());
    inventory = [...inventory, table("added while choosing a destination")];
    await act(async () => folder.resolve("/tmp/sync-scoped-export"));

    await waitFor(() => {
      expect(success).toHaveBeenCalledWith("Source dump saved", expect.anything());
    });
    expect(run).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        kind: "backup",
        profileId: source.id,
        database: "reports",
        flags: ["--single-transaction", "--set-gtid-purged=OFF"],
      }),
      expect.any(Function),
      undefined,
      approvedStamps.source,
      [selected],
    );
  });

  it.each([
    { version: "MySQL 9.6.0", path: /\/mysqldump$/, flags: ["--set-gtid-purged=OFF"] },
    { version: "MariaDB 11.8.9", path: /\/mariadb-dump$/, flags: [] },
  ])(
    "applies the portable dump flags for the selected $version client",
    async ({ version, path, flags }) => {
      Element.prototype.scrollIntoView ??= () => {};
      const { mount, run } = await setupExecution(false, { sourceProfileId: "p-shop-mysql" });
      vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/sync-export");
      const success = vi.spyOn(toast, "success");
      mount(undefined, null);

      const [sourceVersion] = await screen.findAllByRole("combobox", { name: "Choose version" });
      fireEvent.keyDown(sourceVersion!, { key: "ArrowDown" });
      fireEvent.keyDown(
        await screen.findByRole("option", { name: (name) => name.includes(version) }),
        {
          key: "Enter",
        },
      );
      fireEvent.click(screen.getByRole("button", { name: "Save source dump…" }));

      await waitFor(() =>
        expect(success).toHaveBeenCalledWith("Source dump saved", expect.anything()),
      );
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]?.[0]).toMatchObject({
        kind: "backup",
        binaryPath: expect.stringMatching(path),
        flags: ["--single-transaction", "--routines", "--events", "--triggers", ...flags],
      });
    },
  );

  it.each([
    { label: "Save source dump…", picker: "pickBackupFolder" },
    { label: "Restore dumps…", picker: "pickRestoreFiles" },
  ] as const)(
    "returns focus to $label for an Enter retry after Cancel",
    async ({ label, picker }) => {
      const user = userEvent.setup();
      const { mount, run } = await setupExecution();
      mount(undefined, null);
      const opener = await screen.findByRole("button", { name: label });
      await waitFor(() => expect(opener).toBeEnabled());
      let cancel!: (value: null) => void;
      const pending = new Promise<null>((resolve) => (cancel = resolve));
      const pick = vi
        .spyOn(pickers, picker)
        .mockImplementationOnce(() => {
          expect(opener).toHaveFocus();
          opener.blur();
          return pending;
        })
        .mockResolvedValue(null);

      try {
        await user.click(opener);
        expect(pick).toHaveBeenCalledOnce();
        expect(document.body).toHaveFocus();

        await act(async () => cancel(null));
        expect(opener).toBeEnabled();
        expect(opener).toHaveFocus();

        await user.keyboard("{Enter}");
        expect(pick).toHaveBeenCalledTimes(2);
        expect(run).not.toHaveBeenCalled();
      } finally {
        await act(async () => cancel(null));
      }
    },
  );

  it("keeps Restore dumps from opening while Save source dump owns the picker", async () => {
    const { mount, run } = await setupExecution();
    mount(undefined, null);
    const save = await screen.findByRole("button", { name: "Save source dump…" });
    const restore = screen.getByRole("button", { name: "Restore dumps…" });
    await waitFor(() => expect(save).toBeEnabled());
    const pending = deferredFolder();
    const pickRestore = vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(null);
    const pickSave = vi.spyOn(pickers, "pickBackupFolder").mockImplementationOnce(() => {
      fireEvent.click(restore);
      return pending.promise;
    });

    try {
      fireEvent.click(save);
      expect(pickSave).toHaveBeenCalledOnce();
      expect(pickRestore).not.toHaveBeenCalled();

      await act(async () => pending.resolve(null));
      fireEvent.click(restore);
      expect(pickRestore).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await act(async () => pending.resolve(null));
    }
  });

  it.each(["folder selection", "dump startup"] as const)(
    "asks to reopen manual Sync when the saved source changes during %s",
    async (stage) => {
      const { mount, profileStamp, result, run, source } = await setupExecution();
      const pending = deferredFolder();
      const pick = vi.spyOn(pickers, "pickBackupFolder").mockReturnValue(pending.promise);
      const error = vi.spyOn(toast, "error");
      const dump = vi.fn(result);
      let savedSourceStamp = approvedStamps.source;
      profileStamp.mockImplementation(async (id, expectedUpdatedAt) => {
        if (id !== source.id) return approvedStamps.target;
        if (expectedUpdatedAt === source.updatedAt && savedSourceStamp !== approvedStamps.source) {
          throw new ipcApi.IpcError({
            code: "INVALID_INPUT",
            message: "The saved connection changed. Reload the Restore or Sync plan and try again.",
          });
        }
        return savedSourceStamp;
      });
      run.mockImplementation(async ({ path }, _onEvent, _reservation, stamp) => {
        if (stage === "dump startup") savedSourceStamp = "changed-source-route";
        if (stamp && stamp !== savedSourceStamp) {
          throw new ipcApi.IpcError({ code: "INVALID_INPUT", message: SYNC_CONNECTION_CHANGED });
        }
        return dump(path);
      });
      const previousStorage = localStorage.getItem(BACKUP_OPTIONS_KEY);
      mount(undefined, null);
      const save = await screen.findByRole("button", { name: "Save source dump…" });
      await waitFor(() => expect(save).toBeEnabled());

      try {
        fireEvent.click(save);
        await waitFor(() => expect(pick).toHaveBeenCalledOnce());
        if (stage === "folder selection") savedSourceStamp = "changed-source-route";
        await act(async () => pending.resolve("/tmp/sync-approved-source-dump"));

        expect(dump).not.toHaveBeenCalled();
        expect(run).toHaveBeenCalledTimes(stage === "folder selection" ? 0 : 1);
        expect(profileStamp).toHaveBeenCalledWith(source.id, source.updatedAt);
        expect(error).toHaveBeenCalledWith("Could not save the source dump", {
          description:
            "The saved source connection changed. Reopen Sync Database and review the source before saving a dump.",
        });
      } finally {
        await act(async () => pending.resolve(null));
        if (previousStorage === null) localStorage.removeItem(BACKUP_OPTIONS_KEY);
        else localStorage.setItem(BACKUP_OPTIONS_KEY, previousStorage);
      }
    },
  );

  it("discards dump inspection finished after closing and reopening Sync", async () => {
    const { ipc, mount, run } = await setupExecution();
    const path = "/tmp/closed-sync-restore/closed.sql";
    const file = await ipc.backup.inspectFile(path);
    let finishInspection!: (entry: typeof file) => void;
    const inspection = new Promise<typeof file>((resolve) => (finishInspection = resolve));
    const inspectFile = vi.spyOn(ipc.backup, "inspectFile").mockReturnValue(inspection);
    vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue([path]);
    const error = vi.spyOn(toast, "error");
    const success = vi.spyOn(toast, "success");
    const previousStorage = localStorage.getItem(BACKUP_OPTIONS_KEY);
    const remembered = "/tmp/last-active-dump";
    saveLastDir(remembered);

    try {
      const old = mount(undefined, null);
      fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
      await waitFor(() =>
        expect(inspectFile).toHaveBeenCalledExactlyOnceWith(path, expect.any(AbortSignal)),
      );
      const [, signal] = inspectFile.mock.calls[0]!;
      old.unmount();
      expect(signal?.aborted).toBe(true);

      mount(undefined, null);
      const restore = await screen.findByRole("button", { name: "Restore dumps…" });
      await act(async () => finishInspection(file));

      expect(restore).toBeVisible();
      expect(restore).toBeEnabled();
      expect(screen.queryByRole("textbox", { name: "Target database for closed.sql" })).toBeNull();
      expect(loadLastDir()).toBe(remembered);
      expect(error).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishInspection(file));
      if (previousStorage === null) localStorage.removeItem(BACKUP_OPTIONS_KEY);
      else localStorage.setItem(BACKUP_OPTIONS_KEY, previousStorage);
    }
  });

  it("moves keyboard focus between Sync and Restore dumps and reopens one picker", async () => {
    const { mount, run } = await setupExecution();
    const user = userEvent.setup();
    const pick = vi
      .spyOn(pickers, "pickRestoreFiles")
      .mockResolvedValueOnce(["/tmp/reports.sql"])
      .mockResolvedValueOnce(null);
    mount(undefined, null);

    const restore = await screen.findByRole("button", { name: "Restore dumps…" });
    restore.focus();
    expect(restore).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenCalledOnce();
    expect(await screen.findByText("Dump files", { exact: true })).toHaveFocus();

    screen.getByRole("button", { name: "Back to Sync" }).focus();
    await user.keyboard("{Enter>2/}");
    const reopen = screen.getByRole("button", { name: "Restore dumps…" });
    expect(reopen).toHaveFocus();
    expect(pick).toHaveBeenCalledOnce();
    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenCalledTimes(2);
    expect(reopen).toHaveFocus();
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the selected-table plan after opening Restore Dumps and returning to Sync", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { ipc, mount, run } = await setupExecution();
    vi.mocked(ipc.backup.inspectDatabaseTables).mockResolvedValue([
      table("selected"),
      table("excluded"),
    ]);
    vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
    vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(["/tmp/reports.sql", "/tmp/b.sql"]);
    mount(undefined, null);

    fireEvent.click(await screen.findByRole("button", { name: "Selected tables" }));
    fireEvent.click(await tableCheckbox("excluded"));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    fireEvent.click(screen.getByRole("button", { name: "Restore dumps…" }));
    expect(
      await screen.findByRole("textbox", { name: "Target database for reports.sql" }),
    ).toHaveValue("reports");
    expect(screen.getByRole("textbox", { name: "Target database for b.sql" })).toHaveValue("b");
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Replace existing target databases/ }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Back to Sync" }));

    expect(await tableCheckbox("selected")).toBeChecked();
    expect(await tableCheckbox("excluded")).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: /Replace the selected target/ })).not.toBeChecked();
    expect(run).not.toHaveBeenCalled();
  });

  it("requires another manual Sync approval when inventory adds a database to replace", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { ipc, mount, reserve, run, source, target, targetInventory } = await setupExecution();
    const inventory = await ipc.backup.inspectTarget(target.id);
    targetInventory.mockImplementation(async (id) => ({
      ...inventory,
      profileId: id,
      databases: id === source.id ? ["reports", "metrics"] : ["reports"],
    }));
    vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/sync-review-recovery");
    const { client } = mount(undefined, null);

    fireEvent.click(await screen.findByRole("checkbox", { name: "metrics" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    expect(screen.getAllByText("Replace", { exact: true })).toHaveLength(1);
    expect(screen.getAllByText("Create", { exact: true })).toHaveLength(1);
    fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
    const acknowledgement = await screen.findByRole("checkbox", {
      name: /Replace the selected target/,
    });
    const start = screen.getByRole("button", { name: "Sync" });
    fireEvent.click(acknowledgement);
    await waitFor(() => expect(start).toBeEnabled());

    const targetKey = backupKeys.target(target.id, target.updatedAt);
    await act(() => {
      client.setQueryData(targetKey, { ...inventory, databases: ["reports", "metrics"] });
    });
    await waitFor(() => expect(screen.getAllByText("Replace", { exact: true })).toHaveLength(2));
    expect(acknowledgement).not.toBeChecked();
    expect(start).toBeDisabled();
    fireEvent.click(start);
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    await act(() => client.setQueryData(targetKey, inventory));
    await waitFor(() => expect(screen.getAllByText("Create", { exact: true })).toHaveLength(1));
    expect(acknowledgement).not.toBeChecked();
    expect(start).toBeDisabled();
    fireEvent.click(acknowledgement);
    expect(start).toBeEnabled();
  });

  it("requires another Selected tables approval when a selected table starts to overlap", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { ipc, mount, reserve, run, source, target } = await setupExecution();
    const alreadyPresent = table("existing_table");
    const newlyPresent = table("incoming_table");
    vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (id) =>
      id === source.id ? [alreadyPresent, newlyPresent] : [alreadyPresent],
    );
    vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
    vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/sync-table-review-recovery");
    const { client } = mount(undefined, null);
    fireEvent.click(await screen.findByRole("button", { name: "Selected tables" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    expect(await tableCheckbox("incoming_table")).toBeChecked();
    fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
    const acknowledgement = await screen.findByRole("checkbox", {
      name: /Replace the selected target/,
    });
    const start = screen.getByRole("button", { name: "Sync" });
    fireEvent.click(acknowledgement);
    await waitFor(() => expect(start).toBeEnabled());

    const targetKey = backupKeys.tables(target.id, "reports", target.updatedAt);
    await act(() => client.setQueryData(targetKey, [alreadyPresent, newlyPresent]));
    await waitFor(() => expect(acknowledgement).not.toBeChecked());
    expect(start).toBeDisabled();
    expect(await tableCheckbox("incoming_table")).toBeChecked();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  async function setupExplicitDestination(
    targetHasIntake = false,
    driver: "postgres" | "mysql" = "postgres",
  ) {
    Element.prototype.scrollIntoView ??= () => {};
    const fixture = await setupExecution(
      false,
      driver === "mysql" ? { sourceProfileId: "p-shop-mysql" } : {},
      true,
    );
    const { connections, ipc, mount, source, targetInventory } = fixture;
    const profile = { ...source, database: "reports" };
    const database = "archive";
    let databases = ["reports", database];
    const inventory = await targetInventory(profile.id);
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    connections.mockResolvedValue([true, approvedStamps.source, approvedStamps.source]);
    targetInventory.mockImplementation(async () => ({ ...inventory, databases }));
    vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (_id, name) => {
      const names =
        name === "reports"
          ? ["intake", "excluded"]
          : targetHasIntake
            ? [driver === "mysql" ? "INTAKE" : "intake", "target_only"]
            : ["target_only"];
      return names.map((tableName) => ({
        ...table(tableName),
        schema: driver === "mysql" ? name : null,
      }));
    });
    vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
    const syncPath = vi
      .spyOn(ipc.backup, "syncTempPath")
      .mockResolvedValue("/tmp/explicit-sync.sql");
    vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const ddl = vi.spyOn(ipc.admin, "applyDdl");
    const { client } = mount(undefined, null);

    const destination = await screen.findByRole("combobox", { name: "Destination database" });
    expect(destination).toHaveTextContent("Automatic");
    fireEvent.click(await screen.findByRole("button", { name: "Selected tables" }));
    fireEvent.click(await tableCheckbox(driver === "mysql" ? "reports.excluded" : "excluded"));
    fireEvent.keyDown(destination, { key: "ArrowDown" });
    expect(await screen.findByRole("option", { name: "reports" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
    fireEvent.keyDown(await screen.findByRole("option", { name: database }), {
      key: "Enter",
    });

    return {
      ...fixture,
      client,
      database,
      ddl,
      profile,
      syncPath,
      dropDestination: () => {
        databases = ["reports"];
      },
    };
  }

  it.each(["Copy", "Replace"] as const)(
    "%s sends only selected tables to the chosen existing database on the same profile",
    async (action) => {
      const replaces = action === "Replace";
      const { database, ddl, profile, reserve, run } = await setupExplicitDestination(replaces);
      const sync = screen.getByRole("button", { name: "Sync" });
      if (replaces) {
        vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/explicit-sync-recovery");
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
          key: "ArrowDown",
        });
        fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
          key: "Enter",
        });
        const approval = await screen.findByRole("checkbox", {
          name: /Replace the selected target/,
        });
        expect(approval).not.toBeChecked();
        expect(sync).toBeDisabled();
        fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
        expect(sync).toBeDisabled();
        fireEvent.click(approval);
      } else {
        expect(
          screen.getByRole("combobox", { name: "Database conflict policy" }),
        ).toHaveTextContent("Skip duplicates");
        expect(screen.queryByRole("button", { name: "Choose recovery folder…" })).toBeNull();
      }

      const mapping = (await screen.findByText("Database mapping")).parentElement!;
      const row = (await within(mapping).findByText(action, { exact: true })).parentElement!;
      expect(row).toHaveTextContent("reports");
      expect(row).toHaveTextContent(database);
      expect(await tableCheckbox("intake")).toBeChecked();
      expect(await tableCheckbox("excluded")).not.toBeChecked();
      await waitFor(() => expect(screen.getByRole("button", { name: "Schedule…" })).toBeEnabled());
      await waitFor(() => expect(sync).toBeEnabled());
      fireEvent.click(sync);

      const result = await screen.findByRole("status", { name: "Sync result" });
      expect(result).toHaveTextContent("Database sync completed");
      expect(result).toHaveTextContent(`Restored: reports → ${database}`);
      expect(reserve).toHaveBeenCalledExactlyOnceWith(
        profile.id,
        database,
        true,
        undefined,
        approvedStamps.source,
        {
          profileId: profile.id,
          database: "reports",
          approvedConnectionStamp: approvedStamps.source,
        },
      );
      expect(run.mock.calls.map(([job]) => [job.kind, job.profileId, job.database])).toEqual([
        ["backup", profile.id, "reports"],
        ...(replaces ? [["backup", profile.id, database]] : []),
        ["restore", profile.id, database],
      ]);
      const sourceFlags = run.mock.calls[0]![0].flags;
      expect(sourceFlags.filter((flag) => flag.includes("--table="))).toEqual([
        String.raw`"--table=\"intake\""`,
      ]);
      expect(sourceFlags.includes("--clean")).toBe(replaces);
      expect(sourceFlags.includes("--if-exists")).toBe(replaces);
      expect(ddl).not.toHaveBeenCalled();
    },
  );

  it("saves the named destination and checked table as a paused manual schedule", async () => {
    try {
      const { profile, run } = await setupExplicitDestination();
      const schedule = screen.getByRole("button", { name: "Schedule…" });
      await waitFor(() => expect(schedule).toBeEnabled());
      fireEvent.click(schedule);

      const form = await screen.findByRole("dialog", { name: "Schedule Sync Database" });
      fireEvent.keyDown(within(form).getByRole("combobox", { name: "Repeat" }), {
        key: "ArrowDown",
      });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Manually" }), {
        key: "Enter",
      });
      submit();

      await waitFor(async () => {
        expect(await loadSyncSchedules()).toEqual([
          expect.objectContaining({
            sourceProfileId: profile.id,
            targetProfileId: profile.id,
            sourceDatabases: ["reports"],
            mappedScope: { destination: "archive", tables: ['["","intake","table"]'] },
            approvedPlan: [{ source: "reports", target: "archive", action: "Copy" }],
            approvedTargetTables: [{ database: "archive", tables: ['["","target_only","table"]'] }],
            frequency: "manual",
            enabled: false,
            nextRunAt: null,
          }),
        ]);
      });
      expect(run).not.toHaveBeenCalled();
    } finally {
      useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: false });
      resetMockSettings();
    }
  });

  it.each(["unchanged", "missing before run", "changed during backup"] as const)(
    "keeps the approved mapped Copy scope when the source is %s",
    async (sourceState) => {
      const {
        connections,
        ipc,
        mount,
        onScheduledComplete,
        request,
        reserve,
        result,
        run,
        source,
        targetInventory,
      } = await setupExecution(
        false,
        {
          targetProfileId: "p-local-pg",
          frequency: "manual",
          approvedConnections: { source: approvedStamps.source, target: approvedStamps.source },
          approvedPlan: [{ source: "reports", target: "archive", action: "Copy" }],
          approvedTargetTables: [{ database: "archive", tables: ['["","target_only","table"]'] }],
          mappedScope: { destination: "archive", tables: ['["","intake","table"]'] },
        },
        true,
      );
      request.manual = true;
      const profile = { ...source, database: "reports" };
      vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
      connections.mockResolvedValue([true, approvedStamps.source, approvedStamps.source]);
      const catalog = await targetInventory(profile.id);
      targetInventory.mockResolvedValue({ ...catalog, databases: ["reports", "archive", "other"] });
      let sourceTables =
        sourceState === "missing before run" ? ["excluded"] : ["intake", "excluded"];
      let targetTables = ["target_only"];
      vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (_id, database) =>
        (database === "reports" ? sourceTables : targetTables).map(table),
      );
      vi.spyOn(ipc.backup, "inspectDatabaseDependencies").mockResolvedValue([]);
      vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue("/tmp/scheduled-explicit.sql");
      vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
      run.mockImplementation(async ({ kind, path }) => {
        if (kind === "backup" && sourceState === "changed during backup")
          sourceTables = ["excluded"];
        if (kind === "restore") targetTables = ["intake", "target_only"];
        return result(path);
      });

      mount();

      await waitFor(() => expect(onScheduledComplete).toHaveBeenCalledTimes(1));
      const jobs = run.mock.calls.map(([job]) => [job.kind, job.database]);
      if (sourceState === "unchanged") {
        expect(jobs).toEqual([
          ["backup", "reports"],
          ["restore", "archive"],
        ]);
        expect(run.mock.calls[0]![0].flags.filter((flag) => flag.includes("--table="))).toEqual([
          String.raw`"--table=\"intake\""`,
        ]);
        expect(onScheduledComplete).toHaveBeenCalledWith(
          request,
          expect.objectContaining({
            status: "success",
            pauseSchedule: true,
            mappedReviewRequired: true,
            approvedTargetTables: [
              {
                database: "archive",
                tables: ['["","intake","table"]', '["","target_only","table"]'],
              },
            ],
          }),
        );
      } else {
        expect(jobs).toEqual(sourceState === "missing before run" ? [] : [["backup", "reports"]]);
        if (sourceState === "missing before run") expect(reserve).not.toHaveBeenCalled();
        expect(onScheduledComplete).toHaveBeenCalledWith(
          request,
          expect.objectContaining({
            status: "skipped",
            details: expect.stringMatching(
              /scheduled source tables(?: or their dependencies)? changed/i,
            ),
            pauseSchedule: true,
            mappedReviewRequired: true,
          }),
        );
      }
    },
  );

  it("copies the selected MySQL table to the chosen database with no table or trigger drops", async () => {
    const { database, ddl, profile, run } = await setupExplicitDestination(false, "mysql");
    const sync = screen.getByRole("button", { name: "Sync" });
    await waitFor(() => expect(sync).toBeEnabled());
    expect(await tableCheckbox("reports.intake")).toBeChecked();
    expect(await tableCheckbox("reports.excluded")).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "Choose recovery folder…" })).toBeNull();

    fireEvent.click(sync);

    const status = await screen.findByRole("status", { name: "Sync result" });
    expect(status).toHaveTextContent("Database sync completed");
    expect(run.mock.calls.map(([job]) => [job.kind, job.profileId, job.database])).toEqual([
      ["backup", profile.id, "reports"],
      ["restore", profile.id, database],
    ]);
    const [source] = run.mock.calls[0]!;
    expect(source.flags).toContain("--skip-add-drop-table");
    expect(source.flags).toContain("--skip-add-drop-trigger");
    expect(source.flags).not.toContain("--add-drop-table");
    expect(source.flags).toContain("--no-defaults");
    expect(run.mock.calls[1]![0].flags).toContain("--no-defaults");
    expect(run.mock.calls[0]![4]).toEqual(["intake"]);
    expect(ddl).not.toHaveBeenCalled();
  });

  it("detects a mapped MySQL table collision across database qualifiers", async () => {
    const { run } = await setupExplicitDestination(true, "mysql");
    expect(await screen.findByText(/Some selected tables already exist/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Sync" })).toBeDisabled();
    expect(run).not.toHaveBeenCalled();
  });

  it("shows a MySQL Sync scope rejection as a preflight failure", async () => {
    const { run } = await setupExplicitDestination(false, "mysql");
    const execute = run.getMockImplementation()!;
    run.mockImplementation((...args) => {
      if (args[0].kind === "restore") {
        return Promise.reject(
          new ipcApi.IpcError({
            code: "SYNC_RESTORE_SCOPE",
            message: "The MySQL Sync dump refers to source database reports.",
          }),
        );
      }
      return execute(...args);
    });
    const sync = screen.getByRole("button", { name: "Sync" });
    await waitFor(() => expect(sync).toBeEnabled());
    fireEvent.click(sync);

    const result = await screen.findByRole("status", { name: "Sync result" });
    expect(result).toHaveTextContent("The MySQL Sync dump refers to source database reports.");
    expect(result).not.toHaveTextContent("Check the target for partial changes");
  });

  it("stops a mapped MySQL Copy before the dump if a selected table became a view", async () => {
    const { ddl, ipc, reserve, run, syncPath } = await setupExplicitDestination(false, "mysql");
    const sync = screen.getByRole("button", { name: "Sync" });
    await waitFor(() => expect(sync).toBeEnabled());
    const inspect = vi.mocked(ipc.backup.inspectDatabaseTables);
    const inspectBeforeReview = inspect.getMockImplementation()!;
    inspect.mockImplementation(async (profileId, database, stamp) => {
      const tables = await inspectBeforeReview(profileId, database, stamp);
      return database === "reports" && stamp === approvedStamps.source
        ? tables.map((table) =>
            table.name === "intake" ? { ...table, kind: "view" as const } : table,
          )
        : tables;
    });

    fireEvent.click(sync);

    expect(await screen.findByRole("status", { name: "Sync result" })).toHaveTextContent(
      "A selected source table in reports changed or is no longer available.",
    );
    expect(syncPath).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(ddl).not.toHaveBeenCalled();
  });

  it.each(["before the dump", "after the source dump"] as const)(
    "does not restore when the chosen existing destination disappears %s",
    async (phase) => {
      const { database, ddl, dropDestination, result, run, syncPath } =
        await setupExplicitDestination();
      const sync = screen.getByRole("button", { name: "Sync" });
      await waitFor(() => expect(sync).toBeEnabled());
      const dumped = phase === "after the source dump";
      if (dumped) {
        run.mockImplementationOnce(async ({ path }) => {
          dropDestination();
          return result(path);
        });
      } else {
        dropDestination();
      }
      fireEvent.click(sync);

      const status = await screen.findByRole("status", { name: "Sync result" });
      expect(status).toHaveTextContent("Database sync did not complete");
      expect(status).toHaveTextContent(
        "Destination database " + database + " is no longer available.",
      );
      expect(syncPath).toHaveBeenCalledTimes(dumped ? 1 : 0);
      expect(run.mock.calls.map(([job]) => [job.kind, job.database])).toEqual(
        dumped ? [["backup", "reports"]] : [],
      );
      expect(ddl).not.toHaveBeenCalled();
    },
  );

  it("does not overwrite a table that appears in the mapped destination during the dump", async () => {
    const { database, ddl, ipc, result, run } = await setupExplicitDestination();
    const inspect = vi.mocked(ipc.backup.inspectDatabaseTables);
    const inspectBeforeDump = inspect.getMockImplementation()!;
    const sync = screen.getByRole("button", { name: "Sync" });
    await waitFor(() => expect(sync).toBeEnabled());
    run.mockImplementationOnce(async ({ path }) => {
      inspect.mockImplementation(async (id, name, ...args) =>
        name === database
          ? [table("intake"), table("target_only")]
          : inspectBeforeDump(id, name, ...args),
      );
      return result(path);
    });

    fireEvent.click(sync);

    const status = await screen.findByRole("status", { name: "Sync result" });
    expect(status).toHaveTextContent("Tables in destination database " + database + " changed.");
    expect(screen.getByRole("combobox", { name: "Destination database" })).toHaveTextContent(
      "choose again",
    );
    expect(sync).toBeDisabled();
    expect(run.mock.calls.map(([job]) => [job.kind, job.database])).toEqual([
      ["backup", "reports"],
    ]);
    expect(ddl).not.toHaveBeenCalled();
  });

  it("refreshes the chosen destination after Copy and asks again before replacing existing tables", async () => {
    const { database, ipc, result, run } = await setupExplicitDestination();
    const inspect = vi.mocked(ipc.backup.inspectDatabaseTables);
    const inspectBeforeCopy = inspect.getMockImplementation()!;
    run.mockImplementation(async ({ kind, path }) => {
      if (kind === "restore") {
        inspect.mockImplementation(async (id, name, ...args) =>
          name === database
            ? [table("intake"), table("target_only")]
            : inspectBeforeCopy(id, name, ...args),
        );
      }
      return result(path);
    });
    const sync = screen.getByRole("button", { name: "Sync" });
    await waitFor(() => expect(sync).toBeEnabled());
    fireEvent.click(sync);
    expect(await screen.findByRole("status", { name: "Sync result" })).toHaveTextContent(
      "Database sync completed",
    );

    expect(await screen.findByText(/Some selected tables already exist/)).toBeInTheDocument();
    expect(sync).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Destination database" })).toHaveTextContent(
      database,
    );
    expect(await tableCheckbox("intake")).toBeChecked();
    expect(await tableCheckbox("excluded")).not.toBeChecked();

    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    expect(
      await screen.findByRole("checkbox", { name: /Replace the selected target/ }),
    ).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Choose recovery folder…" })).toBeInTheDocument();
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("clears a mapped replacement approval when the destination inventory refreshes", async () => {
    const { client, database, ipc, profile, run } = await setupExplicitDestination(true);
    const inspect = vi.mocked(ipc.backup.inspectDatabaseTables);
    const inspectBeforeRefresh = inspect.getMockImplementation()!;
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
      key: "Enter",
    });
    const approval = await screen.findByRole("checkbox", { name: /Replace the selected target/ });
    fireEvent.click(approval);
    expect(approval).toBeChecked();

    inspect.mockImplementation(async (id, name, ...args) =>
      name === database
        ? [table("intake"), table("target_only"), table("new_table")]
        : inspectBeforeRefresh(id, name, ...args),
    );
    await act(() =>
      client.invalidateQueries({ queryKey: backupKeys.tables(profile.id, database) }),
    );

    await waitFor(() => {
      expect(
        client.getQueryData(backupKeys.tables(profile.id, database, profile.updatedAt)),
      ).toEqual([table("intake"), table("target_only"), table("new_table")]);
      expect(
        screen.getByRole("checkbox", { name: /Replace the selected target/ }),
      ).not.toBeChecked();
    });
    expect(screen.getByRole("combobox", { name: "Destination database" })).toHaveTextContent(
      database,
    );
    expect(run).not.toHaveBeenCalled();
  });

  it("requires a new Restore target selection when the reviewed connection disappears", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { ipc, mount, reserve, run, source } = await setupExecution();
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources");
    vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(["/tmp/reports.sql"]);
    vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/restore-recovery");
    const { client } = mount(undefined, null);

    fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
    const mapping = await screen.findByRole("textbox", { name: "Target database for reports.sql" });
    fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
    fireEvent.click(
      await screen.findByRole("checkbox", { name: /Replace existing target databases/ }),
    );
    const restore = screen.getByRole("button", { name: "Restore files" });
    await waitFor(() => expect(restore).toBeEnabled());

    vi.mocked(ipc.profiles.list).mockResolvedValue([source]);
    await act(() => client.invalidateQueries({ queryKey: profileKeys.all }));

    expect(
      await screen.findByText(/The selected target connection is no longer available/),
    ).toBeVisible();
    expect(restore).toBeDisabled();
    expect(mapping).toHaveValue("reports");
    fireEvent.click(restore);
    expect(prepare).not.toHaveBeenCalled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    const picker = within(screen.getByText("Target connection").parentElement!).getByRole(
      "combobox",
    );
    fireEvent.keyDown(picker, { key: "ArrowDown" });
    fireEvent.keyDown(
      await screen.findByRole("option", { name: (name) => name.startsWith(source.name) }),
      { key: "Enter" },
    );
    const replacement = await screen.findByRole("checkbox", {
      name: /Replace existing target databases/,
    });
    expect(replacement).not.toBeChecked();
    expect(mapping).toHaveValue("reports");
    expect(restore).toBeDisabled();
    fireEvent.click(replacement);
    await waitFor(() => expect(restore).toBeEnabled());
  });

  it.each(["while Sync is open", "while Sync is closed"] as const)(
    "reloads the Restore inventory when the saved target changes %s",
    async (when) => {
      const { ipc, mount, source, target, targetInventory, reserve, run } =
        await setupExecution(false);
      const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources");
      vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(["/tmp/reports.sql"]);
      const { client, rerender } = mount(undefined, null);
      const oldKey = backupKeys.target(target.id, target.updatedAt);
      await waitFor(() => expect(client.getQueryData(oldKey)).toMatchObject({ databases: [] }));

      const next = await ipc.backup.inspectTarget(target.id);
      let finishInventory!: (inventory: typeof next) => void;
      const pendingInventory = new Promise<typeof next>((resolve) => (finishInventory = resolve));
      const inspect = targetInventory.getMockImplementation()!;
      targetInventory.mockImplementation((id, ...args) =>
        id === target.id ? pendingInventory : inspect(id, ...args),
      );
      const revised = {
        ...target,
        host: "new-restore.example.test",
        updatedAt: "2099-06-01T00:00:00Z",
      };
      if (when === "while Sync is closed") rerender(<QueryClientProvider client={client} />);
      vi.mocked(ipc.profiles.list).mockResolvedValue([source, revised]);
      act(() => client.setQueryData(profileKeys.all, [source, revised]));
      if (when === "while Sync is closed") {
        rerender(
          <QueryClientProvider client={client}>
            <SyncDialog open initialProfileId={source.id} onOpenChange={vi.fn()} />
          </QueryClientProvider>,
        );
      }

      try {
        fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
        expect(
          await screen.findByRole("textbox", { name: "Target database for reports.sql" }),
        ).toHaveValue("reports");
        const restore = screen.getByRole("button", { name: "Restore files" });
        expect(restore).toBeDisabled();
        expect(client.getQueryData(oldKey)).toMatchObject({ databases: [] });
        expect(
          client.getQueryState(backupKeys.target(revised.id, revised.updatedAt))?.fetchStatus,
        ).toBe("fetching");
        fireEvent.click(restore);
        expect(prepare).not.toHaveBeenCalled();
        expect(reserve).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishInventory({ ...next, databases: ["reports"] }));
      }

      const replacement = await screen.findByRole("checkbox", {
        name: /Replace existing target databases/,
      });
      expect(replacement).not.toBeChecked();
      expect(screen.getByRole("button", { name: "Restore files" })).toBeDisabled();
    },
  );

  it.each(["saved connection", "database inventory"] as const)(
    "requires a new Restore acknowledgement when the %s changes after review",
    async (changed) => {
      const { ipc, mount, reserve, run, source, target, targetInventory } = await setupExecution();
      vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue([
        "/tmp/reports.sql",
        "/tmp/metrics.sql",
      ]);
      vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/restore-recovery");
      const { client } = mount(undefined, null);

      fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
      expect(
        await screen.findByRole("textbox", { name: "Target database for metrics.sql" }),
      ).toHaveValue("metrics");
      fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
      const replacementLabel = { name: /Replace existing target databases/ };
      fireEvent.click(await screen.findByRole("checkbox", replacementLabel));
      const restore = screen.getByRole("button", { name: "Restore files" });
      await waitFor(() => expect(restore).toBeEnabled());

      if (changed === "saved connection") {
        const next = await ipc.backup.inspectTarget(target.id);
        let finishInventory!: (inventory: typeof next) => void;
        const pendingInventory = new Promise<typeof next>((resolve) => {
          finishInventory = resolve;
        });
        targetInventory.mockReturnValueOnce(pendingInventory);
        const revised = {
          ...target,
          host: "new-restore.example.test",
          updatedAt: "2099-06-01T00:00:00Z",
        };
        vi.mocked(ipc.profiles.list).mockResolvedValue([source, revised]);
        await act(() => client.invalidateQueries({ queryKey: profileKeys.all }));
        try {
          await waitFor(() =>
            expect(
              client.getQueryState(backupKeys.target(revised.id, revised.updatedAt))?.fetchStatus,
            ).toBe("fetching"),
          );
          expect(screen.queryByRole("checkbox", replacementLabel)).not.toBeInTheDocument();
          expect(restore).toBeDisabled();
        } finally {
          await act(async () => finishInventory(next));
        }
      } else {
        const inventory = await ipc.backup.inspectTarget(target.id);
        await act(() => {
          client.setQueryData(backupKeys.target(target.id, target.updatedAt), {
            ...inventory,
            databases: ["reports", "metrics"],
          });
        });
      }

      const acknowledgement = await screen.findByRole("checkbox", replacementLabel);
      await waitFor(() => expect(acknowledgement).not.toBeChecked());
      expect(restore).toBeDisabled();
      fireEvent.click(restore);
      expect(reserve).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();

      fireEvent.click(acknowledgement);
      await waitFor(() => expect(restore).toBeEnabled());
    },
  );

  it.each(["unchanged", "occupied"] as const)(
    "keeps completed Keep both mappings out of the remaining Sync plan (%s)",
    async (remaining) => {
      Element.prototype.scrollIntoView ??= () => {};
      const { ipc, mount, run, result, source, target, targetInventory } = await setupExecution();
      const connectionId = addLiveTarget(target);
      const inspect = targetInventory.getMockImplementation()!;
      const targetDatabases = ["reports", "ledger"];
      targetInventory.mockImplementation(async (profileId, ...args) => ({
        ...(await inspect(profileId, ...args)),
        currentDatabase: "reports",
        databases: profileId === source.id ? ["reports", "ledger"] : [...targetDatabases],
      }));
      vi.spyOn(ipc.backup, "syncTempPath")
        .mockResolvedValueOnce("/tmp/reports-source.sql")
        .mockResolvedValueOnce("/tmp/ledger-first-source.sql")
        .mockResolvedValue("/tmp/ledger-retry-source.sql");
      const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
      vi.spyOn(ipc.profiles, "get").mockResolvedValue(target);
      const created: string[] = [];
      vi.spyOn(ipc.admin, "applyDdl").mockImplementation(async (_connection, op) => {
        if (op.op !== "createDatabase") throw new Error("Unexpected DDL");
        expect(targetDatabases).not.toContain(op.name);
        created.push(op.name);
        targetDatabases.push(op.name);
        return {
          executed: ["CREATE DATABASE " + op.name],
          failedIndex: null,
          error: null,
          durationMs: 1,
        };
      });
      let failed = false;
      run.mockImplementation(async (job) => {
        if (job.kind === "backup" && job.database === "ledger" && !failed) {
          failed = true;
          throw new Error("Source dump failed for ledger");
        }
        return result(job.path);
      });
      const { client } = mount(undefined, null);

      try {
        fireEvent.click(await screen.findByRole("checkbox", { name: "ledger" }));
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
          key: "ArrowDown",
        });
        fireEvent.keyDown(await screen.findByRole("option", { name: "Keep both" }), {
          key: "Enter",
        });
        const sync = screen.getByRole("button", { name: "Sync" });
        await waitFor(() => expect(sync).toBeEnabled());
        fireEvent.click(sync);

        const summary = await screen.findByRole("status", { name: "Sync result" });
        expect(summary).toHaveTextContent("Source dump failed for ledger");
        expect(summary).toHaveTextContent("Stopped at: ledger → ledger_copy");
        expect(summary).toHaveTextContent("Restored: reports → reports_copy");
        expect(summary).toHaveTextContent("Databases created: reports_copy");
        expect(sync).toBeDisabled();
        fireEvent.click(sync);
        expect(created).toEqual(["reports_copy"]);
        expect(run.mock.calls.map(([job]) => job.database)).toEqual([
          "reports",
          "reports_copy",
          "ledger",
        ]);

        const review = await screen.findByRole("button", { name: "Review remaining" });
        await waitFor(() => expect(review).toBeEnabled());
        fireEvent.click(review);
        expect(screen.getByText("Plan", { exact: true })).toHaveFocus();
        expect(screen.getByRole("checkbox", { name: "reports" })).not.toBeChecked();
        expect(screen.getByRole("checkbox", { name: "ledger" })).toBeChecked();
        expect(run).toHaveBeenCalledTimes(3);

        if (remaining === "occupied") {
          targetDatabases.push("ledger_copy");
          await act(async () =>
            client.invalidateQueries({ queryKey: backupKeys.target(target.id) }),
          );
          expect(
            await screen.findByText("The remaining plan changed.", { exact: false }),
          ).toBeVisible();
          expect(sync).toBeDisabled();
          expect(screen.queryByRole("button", { name: "Review remaining" })).toBeNull();
          expect(screen.getByRole("button", { name: "Start new sync" })).toBeEnabled();
          fireEvent.click(sync);
          expect(run).toHaveBeenCalledTimes(3);
          expect(created).toEqual(["reports_copy"]);
          return;
        }

        await waitFor(() => expect(sync).toBeEnabled());
        fireEvent.click(sync);
        await waitFor(() =>
          expect(screen.getByRole("status", { name: "Sync result" })).toHaveTextContent(
            "Database sync completed",
          ),
        );
        expect(screen.getByRole("status", { name: "Sync result" })).toHaveTextContent(
          "Restored: reports → reports_copy",
        );
        expect(created).toEqual(["reports_copy", "ledger_copy"]);
        expect(run.mock.calls.map(([job]) => job.database)).toEqual([
          "reports",
          "reports_copy",
          "ledger",
          "ledger",
          "ledger_copy",
        ]);
        expect(cleanup.mock.calls).toEqual([
          ["/tmp/reports-source.sql"],
          ["/tmp/ledger-first-source.sql"],
          ["/tmp/ledger-retry-source.sql"],
        ]);
      } finally {
        useConnectionsStore.getState().remove(connectionId);
      }
    },
  );

  it.each(["failed", "canceled"] as const)(
    "keeps manual Sync in review when the second restore replied %s without a started event",
    async (outcome) => {
      Element.prototype.scrollIntoView ??= () => {};
      const { ipc, mount, result, run, targetInventory } = await setupExecution();
      const inspectTarget = targetInventory.getMockImplementation()!;
      targetInventory.mockImplementation(async (profileId, ...args) => ({
        ...(await inspectTarget(profileId, ...args)),
        databases: ["reports", "ledger"],
      }));
      vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/tmp/sync-recovery");
      vi.spyOn(ipc.backup, "syncTempPath")
        .mockResolvedValueOnce("/tmp/reports-sync.sql")
        .mockResolvedValueOnce("/tmp/ledger-sync.sql");
      vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
      run.mockImplementation(async (job) => {
        if (job.kind === "restore" && job.database === "ledger") {
          if (outcome === "canceled") throw { code: "CANCELLED", message: "Native sync canceled" };
          throw new Error("The restore response was lost");
        }
        return result(job.path);
      });
      const failure = vi.spyOn(toast, "error");
      const warning = vi.spyOn(toast, "warning");
      const message = vi.spyOn(toast, "message");
      mount(undefined, null);

      fireEvent.click(await screen.findByRole("checkbox", { name: "ledger" }));
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
        key: "ArrowDown",
      });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Replace duplicates" }), {
        key: "Enter",
      });
      fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
      fireEvent.click(await screen.findByRole("checkbox", { name: /Replace the selected target/ }));
      const sync = screen.getByRole("button", { name: "Sync" });
      await waitFor(() => expect(sync).toBeEnabled());
      fireEvent.click(sync);

      const summary = await screen.findByRole("status", { name: "Sync result" });
      const title =
        outcome === "canceled" ? "Database sync canceled" : "Database sync did not complete";
      expect(summary).toHaveTextContent(title);
      expect(summary).toHaveTextContent("Restored: reports → reports");
      expect(summary).toHaveTextContent("Check the target for partial changes in ledger.");
      expect(failure.mock.calls.map(([text]) => text)).not.toContain(title);
      expect(warning.mock.calls.map(([text]) => text)).not.toContain(title);
      expect(message.mock.calls.map(([text]) => text)).not.toContain(title);
      expect(screen.queryByRole("button", { name: "Review remaining" })).toBeNull();
      expect(screen.getByRole("button", { name: "Start new sync" })).toBeEnabled();
      expect(sync).toBeDisabled();
      fireEvent.click(sync);
      expect(
        run.mock.calls.filter(([job]) => job.kind === "restore").map(([job]) => job.database),
      ).toEqual(["reports", "ledger"]);
    },
  );

  it("submits transaction and stop-on-error options to psql for manual Keep both Sync", async () => {
    Element.prototype.scrollIntoView ??= () => {};
    const { ipc, mount, run, target } = await setupExecution(true, {}, true);
    const connectionId = addLiveTarget(target);
    const path = "/tmp/sync-plain.sql";
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(path);
    vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(target);
    vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue({
      executed: ["CREATE DATABASE reports_copy"],
      failedIndex: null,
      error: null,
      durationMs: 1,
    });
    const success = vi.spyOn(toast, "success");
    mount(undefined, null);

    try {
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Database conflict policy" }), {
        key: "ArrowDown",
      });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Keep both" }), {
        key: "Enter",
      });
      const sync = screen.getByRole("button", { name: "Sync" });
      await waitFor(() => expect(sync).toBeEnabled());
      fireEvent.click(sync);

      expect(await screen.findByRole("status", { name: "Sync result" })).toHaveTextContent(
        "Database sync completed",
      );
      expect(success.mock.calls.map(([message]) => message)).not.toContain(
        "Database sync completed",
      );
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "restore"]);
      expect(run.mock.calls[1]?.[0]).toMatchObject({
        profileId: target.id,
        database: "reports_copy",
        path,
        binaryPath: expect.stringMatching(/\/psql$/),
        flags: ["--single-transaction", "-v ON_ERROR_STOP=1"],
      });
    } finally {
      useConnectionsStore.getState().remove(connectionId);
    }
  });

  it("keeps the latest workspace selection while connecting to a missing Sync target", async () => {
    const { ipc, mount, reservationId, run, source, target } = await setupExecution(false);
    const profile = { ...target, database: null };
    vi.mocked(ipc.profiles.list).mockResolvedValue([source, profile]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue("/tmp/sync-manual.sql");
    vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const create = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue({
      executed: ["CREATE DATABASE reports"],
      failedIndex: null,
      error: null,
      durationMs: 1,
    });
    const targetSession: ipcApi.ConnectionInfo = {
      connectionId: "sync-background-target",
      profileId: profile.id,
      name: profile.name,
      driver: "postgres",
      currentDatabase: "postgres",
      currentUser: "sync",
      color: null,
      serverVersion: "17.6",
      tunnel: null,
      readOnly: false,
    };
    let connectTarget!: (info: ipcApi.ConnectionInfo) => void;
    const pending = new Promise<ipcApi.ConnectionInfo>((resolve) => {
      connectTarget = resolve;
    });
    const connect = vi.spyOn(ipc.connections, "connect").mockReturnValueOnce(pending);
    const success = vi.spyOn(toast, "success");
    const { byId, order, activeId, add, setActive } = useConnectionsStore.getState();
    const previousView = useUiStore.getState().view;
    const origin = "sync-origin-workspace";
    const peer = "sync-peer-workspace";
    act(() => {
      add({ ...targetSession, connectionId: origin, profileId: source.id });
      add({ ...targetSession, connectionId: peer, profileId: "sync-other-profile" });
      setActive(origin);
      useUiStore.getState().setView("workspace");
    });
    const { unmount } = mount(undefined, null);
    const focusChanges: (string | null)[] = [];
    const stopWatching = useConnectionsStore.subscribe((current, previous) => {
      if (current.activeId !== previous.activeId) focusChanges.push(current.activeId);
    });

    try {
      const sync = screen.getByRole("button", { name: "Sync" });
      await waitFor(() => expect(sync).toBeEnabled());
      fireEvent.click(sync);
      await waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith(profile.id));
      expect(useConnectionsStore.getState().activeId).toBe(origin);

      act(() => {
        setActive(peer);
        useUiStore.setState({ view: "launcher" });
      });
      await act(async () => connectTarget(targetSession));
      expect(await screen.findByRole("status", { name: "Sync result" })).toHaveTextContent(
        "Database sync completed",
      );
      expect(success.mock.calls.map(([message]) => message)).not.toContain(
        "Database sync completed",
      );
      expect(focusChanges).toEqual([peer]);
      expect(useConnectionsStore.getState().activeId).toBe(peer);
      expect(useUiStore.getState().view).toBe("launcher");
      expect(useConnectionsStore.getState().byId[targetSession.connectionId]?.info).toEqual(
        targetSession,
      );
      expect(create).toHaveBeenCalledExactlyOnceWith(
        targetSession.connectionId,
        expect.objectContaining({ op: "createDatabase", name: "reports" }),
        reservationId,
      );
      expect(run.mock.calls[1]?.[0]).toMatchObject({
        kind: "restore",
        profileId: profile.id,
        database: "reports",
      });
    } finally {
      await act(async () => connectTarget(targetSession));
      stopWatching();
      unmount();
      act(() => {
        useConnectionsStore.setState({ byId, order, activeId });
        useUiStore.setState({ view: previousView });
      });
    }
  });

  it.each([
    "safe retry",
    "changed dump",
    "target drift",
    "uncertain dispatch",
    "canceled dispatch",
  ] as const)("keeps completed Restore dumps out of the remaining batch (%s)", async (scenario) => {
    const { ipc, mount, result, run, targetInventory, target, reserve } = await setupExecution();
    const inspectTarget = targetInventory.getMockImplementation()!;
    let databases = ["reports", "ledger"];
    targetInventory.mockImplementation(async (profileId, ...args) => ({
      ...(await inspectTarget(profileId, ...args)),
      databases: [...databases],
    }));
    const files = ["/qa/reports.sql", "/qa/ledger_source.sql"];
    const firstRecovery = "/qa/recovery/actual-reports-recovery.dump";
    const picker = vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(files);
    const folder = vi.spyOn(pickers, "pickBackupFolder").mockResolvedValue("/qa/recovery");
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources").mockResolvedValue(undefined);
    const release = vi.spyOn(ipc.backup, "releaseRestoreSources").mockResolvedValue(undefined);
    const dispatched = scenario === "uncertain dispatch" || scenario === "canceled dispatch";
    const failureToast = vi.spyOn(toast, "error");
    const cancelToast = vi.spyOn(toast, "warning");
    let failLedgerBackup = !dispatched;
    run.mockImplementation(async (job) => {
      if (job.database === "ledger" && failLedgerBackup) {
        failLedgerBackup = false;
        throw new Error("Could not back up ledger");
      }
      return result(job.database === "reports" ? firstRecovery : job.path);
    });
    const write = vi.spyOn(ipc.backup, "runPreparedRestore").mockImplementation(async (job) => {
      if (job.database === "ledger" && scenario === "canceled dispatch")
        throw { code: "CANCELLED", message: "Restore canceled" };
      if (job.database === "ledger" && scenario === "uncertain dispatch")
        throw new Error("The Restore result was lost after dispatch");
      return result(job.path);
    });
    const { client } = mount(mockWorkspace(), null);

    fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
    fireEvent.change(
      await screen.findByRole("textbox", { name: "Target database for ledger_source.sql" }),
      {
        target: { value: "ledger" },
      },
    );
    fireEvent.click(await screen.findByRole("button", { name: "Choose recovery folder…" }));
    const replacement = () =>
      screen.getByRole("checkbox", { name: /Replace existing target databases/ });
    fireEvent.click(replacement());
    const start = screen.getByRole("button", { name: "Restore files" });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);

    const summary = () => screen.getByRole("status", { name: "Restore result" });
    await screen.findByRole("status", { name: "Restore result" });
    const title =
      scenario === "canceled dispatch" ? "Dump restore canceled" : "Dump restore did not complete";
    expect(summary()).toHaveTextContent(title);
    expect(failureToast.mock.calls.map(([message]) => message)).not.toContain(title);
    expect(cancelToast.mock.calls.map(([message]) => message)).not.toContain(title);
    expect(summary()).toHaveTextContent("Restored: reports.sql → reports");
    expect(summary()).toHaveTextContent(firstRecovery);
    expect(start).toBeDisabled();
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Start new restore" })).toBeEnabled(),
    );
    fireEvent.click(start);
    expect(prepare).toHaveBeenCalledTimes(1);
    const [attempt, reviewedFiles] = prepare.mock.calls[0]!;
    expect(reviewedFiles.map((file) => file.path)).toEqual(files);
    expect(reviewedFiles.every((file) => Boolean(file.revision))).toBe(true);
    expect(release).toHaveBeenCalledExactlyOnceWith(attempt);

    if (dispatched) {
      if (scenario === "uncertain dispatch")
        expect(summary()).toHaveTextContent("The Restore result was lost after dispatch");
      expect(summary()).toHaveTextContent(/partial changes.*ledger/i);
      expect(screen.queryByRole("button", { name: "Review remaining" })).toBeNull();
      expect(write.mock.calls.map(([job]) => job.database)).toEqual(["reports", "ledger"]);
      expect(reserve).toHaveBeenCalledTimes(2);
      return;
    }

    expect(summary()).toHaveTextContent("Could not back up ledger");
    expect(write.mock.calls.map(([job]) => job.database)).toEqual(["reports"]);
    const review = screen.getByRole("button", { name: "Review remaining" });
    if (scenario === "target drift") {
      databases = ["reports"];
      await act(async () => client.invalidateQueries({ queryKey: backupKeys.target(target.id) }));
      expect(start).toBeDisabled();
      expect(await screen.findByText(/The remaining Restore plan changed/)).toBeVisible();
      const blockedReview = screen.queryByRole("button", { name: "Review remaining" });
      if (blockedReview) expect(blockedReview).toBeDisabled();
      expect(prepare).toHaveBeenCalledTimes(1);
      expect(reserve).toHaveBeenCalledTimes(2);
      return;
    }

    await waitFor(() => expect(review).toBeEnabled());
    fireEvent.click(review);
    expect(screen.queryByRole("textbox", { name: "Target database for reports.sql" })).toBeNull();
    expect(
      screen.getByRole("textbox", { name: "Target database for ledger_source.sql" }),
    ).toHaveValue("ledger");
    expect(replacement()).not.toBeChecked();
    expect(start).toBeDisabled();
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(picker).toHaveBeenCalledTimes(1);
    expect(folder).toHaveBeenCalledTimes(1);

    if (scenario === "changed dump") {
      prepare.mockRejectedValueOnce({
        code: "RESTORE_SOURCE_CHANGED",
        message: "Remaining dump changed",
      });
    }
    fireEvent.click(replacement());
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    await waitFor(() => expect(prepare).toHaveBeenCalledTimes(2));
    const [retryAttempt, retryFiles] = prepare.mock.calls[1]!;
    expect(retryAttempt).not.toBe(attempt);
    expect(retryFiles).toEqual([reviewedFiles[1]]);
    await waitFor(() => expect(release).toHaveBeenLastCalledWith(retryAttempt));

    if (scenario === "changed dump") {
      await waitFor(() => expect(start).toBeDisabled());
      expect(write.mock.calls.map(([job]) => job.database)).toEqual(["reports"]);
      expect(reserve).toHaveBeenCalledTimes(2);
    } else {
      await waitFor(() => expect(summary()).toHaveTextContent("Dump restore completed"));
      expect(summary()).toHaveTextContent("Restored: reports.sql → reports");
      expect(summary()).toHaveTextContent("Restored: ledger_source.sql → ledger");
      expect(summary()).toHaveTextContent(firstRecovery);
      expect(write.mock.calls.map(([job]) => [job.database, job.path])).toEqual([
        ["reports", files[0]],
        ["ledger", files[1]],
      ]);
      expect(run.mock.calls.map(([job]) => job.database)).toEqual(["reports", "ledger", "ledger"]);
    }
  });

  it("blocks the whole Restore selection before reservations when one gzip is damaged", async () => {
    const { ipc, mount, reserve, run } = await setupExecution();
    const files = ["/qa/new_reports.sql", "/qa/new_ledger.sql.gz"];
    vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue(files);
    const prepare = vi.spyOn(ipc.backup, "prepareRestoreSources").mockRejectedValueOnce({
      code: "RESTORE_SOURCE_CORRUPT",
      message: "The gzip dump new_ledger.sql.gz is damaged or incomplete.",
    });
    const restore = vi.spyOn(ipc.backup, "runPreparedRestore");
    mount(mockWorkspace(), null);

    fireEvent.click(await screen.findByRole("button", { name: "Restore dumps…" }));
    const start = await screen.findByRole("button", { name: "Restore files" });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);

    expect(await screen.findByRole("status", { name: "Restore result" })).toHaveTextContent(
      "new_ledger.sql.gz is damaged or incomplete",
    );
    expect(prepare.mock.calls[0]?.[1].map((file) => file.path)).toEqual(files);
    expect(start).toBeDisabled();
    expect(reserve).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
  });

  it("checks the whole profile before creating a database and restoring a selected plain SQL dump", async () => {
    const { ipc, mount, result, run, target, reservationId, reserve } = await setupExecution();
    const workspace = mockWorkspace();
    const restoreDump = vi
      .spyOn(ipc.backup, "runPreparedRestore")
      .mockImplementation(async ({ path }) => result(path));
    const connectionId = addLiveTarget(target);
    const path = "/tmp/imported_reports.sql";
    vi.spyOn(pickers, "pickRestoreFiles").mockResolvedValue([path]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(target);
    const create = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue({
      executed: ["CREATE DATABASE imported_reports"],
      failedIndex: null,
      error: null,
      durationMs: 1,
    });
    const success = vi.spyOn(toast, "success");
    mount(workspace, null);

    try {
      fireEvent.click(screen.getByRole("button", { name: "Restore dumps…" }));
      const restore = await screen.findByRole("button", { name: "Restore files" });
      await waitFor(() => expect(restore).toBeEnabled());
      fireEvent.click(restore);

      await waitFor(() =>
        expect(screen.getByRole("status", { name: "Restore result" })).toHaveTextContent(
          "Dump restore completed",
        ),
      );
      expect(success.mock.calls.map(([message]) => message)).not.toContain(
        "Dump restore completed",
      );
      const endpoint = {
        id: target.id,
        driver: target.driver,
        connectionIds: targetConnections,
        wholeProfile: true,
      };
      expect(reserve).toHaveBeenCalledExactlyOnceWith(
        target.id,
        "imported_reports",
        true,
        target.updatedAt,
      );
      expect(workspace.checkPendingEdits.mock.calls).toEqual([
        [endpoint, "imported_reports", expect.any(AbortSignal)],
        [endpoint, "imported_reports", expect.any(AbortSignal), reservationId],
        [endpoint, "imported_reports", expect.any(AbortSignal), reservationId],
      ]);
      expect(workspace.checkPendingEdits.mock.invocationCallOrder[1]).toBeLessThan(
        create.mock.invocationCallOrder[0]!,
      );
      expect(workspace.checkPendingEdits.mock.invocationCallOrder[2]).toBeLessThan(
        restoreDump.mock.invocationCallOrder[0]!,
      );
      expect(workspace.refreshRestoredDatabase).toHaveBeenCalledExactlyOnceWith(
        endpoint,
        "imported_reports",
      );
      expect(run).not.toHaveBeenCalled();
      expect(restoreDump).toHaveBeenCalledOnce();
      expect(restoreDump.mock.calls[0]?.[0]).toMatchObject({
        kind: "restore",
        profileId: target.id,
        database: "imported_reports",
        path,
        binaryPath: expect.stringMatching(/\/psql$/),
        flags: ["--single-transaction", "-v ON_ERROR_STOP=1"],
      });
    } finally {
      useConnectionsStore.getState().remove(connectionId);
    }
  });

  it.each(["source", "target"] as const)(
    "pauses for %s route drift before connecting for inventory",
    async (role) => {
      const {
        mount,
        onScheduledComplete,
        request,
        profileStamp,
        run,
        source,
        target,
        targetInventory,
      } = await setupExecution();
      request.manual = role === "target";
      const changed = role === "source" ? source : target;
      let finishCheck!: (stamp: string) => void;
      const pending = new Promise<string>((resolve) => (finishCheck = resolve));
      profileStamp.mockImplementation(async (id) =>
        id === changed.id
          ? pending
          : id === source.id
            ? approvedStamps.source
            : approvedStamps.target,
      );
      mount();
      try {
        await waitFor(() => expect(profileStamp).toHaveBeenCalledTimes(2));
        expect(profileStamp).toHaveBeenCalledWith(source.id);
        expect(profileStamp).toHaveBeenCalledWith(target.id);
        expect(targetInventory).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
        await act(async () => finishCheck("different-server-same-schema"));
        await waitFor(() =>
          expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
            request,
            expect.objectContaining({
              status: "skipped",
              pauseSchedule: true,
              connectionReviewRequired: true,
              details: expect.stringContaining(`The scheduled ${role} connection changed`),
            }),
          ),
        );
        expect(profileStamp).toHaveBeenCalledTimes(2);
        expect(targetInventory).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishCheck("different-server-same-schema"));
      }
    },
  );

  it("keeps an older schedule and marks it for review without fetching inventory", async () => {
    const { mount, onScheduledComplete, profileStamp, request, run, targetInventory } =
      await setupExecution(true, {
        approvedConnections: undefined,
        lastRunAt: "2026-06-01T00:00:00.000Z",
      });
    const previous = structuredClone(request.schedule);
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          connectionReviewRequired: true,
          pauseSchedule: true,
          details: expect.stringContaining("predates connection approval"),
        }),
      ),
    );
    expect(request.schedule).toEqual(previous);
    expect(profileStamp).not.toHaveBeenCalled();
    expect(targetInventory).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("requires review if the native connection check rejects source inventory after preflight", async () => {
    const { mount, onScheduledComplete, request, run, source, targetInventory } =
      await setupExecution();
    targetInventory.mockRejectedValue(new Error(SYNC_CONNECTION_CHANGED));
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          connectionReviewRequired: true,
        }),
      ),
    );
    expect(targetInventory).toHaveBeenCalledWith(source.id, approvedStamps.source);
    expect(run).not.toHaveBeenCalled();
  });

  it("saves review as the same paused schedule with fresh stamps and retains history", async () => {
    const { connections, mount, request, profileStamp, run, source, target } = await setupExecution(
      true,
      {
        approvedConnections: undefined,
        connectionReviewRequired: true,
        date: "2099-06-01",
        lastRunAt: "2026-06-01T00:00:00.000Z",
        createdTargets: ["older_target"],
      },
    );
    const review = request.schedule;
    const past: SyncTaskRun = {
      id: "older-run",
      scheduleId: review.id,
      scheduleName: review.name,
      startedAt: "2026-05-31T23:59:00.000Z",
      finishedAt: review.lastRunAt!,
      status: "success",
      details: "Previous completed run.",
    };
    await saveSyncSchedules([review]);
    await saveSyncTaskRuns([past]);
    useSyncScheduleStore.setState({ schedules: [review], runs: [past], hydrated: true });
    mount(undefined, review);

    try {
      const reviewButton = screen.getByRole("button", { name: "Review Schedule…" });
      const acknowledgement = await screen.findByRole("checkbox", {
        name: /Replace the selected target database or tables/,
      });
      expect(reviewButton).toBeDisabled();
      expect(profileStamp).not.toHaveBeenCalled();
      fireEvent.click(acknowledgement);
      await waitFor(() => expect(reviewButton).toBeEnabled());
      fireEvent.click(reviewButton);
      fireEvent.click(await screen.findByRole("button", { name: "Save reviewed plan" }));

      await waitFor(() =>
        expect(useSyncScheduleStore.getState().schedules).toEqual([
          expect.objectContaining({
            id: review.id,
            name: review.name,
            approvedConnections: approvedStamps,
            approvedTargetTables: [{ database: "reports", tables: [] }],
            createdAt: review.createdAt,
            lastRunAt: review.lastRunAt,
            createdTargets: [],
            enabled: false,
            nextRunAt: null,
          }),
        ]),
      );
      expect(
        useSyncScheduleStore.getState().schedules[0]?.connectionReviewRequired,
      ).toBeUndefined();
      expect(useSyncScheduleStore.getState().runs).toEqual([past]);
      expect(connections).toHaveBeenCalledTimes(2);
      expect(connections).toHaveBeenLastCalledWith({
        sourceProfileId: source.id,
        targetProfileId: target.id,
        sourceUpdatedAt: source.updatedAt,
        targetUpdatedAt: target.updatedAt,
      });
      expect(run).not.toHaveBeenCalled();
    } finally {
      useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: false });
      resetMockSettings();
    }
  });

  it.each(["held edits", "unavailable"])(
    "blocks a target replacement when its owner reports %s",
    async (state) => {
      const { mount, onScheduledComplete, request, run, target } = await setupExecution();
      const workspace = mockWorkspace();
      if (state === "held edits")
        workspace.checkPendingEdits.mockResolvedValue(["orders", "orders"]);
      else workspace.checkPendingEdits.mockRejectedValue(new Error("The owner closed"));
      expect(
        Object.values(useConnectionsStore.getState().byId).some(
          (c) => c.info.profileId === target.id,
        ),
      ).toBe(false);
      mount(workspace);

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "failed",
            details: expect.stringContaining(
              state === "held edits"
                ? "Commit or discard pending edits in orders before restoring reports."
                : "Could not check pending edits in reports (The owner closed).",
            ),
          }),
        ),
      );
      expect(workspace.checkPendingEdits).toHaveBeenCalledExactlyOnceWith(
        { id: target.id, driver: target.driver, connectionIds: targetConnections },
        "reports",
        expect.any(AbortSignal),
      );
      expect(run).not.toHaveBeenCalled();
      expect(workspace.refreshRestoredDatabase).not.toHaveBeenCalled();
    },
  );

  it("rechecks the owner after Safe Mode before dispatching the restore", async () => {
    const { mount, onScheduledComplete, request, run } = await setupExecution();
    const workspace = mockWorkspace();
    workspace.checkPendingEdits.mockResolvedValueOnce([]).mockResolvedValueOnce(["late_orders"]);
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const guard = vi
      .spyOn(backupGuard, "guardJob")
      .mockImplementation(async (_profile, action) =>
        action.kind === "operation" && action.write ? approval : true,
      );
    mount(workspace);
    try {
      await waitFor(() => expect(guard).toHaveBeenCalledTimes(3));
      expect(workspace.checkPendingEdits).toHaveBeenCalledOnce();
      await act(async () => answer(true));

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "failed",
            details: expect.stringContaining("late_orders"),
          }),
        ),
      );
      expect(workspace.checkPendingEdits).toHaveBeenCalledTimes(2);
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup"]);
    } finally {
      await act(async () => answer(false));
    }
  });

  it("checks the owner after Safe Mode before creating a missing target", async () => {
    const { ipc, mount, onScheduledComplete, request, reservationId, run, target } =
      await setupExecution(false);
    const workspace = mockWorkspace();
    workspace.checkPendingEdits
      .mockResolvedValueOnce([])
      .mockRejectedValue(new Error("The owner closed during approval"));
    const targetConnection = addLiveTarget(target);
    const sourceDump = "/tmp/scheduled-sync.dump";
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const create = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue({
      executed: [],
      failedIndex: null,
      error: null,
      durationMs: 1,
    });
    let answer!: (allowed: boolean) => void;
    const approval = new Promise<boolean>((resolve) => (answer = resolve));
    const guard = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    mount(workspace);

    try {
      await waitFor(() => expect(guard).toHaveBeenCalledOnce());
      expect(guard).toHaveBeenCalledWith(
        targetConnection,
        { kind: "operation", label: "Create database reports", write: true },
        expect.any(AbortSignal),
      );
      expect(workspace.checkPendingEdits).toHaveBeenCalledOnce();
      await act(async () => answer(true));

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "failed",
            details: expect.stringContaining("The owner closed during approval"),
          }),
        ),
      );
      expect(workspace.checkPendingEdits).toHaveBeenCalledTimes(2);
      expect(workspace.checkPendingEdits).toHaveBeenLastCalledWith(
        { id: target.id, driver: target.driver, connectionIds: targetConnections },
        "reports",
        expect.any(AbortSignal),
        reservationId,
      );
      expect(create).not.toHaveBeenCalled();
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup"]);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
    } finally {
      await act(async () => answer(false));
      useConnectionsStore.getState().remove(targetConnection);
    }
  });

  it("ignores a late owner reply after canceling before restore dispatch", async () => {
    const { ipc, mount, onScheduledComplete, request, run } = await setupExecution();
    const workspace = mockWorkspace();
    let release!: (held: string[]) => void;
    const waiting = new Promise<string[]>((resolve) => (release = resolve));
    workspace.checkPendingEdits.mockResolvedValueOnce([]).mockReturnValueOnce(waiting);
    const sourceDump = "/tmp/scheduled-sync.dump";
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    mount(workspace);
    try {
      await waitFor(() => expect(workspace.checkPendingEdits).toHaveBeenCalledTimes(2));
      fireEvent.click(screen.getByRole("button", { name: "Cancel job" }));
      expect(workspace.checkPendingEdits.mock.calls[1]?.[2]?.aborted).toBe(true);
      await act(async () => release([]));

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({ status: "cancelled" }),
        ),
      );
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup"]);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
      expect(workspace.refreshRestoredDatabase).not.toHaveBeenCalled();
    } finally {
      await act(async () => release([]));
    }
  });

  it("keeps the exact local Sync target held through restore and workspace refresh", async () => {
    const {
      ipc,
      mount,
      onScheduledComplete,
      releaseReservation,
      request,
      reservationId,
      resolveConnections,
      result,
      run,
      target,
    } = await setupExecution();
    const local = addLiveTarget({ ...target, database: "reports" });
    const getProfile = ipc.profiles.get;
    vi.spyOn(ipc.profiles, "get").mockImplementation(async (id) =>
      id === target.id ? target : getProfile(id),
    );
    const connectionIds = [local, ...targetConnections];
    resolveConnections.mockResolvedValue(connectionIds);
    vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
    const workspace = mockWorkspace();
    let finish!: () => void;
    const holdRefresh = new Promise<void>((resolve) => (finish = resolve));
    const runBusy = vi.fn();
    run.mockImplementation(async (job) => {
      if (job.kind === "restore") runBusy(workspaceBusyReason(local));
      return result(job.path);
    });
    workspace.refreshRestoredDatabase.mockReturnValueOnce(holdRefresh);
    mount(workspace);

    try {
      await waitFor(() => expect(workspace.refreshRestoredDatabase).toHaveBeenCalledOnce());
      expect(runBusy).toHaveBeenCalledExactlyOnceWith(RESTORE_BUSY_REASON);
      expect(workspaceBusyReason(local)).toBe(RESTORE_BUSY_REASON);
      expect(workspaceBusyReason(targetConnections[0]!)).toBeNull();
      expect(workspace.checkPendingEdits.mock.calls).toEqual([
        [
          { id: target.id, driver: target.driver, connectionIds },
          "reports",
          expect.any(AbortSignal),
        ],
        [
          { id: target.id, driver: target.driver, connectionIds },
          "reports",
          expect.any(AbortSignal),
          reservationId,
        ],
      ]);
      expect(releaseReservation).not.toHaveBeenCalled();

      await act(async () => finish());
      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({ status: "success" }),
        ),
      );
      expect(releaseReservation).toHaveBeenCalledExactlyOnceWith(reservationId);
      expect(workspaceBusyReason(local)).toBeNull();
    } finally {
      await act(async () => finish());
      useConnectionsStore.getState().remove(local);
    }
  });

  it("rechecks endpoint connections after a clean workspace reply before Restore", async () => {
    const { mount, onScheduledComplete, request, reservationId, resolveConnections, run, target } =
      await setupExecution();
    const workspace = mockWorkspace();
    let finishCheck!: (held: string[]) => void;
    const pendingCheck = new Promise<string[]>((resolve) => (finishCheck = resolve));
    workspace.checkPendingEdits.mockResolvedValueOnce([]).mockReturnValueOnce(pendingCheck);
    mount(workspace);

    try {
      await waitFor(() => expect(workspace.checkPendingEdits).toHaveBeenCalledTimes(2));
      expect(workspace.checkPendingEdits).toHaveBeenLastCalledWith(
        { id: target.id, driver: target.driver, connectionIds: targetConnections },
        "reports",
        expect.any(AbortSignal),
        reservationId,
      );
      expect(resolveConnections).toHaveBeenNthCalledWith(1, target.id, "reports");
      expect(resolveConnections).toHaveBeenNthCalledWith(2, target.id, "reports", reservationId);
      resolveConnections.mockResolvedValueOnce([...targetConnections, "new-alias-connection"]);
      await act(async () => finishCheck([]));

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "failed",
            details: expect.stringContaining("The target's open connections changed"),
          }),
        ),
      );
      expect(resolveConnections).toHaveBeenLastCalledWith(target.id, "reports", reservationId);
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup"]);
      expect(workspace.refreshRestoredDatabase).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishCheck([]));
    }
  });

  it.each(["successful", "interrupted", "refresh unavailable", "release unavailable"])(
    "refreshes the workspace for a %s restore and preserves its outcome",
    async (state) => {
      const {
        mount,
        onScheduledComplete,
        releaseReservation,
        request,
        reservationId,
        result,
        run,
        target,
      } = await setupExecution();
      const workspace = mockWorkspace();
      if (state === "refresh unavailable")
        workspace.refreshRestoredDatabase.mockRejectedValue(new Error("The owner closed"));
      if (state === "release unavailable")
        releaseReservation.mockRejectedValue(new Error("Restore release unavailable"));
      if (state === "interrupted") {
        run.mockImplementation(async (job, onEvent) => {
          if (job.kind === "restore") {
            onEvent({ event: "started", data: { command: "pg_restore", path: job.path } });
            throw { code: "CANCELLED", message: "query cancelled" };
          }
          return result(job.path);
        });
      }
      mount(workspace);

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          state === "interrupted"
            ? expect.objectContaining({ status: "cancelled", pauseSchedule: true })
            : expect.objectContaining({ status: "success" }),
        ),
      );
      expect(workspace.refreshRestoredDatabase).toHaveBeenCalledExactlyOnceWith(
        { id: target.id, driver: target.driver, connectionIds: targetConnections },
        "reports",
      );
      expect(releaseReservation).toHaveBeenCalledExactlyOnceWith(reservationId);
      expect(workspace.refreshRestoredDatabase.mock.invocationCallOrder[0]).toBeLessThan(
        releaseReservation.mock.invocationCallOrder[0]!,
      );
      expect(
        run.mock.calls.map(([job, , token, stamp]) => [job.kind, job.profileId, token, stamp]),
      ).toEqual([
        ["backup", request.schedule.sourceProfileId, undefined, approvedStamps.source],
        ["backup", target.id, reservationId, undefined],
        ["restore", target.id, reservationId, undefined],
      ]);
      if (state === "refresh unavailable")
        expect(onScheduledComplete.mock.calls[0]?.[1].details).toContain("The owner closed");
      if (state === "release unavailable")
        expect(onScheduledComplete.mock.calls[0]?.[1].details).toContain(
          "Restore release unavailable",
        );
    },
  );

  it("runs once with an approved empty target inventory and reports the result", async () => {
    const { ipc, mount, onScheduledComplete, request, run } = await setupExecution();
    let release!: (path: string) => void;
    const firstStep = new Promise<string>((resolve) => (release = resolve));
    const tempPath = vi.spyOn(ipc.backup, "syncTempPath").mockReturnValue(firstStep);
    mount();

    try {
      await waitFor(() => expect(tempPath).toHaveBeenCalledOnce());
      expect(run).not.toHaveBeenCalled();
      expect(onScheduledComplete).not.toHaveBeenCalled();

      await act(async () => release("/tmp/scheduled-sync.dump"));
      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "success",
            approvedTargetTables: [{ database: "reports", tables: [] }],
          }),
        ),
      );
      expect(tempPath).toHaveBeenCalledOnce();
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup", "restore"]);
    } finally {
      await act(async () => release("/tmp/scheduled-sync.dump"));
    }
  });

  it("pauses a scheduled replacement when the saved plan has no target inventory approval", async () => {
    const { mount, onScheduledComplete, request, run, target } = await setupExecution(true, {
      approvedTargetTables: [],
    });
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          details: expect.stringContaining(
            "The saved plan does not include the tables in target database reports.",
          ),
        }),
      ),
    );
    expect(run.mock.calls.some(([job]) => job.profileId === target.id)).toBe(false);
  });

  it.each(["source dump", "recovery dump"] as const)(
    "pauses a scheduled replacement when the target table inventory changes during the %s",
    async (phase) => {
      const { ipc, mount, onScheduledComplete, request, result, run, source, target } =
        await setupExecution();
      const sourceDump = "/tmp/inventory-change-source.sql";
      const recoveryPath = "/tmp/sync-recovery/actual-recovery-path.dump";
      const duringRecovery = phase === "recovery dump";
      const blockedProfile = duringRecovery ? target.id : source.id;
      let targetTables: ipcApi.TableSummary[] = [];
      vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (profileId) =>
        profileId === target.id ? targetTables : [],
      );
      vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
      const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
      let finishDump!: () => void;
      const pendingDump = new Promise<void>((resolve) => (finishDump = resolve));
      run.mockImplementation(async (job) => {
        if (job.kind === "backup" && job.profileId === blockedProfile) await pendingDump;
        return result(
          job.kind === "backup" && job.profileId === target.id ? recoveryPath : job.path,
        );
      });
      mount();

      try {
        await waitFor(() =>
          expect(run.mock.lastCall?.[0]).toMatchObject({
            kind: "backup",
            profileId: blockedProfile,
          }),
        );
        expect(onScheduledComplete).not.toHaveBeenCalled();
        targetTables = [table("unexpected_table")];
        await act(async () => finishDump());

        await waitFor(() =>
          expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
            request,
            expect.objectContaining({
              status: "skipped",
              pauseSchedule: true,
              details: expect.stringContaining("The tables in target database reports changed."),
            }),
          ),
        );
        expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
          ["backup", source.id],
          ...(duringRecovery ? [["backup", target.id]] : []),
        ]);
        expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
        const details = onScheduledComplete.mock.calls[0]?.[1].details;
        if (duringRecovery) expect(details).toContain(`Recovery backups: ${recoveryPath}`);
        else expect(details).not.toContain("Recovery backups:");
      } finally {
        await act(async () => finishDump());
      }
    },
  );

  it("reports completed targets and pauses when the next scheduled replacement has inventory drift", async () => {
    const databases = ["reports", "ledger"];
    const {
      ipc,
      mount,
      onScheduledComplete,
      request,
      result,
      run,
      source,
      target,
      targetInventory,
    } = await setupExecution(true, {
      sourceDatabases: databases,
      approvedPlan: databases.map((database) => ({
        source: database,
        target: database,
        action: "Replace",
      })),
      approvedTargetTables: databases.map((database) => ({ database, tables: [] })),
    });
    const inspectTarget = targetInventory.getMockImplementation()!;
    targetInventory.mockImplementation(async (profileId, ...args) => ({
      ...(await inspectTarget(profileId, ...args)),
      databases,
    }));
    let ledgerTables: ipcApi.TableSummary[] = [];
    vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (profileId, database) =>
      profileId === target.id && database === "ledger" ? ledgerTables : [],
    );
    const firstDump = "/tmp/reports-source.sql";
    const secondDump = "/tmp/ledger-source.sql";
    const firstRecovery = "/tmp/sync-recovery/actual-reports-recovery.dump";
    vi.spyOn(ipc.backup, "syncTempPath")
      .mockResolvedValueOnce(firstDump)
      .mockResolvedValue(secondDump);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    let finishSecondDump!: () => void;
    const pendingDump = new Promise<void>((resolve) => (finishSecondDump = resolve));
    run.mockImplementation(async (job) => {
      if (job.kind === "backup" && job.profileId === source.id && job.database === "ledger")
        await pendingDump;
      return result(
        job.kind === "backup" && job.profileId === target.id && job.database === "reports"
          ? firstRecovery
          : job.path,
      );
    });
    mount();

    try {
      await waitFor(() => expect(run.mock.calls).toHaveLength(4));
      expect(onScheduledComplete).not.toHaveBeenCalled();
      ledgerTables = [table("unexpected_ledger_table")];
      await act(async () => finishSecondDump());

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "failed",
            pauseSchedule: true,
            details: expect.stringContaining("The tables in target database ledger changed."),
          }),
        ),
      );
      const details = onScheduledComplete.mock.calls[0]?.[1].details;
      expect(details).toContain("Restored: reports → reports");
      expect(details).toContain(`Recovery backups: ${firstRecovery}`);
      expect(run.mock.calls.map(([job]) => [job.kind, job.profileId, job.database])).toEqual([
        ["backup", source.id, "reports"],
        ["backup", target.id, "reports"],
        ["restore", target.id, "reports"],
        ["backup", source.id, "ledger"],
      ]);
      expect(cleanup.mock.calls).toEqual([[firstDump], [secondDump]]);
    } finally {
      await act(async () => finishSecondDump());
    }
  });

  it("pauses before recovery when the fresh target inventory lookup fails", async () => {
    const { ipc, mount, onScheduledComplete, request, result, run, source, target } =
      await setupExecution();
    let sourceDumped = false;
    run.mockImplementation(async (job) => {
      if (job.kind === "backup" && job.profileId === source.id) sourceDumped = true;
      return result(job.path);
    });
    vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (profileId) => {
      if (profileId === target.id && sourceDumped) throw new Error("Target inventory unavailable");
      return [];
    });
    mount();

    await waitFor(() =>
      expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
        request,
        expect.objectContaining({
          status: "skipped",
          pauseSchedule: true,
          details: expect.stringContaining("Target inventory unavailable"),
        }),
      ),
    );
    expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
      ["backup", source.id],
    ]);
  });

  it("keeps Cancel as the outcome when a pending pre-restore inventory lookup reports a change", async () => {
    const { ipc, mount, onScheduledComplete, request, result, run, target } =
      await setupExecution();
    const workspace = mockWorkspace();
    let recovered = false;
    run.mockImplementation(async (job) => {
      if (job.kind === "backup" && job.profileId === target.id) recovered = true;
      return result(job.path);
    });
    let finishCheck!: (tables: ipcApi.TableSummary[]) => void;
    const pending = new Promise<ipcApi.TableSummary[]>((resolve) => (finishCheck = resolve));
    const inspectAfterRecovery = vi.fn(() => pending);
    vi.mocked(ipc.backup.inspectDatabaseTables).mockImplementation(async (profileId) =>
      profileId === target.id && recovered ? inspectAfterRecovery() : [],
    );
    const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
    mount(workspace);

    try {
      await waitFor(() => expect(inspectAfterRecovery).toHaveBeenCalledOnce());
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup"]);
      expect(workspace.checkPendingEdits.mock.calls.length).toBeGreaterThan(1);
      expect(workspace.checkPendingEdits.mock.invocationCallOrder.at(-1)!).toBeLessThan(
        inspectAfterRecovery.mock.invocationCallOrder[0]!,
      );
      fireEvent.click(screen.getByRole("button", { name: "Cancel job" }));
      await act(async () => finishCheck([table("unexpected_after_cancel")]));

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({ status: "cancelled" }),
        ),
      );
      expect(onScheduledComplete.mock.calls[0]?.[1].details).not.toContain(
        "The tables in target database reports changed.",
      );
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup", "backup"]);
      expect(cancel).not.toHaveBeenCalled();
    } finally {
      await act(async () => finishCheck([]));
    }
  });

  it("stops before changing the target when its connection changes during the source dump", async () => {
    const {
      ipc,
      mount,
      onScheduledComplete,
      releaseReservation,
      request,
      reservationId,
      reserve,
      result,
      run,
      target,
    } = await setupExecution();
    const sourceDump = "/tmp/scheduled-sync.dump";
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const create = vi.spyOn(ipc.admin, "applyDdl");
    let savedTargetStamp = approvedStamps.target;
    let finishDump!: () => void;
    const pendingDump = new Promise<void>((resolve) => (finishDump = resolve));
    run.mockImplementationOnce(async ({ path }) => {
      await pendingDump;
      return result(path);
    });
    reserve.mockImplementation(
      async (_profileId, _database, _wholeProfile, _expectedUpdatedAt, stamp) => {
        if (stamp !== savedTargetStamp) {
          throw new Error(SYNC_CONNECTION_CHANGED);
        }
        return reservationId;
      },
    );
    mount();

    try {
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(reserve).not.toHaveBeenCalled();
      savedTargetStamp = "changed-target-route";
      await act(async () => finishDump());

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "skipped",
            details: expect.stringContaining(SYNC_CONNECTION_CHANGED),
            pauseSchedule: true,
            connectionReviewRequired: true,
          }),
        ),
      );
      expect(reserve).toHaveBeenCalledExactlyOnceWith(
        target.id,
        "reports",
        false,
        undefined,
        approvedStamps.target,
        {
          profileId: request.schedule.sourceProfileId,
          database: "reports",
          approvedConnectionStamp: approvedStamps.source,
        },
      );
      expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
        ["backup", request.schedule.sourceProfileId],
      ]);
      expect(create).not.toHaveBeenCalled();
      expect(releaseReservation).not.toHaveBeenCalled();
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
    } finally {
      await act(async () => finishDump());
    }
  });

  it.each([
    "during the source dump",
    "between the source dump and recovery",
    "when the Cancel command fails and is retried",
  ])("stops remaining scheduled work when canceled %s", async (stage) => {
    const { ipc, mount, onScheduledComplete, request, result, run } = await setupExecution();
    const sourceDump = "/tmp/scheduled-sync.dump";
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const success = vi.spyOn(toast, "success");
    const error = vi.spyOn(toast, "error");
    const message = vi.spyOn(toast, "message");
    const inspected = await ipc.backup.inspectSyncDump(sourceDump);
    const inspect = vi.spyOn(ipc.backup, "inspectSyncDump");
    const duringDump = stage !== "between the source dump and recovery";
    const failedCancel = stage === "when the Cancel command fails and is retried";
    if (failedCancel) cancel.mockRejectedValue(new Error("Cancellation request timed out"));
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    if (duringDump) {
      run.mockImplementationOnce(async ({ path }) => {
        await pending;
        return result(path);
      });
    } else {
      inspect.mockImplementationOnce(async () => {
        await pending;
        return inspected;
      });
    }
    mount();

    try {
      await waitFor(() => expect(duringDump ? run : inspect).toHaveBeenCalledOnce());
      expect(onScheduledComplete).not.toHaveBeenCalled();
      const stop = screen.getByRole("button", { name: "Cancel job" });
      expect(stop).toBeEnabled();
      fireEvent.click(stop);
      if (duringDump) {
        expect(cancel).toHaveBeenCalledExactlyOnceWith(run.mock.calls[0]![0].jobId, true);
      } else {
        expect(cancel).not.toHaveBeenCalled();
      }
      expect(screen.getByRole("button", { name: "Canceling…" })).toBeDisabled();
      if (failedCancel) {
        const retry = await screen.findByRole("button", { name: "Cancel job" });
        expect(retry).toBeEnabled();
        expect(error).toHaveBeenCalledExactlyOnceWith("Could not cancel the running job", {
          description: "Cancellation request timed out",
        });
        fireEvent.click(retry);
        const originalId = run.mock.calls[0]![0].jobId;
        expect(cancel.mock.calls).toEqual([
          [originalId, true],
          [originalId, true],
        ]);
        await waitFor(() => expect(error).toHaveBeenCalledTimes(2));
      }
      await act(async () => release());
      await waitFor(() => expect(onScheduledComplete).toHaveBeenCalledOnce());

      expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
        ["backup", request.schedule.sourceProfileId],
      ]);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
      expect(onScheduledComplete).toHaveBeenCalledWith(
        request,
        expect.objectContaining({ status: "cancelled" }),
      );
      expect(message).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
      expect(error).toHaveBeenCalledTimes(failedCancel ? 2 : 0);
    } finally {
      await act(async () => release());
    }
  });

  it("records a target already created when cancellation arrives before restore", async () => {
    const {
      ipc,
      mount,
      onScheduledComplete,
      releaseReservation,
      request,
      reservationId,
      reserve,
      run,
      target,
    } = await setupExecution(false);
    const sourceDump = "/tmp/scheduled-sync.dump";
    const targetConnection = addLiveTarget(target);
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
    const checkPeers = vi.spyOn(ipc.windows, "requestRestoreWorkspacePeers");
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(target);
    let release!: () => void;
    const pending = new Promise<void>((resolve) => (release = resolve));
    const create = vi.spyOn(ipc.admin, "applyDdl").mockImplementation(async () => {
      await pending;
      return {
        executed: ["CREATE DATABASE reports"],
        failedIndex: null,
        error: null,
        durationMs: 1,
      };
    });
    mount();

    try {
      await waitFor(() => expect(create).toHaveBeenCalledOnce());
      expect(create).toHaveBeenCalledWith(
        targetConnection,
        expect.objectContaining({ op: "createDatabase", name: "reports" }),
        reservationId,
      );
      expect(reserve).toHaveBeenCalledExactlyOnceWith(
        target.id,
        "reports",
        false,
        undefined,
        approvedStamps.target,
        {
          profileId: request.schedule.sourceProfileId,
          database: "reports",
          approvedConnectionStamp: approvedStamps.source,
        },
      );
      expect(reserve.mock.invocationCallOrder[0]).toBeLessThan(create.mock.invocationCallOrder[0]!);
      expect(checkPeers).toHaveBeenCalledExactlyOnceWith({
        op: "pending-edits",
        profileId: target.id,
        database: "reports",
        connectionIds: targetConnections,
        reservationId,
      });
      expect(releaseReservation).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: "Cancel job" }));
      expect(screen.getByRole("button", { name: "Canceling…" })).toBeDisabled();
      expect(cancel).not.toHaveBeenCalled();
      expect(releaseReservation).not.toHaveBeenCalled();
      await act(async () => release());

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({
            status: "cancelled",
            pauseSchedule: true,
            details: expect.stringContaining("Databases created: reports"),
          }),
        ),
      );
      expect(run.mock.calls.map(([job]) => job.kind)).toEqual(["backup"]);
      expect(releaseReservation).toHaveBeenCalledExactlyOnceWith(reservationId);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
    } finally {
      await act(async () => release());
      useConnectionsStore.getState().remove(targetConnection);
    }
  });

  it("releases a late whole-profile reservation after Cancel without touching the target", async () => {
    const {
      ipc,
      mount,
      onScheduledComplete,
      releaseReservation,
      request,
      reservationId,
      reserve,
      run,
      target,
    } = await setupExecution();
    const sourceDump = "/tmp/scheduled-sync.sql";
    vi.spyOn(ipc.backup, "syncTempPath").mockResolvedValue(sourceDump);
    const cleanup = vi.spyOn(ipc.backup, "cleanupSyncDump").mockResolvedValue(undefined);
    const create = vi.spyOn(ipc.admin, "applyDdl");
    let finishReservation!: (id: string) => void;
    reserve.mockReturnValue(new Promise<string>((resolve) => (finishReservation = resolve)));
    mount();

    try {
      await waitFor(() =>
        expect(reserve).toHaveBeenCalledExactlyOnceWith(
          target.id,
          "reports",
          true,
          undefined,
          approvedStamps.target,
          {
            profileId: request.schedule.sourceProfileId,
            database: "reports",
            approvedConnectionStamp: approvedStamps.source,
          },
        ),
      );
      fireEvent.click(screen.getByRole("button", { name: "Cancel job" }));
      expect(onScheduledComplete).not.toHaveBeenCalled();
      expect(releaseReservation).not.toHaveBeenCalled();
      await act(async () => finishReservation(reservationId));

      await waitFor(() =>
        expect(onScheduledComplete).toHaveBeenCalledExactlyOnceWith(
          request,
          expect.objectContaining({ status: "cancelled" }),
        ),
      );
      expect(run.mock.calls.map(([job]) => [job.kind, job.profileId])).toEqual([
        ["backup", request.schedule.sourceProfileId],
      ]);
      expect(create).not.toHaveBeenCalled();
      expect(releaseReservation).toHaveBeenCalledExactlyOnceWith(reservationId);
      expect(cleanup).toHaveBeenCalledExactlyOnceWith(sourceDump);
    } finally {
      await act(async () => finishReservation(reservationId));
    }
  });
});
