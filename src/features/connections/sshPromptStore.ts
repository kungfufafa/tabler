import { create } from "zustand";
import { ipc, type SshPromptRequest } from "@/lib/ipc";

/**
 * SSH keyboard-interactive (2FA) questions: the backend emits `ssh:prompt` while a connect or test
 * signs in to an SSH server that asks something (a verification code, a PIN…); `SshPromptHost`
 * shows them one at a time and answers with `answer_ssh_prompt`. `ssh:prompt-done` removes a
 * question the backend no longer waits for.
 */

/** Name of the single-host slot `SshPromptHost` registers (the mock checks it too). */
export const SSH_PROMPT_HOST = "ssh-keyboard-interactive-prompt";

/** Questions waiting for an answer; the first one is on screen. */
export type PendingSshPrompt = SshPromptRequest & {
  reply?: { sending: boolean; failures: number };
};

export const useSshPromptStore = create<{ queue: PendingSshPrompt[] }>()(() => ({ queue: [] }));

/**
 * SSH passwords handed over for a connect (a `+ssh` URL's password: used for that session only,
 * never stored), by profile id. The connect's password question is answered with it instead of
 * being shown; each is used once.
 */
const handedOver = new Map<string, string>();
const sendingPreset = new Set<string>();

export function presetSshPassword(profileId: string, password: string): void {
  handedOver.set(profileId, password);
}

export function clearSshPassword(profileId: string): void {
  handedOver.delete(profileId);
}

/** Whether a round asks for the SSH password: the app's own question, or the server's one hidden
 * "Password:" prompt. */
export function isPasswordQuestion(r: SshPromptRequest): boolean {
  if (r.kind === "password") return true;
  return (
    r.kind === undefined &&
    r.prompts.length === 1 &&
    !r.prompts[0]!.echo &&
    /password/i.test(r.prompts[0]!.prompt)
  );
}

export function enqueueSshPrompt(request: SshPromptRequest): void {
  const { requestId } = request;
  if (
    sendingPreset.has(requestId) ||
    useSshPromptStore.getState().queue.some((r) => r.requestId === requestId)
  )
    return;
  const preset = handedOver.get(request.profileId);
  if (preset !== undefined && request.purpose === "connect" && isPasswordQuestion(request)) {
    handedOver.delete(request.profileId);
    sendingPreset.add(requestId);
    void ipc.connections.answerSshPrompt(requestId, [preset]).then(
      () => sendingPreset.delete(requestId),
      (error: unknown) => {
        if (!sendingPreset.delete(requestId)) return;
        logAnswerError(error);
        // Delivery failed while the server was still waiting. Offer a fresh manual answer.
        useSshPromptStore.setState((s) => ({
          queue: [...s.queue, { ...request, reply: { sending: false, failures: 1 } }],
        }));
      },
    );
    return;
  }
  useSshPromptStore.setState((s) => ({ queue: [...s.queue, request] }));
}

/** Removes a question from the queue (answered here, or no longer awaited by the backend). */
export function dropSshPrompt(requestId: string): void {
  sendingPreset.delete(requestId);
  useSshPromptStore.setState((s) =>
    s.queue.some((r) => r.requestId === requestId)
      ? { queue: s.queue.filter((r) => r.requestId !== requestId) }
      : s,
  );
}

function logAnswerError(err: unknown) {
  console.warn("[ssh] could not answer the SSH server's question", err);
}

/** Answers the active round (null cancels) and keeps it available if delivery fails. */
export function answerSshPrompt(requestId: string, answers: string[] | null): void {
  const [round, ...waiting] = useSshPromptStore.getState().queue;
  if (round?.requestId !== requestId || round.reply?.sending) return;
  const reply = { sending: true, failures: round.reply?.failures ?? 0 };
  useSshPromptStore.setState({ queue: [{ ...round, reply }, ...waiting] });
  void ipc.connections.answerSshPrompt(requestId, answers).then(
    () => dropSshPrompt(requestId),
    (err: unknown) => {
      const [current, ...rest] = useSshPromptStore.getState().queue;
      // A done event or owner cleanup may already have advanced the queue.
      if (current?.reply !== reply) return;
      logAnswerError(err);
      useSshPromptStore.setState({
        queue: [{ ...current, reply: { sending: false, failures: reply.failures + 1 } }, ...rest],
      });
    },
  );
}

/** Cancels a backend question nobody can show. */
export function cancelUnshownSshPrompt(requestId: string): void {
  void ipc.connections.answerSshPrompt(requestId, null).catch(() => {});
}

/** Cancels every queued question (the prompt host went away). */
export function cancelSshPrompts(): void {
  const pending = useSshPromptStore.getState().queue;
  const ids = [...sendingPreset, ...pending.map((r) => r.requestId)];
  sendingPreset.clear();
  if (pending.length > 0) useSshPromptStore.setState({ queue: [] });
  ids.forEach(cancelUnshownSshPrompt);
}

/** The server's question without its trailing colon: `Verification code: ` → `Verification code`. */
export function promptLabel(prompt: string): string {
  const text = prompt.trim().replace(/:\s*$/, "").trim();
  return text === "" ? "Answer" : text;
}
