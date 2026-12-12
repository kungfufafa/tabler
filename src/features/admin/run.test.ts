import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { ipc, type AdminDdl, type AdminResult } from "@/lib/ipc";
import { runAdminDdl } from "./run";

const guard = vi.hoisted(() => vi.fn<() => Promise<boolean>>());
vi.mock("@/features/safety/guard", () => ({ guardExecution: guard }));

const connectionId = "sync-target";
const op: AdminDdl = {
  op: "createDatabase",
  name: "new_target",
  encoding: null,
  collation: null,
  template: null,
};
const result: AdminResult = {
  executed: ['CREATE DATABASE "new_target"'],
  failedIndex: null,
  error: null,
  durationMs: 1,
};

function setup() {
  const qc = new QueryClient();
  const apply = vi.spyOn(ipc.admin, "applyDdl").mockResolvedValue(result);
  const invalidate = vi.spyOn(qc, "invalidateQueries");
  return { qc, apply, invalidate };
}

beforeEach(() => {
  guard.mockReset().mockResolvedValue(true);
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("runAdminDdl", () => {
  it("honors an aborted signal before asking for confirmation", async () => {
    const { qc, apply, invalidate } = setup();
    const controller = new AbortController();
    controller.abort();

    await expect(runAdminDdl(qc, connectionId, op, controller.signal)).resolves.toEqual({
      status: "cancelled",
    });
    expect(guard).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("skips CREATE if the signal aborts before the user confirms", async () => {
    const { qc, apply, invalidate } = setup();
    const controller = new AbortController();
    let approve!: (allowed: boolean) => void;
    guard.mockReturnValueOnce(new Promise((resolve) => (approve = resolve)));

    const outcome = runAdminDdl(qc, connectionId, op, controller.signal);
    expect(guard).toHaveBeenCalledExactlyOnceWith(
      connectionId,
      { kind: "operation", label: "Create database new_target", write: true },
      controller.signal,
    );
    controller.abort();
    approve(true);

    await expect(outcome).resolves.toEqual({ status: "cancelled" });
    expect(apply).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("skips CREATE when Safe Mode declines", async () => {
    const { qc, apply, invalidate } = setup();
    guard.mockResolvedValueOnce(false);

    await expect(runAdminDdl(qc, connectionId, op)).resolves.toEqual({ status: "cancelled" });
    expect(apply).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("refreshes databases after an ordinary CREATE with no signal", async () => {
    const { qc, apply, invalidate } = setup();
    await expect(runAdminDdl(qc, connectionId, op)).resolves.toEqual({ status: "done", result });

    expect(guard).toHaveBeenCalledWith(connectionId, {
      kind: "operation",
      label: "Create database new_target",
      write: true,
    });
    expect(apply).toHaveBeenCalledExactlyOnceWith(connectionId, op);
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({
      queryKey: schemaKeys.databases(connectionId),
    });
  });

  it("returns and refreshes a CREATE that succeeds after the signal aborts", async () => {
    const { qc, apply, invalidate } = setup();
    const controller = new AbortController();
    let finish!: (value: AdminResult) => void;
    const response = new Promise<AdminResult>((resolve) => (finish = resolve));
    const dispatched = new Promise<void>((resolve) => {
      apply.mockImplementationOnce(() => {
        resolve();
        return response;
      });
    });

    const outcome = runAdminDdl(qc, connectionId, op, controller.signal);
    await dispatched;
    controller.abort();
    expect(invalidate).not.toHaveBeenCalled();
    finish(result);

    await expect(outcome).resolves.toEqual({ status: "done", result });
    expect(invalidate).toHaveBeenCalledExactlyOnceWith({
      queryKey: schemaKeys.databases(connectionId),
    });
  });

  it("allows a live workspace check after approval to stop CREATE", async () => {
    const { qc, apply, invalidate } = setup();
    const beforeDispatch = vi.fn(async () => {
      expect(guard).toHaveBeenCalledOnce();
      throw new Error("The workspace has pending edits.");
    });

    await expect(
      runAdminDdl(qc, connectionId, op, undefined, beforeDispatch),
    ).resolves.toMatchObject({
      status: "failed",
      error: { message: "The workspace has pending edits." },
    });
    expect(beforeDispatch).toHaveBeenCalledOnce();
    expect(apply).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });

  it("skips CREATE if Cancel arrives while the live workspace check is pending", async () => {
    const { qc, apply, invalidate } = setup();
    const controller = new AbortController();
    let reply!: () => void;
    let check!: () => void;
    const replied = new Promise<void>((resolve) => (reply = resolve));
    const checking = new Promise<void>((resolve) => (check = resolve));
    const beforeDispatch = async () => {
      check();
      await replied;
    };

    const outcome = runAdminDdl(qc, connectionId, op, controller.signal, beforeDispatch);
    await checking;
    controller.abort();
    reply();

    await expect(outcome).resolves.toEqual({ status: "cancelled" });
    expect(apply).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
  });
});
