import { QueryClient } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import {
  BACKUP_WORKSPACE_TIMEOUT_MS,
  listenForBackupWorkspace,
  openBackupWorkspace,
} from "./backupWorkspace";

const child = "backup-test";
const target = {
  id: "p-local-pg",
  driver: "postgres",
  connectionIds: ["owner-connection"],
} as const;

function delayedListener() {
  let enable!: () => void;
  const gate = new Promise<void>((resolve) => (enable = resolve));
  const original = events.listenWindowEvent;
  const stop = vi.fn();
  vi.spyOn(events, "listenWindowEvent").mockImplementationOnce(async (name, handler) => {
    await gate;
    const unlisten = await original(name, handler);
    return () => {
      stop();
      unlisten();
    };
  });
  return { enable, stop };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
});

it("waits for the reply listener and accepts only the matching Backup child and request", async () => {
  const { enable } = delayedListener();
  const send = vi.spyOn(ipc.windows, "backupMessage").mockResolvedValue(undefined);
  const client = openBackupWorkspace(child);
  try {
    const result = client.workspace.checkPendingEdits(target, "reports");
    expect(send).not.toHaveBeenCalled();
    enable();
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    const [, request] = send.mock.calls[0]!;
    expect(request).toMatchObject({
      type: "workspace-request",
      request: {
        op: "pending-edits",
        profileId: target.id,
        database: "reports",
        connectionIds: target.connectionIds,
      },
    });
    const { requestId } = request as { requestId: string };
    const reply = { type: "workspace-reply", requestId, ok: true };
    mockEmit("backup:message", { child: "backup-other", message: { ...reply, value: ["other"] } });
    mockEmit("backup:message", {
      child,
      message: { ...reply, requestId: crypto.randomUUID(), value: ["old"] },
    });
    mockEmit("backup:message", { child, message: { ...reply, value: ["users"] } });
    await expect(result).resolves.toEqual(["users"]);

    const malformed = client.workspace.checkPendingEdits(target, "reports");
    const rejected = expect(malformed).rejects.toThrow("invalid reply");
    await waitFor(() => expect(send).toHaveBeenCalledTimes(2));
    const [, next] = send.mock.calls[1]!;
    mockEmit("backup:message", {
      child,
      message: { ...reply, requestId: (next as { requestId: string }).requestId },
    });
    await rejected;
  } finally {
    client.close();
  }
});

it("never dispatches timed-out or aborted requests and releases a late listener after close", async () => {
  const { enable, stop } = delayedListener();
  const send = vi.spyOn(ipc.windows, "backupMessage").mockResolvedValue(undefined);
  const client = openBackupWorkspace(child);
  try {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const timedOut = expect(client.workspace.checkPendingEdits(target, "reports")).rejects.toThrow(
      "workspace did not respond",
    );
    await vi.advanceTimersByTimeAsync(BACKUP_WORKSPACE_TIMEOUT_MS);
    await timedOut;

    const controller = new AbortController();
    const aborted = expect(
      client.workspace.checkPendingEdits(target, "reports", controller.signal),
    ).rejects.toMatchObject({ name: "AbortError" });
    controller.abort();
    await aborted;

    const closed = expect(client.workspace.checkPendingEdits(target, "reports")).rejects.toThrow(
      "workspace that opened",
    );
    client.close();
    await closed;
    await expect(client.workspace.checkPendingEdits(target, "reports")).rejects.toThrow(
      "workspace that opened",
    );

    vi.useRealTimers();
    enable();
    await waitFor(() => expect(stop).toHaveBeenCalledOnce());
    expect(send).not.toHaveBeenCalled();
  } finally {
    client.close();
    enable();
  }
});

it("exchanges staged-edit checks and schema updates with the registered owner service", async () => {
  const database = "reports";
  const info: ConnectionInfo = {
    connectionId: "owner-connection",
    profileId: "same-server-alias",
    name: "Workspace Postgres",
    color: null,
    driver: target.driver,
    serverVersion: "17",
    currentDatabase: database,
    currentUser: null,
    tunnel: null,
    readOnly: false,
  };
  useConnectionsStore.getState().add(info);
  const ownerTab = useTabsStore
    .getState()
    .openTable(info.connectionId, { schema: "public", name: "customers" });
  useTableTabsStore.getState().update(ownerTab, {
    staging: insertRow(emptyStaging(), "new:0", []),
  });
  const qc = new QueryClient();
  const schemas = schemaKeys.schemas(info.connectionId);
  qc.setQueryData(schemas, []);
  const invalidate = vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
  const send = vi.spyOn(ipc.windows, "backupMessage").mockImplementation(async (peer, message) => {
    mockEmit("backup:message", { child: peer, message });
  });
  const stop = listenForBackupWorkspace(qc);
  const client = openBackupWorkspace(child);
  try {
    await expect(client.workspace.checkPendingEdits(target, database)).resolves.toEqual([
      "customers",
    ]);
    await expect(
      client.workspace.refreshRestoredDatabase(target, database),
    ).resolves.toBeUndefined();
    expect(invalidate).toHaveBeenCalledExactlyOnceWith(info.connectionId);
    expect(qc.getQueryState(schemas)?.isInvalidated).toBe(true);
    expect(send.mock.calls.map(([peer]) => peer)).toEqual([child, child, child, child]);
  } finally {
    client.close();
    stop();
    qc.clear();
  }
});
