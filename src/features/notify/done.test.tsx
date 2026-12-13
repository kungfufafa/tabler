import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativePromptResult } from "@/features/dialogs/nativePrompt";
import { REVEAL_LABEL } from "@/lib/platform";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { announceFileDone, resetDoneStore, useDoneStore } from "./done";
import { NotifyHost } from "./NotifyHost";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const native = vi.hoisted(() => ({ supported: false, open: vi.fn() }));
vi.mock("@/features/dialogs/nativePrompt", () => ({
  supportsNativePromptWindows: () => native.supported,
  openNativePrompt: native.open,
}));

const notice = {
  title: "Exported 3 rows",
  popupTitle: "Export completed",
  description: "users.csv · 1 KB · 0.1 s",
  path: "/Users/me/Downloads/users.csv",
};

describe("announceFileDone", () => {
  beforeEach(() => {
    resetDoneStore();
    resetPrefsForTests(DEFAULT_PREFS);
    native.supported = false;
    native.open.mockReset();
  });
  afterEach(() => {
    toast.success.mockReset();
  });

  it("shows the open containing folder popup by default", async () => {
    const user = userEvent.setup();
    render(<NotifyHost />);
    act(() => announceFileDone(notice));
    const popup = await screen.findByRole("alertdialog");
    expect(within(popup).getByText("Export completed")).toBeInTheDocument();
    expect(within(popup).getByText("Exported 3 rows")).toBeInTheDocument();
    expect(within(popup).getByText("users.csv · 1 KB · 0.1 s")).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    // The reveal button closes it too (the browser mock reveals nothing).
    await user.click(within(popup).getByRole("button", { name: REVEAL_LABEL }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(useDoneStore.getState().shown).toBeNull();
  });

  it("is a toast with the reveal action when the preference is off, or nothing to show", () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, exportRevealPopup: false });
    announceFileDone(notice);
    expect(useDoneStore.getState().shown).toBeNull();
    expect(toast.success).toHaveBeenCalledWith("Exported 3 rows", {
      description: notice.description,
      action: { label: REVEAL_LABEL, onClick: expect.any(Function) },
    });
    resetPrefsForTests(DEFAULT_PREFS);
    announceFileDone({ ...notice, path: null });
    expect(useDoneStore.getState().shown).toBeNull();
    expect(toast.success).toHaveBeenLastCalledWith("Exported 3 rows", {
      description: notice.description,
      action: undefined,
    });
  });

  it("tries a native popup again when another export has the same completion title", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    native.supported = true;
    native.open.mockRejectedValueOnce(new Error("Window unavailable")).mockResolvedValueOnce(null);
    try {
      render(<NotifyHost />);
      act(() => announceFileDone(notice));
      const inline = await screen.findByRole("alertdialog");
      await userEvent.setup().click(within(inline).getByRole("button", { name: "OK" }));
      expect(useDoneStore.getState().shown).toBeNull();

      // Two runs of the same export can produce the same notice text and file path.
      act(() => announceFileDone(notice));
      await waitFor(() => expect(native.open).toHaveBeenCalledTimes(2));
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    } finally {
      warn.mockRestore();
    }
  });

  it("ignores a native reply after a later completion has replaced its popup", async () => {
    native.supported = true;
    let finishPrevious!: (result: NativePromptResult | null) => void;
    native.open
      .mockImplementationOnce(
        () =>
          new Promise<NativePromptResult | null>((resolve) => {
            finishPrevious = resolve;
          }),
      )
      .mockImplementationOnce(() => new Promise(() => {}));
    const replacement = { ...notice, description: "orders.csv · 1 KB · 0.1 s" };
    render(<NotifyHost />);
    act(() => announceFileDone(notice));
    expect(native.open).toHaveBeenCalledOnce();

    await act(async () => {
      finishPrevious({ buttonId: "ok", values: {} });
      announceFileDone(replacement);
    });
    expect(useDoneStore.getState().shown).toEqual(replacement);
    expect(native.open).toHaveBeenCalledTimes(2);
  });
});
