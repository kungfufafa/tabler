import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { SyncScheduleForm, SyncSchedulesDialog } from "./SyncScheduleDialogs";
import type { SyncSchedule } from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

const schedule: SyncSchedule = {
  id: "mapped-sync",
  name: "Reports subset",
  sourceProfileId: "p-local-pg",
  targetProfileId: "p-local-pg",
  sourceDatabases: ["reports"],
  conflictPolicy: "override",
  approvedPlan: [{ source: "reports", target: "warehouse", action: "Copy" }],
  approvedConnections: { source: "approved-route", target: "approved-route" },
  mappedScope: {
    destination: "warehouse",
    tables: ['["reporting","Overview","view"]', '["public","intake","table"]'],
  },
  frequency: "manual",
  hour: 2,
  minute: 0,
  weekday: 1,
  monthday: 1,
  date: "2026-12-10",
  recoveryFolder: null,
  replaceCreatedTargets: false,
  createdTargets: [],
  approvedTargetTables: [{ database: "warehouse", tables: [] }],
  enabled: false,
  nextRunAt: null,
  createdAt: "2026-12-10T00:00:00.000Z",
  lastRunAt: null,
};

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  useSyncScheduleStore.setState({ schedules: [], runs: [], hydrated: false });
});

function showSchedule(saved: SyncSchedule) {
  const onReview = vi.fn();
  const onRunNow = vi.fn();
  useSyncScheduleStore.setState({ schedules: [saved], runs: [], hydrated: true });
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SyncSchedulesDialog open onOpenChange={vi.fn()} onReview={onReview} onRunNow={onRunNow} />
    </QueryClientProvider>,
  );
  return { onReview, onRunNow };
}

it("shows the mapped database pair and exact selected tables before approval", () => {
  showSchedule(schedule);

  const plan = screen.getByRole("region", { name: "Saved Sync plan" });
  expect(within(plan).getByText("reports → warehouse")).toBeVisible();
  expect(within(plan).getByText("Copy selected tables")).toBeVisible();
  expect(
    within(plan)
      .getAllByRole("listitem")
      .map((item) => item.textContent),
  ).toEqual(["public.intake", "reporting.Overview"]);
  const approve = screen.getByRole("button", { name: "Approve & turn on" });
  expect(approve).toBeEnabled();
  expect(plan.compareDocumentPosition(approve) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
});

it.each([false, true])("requires a fresh mapped review before a run (enabled=%s)", (enabled) => {
  const stamps = vi.spyOn(ipc.backup, "syncProfileStamp");
  const saved: SyncSchedule = {
    ...schedule,
    enabled,
    approvedPlan: [{ source: "reports", target: "warehouse", action: "Replace" }],
    mappedReviewRequired: true,
  };
  const { onReview, onRunNow } = showSchedule(saved);

  expect(screen.getByText("Review required before running")).toBeVisible();
  expect(screen.getByText("Replace selected tables")).toBeVisible();
  if (enabled) {
    expect(screen.getByRole("button", { name: "Pause" })).toBeEnabled();
  } else {
    const approve = screen.getByRole("button", { name: "Approve & turn on" });
    expect(approve).toBeDisabled();
    fireEvent.click(approve);
  }
  const run = screen.getByRole("button", { name: "Run now" });
  expect(run).toBeDisabled();
  fireEvent.click(run);
  expect(stamps).not.toHaveBeenCalled();
  expect(onRunNow).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Review plan" }));
  expect(onReview).toHaveBeenCalledExactlyOnceWith(saved);
});

it("uses the recovery folder already chosen while reviewing a mapped Copy as Replace", async () => {
  const recoveryFolder = "C:\\Sync recovery";
  const onSave = vi.fn().mockResolvedValue(undefined);
  const onOpenChange = vi.fn();
  render(
    <SyncScheduleForm
      open
      onOpenChange={onOpenChange}
      defaultName="Reports to warehouse"
      initialRecoveryFolder={recoveryFolder}
      initialSchedule={{ ...schedule, mappedReviewRequired: true }}
      needsRecovery
      hasCreate={false}
      canReplaceCreatedTargets
      inventoryLoading={false}
      inventoryError={null}
      onSave={onSave}
    />,
  );

  expect(screen.getByText(recoveryFolder)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Save reviewed plan" }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));
  expect(onSave).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ frequency: "manual", recoveryFolder }),
  );
});
