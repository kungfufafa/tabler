const queueByOwner = new Map<string, Promise<void>>();

/** Reserve the owner across both native modal transports until its teardown finishes. */
export async function acquireNativeModalTurn(
  owner: string,
  signal?: AbortSignal,
): Promise<(() => void) | null> {
  if (signal?.aborted) return null;

  const previous = queueByOwner.get(owner) ?? Promise.resolve();
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => (releaseTurn = resolve));
  const queued = previous.then(() => turn);
  queueByOwner.set(owner, queued);
  void queued.then(() => {
    if (queueByOwner.get(owner) === queued) queueByOwner.delete(owner);
  });

  let onAbort!: () => void;
  const cancelled = new Promise<void>((resolve) => (onAbort = resolve));
  signal?.addEventListener("abort", onAbort, { once: true });
  await Promise.race([previous, cancelled]);
  signal?.removeEventListener("abort", onAbort);
  if (signal?.aborted) {
    releaseTurn();
    return null;
  }
  return releaseTurn;
}

/** A startup phase can finish, be cancelled, or be checked through native state at its deadline. */
export async function waitForNativeModalStartup(
  phase: Promise<void>,
  result: Promise<unknown>,
  timeoutMs: number,
  errorMessage: string,
  confirmStarted?: () => Promise<boolean>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      phase.then(() => true),
      result.then(() => false),
      new Promise<boolean>((resolve, reject) => {
        timer = setTimeout(() => {
          const fail = () => reject(new Error(errorMessage));
          if (!confirmStarted) {
            fail();
            return;
          }
          // A missing visibility reply cannot tell us that the child is hidden. Keep waiting
          // for the native phase or the child's result instead of discarding a possible draft.
          void Promise.resolve()
            .then(confirmStarted)
            .then(
              (started) => (started ? resolve(true) : fail()),
              () => undefined,
            );
        }, timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** An abandoned child is still hidden. Its late creation must not hold the owner's queue. */
export function discardPendingNativeModal(
  child: { destroy: () => Promise<void> },
  created: Promise<void>,
  isDestroyed: () => boolean,
): void {
  let closed = false;
  const destroy = () => {
    if (closed || isDestroyed()) return;
    return child.destroy().then(
      () => {
        closed = true;
      },
      () => undefined,
    );
  };
  void destroy();
  void created.then(destroy, () => undefined);
}
