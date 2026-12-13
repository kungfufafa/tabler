import { releaseRestoreEdits } from "@/features/commit/store";
import { ipc, toIpcError } from "@/lib/ipc";
import { listenWindowEvent, type Unlisten } from "@/lib/ipc/events";

type PeerResponse = { ok: true; value: unknown } | { ok: false; error: string };

/** Answers from this workspace only, using the backend's request ID to route the reply. */
export function listenForRestoreWorkspacePeers(
  handle: (request: unknown) => Promise<unknown>,
): Unlisten {
  let closed = false;
  const listeners: Unlisten[] = [];
  const remember = (stop: Unlisten) => {
    if (closed) stop();
    else listeners.push(stop);
  };

  const requests = listenWindowEvent("restore:workspace-request", ({ requestId, request }) => {
    const reply = (response: PeerResponse) => {
      if (!closed) return ipc.windows.replyRestoreWorkspacePeer(requestId, response);
    };
    void releaseReady
      .then(() => {
        if (!closed) return handle(request);
      })
      .then(
        (value) => reply({ ok: true, value }),
        (error: unknown) => reply({ ok: false, error: toIpcError(error).message }),
      )
      .catch(() => undefined);
  });
  const releaseReady = listenWindowEvent("restore:reservation-released", ({ reservationId }) => {
    if (!closed) releaseRestoreEdits(reservationId);
  }).then(remember);
  void requests.then(remember).catch(() => undefined);
  void releaseReady.catch(() => undefined);

  return () => {
    if (closed) return;
    closed = true;
    for (const stop of listeners) stop();
  };
}
