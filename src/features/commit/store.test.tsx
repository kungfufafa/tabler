import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, expect, it, vi } from "vitest";
import {
  blockWhileCommitting,
  blockWhileWindowCommitting,
  COMMIT_BUSY_REASON,
  hasCommitInProgress,
  holdRestoreEdits,
  isCommitting,
  isRestoreSessionSwitchHeld,
  releaseRestoreEdits,
  resetCommitStore,
  RESTORE_BUSY_REASON,
  setCommitting,
  useCommitStore,
  useCommitting,
  useWorkspaceBusyReason,
  workspaceBusyReason,
} from "./store";

afterEach(() => {
  act(resetCommitStore);
  vi.restoreAllMocks();
});

it("guards the held workspace synchronously and updates subscribed editors", () => {
  const notify = vi.spyOn(toast, "message").mockReturnValue("busy");
  const { result } = renderHook(() => ({
    busy: useCommitting("reports"),
    reason: useWorkspaceBusyReason("reports"),
  }));
  expect(result.current).toEqual({ busy: false, reason: null });

  act(() => {
    expect(holdRestoreEdits("restore", ["reports"])).toBe(true);
    expect(blockWhileCommitting("reports")).toBe(true);
    expect(blockWhileCommitting("archive")).toBe(false);
  });
  expect(result.current).toEqual({ busy: true, reason: RESTORE_BUSY_REASON });
  expect(hasCommitInProgress()).toBe(true);
  expect(blockWhileWindowCommitting()).toBe(true);
  expect(notify).toHaveBeenCalledTimes(2);
  expect(notify).toHaveBeenLastCalledWith(RESTORE_BUSY_REASON, {
    id: "workspace-restore-in-progress",
  });

  act(() => releaseRestoreEdits("restore"));
  expect(result.current).toEqual({ busy: false, reason: null });
  expect(blockWhileWindowCommitting()).toBe(false);
});

it("tracks overlapping reservations independently of workspace commits", () => {
  setCommitting("reports", true);
  holdRestoreEdits("first", ["reports"]);
  holdRestoreEdits("second", ["reports", "archive"]);

  setCommitting("reports", false);
  expect(workspaceBusyReason("reports")).toBe(RESTORE_BUSY_REASON);
  releaseRestoreEdits("first");
  expect(isCommitting("reports")).toBe(true);

  setCommitting("reports", true);
  releaseRestoreEdits("second");
  expect(isCommitting("archive")).toBe(false);
  expect(workspaceBusyReason("reports")).toBe(COMMIT_BUSY_REASON);
  expect(blockWhileWindowCommitting()).toBe(true);

  setCommitting("reports", false);
  expect(hasCommitInProgress()).toBe(false);
});

it("updates a reservation's local connections without treating duplicates as changes", () => {
  expect(holdRestoreEdits("restore", [])).toBe(true);
  expect(hasCommitInProgress()).toBe(false);
  holdRestoreEdits("restore", ["reports", "archive"]);
  const before = useCommitStore.getState();
  expect(holdRestoreEdits("restore", ["archive", "reports", "archive"])).toBe(true);
  expect(useCommitStore.getState()).toBe(before);

  holdRestoreEdits("restore", ["inventory"]);
  expect(isCommitting("reports")).toBe(false);
  expect(isCommitting("archive")).toBe(false);
  expect(isCommitting("inventory")).toBe(true);

  expect(holdRestoreEdits("restore", [])).toBe(true);
  expect(hasCommitInProgress()).toBe(false);
  expect(holdRestoreEdits("restore", ["reports"])).toBe(true);
});

it("ignores late acquisitions after a release arrives first", () => {
  releaseRestoreEdits("retired");
  const state = useCommitStore.getState();
  releaseRestoreEdits("retired");
  expect(holdRestoreEdits("retired", ["reports"], ["reports", "archive"])).toBe(false);
  expect(useCommitStore.getState()).toBe(state);
  expect(isCommitting("reports")).toBe(false);
  expect(isRestoreSessionSwitchHeld("archive")).toBe(false);

  expect(holdRestoreEdits("current", ["reports"])).toBe(true);
  releaseRestoreEdits("retired");
  expect(isCommitting("reports")).toBe(true);
  releaseRestoreEdits("current");
  expect(holdRestoreEdits("current", ["reports"])).toBe(false);
  expect(hasCommitInProgress()).toBe(false);
});

it("protects every endpoint session switch while leaving other databases editable", () => {
  const observed = vi.fn(() => [isCommitting("reports"), isRestoreSessionSwitchHeld("archive")]);
  const stop = useCommitStore.subscribe(observed);
  try {
    holdRestoreEdits("first", ["reports"], ["reports", "archive"]);
    expect(observed.mock.results[0]?.value).toEqual([true, true]);
    expect(isCommitting("archive")).toBe(false);
    expect(isRestoreSessionSwitchHeld("unrelated")).toBe(false);

    holdRestoreEdits("second", [], ["archive"]);
    releaseRestoreEdits("first");
    expect(isCommitting("reports")).toBe(false);
    expect(isRestoreSessionSwitchHeld("reports")).toBe(false);
    expect(isRestoreSessionSwitchHeld("archive")).toBe(true);
    expect(hasCommitInProgress()).toBe(false);

    releaseRestoreEdits("second");
    expect(isRestoreSessionSwitchHeld("archive")).toBe(false);
  } finally {
    stop();
  }
});
