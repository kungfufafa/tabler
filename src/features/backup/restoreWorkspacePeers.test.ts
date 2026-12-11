import { QueryClient } from "@tanstack/react-query";
import { waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { resetCommitStore, workspaceBusyReason } from "@/features/commit/store";
import { ipc } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { useConnectionsStore } from "@/stores/connections";
import { handleLocalRestoreWorkspaceRequest } from "./restoreWorkspaceBridge";
import { listenForRestoreWorkspacePeers } from "./restoreWorkspacePeers";

const request = { op: "pending-edits", profileId: "target", database: "reports" };

afterEach(() => {
  vi.restoreAllMocks();
  resetCommitStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
});

it("holds accepted peer edits until release and refuses a late check for the retired reservation", async () => {
  const listen = vi.spyOn(events, "listenWindowEvent");
  const id = "peer-connection";
  const reservationId = crypto.randomUUID();
  const qc = new QueryClient();
  useConnectionsStore.getState().add({
    connectionId: id,
    profileId: "target",
    name: "Target",
    color: null,
    driver: "postgres",
    serverVersion: "18",
    currentDatabase: "reports",
    currentUser: "tester",
    tunnel: null,
    readOnly: false,
  });
  const reply = vi.spyOn(ipc.windows, "replyRestoreWorkspacePeer").mockResolvedValue(true);
  const stop = listenForRestoreWorkspacePeers((request) =>
    handleLocalRestoreWorkspaceRequest(qc, request),
  );
  const check = { ...request, connectionIds: [id] };
  const ask = (request: unknown) => {
    const requestId = crypto.randomUUID();
    mockEmit("restore:workspace-request", { requestId, request });
    return requestId;
  };
  try {
    await Promise.all(listen.mock.results.map((call) => call.value));
    const ordinary = ask(check);
    await waitFor(() => expect(reply).toHaveBeenCalledWith(ordinary, { ok: true, value: [] }));
    expect(workspaceBusyReason(id)).toBeNull();

    const finalCheck = ask({ ...check, reservationId });
    await waitFor(() => expect(reply).toHaveBeenCalledWith(finalCheck, { ok: true, value: [] }));
    expect(workspaceBusyReason(id)).toMatch(/Restore/);

    mockEmit("restore:reservation-released", { reservationId });
    expect(workspaceBusyReason(id)).toBeNull();
    const late = ask({ ...check, reservationId });
    await waitFor(() =>
      expect(reply).toHaveBeenCalledWith(
        late,
        expect.objectContaining({ ok: false, error: expect.stringContaining("reservation") }),
      ),
    );
    expect(workspaceBusyReason(id)).toBeNull();
  } finally {
    stop();
    qc.clear();
  }
});

it("replies with local values or errors and never requests further peers", async () => {
  const listen = vi.spyOn(events, "listenWindowEvent");
  const reply = vi.spyOn(ipc.windows, "replyRestoreWorkspacePeer").mockResolvedValue(true);
  const broadcast = vi.spyOn(ipc.windows, "requestRestoreWorkspacePeers");
  const handle = vi
    .fn<(request: unknown) => Promise<unknown>>()
    .mockResolvedValueOnce(["customers"])
    .mockRejectedValueOnce(new Error("The workspace is locked."));
  const stop = listenForRestoreWorkspacePeers(handle);
  try {
    await listen.mock.results[0]?.value;
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    mockEmit("restore:workspace-request", { requestId: first, request });
    mockEmit("restore:workspace-request", { requestId: second, request });
    await waitFor(() => expect(reply).toHaveBeenCalledTimes(2));
    expect(reply).toHaveBeenCalledWith(first, { ok: true, value: ["customers"] });
    expect(reply).toHaveBeenCalledWith(second, { ok: false, error: "The workspace is locked." });
    expect(handle.mock.calls).toEqual([[request], [request]]);
    expect(broadcast).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("discards a local handler's result after cleanup", async () => {
  const listen = vi.spyOn(events, "listenWindowEvent");
  const reply = vi.spyOn(ipc.windows, "replyRestoreWorkspacePeer");
  let finish!: (value: unknown) => void;
  const pending = new Promise<unknown>((resolve) => (finish = resolve));
  const handle = vi.fn(() => pending);
  const stop = listenForRestoreWorkspacePeers(handle);
  try {
    await listen.mock.results[0]?.value;
    mockEmit("restore:workspace-request", { requestId: crypto.randomUUID(), request });
    await waitFor(() => expect(handle).toHaveBeenCalledOnce());

    stop();
    finish(["customers"]);
    await pending;
    await Promise.resolve();
    expect(reply).not.toHaveBeenCalled();

    mockEmit("restore:workspace-request", { requestId: crypto.randomUUID(), request });
    await Promise.resolve();
    expect(handle).toHaveBeenCalledOnce();
  } finally {
    stop();
    finish(null);
  }
});

it("unsubscribes a listener that registers after cleanup", async () => {
  let register!: (stop: events.Unlisten) => void;
  const registration = new Promise<events.Unlisten>((resolve) => (register = resolve));
  vi.spyOn(events, "listenWindowEvent").mockReturnValueOnce(registration);
  const unlisten = vi.fn();
  const handle = vi.fn();
  const stop = listenForRestoreWorkspacePeers(handle);

  stop();
  register(unlisten);
  await waitFor(() => expect(unlisten).toHaveBeenCalledOnce());
  expect(handle).not.toHaveBeenCalled();
});

it("keeps the browser mock single-workspace", async () => {
  await expect(ipc.windows.requestRestoreWorkspacePeers(request)).resolves.toEqual([]);
  await expect(
    ipc.windows.replyRestoreWorkspacePeer(crypto.randomUUID(), { ok: true, value: [] }),
  ).resolves.toBe(false);
});
