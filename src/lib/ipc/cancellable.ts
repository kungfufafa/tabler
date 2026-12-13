import { IpcError, invoke } from "./transport";

/** How often, and how many times, a cancel that found nothing to cancel yet is sent again. */
const RETRY_MS = 500;
const RETRIES = 6;

/** What a load abandoned or stopped by the user rejects with (`ErrorPayload.code`). */
export const CANCELLED = "CANCELLED";

/** Whether `err` is a load that was cancelled (stopped by the user or abandoned). */
export function isCancelled(err: unknown): boolean {
  return (
    !!err &&
    typeof err === "object" &&
    "code" in err &&
    (err as { code: unknown }).code === CANCELLED
  );
}

/**
 * Runs a read under a fresh query id, so `signal` can cancel it the way the SQL editor's Stop
 * cancels a run: aborting sends `cancel_query` for the id (registered by the backend for the
 * command) and rejects at once with `CANCELLED`, so the caller stops waiting even where the
 * driver cannot interrupt the statement (the result is then dropped when it arrives).
 *
 * The cancel can reach the backend before the command registered the id; it is sent again every
 * half second (a few times) until the command ends. Without a `signal`, `call` gets no id.
 */
export function cancellable<T>(
  connectionId: string,
  signal: AbortSignal | undefined,
  call: (queryId: string | null) => Promise<T>,
): Promise<T> {
  if (!signal) return call(null);
  if (signal.aborted) return Promise.reject(cancelled());
  const queryId = crypto.randomUUID();
  const running = call(queryId);
  let settled = false;
  let onAbort = () => {};
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => {
      sendCancel(connectionId, queryId, () => settled);
      reject(cancelled());
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  const finish = () => {
    settled = true;
    signal.removeEventListener("abort", onAbort);
  };
  running.then(finish, finish);
  return Promise.race([running, aborted]);
}

function cancelled(): IpcError {
  return new IpcError({ code: CANCELLED, message: "Load cancelled" });
}

function sendCancel(connectionId: string, queryId: string, settled: () => boolean): void {
  let sent = 0;
  const attempt = () => {
    if (settled() || sent >= RETRIES) return;
    sent += 1;
    invoke<void>("cancel_query", { connectionId, queryId }).catch(() => {});
    setTimeout(attempt, RETRY_MS);
  };
  attempt();
}
