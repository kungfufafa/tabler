import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import { NativePromptWindow } from "@/features/dialogs/NativePromptWindow";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import type { SshPromptRequest } from "@/lib/ipc";
import { SshPrompt } from "./SshPrompt";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => undefined,
    destroy: async () => undefined,
  }),
}));

const round: SshPromptRequest = {
  requestId: "fixture-round",
  profileId: "fixture-profile",
  label: "Test connection",
  purpose: "test",
  user: "fixture",
  host: "localhost",
  port: 22,
  name: "SSH authentication",
  instructions: "",
  prompts: [
    { prompt: "Account ID:", echo: true },
    { prompt: "Verification code:", echo: false },
  ],
};

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it.each(["Windows child", "inline fallback"] as const)(
  "advances through a multi-question SSH round with Enter in the %s",
  async (surface) => {
    const user = userEvent.setup();
    const answer = vi.fn();
    let owner: NodeBroadcastChannel | null = null;
    try {
      if (surface === "Windows child") {
        const label = "dialog-ssh-questions";
        vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
        vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
        const channel = new NodeBroadcastChannel(nativePrompt.nativePromptChannelName(label));
        owner = channel;
        vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
        vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
          (spec, signal) =>
            new Promise((resolve) => {
              channel.onmessage = (event) => {
                const msg = event.data as nativePrompt.NativePromptChannelMessage;
                if (msg.type === "hello") channel.postMessage({ type: "prompt", label, spec });
                if (msg.type === "result") resolve(msg.result);
              };
              signal?.addEventListener("abort", () => resolve(null), { once: true });
            }),
        );
        render(<SshPrompt request={round} onAnswer={answer} />);
        render(<NativePromptWindow />);
      } else {
        render(<SshPrompt request={round} onAnswer={answer} />);
      }

      const account = await screen.findByRole("textbox", { name: "Account ID" });
      const code = screen.getByLabelText("Verification code");
      await waitFor(() => expect(account).toHaveFocus());
      await user.keyboard("operator");
      fireEvent.keyDown(account, { key: "Escape", isComposing: true });
      expect(answer).not.toHaveBeenCalled();
      expect(account).toHaveValue("operator");
      expect(account).toHaveFocus();

      await user.keyboard("{Enter}");
      expect(answer).not.toHaveBeenCalled();
      expect(code).toHaveFocus();
      await user.keyboard("901234{Enter}");
      await waitFor(() =>
        expect(answer).toHaveBeenCalledExactlyOnceWith(round.requestId, ["operator", "901234"]),
      );
    } finally {
      owner?.close();
    }
  },
);

it("still cancels the inline SSH question with Escape after composition ends", async () => {
  const user = userEvent.setup();
  const answer = vi.fn();
  render(<SshPrompt request={round} onAnswer={answer} />);
  const account = await screen.findByRole("textbox", { name: "Account ID" });
  fireEvent.keyDown(account, { key: "Escape", isComposing: true });
  expect(answer).not.toHaveBeenCalled();

  await user.keyboard("{Escape}");

  expect(answer).toHaveBeenCalledExactlyOnceWith(round.requestId, null);
});
