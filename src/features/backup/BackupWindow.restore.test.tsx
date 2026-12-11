import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { BackupWindow } from "./BackupWindow";
import * as safety from "./guard";
import { handleRestoreWorkspaceRequest, restoreWorkspaceClient } from "./restoreWorkspaceBridge";
import { resetBackupStore, useBackupStore } from "./store";

const native = vi.hoisted(() => ({
  show: vi.fn(),
  setFocus: vi.fn(),
  close: vi.fn(),
  onCloseRequested: vi.fn(),
}));
const owner = vi.hoisted(() => ({ check: vi.fn(), refresh: vi.fn(), close: vi.fn() }));
const toast = vi.hoisted(() => ({
  error: vi.fn(),
  warning: vi.fn(),
  success: vi.fn(),
  message: vi.fn(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => native }));
vi.mock("@/lib/windowKind", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/windowKind")>()),
  currentWindowLabel: () => "backup-test",
}));
vi.mock("./backupWorkspace", () => ({
  openBackupWorkspace: () => ({
    workspace: { checkPendingEdits: owner.check, refreshRestoredDatabase: owner.refresh },
    close: owner.close,
  }),
}));
vi.mock("sonner", () => ({ toast }));

const target = { id: "p-local-pg", driver: "postgres", connectionIds: [] } as const;
const initial = { mode: "restore", profileId: target.id, database: "analytics" } as const;
const result = { path: "/tmp/app.dump", bytes: 10, durationMs: 5, errors: 0 };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

beforeAll(async () => {
  await ipc.profiles.list();
});

beforeEach(() => {
  resetBackupStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  native.show.mockReset().mockResolvedValue(undefined);
  native.setFocus.mockReset().mockResolvedValue(undefined);
  native.close.mockReset().mockResolvedValue(undefined);
  native.onCloseRequested.mockReset().mockResolvedValue(() => undefined);
  owner.check.mockReset().mockResolvedValue([]);
  owner.refresh.mockReset().mockResolvedValue(undefined);
  owner.close.mockClear();
  Object.values(toast).forEach((method) => method.mockReset());
  vi.spyOn(ipc.backup, "restoreConnections").mockResolvedValue([]);
});

afterEach(() => vi.restoreAllMocks());

async function startRestore() {
  vi.spyOn(ipc.windows, "takeBackupRequest").mockResolvedValue(initial);
  vi.spyOn(window, "prompt").mockReturnValue(result.path);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <QueryClientProvider client={client}>
      <BackupWindow />
    </QueryClientProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: /Choose File/ }));
  const start = screen.getByRole("button", { name: /Start Restore/ });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  return view;
}

function routeToWorkspaceOwner() {
  const queryClient = new QueryClient();
  const workspace = restoreWorkspaceClient((request) =>
    handleRestoreWorkspaceRequest(queryClient, request),
  );
  owner.check.mockImplementation(workspace.checkPendingEdits);
  owner.refresh.mockImplementation(workspace.refreshRestoredDatabase);
  return queryClient;
}

it.each(["Back", "Sync Database"] as const)(
  "keeps the canceled Restore output and focuses %s",
  async (focus) => {
    const user = userEvent.setup();
    const finishing = deferred<typeof result>();
    const run = vi
      .spyOn(ipc.backup, "runPreparedRestore")
      .mockImplementationOnce((request, event) => {
        event({ event: "started", data: { command: "pg_restore", path: request.path } });
        event({ event: "log", data: { lines: [{ stream: "stdout", text: "Restoring intake" }] } });
        return finishing.promise;
      })
      .mockResolvedValueOnce(result);
    const cancel = vi.spyOn(ipc.backup, "cancel").mockResolvedValue(undefined);
    await startRestore();

    const stop = await screen.findByRole("button", { name: "Cancel Restore" });
    stop.focus();
    await user.keyboard("{Enter}");
    expect(stop).toBeDisabled();
    expect(cancel).toHaveBeenCalledOnce();
    const header = screen.getByRole("button", { name: "Sync Database" });
    if (focus === "Sync Database") header.focus();
    await act(async () => finishing.reject({ code: "CANCELLED", message: "query cancelled" }));

    await waitFor(() => expect(useBackupStore.getState().run?.status).not.toBe("running"));
    const back = screen.getByRole("button", { name: "Back" });
    expect(screen.queryByRole("button", { name: /Start Restore/ })).not.toBeInTheDocument();
    expect(screen.getByRole("log", { name: "Output" })).toHaveTextContent("Restoring intake");
    expect(screen.getByRole("button", { name: "Copy Output" })).toBeEnabled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Restore canceled. Check the target database for partial changes.",
    );
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The server may still be running a statement.",
    );
    expect(toast.warning).not.toHaveBeenCalled();
    expect(focus === "Sync Database" ? header : back).toHaveFocus();
    expect(run).toHaveBeenCalledOnce();
    expect(native.close).not.toHaveBeenCalled();
    if (focus === "Back") {
      expect(fireEvent.keyDown(back, { key: "Enter", repeat: true })).toBe(false);
      await user.keyboard("{Enter}");
      const next = await screen.findByRole("button", { name: /Start Restore/ });
      expect(next).toHaveFocus();
      expect(screen.getByText(/Restores app\.dump into/)).toHaveTextContent(
        "Restores app.dump into analytics",
      );
      expect(screen.getByRole("alert")).toHaveTextContent("Check the target database");
      expect(fireEvent.keyDown(next, { key: "Enter", repeat: true })).toBe(false);
      expect(run).toHaveBeenCalledOnce();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(run).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[1]?.[0]).toMatchObject({ database: "analytics", path: result.path });
    }
  },
);

it.each(["staged rows", "unavailable"])(
  "refuses standalone Restore when the owner reports %s",
  async (state) => {
    if (state === "staged rows") owner.check.mockResolvedValueOnce(["orders", "orders"]);
    else owner.check.mockRejectedValueOnce(new Error("The owner closed"));
    const guard = vi.spyOn(safety, "guardJob");
    const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockResolvedValue(result);
    await startRestore();

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not start Restore", {
        description:
          state === "staged rows"
            ? "Commit or discard pending edits in orders before restoring analytics."
            : "The owner closed",
      }),
    );
    expect(useConnectionsStore.getState().order).toEqual([]);
    expect(owner.check).toHaveBeenCalledExactlyOnceWith(
      target,
      "analytics",
      expect.any(AbortSignal),
    );
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(native.close).not.toHaveBeenCalled();
  },
);

it("releases a late reservation after the native Restore form is closed", async () => {
  const { updatedAt } = await ipc.profiles.get(target.id);
  const reservation = deferred<string>();
  const reserve = vi.spyOn(ipc.backup, "reserveRestore").mockReturnValueOnce(reservation.promise);
  const release = vi
    .spyOn(ipc.backup, "releaseRestore")
    .mockRejectedValue(new Error("Window retired"));
  const guard = vi.spyOn(safety, "guardJob");
  const run = vi.spyOn(ipc.backup, "runPreparedRestore");
  await startRestore();

  try {
    await waitFor(() =>
      expect(reserve).toHaveBeenCalledExactlyOnceWith(target.id, "analytics", false, updatedAt),
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    await act(async () => reservation.resolve("late-reservation"));

    expect(release).toHaveBeenCalledExactlyOnceWith("late-reservation");
    expect(owner.check).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.warning).not.toHaveBeenCalled();
  } finally {
    await act(async () => reservation.resolve("late-reservation"));
  }
});

it("ignores a late clear owner reply after the Restore form closes", async () => {
  const waiting = deferred<string[]>();
  owner.check.mockResolvedValueOnce([]).mockReturnValueOnce(waiting.promise);
  const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockResolvedValue(result);
  const view = await startRestore();
  try {
    await waitFor(() => expect(owner.check).toHaveBeenCalledTimes(2));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect((owner.check.mock.calls[1]?.[2] as AbortSignal).aborted).toBe(true);
    await act(async () => waiting.resolve([]));

    await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    expect(run).not.toHaveBeenCalled();
    expect(owner.refresh).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    waiting.resolve([]);
  }
  expect(owner.close).toHaveBeenCalledOnce();
});

it("checks for staging again after Safe Mode approves Restore", async () => {
  const approval = deferred<boolean>();
  const guard = vi.spyOn(safety, "guardJob").mockReturnValueOnce(approval.promise);
  owner.check.mockResolvedValueOnce([]).mockResolvedValueOnce(["later_rows"]);
  const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockResolvedValue(result);
  await startRestore();
  try {
    await waitFor(() => expect(guard).toHaveBeenCalledOnce());
    expect(owner.check).toHaveBeenCalledOnce();
    await act(async () => approval.resolve(true));

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not start Restore", {
        description: "Commit or discard pending edits in later_rows before restoring analytics.",
      }),
    );
    expect(owner.check).toHaveBeenCalledTimes(2);
    expect(run).not.toHaveBeenCalled();
  } finally {
    await act(async () => approval.resolve(false));
  }
});

it.each(["staged edits", "peer unavailable", "request timed out"])(
  "blocks Restore after approval if another workspace reports %s",
  async (state) => {
    const connectionIds = state === "staged edits" ? ["peer-analytics-alias"] : [];
    vi.mocked(ipc.backup.restoreConnections).mockResolvedValue(connectionIds);
    routeToWorkspaceOwner();
    const approval = deferred<boolean>();
    const guard = vi.spyOn(safety, "guardJob").mockReturnValueOnce(approval.promise);
    const peers = vi
      .spyOn(ipc.windows, "requestRestoreWorkspacePeers")
      .mockResolvedValueOnce([{ ok: true, value: [] }]);
    const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockResolvedValue(result);
    const ddl = vi.spyOn(ipc.admin, "applyDdl");
    await startRestore();
    try {
      await waitFor(() => expect(guard).toHaveBeenCalledOnce());
      expect(useConnectionsStore.getState().order).toEqual([]);
      expect(peers).toHaveBeenCalledExactlyOnceWith({
        op: "pending-edits",
        profileId: target.id,
        database: "analytics",
        connectionIds,
      });

      if (state === "staged edits")
        peers.mockResolvedValueOnce([{ ok: true, value: ["peer_only_rows"] }]);
      else if (state === "peer unavailable")
        peers.mockResolvedValueOnce([{ ok: false, error: "Another workspace is locked" }]);
      else peers.mockRejectedValueOnce(new Error("Another workspace did not respond"));
      await act(async () => approval.resolve(true));

      const reason =
        state === "staged edits"
          ? "peer_only_rows"
          : state === "peer unavailable"
            ? "Another workspace is locked"
            : "Another workspace did not respond";
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Could not start Restore", {
          description: expect.stringContaining(reason),
        }),
      );
      expect(peers).toHaveBeenCalledTimes(2);
      expect(peers).toHaveBeenLastCalledWith({
        op: "pending-edits",
        profileId: target.id,
        database: "analytics",
        connectionIds,
        reservationId: expect.any(String),
      });
      expect(run).not.toHaveBeenCalled();
      expect(ddl).not.toHaveBeenCalled();
      expect(native.close).not.toHaveBeenCalled();
    } finally {
      await act(async () => approval.resolve(false));
    }
  },
);

it("refreshes the owner and other workspaces before closing the Restore window", async () => {
  const connectionId = "owner-analytics";
  const connectionIds = [connectionId, "peer-analytics-alias"];
  vi.mocked(ipc.backup.restoreConnections).mockResolvedValue(connectionIds);
  useConnectionsStore.getState().add({
    connectionId,
    profileId: "owner-alias",
    name: "Local Postgres",
    color: null,
    driver: "postgres",
    serverVersion: "17.6",
    currentDatabase: "analytics",
    currentUser: null,
    tunnel: null,
    readOnly: false,
  });
  const ownerClient = routeToWorkspaceOwner();
  const invalidateOwner = vi.spyOn(ownerClient, "invalidateQueries");
  vi.spyOn(ipc.schema, "invalidate").mockResolvedValue(undefined);
  const refresh = deferred<unknown[]>();
  const peers = vi
    .spyOn(ipc.windows, "requestRestoreWorkspacePeers")
    .mockResolvedValueOnce([{ ok: true, value: [] }])
    .mockResolvedValueOnce([{ ok: true, value: [] }])
    .mockReturnValueOnce(refresh.promise);
  const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockResolvedValue(result);
  await startRestore();
  try {
    await waitFor(() =>
      expect(peers).toHaveBeenLastCalledWith({
        op: "refresh-target",
        profileId: target.id,
        database: "analytics",
        connectionIds,
      }),
    );
    await waitFor(() =>
      expect(invalidateOwner).toHaveBeenCalledWith({ queryKey: ["tables", connectionId] }),
    );
    expect(run).toHaveBeenCalledOnce();
    expect(run.mock.invocationCallOrder[0]!).toBeLessThan(peers.mock.invocationCallOrder[2]!);
    expect(native.close).not.toHaveBeenCalled();

    await act(async () => refresh.resolve([{ ok: true, value: null }]));
    await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    expect(toast.success).toHaveBeenCalledWith("Restored analytics", expect.anything());
  } finally {
    await act(async () => refresh.resolve([{ ok: true, value: null }]));
  }
});

it("refreshes the reserved Restore target when the job reply is lost before any event", async () => {
  const refresh = deferred<void>();
  owner.refresh.mockReturnValueOnce(refresh.promise);
  const release = vi.spyOn(ipc.backup, "releaseRestore");
  const run = vi
    .spyOn(ipc.backup, "runPreparedRestore")
    .mockRejectedValueOnce(new Error("Restore response unavailable"));
  await startRestore();

  try {
    await waitFor(() => expect(owner.refresh).toHaveBeenCalledExactlyOnceWith(target, "analytics"));
    const reservation = run.mock.calls[0]?.[2];
    expect(reservation).toEqual(expect.any(String));
    expect(ipc.backup.restoreConnections).toHaveBeenLastCalledWith(
      target.id,
      "analytics",
      reservation,
    );
    expect(release).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Refreshing database…" })).toBeDisabled();

    await act(async () => refresh.resolve());
    const alert = await screen.findByRole("alert");
    expect(release).toHaveBeenCalledExactlyOnceWith(reservation);
    expect(alert).toHaveTextContent("Restore response unavailable");
    expect(alert).toHaveTextContent("Check the target database for partial changes.");
    expect(screen.queryByRole("button", { name: /Start Restore/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByText(/Restores app\.dump into/)).toHaveTextContent(
      "Restores app.dump into analytics",
    );
    expect(run).toHaveBeenCalledOnce();
    expect(native.close).not.toHaveBeenCalled();
  } finally {
    await act(async () => refresh.resolve());
  }
});

it.each([
  {
    code: "RESTORE_SOURCE_CHANGED",
    message: "The selected dump changed before Restore could start",
  },
  { code: "CANCELLED", message: "query cancelled" },
])(
  "keeps a pre-start Restore refusal with $code separate from an unknown outcome",
  async (error) => {
    const release = vi.spyOn(ipc.backup, "releaseRestore");
    const run = vi.spyOn(ipc.backup, "runPreparedRestore").mockRejectedValueOnce(error);
    await startRestore();
    await waitFor(() => expect(useBackupStore.getState().run?.status).not.toBe("running"));

    expect(run).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledExactlyOnceWith(run.mock.calls[0]?.[2]);
    expect(owner.refresh).not.toHaveBeenCalled();
    if (error.code === "CANCELLED") {
      expect(screen.getByText("Restore canceled.")).toBeVisible();
      expect(screen.getByRole("button", { name: /Start Restore/ })).toBeEnabled();
    } else {
      expect(screen.getByRole("alert")).toHaveTextContent(error.message);
    }
    expect(
      screen.queryByText(/Check the target database for partial changes/),
    ).not.toBeInTheDocument();
    expect(native.close).not.toHaveBeenCalled();
  },
);

it.each(["successful", "interrupted", "refresh unavailable", "release unavailable"])(
  "keeps the native Restore window alive through owner refresh when the restore is %s",
  async (state) => {
    const refreshing = deferred<void>();
    const releasing = deferred<void>();
    owner.refresh.mockReturnValueOnce(refreshing.promise);
    const releaseRestore = ipc.backup.releaseRestore;
    const release = vi.spyOn(ipc.backup, "releaseRestore").mockImplementation(async (id) => {
      await releasing.promise;
      await releaseRestore(id);
      if (state === "release unavailable") throw new Error("Release response unavailable");
    });
    const run = vi
      .spyOn(ipc.backup, "runPreparedRestore")
      .mockImplementation(async (request, event) => {
        event({ event: "started", data: { command: "pg_restore", path: request.path } });
        if (state === "interrupted") throw { code: "CANCELLED", message: "query cancelled" };
        return result;
      });
    const cancel = vi.spyOn(ipc.backup, "cancel");
    await startRestore();

    try {
      await waitFor(() =>
        expect(owner.refresh).toHaveBeenCalledExactlyOnceWith(target, "analytics"),
      );
      expect(run).toHaveBeenCalledOnce();
      const reservation = run.mock.calls[0]?.[2];
      expect(reservation).toEqual(expect.any(String));
      expect(release).not.toHaveBeenCalled();
      expect(owner.check).toHaveBeenCalledTimes(2);
      const button = screen.getByRole("button", { name: "Refreshing database…" });
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(cancel).not.toHaveBeenCalled();
      expect(native.close).not.toHaveBeenCalled();
      expect(useBackupStore.getState().request).toEqual(initial);
      const preventDefault = vi.fn();
      act(() => native.onCloseRequested.mock.calls[0]?.[0]({ preventDefault }));
      expect(preventDefault).toHaveBeenCalledOnce();
      expect(toast.warning).toHaveBeenCalledWith("The workspace is refreshing", {
        description: "Wait for the refresh to finish before closing this window.",
      });
      expect(useBackupStore.getState().request).toEqual(initial);

      await act(async () => {
        if (state === "refresh unavailable") refreshing.reject(new Error("The owner closed"));
        else refreshing.resolve();
      });
      expect(release).toHaveBeenCalledExactlyOnceWith(reservation);
      expect(native.close).not.toHaveBeenCalled();
      await act(async () => releasing.resolve());
      if (state === "interrupted") {
        expect(screen.getByRole("alert")).toHaveTextContent(
          "Restore canceled. Check the target database for partial changes.",
        );
        expect(toast.warning).not.toHaveBeenCalledWith("Restore canceled", expect.anything());
        expect(toast.success).not.toHaveBeenCalled();
        fireEvent.click(screen.getByRole("button", { name: "Done" }));
      } else {
        expect(toast.success).toHaveBeenCalledWith("Restored analytics", expect.anything());
        if (state === "release unavailable") {
          expect(toast.warning).toHaveBeenCalledWith(
            "Could not release the restore reservation for analytics",
            { description: "Release response unavailable" },
          );
        }
        if (state === "refresh unavailable") {
          expect(toast.warning).toHaveBeenCalledWith(
            "Could not refresh the workspace for analytics",
            {
              description: "The owner closed",
            },
          );
          expect(useBackupStore.getState().run?.status).toBe("done");
          fireEvent.click(screen.getByRole("button", { name: "Done" }));
        }
      }
      await waitFor(() => expect(native.close).toHaveBeenCalledOnce());
    } finally {
      await act(async () => {
        refreshing.resolve();
        releasing.resolve();
      });
    }
  },
);
