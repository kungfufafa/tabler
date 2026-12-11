import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { ipc, toIpcError, type SshPromptRequest } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { mockFingerprint, resetMockHostKeys } from "@/lib/ipc/mock/export";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { SshPrompt, SshPromptHost } from "./SshPrompt";
import {
  clearSshPassword,
  presetSshPassword,
  promptLabel,
  useSshPromptStore,
} from "./sshPromptStore";

const STAGING = "p-staging-ssh";

/** Trusts the staging bastion's host key, so connects get to the 2FA question. */
async function trustBastion() {
  await ipc.connections.connect(STAGING).catch(() => undefined);
  await ipc.connections.acceptHostKey(STAGING, mockFingerprint("bastion.example.com"));
}

const codeOf = (err: unknown) => toIpcError(err).code;

function ask(requestId: string, overrides: Partial<SshPromptRequest> = {}) {
  mockEmit("ssh:prompt", {
    requestId,
    profileId: STAGING,
    label: "Fixture",
    purpose: "connect",
    user: "fixture",
    host: "localhost",
    port: 22,
    name: "SSH authentication",
    instructions: "Enter the verification code.",
    prompts: [{ prompt: "Verification code:", echo: false }],
    ...overrides,
  } satisfies SshPromptRequest);
}

function askForLinkPassword(requestId: string) {
  presetSshPassword(STAGING, "fixture-url-password");
  ask(requestId, {
    kind: "password",
    name: "SSH password",
    instructions: "",
    prompts: [{ prompt: "Password:", echo: false }],
  });
}

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});

beforeEach(async () => {
  resetMockHostKeys();
  useSshPromptStore.setState({ queue: [] });
  await trustBastion();
});

afterEach(() => {
  clearSshPassword(STAGING);
  vi.restoreAllMocks();
});

describe("SSH keyboard-interactive prompt", () => {
  it("asks the server's question; a wrong code fails, six digits connect", async () => {
    const answer = vi.spyOn(ipc.connections, "answerSshPrompt");
    const user = userEvent.setup();
    render(<SshPromptHost />);

    const wrong = ipc.connections.connect(STAGING).catch(codeOf);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByText("SSH authentication")).toBeInTheDocument();
    expect(within(dialog).getByText("deploy@bastion.example.com")).toBeInTheDocument();
    expect(within(dialog).getByText("Staging via SSH")).toBeInTheDocument();
    expect(within(dialog).getByTestId("ssh-prompt-instructions")).toHaveTextContent(
      /Two-factor authentication is required/,
    );
    const code = within(dialog).getByLabelText("Verification code");
    expect(code).toHaveAttribute("type", "password");
    await waitFor(() => expect(code).toHaveFocus());
    await user.type(code, "12345{Enter}");
    expect(await wrong).toBe("AUTH_FAILED");
    expect(answer).toHaveBeenCalledWith(expect.any(String), ["12345"]);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());

    const right = ipc.connections.connect(STAGING);
    const again = await screen.findByRole("alertdialog");
    await user.type(within(again).getByLabelText("Verification code"), "654321");
    await user.click(within(again).getByRole("button", { name: "Connect" }));
    await expect(right).resolves.toMatchObject({ profileId: STAGING });
    expect(useSshPromptStore.getState().queue).toEqual([]);
  });

  it("Cancel gives the connect up; Test says Test", async () => {
    const user = userEvent.setup();
    render(<SshPromptHost />);
    const profile = (await ipc.profiles.list()).find((p) => p.id === STAGING)!;
    const tested = ipc.profiles
      .test({
        profile,
        password: null,
        sshPassword: null,
        sshPassphrase: null,
        clearPassword: false,
      })
      .catch(codeOf);
    const dialog = await screen.findByRole("alertdialog");
    expect(within(dialog).getByRole("button", { name: "Test" })).toBeInTheDocument();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(await tested).toBe("CANCELLED");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("keeps the fallback round and its draft available after answer transport fails", async () => {
    let rejectSend!: (error: Error) => void;
    const answer = vi
      .spyOn(ipc.connections, "answerSshPrompt")
      .mockReturnValueOnce(new Promise((_, reject) => (rejectSend = reject)))
      .mockResolvedValueOnce(undefined);
    const user = userEvent.setup();
    await act(async () => render(<SshPromptHost />));
    act(() => ask("retry-fallback"));
    const dialog = await screen.findByRole("alertdialog");
    const input = within(dialog).getByLabelText("Verification code");
    const confirm = within(dialog).getByRole("button", { name: "Connect" });
    await user.type(input, "654321");
    await user.click(confirm);
    expect(confirm).toBeDisabled();

    await act(async () => rejectSend(new Error("Temporary transport error")));
    expect(screen.getByRole("alert")).toHaveTextContent("Could not send the SSH response");
    expect(input).toHaveValue("654321");
    expect(input).toHaveFocus();
    expect(confirm).toBeEnabled();
    await user.click(confirm);
    expect(answer.mock.calls).toEqual([
      ["retry-fallback", ["654321"]],
      ["retry-fallback", ["654321"]],
    ]);
    expect(useSshPromptStore.getState().queue).toEqual([]);
  });

  it("offers a blank password retry if delivering the connection URL's SSH password fails", async () => {
    const user = userEvent.setup();
    let rejectSend!: (error: Error) => void;
    const answer = vi
      .spyOn(ipc.connections, "answerSshPrompt")
      .mockReturnValueOnce(new Promise((_, reject) => (rejectSend = reject)))
      .mockResolvedValueOnce(undefined);
    await act(async () => render(<SshPromptHost />));
    act(() => askForLinkPassword("link-password-retry"));
    expect(answer).toHaveBeenCalledExactlyOnceWith("link-password-retry", ["fixture-url-password"]);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    await act(async () => rejectSend(new Error("Temporary transport error")));

    const dialog = await screen.findByRole("alertdialog", { name: "SSH password" });
    expect(within(dialog).getByRole("alert")).toHaveTextContent("Could not send the SSH response");
    const password = within(dialog).getByLabelText("Password");
    expect(password).toHaveValue("");
    expect(password).toHaveFocus();
    await user.type(password, "fixture-manual-password{Enter}");
    expect(answer).toHaveBeenLastCalledWith("link-password-retry", ["fixture-manual-password"]);
    expect(useSshPromptStore.getState().queue).toEqual([]);
  });

  it.each(["backend done", "host unmount"] as const)(
    "does not show a late connection URL password error after %s",
    async (ending) => {
      let rejectSend!: (error: Error) => void;
      const answer = vi
        .spyOn(ipc.connections, "answerSshPrompt")
        .mockReturnValueOnce(new Promise((_, reject) => (rejectSend = reject)))
        .mockResolvedValueOnce(undefined);
      const host = await act(async () => render(<SshPromptHost />));
      act(() => askForLinkPassword("link-password-ended"));
      expect(answer).toHaveBeenCalledExactlyOnceWith("link-password-ended", [
        "fixture-url-password",
      ]);

      if (ending === "backend done")
        act(() => mockEmit("ssh:prompt-done", { requestId: "link-password-ended" }));
      else {
        host.unmount();
        await waitFor(() => expect(answer).toHaveBeenLastCalledWith("link-password-ended", null));
      }
      await act(async () => rejectSend(new Error("The reply ended")));

      expect(useSshPromptStore.getState().queue).toEqual([]);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    },
  );

  it("ignores a delivery error after the backend has ended that round", async () => {
    let rejectSend!: (error: Error) => void;
    const answer = vi
      .spyOn(ipc.connections, "answerSshPrompt")
      .mockReturnValueOnce(new Promise((_, reject) => (rejectSend = reject)))
      .mockResolvedValueOnce(undefined);
    const user = userEvent.setup();
    await act(async () => render(<SshPromptHost />));
    act(() => {
      ask("ending-round");
      ask("next-round");
    });
    const dialog = await screen.findByRole("alertdialog");
    await user.type(within(dialog).getByLabelText("Verification code"), "654321{Enter}");
    expect(within(dialog).getByRole("button", { name: "Connect" })).toBeDisabled();
    act(() => mockEmit("ssh:prompt-done", { requestId: "ending-round" }));
    await act(async () => rejectSend(new Error("The reply ended")));

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Verification code")).toHaveValue("");
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(answer.mock.calls).toEqual([
      ["ending-round", ["654321"]],
      ["next-round", null],
    ]);
  });

  it("reopens the same native round with a fresh answer field when transport rejects", async () => {
    const answer = vi
      .spyOn(ipc.connections, "answerSshPrompt")
      .mockRejectedValueOnce(new Error("Temporary transport error"))
      .mockResolvedValueOnce(undefined);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const opened: Array<{
      spec: nativePrompt.NativePromptSpec;
      respond: (result: nativePrompt.NativePromptResult | null) => void;
    }> = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, signal) =>
        new Promise((respond) => {
          opened.push({ spec, respond });
          signal?.addEventListener("abort", () => respond(null), { once: true });
        }),
    );
    await act(async () => render(<SshPromptHost />));
    act(() => ask("retry-native"));
    await waitFor(() => expect(opened).toHaveLength(1));
    await act(async () =>
      opened[0]!.respond({
        buttonId: "continue",
        values: { "answer-0": "654321" },
      }),
    );

    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[1]!.spec.message).toContain("Could not send the SSH response");
    expect(opened[1]!.spec.fields?.[0]?.value ?? "").toBe("");
    await act(async () =>
      opened[1]!.respond({
        buttonId: "continue",
        values: { "answer-0": "987654" },
      }),
    );
    expect(answer.mock.calls).toEqual([
      ["retry-native", ["654321"]],
      ["retry-native", ["987654"]],
    ]);
    expect(useSshPromptStore.getState().queue).toEqual([]);
  });

  it("without a prompt host nobody is asked", async () => {
    await expect(ipc.connections.connect(STAGING)).resolves.toMatchObject({
      profileId: STAGING,
    });
  });

  it("cancels a late question when the only host has already gone away", async () => {
    let subscribed!: (unlisten: () => void) => void;
    const listen = vi
      .spyOn(events, "listenWindowEvent")
      .mockReturnValueOnce(new Promise((resolve) => (subscribed = resolve)));
    const answer = vi.spyOn(ipc.connections, "answerSshPrompt").mockResolvedValue(undefined);
    const view = render(<SshPromptHost />);
    const receive = listen.mock.calls.find(([event]) => event === "ssh:prompt")?.[1] as (
      request: SshPromptRequest,
    ) => void;
    expect(receive).toBeTypeOf("function");
    view.unmount();
    await act(async () => undefined);

    const question: SshPromptRequest = {
      requestId: "late-round",
      profileId: STAGING,
      label: "Fixture",
      purpose: "connect",
      user: "test",
      host: "localhost",
      port: 22,
      name: "SSH authentication",
      instructions: "",
      prompts: [{ prompt: "Verification code:", echo: false }],
    };
    act(() => receive(question));
    expect(useSshPromptStore.getState().queue).toEqual([]);
    expect(answer).toHaveBeenCalledExactlyOnceWith("late-round", null);

    const unlisten = vi.fn();
    await act(async () => subscribed(unlisten));
    expect(unlisten).toHaveBeenCalledOnce();
  });

  it("ignores native replies after a round ends or its owner closes", async () => {
    const answer = vi.spyOn(ipc.connections, "answerSshPrompt").mockResolvedValue(undefined);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const opened: Array<{
      signal?: AbortSignal;
      respond: (result: nativePrompt.NativePromptResult) => void;
    }> = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal) => new Promise((respond) => opened.push({ signal, respond })),
    );
    const host = await act(async () => render(<SshPromptHost />));
    const reply = (index: number, value: string) =>
      act(async () =>
        opened[index]!.respond({ buttonId: "continue", values: { "answer-0": value } }),
      );

    act(() => {
      ask("ended-first");
      ask("current-second");
    });
    await waitFor(() => expect(opened).toHaveLength(1));
    act(() => mockEmit("ssh:prompt-done", { requestId: "ended-first" }));
    await waitFor(() => expect(opened).toHaveLength(2));
    expect(opened[0]?.signal?.aborted).toBe(true);
    await reply(0, "unused-first-fixture");
    expect(answer).not.toHaveBeenCalled();
    await reply(1, "current-fixture");
    expect(answer).toHaveBeenCalledExactlyOnceWith("current-second", ["current-fixture"]);

    act(() => ask("owner-closed"));
    await waitFor(() => expect(opened).toHaveLength(3));
    host.unmount();
    await waitFor(() => expect(answer).toHaveBeenLastCalledWith("owner-closed", null));
    expect(opened[2]?.signal?.aborted).toBe(true);
    await reply(2, "unused-closed-fixture");
    expect(answer).toHaveBeenCalledTimes(2);
    expect(useSshPromptStore.getState().queue).toEqual([]);
  });

  it("labels drop the server's trailing colon", () => {
    expect(promptLabel("Verification code: ")).toBe("Verification code");
    expect(promptLabel("Password:")).toBe("Password");
    expect(promptLabel("  ")).toBe("Answer");
  });
});

describe("the app's own SSH questions", () => {
  const base: SshPromptRequest = {
    requestId: "q1",
    profileId: "p1",
    label: "Remote SQLite",
    purpose: "connect",
    user: "ops",
    host: "box",
    port: 22,
    name: "SSH password",
    instructions: "",
    prompts: [{ prompt: "Password:", echo: false }],
    kind: "password",
  };

  it("asks for the SSH password of “Ask every time”", async () => {
    const user = userEvent.setup();
    const onAnswer = vi.fn();
    render(<SshPrompt request={base} onAnswer={onAnswer} />);
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Enter the SSH password of ops@box to open Remote SQLite");
    await user.type(within(dialog).getByLabelText("Password"), "pw{Enter}");
    expect(onAnswer).toHaveBeenCalledWith("q1", ["pw"]);
  });

  it("confirms a large download without fields", async () => {
    const user = userEvent.setup();
    const onAnswer = vi.fn();
    render(
      <SshPrompt
        request={{
          ...base,
          name: "Large database file",
          instructions: "“app.db” is 250 MB on the SSH server. Download it?",
          prompts: [],
          kind: "confirm",
        }}
        onAnswer={onAnswer}
      />,
    );
    const dialog = await screen.findByRole("alertdialog", { name: "Large database file" });
    expect(dialog).toHaveTextContent("is 250 MB on the SSH server");
    expect(within(dialog).queryByRole("textbox")).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Continue" }));
    expect(onAnswer).toHaveBeenCalledWith("q1", []);
  });
});
