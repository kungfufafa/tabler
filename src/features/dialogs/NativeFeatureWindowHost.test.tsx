import { setImmediate } from "node:timers";
import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { QueryClient, QueryClientProvider, QueryObserver } from "@tanstack/react-query";
import { StrictMode, useEffect } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { profileKeys } from "@/features/connections/useConnections";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import type { RestoreWorkspace } from "@/features/backup/restoreWorkspaceBridge";
import { NativeFeatureWindowShell } from "./NativeFeatureWindowHost";
import {
  nativeFeatureChannelName,
  NATIVE_FEATURE_OWNER_TIMEOUT_MS,
  type NativeFeatureClose,
  type NativeFeatureWindowMessage,
  type NativeFeatureWindowSpec,
} from "./nativeFeatureWindow";

const quitEvents = vi.hoisted(() => ({
  active: vi.fn<() => Promise<string | null>>(),
  answer: vi.fn<() => Promise<void>>(),
  checkReady: vi.fn<(check: () => Promise<boolean>) => void>(),
  cancel: vi.fn<(attempt: string) => Promise<void>>(),
  close: vi.fn<NativeFeatureClose>(),
  syncReady: vi.fn<(workspace: RestoreWorkspace) => void>(),
}));
vi.mock("@/features/appearance", () => ({ AppearanceHost: () => null }));
vi.mock("@/features/lock/LockHost", () => ({ LockHost: () => null }));
vi.mock("@/features/safety/SafetyHost", () => ({ SafetyHost: () => null }));
vi.mock("@/features/settings/crossWindow", () => ({
  useUiStoreFollowsOtherWindows: () => undefined,
}));
vi.mock("@/features/editor/LargeFileDialog", () => ({ LargeFileDialog: () => null }));
vi.mock("@/features/diagram/DiagramDialog", () => ({
  DiagramDialog: ({
    request,
    onTableOpen,
    navigationError,
  }: {
    request: { connectionId: string };
    onTableOpen?: (table: { schema: string; name: string }, view: "table") => void;
    navigationError?: string | null;
  }) => (
    <>
      <input aria-label="Diagram search" defaultValue="" />
      {navigationError && <p role="alert">{navigationError}</p>}
      <output>{request.connectionId}</output>
      <button
        type="button"
        disabled={!onTableOpen}
        onClick={() => onTableOpen?.({ schema: "public", name: "posts" }, "table")}
      >
        Open posts
      </button>
    </>
  ),
}));
vi.mock("@/features/backup/SyncDialog", () => ({
  SyncDialog: ({
    open,
    workspace,
    onNativeReady,
  }: {
    open: boolean;
    workspace: RestoreWorkspace;
    onNativeReady: (close: NativeFeatureClose) => void;
  }) => {
    useEffect(() => onNativeReady(quitEvents.close), [onNativeReady]);
    useEffect(() => {
      if (open) quitEvents.syncReady(workspace);
    }, [open, workspace]);
    return null;
  },
}));
vi.mock("@/features/backup/SyncScheduleDialogs", () => ({ SyncSchedulesDialog: () => null }));
vi.mock("@/features/import/CsvImportWizard", () => ({
  CsvImportWizard: ({
    checkConnection,
    onNativeReady,
    request,
  }: {
    checkConnection?: () => Promise<boolean>;
    onNativeReady: (close: NativeFeatureClose) => void;
    request: { connectionId: string };
  }) => {
    useEffect(() => onNativeReady(quitEvents.close), [onNativeReady]);
    useEffect(() => {
      if (checkConnection) quitEvents.checkReady(checkConnection);
    }, [checkConnection]);
    const connection = useConnectionsStore((state) => state.byId[request.connectionId]);
    return (
      <>
        <input aria-label="Import mapping" defaultValue="name" />
        <output>{connection?.status ?? "unavailable"}</output>
      </>
    );
  },
}));
vi.mock("@/features/sqlviewer/StandaloneSqlViewerWindow", () => ({
  hydrateStandaloneSqlViewer: () => undefined,
  StandaloneSqlViewerWindow: ({ onReady }: { onReady: (close: NativeFeatureClose) => void }) => {
    useEffect(() => onReady(quitEvents.close), [onReady]);
    return null;
  },
}));

const label = "feature-quit-fixture";
let owner: NodeBroadcastChannel;
let active: string | null;

const fixtureConnection: OpenConnection = {
  info: {
    connectionId: "test",
    profileId: "profile",
    name: "PostgreSQL",
    color: null,
    driver: "postgres",
    serverVersion: "18",
    currentDatabase: "reports",
    currentUser: "tester",
    tunnel: null,
    readOnly: false,
  },
  status: "connected",
  message: null,
  currentSchema: "public",
};

function openFeature(
  feature: NativeFeatureWindowSpec["feature"],
  channel = owner,
  initial?: { connection: OpenConnection | null; revision?: number },
  queryClient = new QueryClient(),
) {
  const replies: NativeFeatureWindowMessage[] = [];
  const spec: NativeFeatureWindowSpec = {
    feature,
    title: feature,
    width: 720,
    height: 500,
    payload: {
      request: { connectionId: "test", schema: null },
      path: "fixture.csv",
      ...(initial && { connection: fixtureConnection }),
    },
  };
  channel.onmessage = (event) => {
    const message = event.data as NativeFeatureWindowMessage;
    if (message.type === "hello")
      channel.postMessage({ ...message, type: "open", label, spec, ...initial });
    else replies.push(message);
  };
  render(
    <StrictMode>
      <QueryClientProvider client={queryClient}>
        <NativeFeatureWindowShell />
      </QueryClientProvider>
    </StrictMode>,
  );
  return replies;
}

function requestQuit(attempt: string) {
  active = attempt;
  act(() => mockEmit("app:quit-requested", attempt));
}

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
  owner = new NodeBroadcastChannel(nativeFeatureChannelName(label));
  active = null;
  quitEvents.active.mockReset().mockImplementation(async () => active);
  quitEvents.checkReady.mockReset();
  quitEvents.answer.mockReset().mockResolvedValue(undefined);
  quitEvents.cancel.mockReset().mockResolvedValue(undefined);
  quitEvents.close.mockReset();
  quitEvents.syncReady.mockReset();
  vi.spyOn(ipc.app, "activeQuit").mockImplementation(quitEvents.active);
  vi.spyOn(ipc.app, "quit").mockImplementation(quitEvents.answer);
  vi.spyOn(ipc.windows, "cancelQuit").mockImplementation(quitEvents.cancel);
});

afterEach(() => {
  cleanup();
  useConnectionsStore.setState(useConnectionsStore.getInitialState());
  owner.close();
  window.history.replaceState(null, "", window.location.pathname + window.location.search);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("native owner connection snapshots", () => {
  const send = (connectionId: string, connection: OpenConnection | null) =>
    owner.postMessage({ type: "connection", label, connectionId, connection });

  it("keeps the same Diagram on a rejected table open and waits for its current owner", async () => {
    const token = crypto.randomUUID();
    window.history.replaceState(null, "", `#feature-connection=${token}`);
    const channel = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
    try {
      const replies = openFeature("diagram", channel, {
        connection: fixtureConnection,
        revision: 0,
      });
      await waitFor(() =>
        expect(replies).toContainEqual(expect.objectContaining({ type: "ready" })),
      );
      const address = {
        label,
        rendererId: replies.find(({ type }) => type === "ready")!.rendererId,
      };
      channel.postMessage({ ...address, type: "active", revision: 0 });
      const open = screen.getByRole("button", { name: "Open posts" });
      await waitFor(() => expect(open).toBeEnabled());
      const search = screen.getByRole("textbox", { name: "Diagram search" });
      fireEvent.change(search, { target: { value: "post" } });
      const requests = () => replies.filter(({ type }) => type === "owner-request");
      const results = () => replies.filter(({ type }) => type === "result");
      fireEvent.click(open);
      fireEvent.click(open);
      await waitFor(() => {
        expect(results()).toHaveLength(0);
        expect(requests()).toHaveLength(1);
      });
      const first = requests()[0]!;
      expect(first).toMatchObject({
        ...address,
        revision: 0,
        request: {
          kind: "open-table",
          connectionId: fixtureConnection.info.connectionId,
          database: fixtureConnection.info.currentDatabase,
          schema: "public",
          name: "posts",
          view: "table",
        },
      });
      const reply = (request: typeof first, value: boolean) =>
        channel.postMessage({ ...request, type: "owner-reply", ok: true, value });
      reply(first, false);
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not open/i);
      expect(screen.getByRole("textbox", { name: "Diagram search" })).toBe(search);
      expect(search).toHaveValue("post");
      expect(results()).toHaveLength(0);

      fireEvent.click(open);
      await waitFor(() => expect(requests()).toHaveLength(2));
      const stale = requests()[1]!;
      channel.postMessage({
        ...address,
        type: "connection-replaced",
        previousId: fixtureConnection.info.connectionId,
        connection: {
          ...fixtureConnection,
          info: { ...fixtureConnection.info, connectionId: "successor" },
        },
        revision: 1,
      });
      await screen.findByText("successor");
      reply(stale, true);
      fireEvent.click(open);
      await waitFor(() => {
        expect(results()).toHaveLength(0);
        expect(requests()).toHaveLength(3);
      });
      const current = requests()[2]!;
      expect(current).toMatchObject({ revision: 1, request: { connectionId: "successor" } });
      reply(current, true);
      await waitFor(() => expect(results()).toHaveLength(1));
      expect(results()[0]).toMatchObject({ ...address, revision: 1, result: null });
    } finally {
      channel.close();
    }
  });

  it.each(["removed", "switched"])(
    "keeps the import mounted when its session is %s",
    async (end) => {
      const { connectionId } = fixtureConnection.info;
      const lost = { ...fixtureConnection, status: "lost", message: "Connection lost" } as const;
      const replies = openFeature("csv-import", owner, { connection: lost });
      await waitFor(() => expect(replies).toContainEqual({ type: "ready", label }));
      expect(screen.getByRole("status")).toHaveTextContent("lost");
      expect(useConnectionsStore.getState().byId[connectionId]?.message).toBe("Connection lost");
      const mapping = screen.getByRole("textbox", { name: "Import mapping" });
      fireEvent.change(mapping, { target: { value: "customer_name" } });

      send(connectionId, { ...lost, status: "reconnecting" });
      expect(await screen.findByText("reconnecting")).toBeVisible();
      send("unrelated", {
        ...fixtureConnection,
        info: { ...fixtureConnection.info, connectionId: "unrelated" },
      });
      send(connectionId, fixtureConnection);
      expect(await screen.findByText("connected")).toBeVisible();
      expect(useConnectionsStore.getState().byId).not.toHaveProperty("unrelated");

      send(
        connectionId,
        end === "removed"
          ? null
          : {
              ...fixtureConnection,
              info: { ...fixtureConnection.info, currentDatabase: "archive" },
            },
      );
      expect(await screen.findByText("unavailable")).toBeVisible();
      await act(async () => {
        send(connectionId, fixtureConnection);
        await new Promise<void>((resolve) => setImmediate(resolve));
      });
      expect(screen.getByRole("status")).toHaveTextContent("unavailable");
      expect(screen.getByRole("textbox", { name: "Import mapping" })).toBe(mapping);
      expect(mapping).toHaveValue("customer_name");
      expect(replies.some(({ type }) => type === "result")).toBe(false);
    },
  );

  it("does not hydrate the original snapshot after the owner has lost the target before open", async () => {
    const replies = openFeature("csv-import", owner, { connection: null });
    await waitFor(() => expect(replies).toContainEqual({ type: "ready", label }));
    expect(screen.getByRole("status")).toHaveTextContent("unavailable");
    expect(useConnectionsStore.getState().byId).toEqual({});
  });

  it("exposes the private check only after activation and cancels it when the old target clears", async () => {
    const token = crypto.randomUUID();
    window.history.replaceState(null, "", `#feature-connection=${token}`);
    const channel = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
    try {
      const connection = { ...fixtureConnection, status: "lost" } as const;
      const replies = openFeature("csv-import", channel, { connection, revision: 0 });
      await waitFor(() =>
        expect(replies).toContainEqual(expect.objectContaining({ type: "ready" })),
      );
      const rendererId = replies.find(({ type }) => type === "ready")!.rendererId!;
      expect(quitEvents.checkReady).not.toHaveBeenCalled();
      owner.postMessage({ label, rendererId, type: "active" });
      channel.postMessage({ label, rendererId: crypto.randomUUID(), type: "active" });
      channel.postMessage({ label, rendererId, type: "active", revision: 0 });
      await waitFor(() => expect(quitEvents.checkReady).toHaveBeenCalledOnce());
      const check = quitEvents.checkReady.mock.calls[0]![0];
      const requests = () => replies.filter(({ type }) => type === "owner-request");
      const pending = expect(check()).resolves.toBe(false);
      await waitFor(() => expect(requests()).toHaveLength(1));
      expect(requests()[0]).toMatchObject({
        label,
        rendererId,
        request: { kind: "check-connection" },
      });
      channel.postMessage({ ...requests()[0], type: "owner-reply", ok: true, value: false });
      await pending;

      const abandoned = expect(check()).rejects.toThrow("workspace closed");
      await waitFor(() => expect(requests()).toHaveLength(2));
      channel.postMessage({
        label,
        rendererId,
        type: "connection",
        connectionId: connection.info.connectionId,
        connection: null,
        revision: 0,
      });
      await abandoned;
      expect(await screen.findByText("unavailable")).toBeVisible();
      await expect(check()).rejects.toThrow("workspace is unavailable");
    } finally {
      channel.close();
    }
  });

  it("preserves an edited import and rebinds checks to the verified successor", async () => {
    const token = crypto.randomUUID();
    window.history.replaceState(null, "", `#feature-connection=${token}`);
    const channel = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
    try {
      const connection = { ...fixtureConnection, status: "lost" } as const;
      const replies = openFeature("csv-import", channel, { connection, revision: 0 });
      await waitFor(() =>
        expect(replies).toContainEqual(expect.objectContaining({ type: "ready" })),
      );
      const rendererId = replies.find(({ type }) => type === "ready")!.rendererId!;
      const address = { label, rendererId };
      channel.postMessage({ ...address, type: "active", revision: 0 });
      await waitFor(() => expect(quitEvents.checkReady).toHaveBeenCalledOnce());
      const first = quitEvents.checkReady.mock.calls[0]![0];
      const mapping = screen.getByRole("textbox", { name: "Import mapping" });
      fireEvent.change(mapping, { target: { value: "customer_name" } });
      const checks = () => replies.filter((message) => message.type === "owner-request");
      const checking = first().catch(() => false);
      await waitFor(() => expect(checks()).toHaveLength(1));
      const successor: OpenConnection = {
        ...fixtureConnection,
        info: { ...fixtureConnection.info, connectionId: "successor" },
      };
      channel.postMessage({
        ...address,
        type: "connection-replaced",
        revision: 1,
        previousId: connection.info.connectionId,
        connection: successor,
      });
      await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("successor"));
      expect(useConnectionsStore.getState().byId).not.toHaveProperty(connection.info.connectionId);
      expect(screen.getByRole("status")).toHaveTextContent("connected");
      expect(screen.getByRole("textbox", { name: "Import mapping" })).toBe(mapping);
      expect(mapping).toHaveValue("customer_name");

      channel.postMessage({
        ...address,
        type: "owner-reply",
        revision: 0,
        requestId: checks()[0]!.requestId,
        ok: true,
        value: true,
      });
      await expect(checking).resolves.toBe(true);
      channel.postMessage({
        ...address,
        type: "connection",
        revision: 0,
        connectionId: connection.info.connectionId,
        connection,
      });
      channel.postMessage({
        ...address,
        type: "connection",
        revision: 1,
        connectionId: successor.info.connectionId,
        connection: { ...successor, status: "lost" },
      });
      expect(await screen.findByText("lost")).toBeVisible();
      await expect(first()).rejects.toThrow("connection changed");
      const current = quitEvents.checkReady.mock.calls.at(-1)![0];
      const secondCheck = expect(current()).resolves.toBe(false);
      await waitFor(() => expect(checks()).toHaveLength(2));
      const request = checks()[1]!;
      expect(request).toMatchObject({ revision: 1, request: { kind: "check-connection" } });
      channel.postMessage({
        ...address,
        type: "owner-reply",
        revision: 1,
        requestId: request.requestId,
        ok: true,
        value: false,
      });
      await secondCheck;
      expect(useConnectionsStore.getState().byId).not.toHaveProperty(connection.info.connectionId);
    } finally {
      channel.close();
    }
  });
});

async function openPrivateSync(queryClient?: QueryClient) {
  const token = crypto.randomUUID();
  window.history.replaceState(null, "", `#sync-workspace=${token}`);
  const channel = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
  const replies = openFeature("sync", channel, undefined, queryClient);
  try {
    await waitFor(() => expect(replies).toContainEqual(expect.objectContaining({ type: "ready" })));
    const rendererId = replies.find(({ type }) => type === "ready")!.rendererId!;
    expect(quitEvents.syncReady).not.toHaveBeenCalled();
    return { channel, replies, address: { label, rendererId } };
  } catch (error) {
    channel.close();
    throw error;
  }
}

describe("native Sync workspace requests", () => {
  it.each(["already loaded", "first read pending"] as const)(
    "reloads profiles in the Sync renderer after a peer edit while %s",
    async (state) => {
      const profile = await ipc.profiles.get("p-local-pg");
      const list = vi.spyOn(ipc.profiles, "list").mockResolvedValue([profile]);
      let finishFirstRead!: (profiles: (typeof profile)[]) => void;
      if (state === "first read pending") {
        const firstRead = new Promise<(typeof profile)[]>((resolve) => (finishFirstRead = resolve));
        list.mockReturnValueOnce(firstRead);
      }
      const queryClient = new QueryClient({
        defaultOptions: { queries: { refetchOnWindowFocus: false, retry: false } },
      });
      const observer = new QueryObserver(queryClient, {
        queryKey: profileKeys.all,
        queryFn: ipc.profiles.list,
        staleTime: 60_000,
      });
      const unsubscribe = observer.subscribe(() => undefined);
      try {
        const { channel, address } = await openPrivateSync(queryClient);
        try {
          channel.postMessage({ ...address, type: "active" });
          await waitFor(() => expect(quitEvents.syncReady).toHaveBeenCalledOnce());
          if (state === "first read pending") {
            expect(list).toHaveBeenCalledOnce();
            expect(observer.getCurrentResult().data).toBeUndefined();
          } else expect(observer.getCurrentResult().data).toEqual([profile]);

          const updated = { ...profile, name: "Updated from another workspace" };
          list.mockResolvedValue([updated]);
          await act(async () => mockEmit("profile:changed", profile.id));
          await act(async () => finishFirstRead?.([profile]));

          await waitFor(() => expect(observer.getCurrentResult().data).toEqual([updated]));
          if (state === "first read pending") expect(list).toHaveBeenCalledTimes(2);
          expect(quitEvents.syncReady).toHaveBeenCalledOnce();
        } finally {
          channel.close();
        }
      } finally {
        finishFirstRead?.([profile]);
        unsubscribe();
      }
    },
  );

  it("does not open Sync using its label-only channel", async () => {
    const replies = openFeature("sync");
    expect(await screen.findByRole("alert")).toHaveTextContent("This Sync window has expired.");
    expect(replies).toEqual([]);
    expect(quitEvents.syncReady).not.toHaveBeenCalled();
  });

  it("runs owner requests only after activation and matches replies by renderer and request", async () => {
    const { channel, replies, address } = await openPrivateSync();
    try {
      const publicTraffic = vi.fn();
      owner.onmessage = publicTraffic;
      owner.postMessage({ ...address, type: "active" });
      channel.postMessage({ ...address, type: "active", rendererId: crypto.randomUUID() });
      channel.postMessage({ ...address, type: "active" });
      await waitFor(() => expect(quitEvents.syncReady).toHaveBeenCalledOnce());
      const workspace = quitEvents.syncReady.mock.calls[0]![0];
      const profile = {
        id: "target",
        driver: "postgres",
        connectionIds: ["target-alias"],
      } as const;
      const result = workspace.checkPendingEdits(profile, "reports");
      await waitFor(() =>
        expect(replies).toContainEqual(expect.objectContaining({ type: "owner-request" })),
      );
      const request = replies.find((message) => message.type === "owner-request")!;
      expect(request).toMatchObject({
        ...address,
        request: {
          op: "pending-edits",
          profileId: "target",
          database: "reports",
          connectionIds: profile.connectionIds,
        },
      });
      const reply = {
        ...address,
        type: "owner-reply",
        requestId: request.requestId,
        ok: true,
        value: ["users"],
      };
      channel.postMessage({ ...reply, requestId: crypto.randomUUID(), value: ["wrong request"] });
      channel.postMessage({ ...reply, rendererId: crypto.randomUUID(), value: ["old renderer"] });
      owner.postMessage({ ...reply, value: ["public channel"] });
      channel.postMessage(reply);
      await expect(result).resolves.toEqual(["users"]);
      expect(publicTraffic).not.toHaveBeenCalled();

      const missingValue = workspace.refreshRestoredDatabase(profile, "reports");
      const rejection = expect(missingValue).rejects.toThrow("invalid reply");
      await waitFor(() =>
        expect(replies.filter(({ type }) => type === "owner-request")).toHaveLength(2),
      );
      const second = replies.filter((message) => message.type === "owner-request")[1]!;
      expect(second).toMatchObject({
        request: {
          op: "refresh-target",
          profileId: "target",
          database: "reports",
          connectionIds: profile.connectionIds,
        },
      });
      channel.postMessage({
        ...address,
        type: "owner-reply",
        requestId: second.requestId,
        ok: true,
      });
      await rejection;
    } finally {
      channel.close();
    }
  });

  it("fails closed when the owner never replies or the child unmounts", async () => {
    const { channel, address } = await openPrivateSync();
    try {
      channel.postMessage({ ...address, type: "active" });
      await waitFor(() => expect(quitEvents.syncReady).toHaveBeenCalledOnce());
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const workspace = quitEvents.syncReady.mock.calls[0]![0];
      const profile = { id: "target", driver: "postgres", connectionIds: [] } as const;
      const timedOut = workspace.checkPendingEdits(profile, "reports");
      const timeout = expect(timedOut).rejects.toThrow("workspace did not respond");
      await vi.advanceTimersByTimeAsync(NATIVE_FEATURE_OWNER_TIMEOUT_MS);
      await timeout;

      const controller = new AbortController();
      const aborted = workspace.checkPendingEdits(profile, "reports", controller.signal);
      const abort = expect(aborted).rejects.toMatchObject({ name: "AbortError" });
      controller.abort();
      await abort;

      const pending = workspace.checkPendingEdits(profile, "reports");
      const closed = expect(pending).rejects.toThrow("workspace closed");
      cleanup();
      await closed;
    } finally {
      channel.close();
    }
  });
});

describe("native feature windows during app quit", () => {
  it("closes a Diagram when another workspace already asked to quit", async () => {
    active = "quit-before-diagram-mounted";
    const replies = openFeature("diagram");
    await waitFor(() => expect(quitEvents.active).toHaveBeenCalled());
    await waitFor(() => {
      expect(replies.filter((message) => message.type === "result")).toEqual([
        { type: "result", label, result: null },
      ]);
    });
    expect(quitEvents.answer).not.toHaveBeenCalled();
    expect(quitEvents.cancel).not.toHaveBeenCalled();
  });

  it("lets a busy import refuse the same attempt without closing", async () => {
    quitEvents.close.mockImplementation((onVeto) => onVeto?.());
    const replies = openFeature("csv-import");
    await waitFor(() => expect(replies).toContainEqual({ type: "ready", label }));
    requestQuit("quit-while-importing");
    await waitFor(() =>
      expect(quitEvents.cancel).toHaveBeenCalledExactlyOnceWith("quit-while-importing"),
    );
    expect(quitEvents.close).toHaveBeenCalledOnce();
    expect(replies.some((message) => message.type === "result")).toBe(false);
    expect(quitEvents.answer).not.toHaveBeenCalled();
  });

  it("only cancels the attempt whose SQL Viewer confirmation was declined", async () => {
    const replies = openFeature("sql-viewer");
    await waitFor(() => expect(replies).toContainEqual({ type: "ready", label }));
    requestQuit("first-quit");
    await waitFor(() => expect(quitEvents.close).toHaveBeenCalledOnce());
    const vetoFirst = quitEvents.close.mock.calls[0]?.[0];

    active = null;
    act(() => mockEmit("app:quit-cancelled", "first-quit"));
    requestQuit("second-quit");
    await waitFor(() => expect(quitEvents.close).toHaveBeenCalledTimes(2));
    const vetoSecond = quitEvents.close.mock.calls[1]?.[0];
    act(() => vetoFirst?.());
    expect(quitEvents.cancel).not.toHaveBeenCalled();
    act(() => vetoSecond?.());
    expect(quitEvents.cancel).toHaveBeenCalledExactlyOnceWith("second-quit");
    expect(replies.some((message) => message.type === "result")).toBe(false);
    expect(quitEvents.answer).not.toHaveBeenCalled();
  });
});
