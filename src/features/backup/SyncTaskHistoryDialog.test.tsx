import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { NativePromptWindow } from "@/features/dialogs/NativePromptWindow";
import { SyncTaskHistoryDialog } from "./SyncTaskHistoryDialog";
import type { SyncTaskRun } from "./syncSchedule";
import { useSyncScheduleStore } from "./syncScheduleStore";

vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested: async () => () => undefined }),
}));

const latest: SyncTaskRun = {
  id: "latest",
  scheduleId: "nightly",
  scheduleName: "Nightly",
  startedAt: "2025-10-02T02:00:00.000Z",
  finishedAt: "2025-10-02T02:01:00.000Z",
  status: "success",
  details: "Latest run completed.",
};

function pendingRefresh() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => useSyncScheduleStore.setState({ runs: [] }));
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(toast.error).mockClear();
  useSyncScheduleStore.setState(useSyncScheduleStore.getInitialState(), true);
});

it("ignores a failed history refresh from a previous opening", async () => {
  const old = pendingRefresh();
  const refreshRuns = vi
    .fn<() => Promise<void>>()
    .mockReturnValueOnce(old.promise)
    .mockImplementationOnce(async () => useSyncScheduleStore.setState({ runs: [latest] }));
  useSyncScheduleStore.setState({ refreshRuns });
  const onOpenChange = vi.fn();
  const history = (open: boolean) => (
    <SyncTaskHistoryDialog open={open} onOpenChange={onOpenChange} />
  );
  const { rerender } = render(history(true));
  expect(refreshRuns).toHaveBeenCalledOnce();
  rerender(history(false));
  rerender(history(true));
  expect(await screen.findByText(latest.details)).toBeInTheDocument();

  await act(async () => old.reject(new Error("The previous history read failed")));
  expect(toast.error).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByText(latest.details)).toBeInTheDocument();
});

it("retries a failed history refresh in place without clearing the filter", async () => {
  const next = pendingRefresh();
  const refreshRuns = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("History store unavailable"))
    .mockReturnValueOnce(next.promise);
  useSyncScheduleStore.setState({ refreshRuns });
  const onOpenChange = vi.fn();
  render(<SyncTaskHistoryDialog open onOpenChange={onOpenChange} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("History store unavailable");
  expect(screen.queryByText("No scheduled sync runs yet.")).not.toBeInTheDocument();

  const search = screen.getByRole("textbox", { name: "Filter scheduled task history" });
  fireEvent.change(search, { target: { value: "night" } });
  const retry = screen.getByRole("button", { name: "Retry" });
  act(() => {
    retry.click();
    retry.click();
  });
  expect(refreshRuns).toHaveBeenCalledTimes(2);
  await act(async () => {
    useSyncScheduleStore.setState({
      runs: [
        latest,
        { ...latest, id: "earlier", scheduleName: "Morning", details: "Earlier run." },
      ],
    });
    next.resolve();
  });

  expect(screen.getByText(latest.details)).toBeInTheDocument();
  expect(screen.queryByText("Earlier run.")).not.toBeInTheDocument();
  expect(search).toHaveValue("night");
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("keeps the inline Retry focused through another failure and returns to the filter on success", async () => {
  const user = userEvent.setup();
  const failure = pendingRefresh();
  const success = pendingRefresh();
  const refreshRuns = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("First history failure"))
    .mockReturnValueOnce(failure.promise)
    .mockReturnValueOnce(success.promise);
  useSyncScheduleStore.setState({ refreshRuns });
  const close = vi.fn();
  render(<SyncTaskHistoryDialog open onOpenChange={close} />);
  const retry = await screen.findByRole("button", { name: "Retry" });
  const search = screen.getByRole("textbox", { name: "Filter scheduled task history" });
  await user.type(search, "Nightly");
  act(() => retry.focus());

  try {
    await user.keyboard("{Enter}");
    expect(refreshRuns).toHaveBeenCalledTimes(2);
    expect(retry).toHaveAccessibleName("Retrying…");
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(retry).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(refreshRuns).toHaveBeenCalledTimes(2);
    await act(async () => failure.reject(new Error("Second history failure")));
    expect(await screen.findByRole("alert")).toHaveTextContent("Second history failure");
    expect(retry).toHaveAccessibleName("Retry");
    expect(retry).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(refreshRuns).toHaveBeenCalledTimes(3);
  } finally {
    await act(async () => {
      useSyncScheduleStore.setState({ runs: [latest] });
      success.resolve();
    });
  }
  expect(await screen.findByText(latest.details)).toBeVisible();
  expect(search).toHaveFocus();
  expect(search).toHaveValue("Nightly");
  expect(close).not.toHaveBeenCalled();
});

it("keeps the native history window open while a single retry reloads the runs", async () => {
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
  const open = vi
    .spyOn(nativePrompt, "openNativePrompt")
    .mockImplementation((_spec, signal, handlers) => {
      handlers?.onSession?.({ update });
      return new Promise((resolve) => {
        signal?.addEventListener("abort", () => resolve(null), { once: true });
      });
    });
  const next = pendingRefresh();
  const refreshRuns = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("History store unavailable"))
    .mockReturnValueOnce(next.promise);
  useSyncScheduleStore.setState({ refreshRuns });
  const onOpenChange = vi.fn();
  render(<SyncTaskHistoryDialog open onOpenChange={onOpenChange} />);
  await waitFor(() =>
    expect(update.mock.lastCall?.[0]).toMatchObject({
      message: expect.stringContaining("History store unavailable"),
      buttons: expect.arrayContaining([expect.objectContaining({ id: "retry", stayOpen: true })]),
    }),
  );

  const action = open.mock.calls[0]![2]!.onAction!;
  act(() => {
    action("retry", {});
    action("retry", {});
  });
  expect(refreshRuns).toHaveBeenCalledTimes(2);
  await act(async () => {
    useSyncScheduleStore.setState({ runs: [latest] });
    next.resolve();
  });
  expect(update.mock.lastCall?.[0].details).toEqual([
    expect.objectContaining({ text: expect.stringContaining(latest.details) }),
  ]);
  expect(open).toHaveBeenCalledOnce();
  expect(onOpenChange).not.toHaveBeenCalled();
});

it("lets Enter retry another native task history failure without closing or clearing the filter", async () => {
  const user = userEvent.setup();
  const label = "dialog-qa-task-history";
  const channel = new NodeBroadcastChannel(nativePrompt.nativePromptChannelName(label));
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((initial, signal, handlers) => {
    let spec = initial;
    return new Promise((resolve) => {
      channel.onmessage = ({ data }) => {
        const message = data as nativePrompt.NativePromptChannelMessage;
        if (message.type === "hello") channel.postMessage({ type: "prompt", label, spec });
        if (message.type === "action") handlers?.onAction?.(message.buttonId, message.values);
        if (message.type === "result") resolve(message.result);
      };
      handlers?.onSession?.({
        update: (next) => {
          spec = next;
          channel.postMessage({ type: "prompt", label, spec });
        },
      });
      signal?.addEventListener("abort", () => resolve(null), { once: true });
    });
  });
  const second = pendingRefresh();
  const refreshRuns = vi
    .fn<() => Promise<void>>()
    .mockRejectedValueOnce(new Error("First history failure"))
    .mockReturnValueOnce(second.promise)
    .mockImplementationOnce(async () => useSyncScheduleStore.setState({ runs: [latest] }));
  useSyncScheduleStore.setState({ refreshRuns });
  const close = vi.fn();
  const view = render(
    <>
      <SyncTaskHistoryDialog open onOpenChange={close} />
      <NativePromptWindow />
    </>,
  );

  try {
    const search = await screen.findByRole("searchbox", { name: "Filter details" });
    await user.type(search, "Nightly");
    const retry = await screen.findByRole("button", { name: "Retry" });
    act(() => retry.focus());
    await user.keyboard("{Enter}");
    await waitFor(() => expect(refreshRuns).toHaveBeenCalledTimes(2));
    expect(await screen.findByText(/Loading recent runs/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
    await user.keyboard("{Enter}");
    expect(refreshRuns).toHaveBeenCalledTimes(2);
    expect(close).not.toHaveBeenCalled();

    await act(async () => second.reject(new Error("Second history failure")));
    expect(await screen.findByText(/Second history failure/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Retry" })).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText(/Latest run completed/)).toBeVisible();
    expect(refreshRuns).toHaveBeenCalledTimes(3);
    expect(search).toHaveValue("Nightly");
    expect(close).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    channel.close();
  }
});
