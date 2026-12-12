import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { useWorkspaceCheckpointWarning } from "@/hooks/useUnsavedGuard";
import { WorkspaceCheckpointDialog } from "./WorkspaceCheckpointDialog";

const warnings = [
  { kind: "quit", label: "Quit Anyway", buttonId: "quit-anyway", consequence: "if you quit now." },
  {
    kind: "close",
    label: "Close Anyway",
    buttonId: "close-anyway",
    consequence: "if you close this window now.",
  },
] as const;

function showPrompt(kind: "quit" | "close", attempt = `${kind}-attempt`) {
  const complete = vi.fn(() => useWorkspaceCheckpointWarning.setState({ prompt: null }));
  useWorkspaceCheckpointWarning.setState({ prompt: { kind, attempt, complete } });
  return complete;
}

function renderPrompt(kind: "quit" | "close") {
  const complete = showPrompt(kind);
  render(<WorkspaceCheckpointDialog />);
  return complete;
}

function deferredAnswer() {
  let resolve!: (result: nativePrompt.NativePromptResult) => void;
  const promise = new Promise<nativePrompt.NativePromptResult>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

afterEach(() => {
  useWorkspaceCheckpointWarning.setState({ prompt: null });
  vi.restoreAllMocks();
});

it.each(warnings)("focuses Keep Open and cancels $kind on Escape", async ({ kind }) => {
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
  const complete = renderPrompt(kind);
  const keepOpen = screen.getByRole("button", { name: "Keep Open" });

  await waitFor(() => expect(keepOpen).toHaveFocus());
  fireEvent.keyDown(keepOpen, { key: "Escape" });

  expect(complete).toHaveBeenCalledExactlyOnceWith(false);
});

it.each(warnings)("only confirms the explicit $label action", ({ kind, label, consequence }) => {
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
  const complete = renderPrompt(kind);

  expect(screen.getByRole("alertdialog")).toHaveAccessibleDescription(
    `Your latest workspace changes may be lost ${consequence}`,
  );
  fireEvent.click(screen.getByRole("button", { name: label }));

  expect(complete).toHaveBeenCalledExactlyOnceWith(true);
});

it.each(warnings)(
  "offers the safe default and cancels $kind when the native prompt closes",
  async ({ kind, label, buttonId }) => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockResolvedValueOnce(null);
    const complete = renderPrompt(kind);

    await waitFor(() => expect(complete).toHaveBeenCalledExactlyOnceWith(false));
    expect(open.mock.calls[0]?.[0]).toMatchObject({
      defaultButtonId: "keep-open",
      focusDefaultButton: true,
      buttons: [
        { id: "keep-open", label: "Keep Open", variant: "outline" },
        { id: buttonId, label, variant: "destructive" },
      ],
    });
  },
);

it("ignores a stale native Close Anyway answer after the window close is retried", async () => {
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  const first = deferredAnswer();
  const second = deferredAnswer();
  const open = vi
    .spyOn(nativePrompt, "openNativePrompt")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise);
  const previous = renderPrompt("close");
  await waitFor(() => expect(open).toHaveBeenCalledTimes(1));

  const current = vi.fn();
  act(() => {
    useWorkspaceCheckpointWarning.setState({
      prompt: { kind: "close", attempt: "new-close-attempt", complete: current },
    });
  });
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  const close = { buttonId: "close-anyway", values: {} };
  await act(async () => first.resolve(close));
  expect(previous).not.toHaveBeenCalled();
  expect(current).not.toHaveBeenCalled();

  await act(async () => second.resolve(close));
  expect(current).toHaveBeenCalledExactlyOnceWith(true);
});
