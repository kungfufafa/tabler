import type { QueryClient } from "@tanstack/react-query";
import { ipc } from "@/lib/ipc";
import { listenWindowEvent, type Unlisten } from "@/lib/ipc/events";
import { BACKUP_WINDOW_PREFIX } from "@/lib/windowKind";
import {
  handleRestoreWorkspaceRequest,
  restoreWorkspaceClient,
  type RestoreWorkspace,
} from "./restoreWorkspaceBridge";

export const BACKUP_WORKSPACE_TIMEOUT_MS = 5000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type MessageEnvelope = Record<string, unknown> & { type: string; requestId: string };

function envelope(message: unknown): MessageEnvelope | null {
  if (!message || typeof message !== "object") return null;
  const value = message as Partial<MessageEnvelope>;
  return typeof value.type === "string" &&
    typeof value.requestId === "string" &&
    UUID.test(value.requestId)
    ? (value as MessageEnvelope)
    : null;
}

function unavailable() {
  return new Error("The workspace that opened this Backup or Restore window is unavailable.");
}

/** The native child uses its registered owner while preserving local form and job state. */
export function openBackupWorkspace(child: string): {
  workspace: RestoreWorkspace;
  close: () => void;
} {
  const pending = new Map<
    string,
    { resolve: (value: unknown) => void; reject: (error: unknown) => void }
  >();
  let stopped = !child.startsWith(BACKUP_WINDOW_PREFIX);
  let unlisten: Unlisten | undefined;
  const close = () => {
    if (stopped) return;
    stopped = true;
    unlisten?.();
    for (const waiter of pending.values()) waiter.reject(unavailable());
  };
  const ready = stopped
    ? Promise.resolve()
    : listenWindowEvent("backup:message", (event) => {
        if (stopped || event.child !== child) return;
        const message = envelope(event.message);
        if (message?.type !== "workspace-reply") return;
        const waiter = pending.get(message.requestId);
        if (!waiter) return;
        if (message.ok === true && "value" in message) waiter.resolve(message.value);
        else if (message.ok === false && typeof message.error === "string")
          waiter.reject(new Error(message.error));
        else waiter.reject(new Error("The workspace returned an invalid reply."));
      }).then((stop) => {
        if (stopped) stop();
        else unlisten = stop;
      }, close);

  const requestOwner = (request: unknown, signal?: AbortSignal): Promise<unknown> =>
    new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(signal.reason);
        return;
      }
      if (stopped) {
        reject(unavailable());
        return;
      }
      const requestId = crypto.randomUUID();
      const clear = () => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        pending.delete(requestId);
      };
      const fail = (error: unknown) => {
        clear();
        reject(error);
      };
      const abort = () => fail(signal?.reason);
      const timer = setTimeout(
        () => fail(new Error("The workspace did not respond.")),
        BACKUP_WORKSPACE_TIMEOUT_MS,
      );
      pending.set(requestId, {
        resolve: (value) => {
          clear();
          resolve(value);
        },
        reject: fail,
      });
      signal?.addEventListener("abort", abort, { once: true });
      void ready
        .then(() => {
          if (pending.has(requestId))
            return ipc.windows.backupMessage(child, {
              type: "workspace-request",
              requestId,
              request,
            });
        })
        .catch(fail);
    });

  return { workspace: restoreWorkspaceClient(requestOwner), close };
}

/** The backend routes these events only between a Backup child and its registered workspace. */
export function listenForBackupWorkspace(qc: QueryClient): Unlisten {
  const processing = new Set<string>();
  let stopped = false;
  let unlisten: Unlisten | undefined;
  void listenWindowEvent("backup:message", ({ child, message: payload }) => {
    if (stopped || !child.startsWith(BACKUP_WINDOW_PREFIX)) return;
    const message = envelope(payload);
    if (message?.type !== "workspace-request" || !("request" in message)) return;
    const { requestId, request } = message;
    const key = `${child}:${requestId}`;
    if (processing.has(key)) return;
    processing.add(key);
    const reply = (result: { ok: true; value: unknown } | { ok: false; error: string }) => {
      if (!stopped)
        return ipc.windows.backupMessage(child, { type: "workspace-reply", requestId, ...result });
    };
    void handleRestoreWorkspaceRequest(qc, request)
      .then(
        (value) => reply({ ok: true, value }),
        (error: unknown) =>
          reply({
            ok: false,
            error: error instanceof Error ? error.message : unavailable().message,
          }),
      )
      .catch(() => undefined)
      .finally(() => processing.delete(key));
  })
    .then((stop) => {
      if (stopped) stop();
      else unlisten = stop;
    })
    .catch(() => undefined);

  return () => {
    stopped = true;
    unlisten?.();
  };
}
