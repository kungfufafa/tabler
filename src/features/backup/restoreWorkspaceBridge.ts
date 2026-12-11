import type { QueryClient } from "@tanstack/react-query";
import { useLockStore } from "@/features/lock/store";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { refreshRestoredDatabase } from "./store";
import {
  checkLocalRestoreEdits,
  pendingRestoreEdits,
  type RestoreWorkspaceTarget,
} from "./restoreWorkspaceState";

export type RestoreTargetProfile = Pick<ConnectionProfile, "id" | "driver"> & {
  wholeProfile?: true;
};
export type ResolvedRestoreTarget = RestoreTargetProfile & RestoreWorkspaceTarget;

export interface RestoreWorkspace {
  checkPendingEdits: (
    profile: ResolvedRestoreTarget,
    database: string,
    signal?: AbortSignal,
    reservationId?: string,
  ) => Promise<string[]>;
  refreshRestoredDatabase: (profile: ResolvedRestoreTarget, database: string) => Promise<void>;
}

type RestoreWorkspaceRequest = {
  op: "pending-edits" | "refresh-target";
  profileId: string;
  database: string;
  reservationId?: string;
} & RestoreWorkspaceTarget;

function isRestoreWorkspaceRequest(request: unknown): request is RestoreWorkspaceRequest {
  if (!request || typeof request !== "object") return false;
  const value = request as Partial<RestoreWorkspaceRequest>;
  return (
    (value.op === "pending-edits" || value.op === "refresh-target") &&
    typeof value.profileId === "string" &&
    value.profileId.trim().length > 0 &&
    typeof value.database === "string" &&
    value.database.trim().length > 0 &&
    (value.wholeProfile === undefined || value.wholeProfile === true) &&
    (value.reservationId === undefined ||
      (value.op === "pending-edits" &&
        typeof value.reservationId === "string" &&
        value.reservationId.length > 0)) &&
    Array.isArray(value.connectionIds) &&
    Array.from(value.connectionIds).every(
      (id: unknown) => typeof id === "string" && id.trim().length > 0,
    )
  );
}

function checkWorkspaceUnlocked() {
  if (useLockStore.getState().status === "locked")
    throw new Error("Unlock Tabler before restoring into this database.");
}

/** Reads or refreshes this renderer only. Each workspace answers the coordinator independently. */
export async function handleLocalRestoreWorkspaceRequest(
  qc: QueryClient,
  request: unknown,
): Promise<unknown> {
  if (!isRestoreWorkspaceRequest(request)) throw new Error("Invalid Restore workspace request.");
  if (request.op === "pending-edits") {
    checkWorkspaceUnlocked();
    return request.reservationId
      ? checkLocalRestoreEdits(request, request.database, request.reservationId)
      : pendingRestoreEdits(request, request.database);
  }
  await refreshRestoredDatabase(qc, request, request.database);
  return null;
}

function stagedTables(value: unknown): string[] {
  if (!Array.isArray(value) || value.some((table: unknown) => typeof table !== "string"))
    throw new Error("The workspace returned an invalid staged edits response.");
  return value;
}

function confirmWorkspaceRefresh(value: unknown): void {
  if (value !== null) throw new Error("The workspace could not confirm the schema refresh.");
}

function peerValue(reply: unknown): unknown {
  if (reply && typeof reply === "object" && "ok" in reply) {
    if (reply.ok === true && "value" in reply) return reply.value;
    if (reply.ok === false && "error" in reply && typeof reply.error === "string")
      throw new Error(reply.error);
  }
  throw new Error("A workspace returned an invalid restore response.");
}

async function requestPeerValues(
  request: RestoreWorkspaceRequest,
  signal?: AbortSignal,
): Promise<unknown[]> {
  signal?.throwIfAborted();
  const pending = ipc.windows.requestRestoreWorkspacePeers(request);
  // The native request expires independently. Cancel releases the renderer immediately.
  const replies = await (signal
    ? new Promise<unknown[]>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        void pending.then(resolve, reject).then(() => signal.removeEventListener("abort", onAbort));
      })
    : pending);
  signal?.throwIfAborted();
  return replies.map(peerValue);
}

/** Inline operations already check and refresh their own renderer. */
export const otherRestoreWorkspaces: RestoreWorkspace = {
  async checkPendingEdits(profile, database, signal, reservationId) {
    const replies = await requestPeerValues(
      {
        op: "pending-edits",
        profileId: profile.id,
        database,
        connectionIds: profile.connectionIds,
        ...(profile.wholeProfile ? { wholeProfile: true } : {}),
        ...(reservationId ? { reservationId } : {}),
      },
      signal,
    );
    return replies.flatMap(stagedTables);
  },
  async refreshRestoredDatabase(profile, database) {
    const replies = await requestPeerValues({
      op: "refresh-target",
      profileId: profile.id,
      database,
      connectionIds: profile.connectionIds,
      ...(profile.wholeProfile ? { wholeProfile: true } : {}),
    });
    replies.forEach(confirmWorkspaceRefresh);
  },
};

/** The owner checks its own state and coordinates the other workspaces for the native child. */
export async function handleRestoreWorkspaceRequest(
  qc: QueryClient,
  request: unknown,
): Promise<unknown> {
  if (!isRestoreWorkspaceRequest(request)) throw new Error("Invalid Restore workspace request.");
  const local = handleLocalRestoreWorkspaceRequest(qc, request);
  if (request.op === "pending-edits") {
    const held = stagedTables(await local);
    if (held.length) return held;
    const replies = await requestPeerValues(request);
    checkWorkspaceUnlocked();
    const current = pendingRestoreEdits(request, request.database);
    return [...new Set([...current, ...replies.flatMap(stagedTables)])];
  }

  const outcomes = await Promise.allSettled([
    local.then(confirmWorkspaceRefresh),
    requestPeerValues(request).then((replies) => replies.forEach(confirmWorkspaceRefresh)),
  ]);
  for (const outcome of outcomes) if (outcome.status === "rejected") throw outcome.reason;
  return null;
}

/** The operation window exchanges a target identity and the workspace's response. */
export function restoreWorkspaceClient(
  requestOwner: (request: unknown, signal?: AbortSignal) => Promise<unknown>,
): RestoreWorkspace {
  return {
    async checkPendingEdits(profile, database, signal, reservationId) {
      const tables = await requestOwner(
        {
          op: "pending-edits",
          profileId: profile.id,
          database,
          connectionIds: profile.connectionIds,
          ...(profile.wholeProfile ? { wholeProfile: true } : {}),
          ...(reservationId ? { reservationId } : {}),
        } satisfies RestoreWorkspaceRequest,
        signal,
      );
      return stagedTables(tables);
    },
    async refreshRestoredDatabase(profile, database) {
      const result = await requestOwner({
        op: "refresh-target",
        profileId: profile.id,
        database,
        connectionIds: profile.connectionIds,
        ...(profile.wholeProfile ? { wholeProfile: true } : {}),
      } satisfies RestoreWorkspaceRequest);
      confirmWorkspaceRefresh(result);
    },
  };
}
