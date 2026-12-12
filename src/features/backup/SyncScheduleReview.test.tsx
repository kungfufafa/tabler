import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { SyncScheduleForm, SyncSchedulesDialog } from "./SyncScheduleDialogs";
import type { SyncSchedule } from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

const schedule: SyncSchedule = {
  id: "reports-sync",
  name: "Reports Sync",
  sourceProfileId: "p-local-pg",
  targetProfileId: "p-other-pg",
  sourceDatabases: ["reports"],
  conflictPolicy: "override",
  approvedPlan: [{ source: "reports", target: "reports", action: "Create" }],
  approvedConnections: { source: "source-approved", target: "target-approved" },
  frequency: "monthly",
  hour: 23,
  minute: 45,
  weekday: 2,
  monthday: 19,
  date: "2000-01-01",
  recoveryFolder: "C:\\QA\\Recovery",
  replaceCreatedTargets: true,
  createdTargets: [],
  approvedTargetTables: [],
  enabled: false,
  nextRunAt: null,
  createdAt: "2000-01-01T00:00:00.000Z",
  lastRunAt: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: false });
});

function showSchedules(value: SyncSchedule) {
  useSyncScheduleStore.setState({ schedules: [value], runs: [], hydrated: true });
  const onRunNow = vi.fn();
  const onReview = vi.fn();
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SyncSchedulesDialog open onOpenChange={vi.fn()} onRunNow={onRunNow} onReview={onReview} />
    </QueryClientProvider>,
  );
  return { onReview, onRunNow };
}

it.each([{ approvedConnections: undefined }, { connectionReviewRequired: true }])(
  "opens a review instead of allowing a required plan to run (%o)",
  (overrides) => {
    const saved = { ...schedule, ...overrides };
    const { onReview, onRunNow } = showSchedules(saved);

    expect(screen.getByText("Review required before running")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Approve & turn on" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Run now" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Review plan" }));
    expect(onReview).toHaveBeenCalledExactlyOnceWith(saved);
    expect(onRunNow).not.toHaveBeenCalled();
  },
);

it("checks the current connection stamps before turning on a bound paused plan", async () => {
  const stamps = vi
    .spyOn(ipc.backup, "syncProfileStamp")
    .mockImplementation(async (id) =>
      id === schedule.sourceProfileId ? "source-approved" : "target-changed",
    );
  const { onReview, onRunNow } = showSchedules(schedule);
  const setEnabled = vi.spyOn(useSyncScheduleStore.getState(), "setEnabled");
  const approval = screen.getByRole("button", { name: "Approve & turn on" });
  expect(approval).toBeEnabled();
  fireEvent.click(approval);

  expect(await screen.findByText("Review required before running")).toBeInTheDocument();
  expect(stamps.mock.calls).toEqual([[schedule.sourceProfileId], [schedule.targetProfileId]]);
  expect(setEnabled).not.toHaveBeenCalled();
  expect(approval).toBeDisabled();
  expect(onRunNow).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Review plan" }));
  expect(onReview).toHaveBeenCalledExactlyOnceWith(schedule);
});

function showForm(initialSchedule: SyncSchedule) {
  const onSave = vi.fn().mockResolvedValue(undefined);
  render(
    <SyncScheduleForm
      open
      onOpenChange={vi.fn()}
      defaultName="Different default name"
      initialRecoveryFolder={null}
      initialSchedule={initialSchedule}
      needsRecovery
      hasCreate
      canReplaceCreatedTargets
      inventoryLoading={false}
      inventoryError={null}
      onSave={onSave}
    />,
  );
  return onSave;
}

it("preserves the saved timing, recovery folder and replacement setting in the review form", async () => {
  const onSave = showForm(schedule);
  expect(screen.getByRole("heading", { name: "Review Sync Schedule" })).toBeInTheDocument();
  expect(screen.getByLabelText("Name")).toHaveValue(schedule.name);
  expect(screen.getByLabelText("Time (local)")).toHaveValue("23:45");
  expect(screen.getByText(schedule.recoveryFolder!)).toBeInTheDocument();
  expect(screen.getByRole("checkbox")).toBeChecked();

  fireEvent.click(screen.getByRole("button", { name: "Save reviewed plan" }));
  await waitFor(() =>
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      name: schedule.name,
      frequency: "monthly",
      hour: 23,
      minute: 45,
      weekday: 2,
      monthday: 19,
      date: "2000-01-01",
      recoveryFolder: schedule.recoveryFolder,
      allowCreatedTargetReplacement: true,
    }),
  );
});

it("requires a future date when reviewing an expired one-time plan", () => {
  const onSave = showForm({ ...schedule, frequency: "once" });
  expect(screen.getByLabelText("Date (local)")).toHaveValue(schedule.date);

  fireEvent.click(screen.getByRole("button", { name: "Save reviewed plan" }));
  expect(screen.getByRole("alert")).toHaveTextContent("Choose a future date and time.");
  expect(onSave).not.toHaveBeenCalled();
});
