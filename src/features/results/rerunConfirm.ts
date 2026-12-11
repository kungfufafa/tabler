import { create } from "zustand";

/**
 * The answer to a result discard prompt. Running can also commit first. Cancel, Escape and
 * replacement by a newer question resolve with false.
 */
export type RerunAnswer = "commit" | "discard" | false;

/**
 * `RerunConfirmDialog` asks before a rerun replaces staged edits or Unpin removes them.
 */
export interface RerunConfirmRequest {
  id: number;
  tabId: string;
  operation: "run" | "unpin";
  /** Staged changes the operation would discard. */
  count: number;
  resolve: (answer: RerunAnswer) => void;
}

export const useRerunConfirmStore = create<{ request: RerunConfirmRequest | null }>()(() => ({
  request: null,
}));

let nextRequestId = 0;

/** Asks; resolves with the button chosen. A newer question cancels an older one. */
export function confirmRerunDiscard(tabId: string, count: number): Promise<RerunAnswer> {
  return confirmResultDiscard(tabId, count, "run");
}

/** Asks before removing an edited pin. Leaving its pane cancels the question. */
export function confirmUnpinDiscard(
  tabId: string,
  count: number,
  signal: AbortSignal,
): Promise<RerunAnswer> {
  return confirmResultDiscard(tabId, count, "unpin", signal);
}

function confirmResultDiscard(
  tabId: string,
  count: number,
  operation: RerunConfirmRequest["operation"],
  signal?: AbortSignal,
): Promise<RerunAnswer> {
  if (signal?.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const cancel = () => answerRerunConfirm(false, request);
    const request: RerunConfirmRequest = {
      id: ++nextRequestId,
      tabId,
      operation,
      count,
      resolve: (answer) => {
        signal?.removeEventListener("abort", cancel);
        resolve(answer);
      },
    };
    useRerunConfirmStore.getState().request?.resolve(false);
    signal?.addEventListener("abort", cancel, { once: true });
    useRerunConfirmStore.setState({ request });
  });
}

/** Answers the given question while it is still open. */
export function answerRerunConfirm(
  answer: RerunAnswer,
  request = useRerunConfirmStore.getState().request,
): void {
  if (!request || useRerunConfirmStore.getState().request !== request) return;
  useRerunConfirmStore.setState({ request: null });
  request.resolve(answer);
}
