import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import {
  createNativeFeatureOwnerClient,
  NATIVE_CONNECTION_CHECK_TIMEOUT_MS,
  nativeFeatureChannelName,
  nativeFeatureOwnerCapability,
  openNativeFeatureWindow,
  type NativeFeatureWindowMessage,
  type NativeFeatureWindowSpec,
} from "./nativeFeatureWindow";

const native = vi.hoisted(() => ({
  owner: vi.fn(),
  create: vi.fn<(label: string, options: { url: string }) => void>(),
  created: vi.fn<(listener: () => void) => void>(),
  enabled: vi.fn<(enabled: boolean) => Promise<void>>(),
  ownerIsEnabled: vi.fn<() => Promise<boolean>>(),
  focus: vi.fn<() => Promise<void>>(),
  focused: vi.fn<(label: string) => Promise<boolean>>(),
  liveWindows: vi.fn<() => Promise<string[]>>(),
  ownerVisible: vi.fn<() => Promise<boolean>>(),
  ownerMinimized: vi.fn<() => Promise<boolean>>(),
  ownerFocus: vi.fn<() => Promise<void>>(),
  destroy: vi.fn<(label: string) => Promise<void>>(),
}));

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  windowsChrome: true,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: async () =>
    (await native.liveWindows()).map((label) => ({
      label,
      isFocused: () => native.focused(label),
    })),
  getCurrentWindow: () => {
    native.owner();
    return {
      label: "workspace",
      setEnabled: native.enabled,
      isEnabled: native.ownerIsEnabled,
      isVisible: native.ownerVisible,
      isMinimized: native.ownerMinimized,
      setFocus: native.ownerFocus,
    };
  },
}));
vi.mock("@tauri-apps/api/webviewWindow", () => ({
  WebviewWindow: class {
    constructor(
      readonly label: string,
      options: { url: string },
    ) {
      native.create(label, options);
    }

    show = async () => undefined;
    setFocus = native.focus;
    isFocused = () => native.focused(this.label);
    destroy = () => native.destroy(this.label);

    async once(event: string, listener: () => void) {
      if (event === "tauri://created") native.created(listener);
      return () => undefined;
    }
  },
}));

beforeEach(() => {
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.clearAllMocks();
  native.created.mockReset().mockImplementation((listener) => listener());
  native.enabled.mockReset().mockResolvedValue(undefined);
  native.ownerIsEnabled.mockReset().mockResolvedValue(true);
  native.focus.mockReset().mockResolvedValue(undefined);
  native.focused.mockReset().mockResolvedValue(false);
  native.liveWindows.mockReset().mockResolvedValue(["workspace", "another-window"]);
  native.ownerVisible.mockReset().mockResolvedValue(true);
  native.ownerMinimized.mockReset().mockResolvedValue(false);
  native.ownerFocus.mockReset().mockResolvedValue(undefined);
  native.destroy.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  useConnectionsStore.setState(useConnectionsStore.getInitialState());
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("lets a connection check wait past the native ping deadline", async () => {
  vi.useFakeTimers();
  const channel = new BroadcastChannel("native-check-timeout");
  const client = createNativeFeatureOwnerClient(channel, { label: "feature" }, "connection");
  try {
    client.activate();
    const failed = vi.fn();
    const result = client.request({ kind: "check-connection" }).catch(failed);
    await vi.advanceTimersByTimeAsync(8_001);
    expect(failed).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(NATIVE_CONNECTION_CHECK_TIMEOUT_MS - 8_001);
    await result;
    expect(failed).toHaveBeenCalledExactlyOnceWith(new Error("The workspace did not respond."));
  } finally {
    client.close();
    channel.close();
  }
});

const diagram: NativeFeatureWindowSpec = {
  feature: "diagram",
  title: "Diagram",
  payload: null,
  width: 640,
  height: 480,
};

function hold() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => (release = resolve));
  return { promise, release };
}

function readyChild(index: number) {
  const [label] = native.create.mock.calls[index]!;
  const channel = new NodeBroadcastChannel(nativeFeatureChannelName(label));
  channel.postMessage({ type: "ready", label } satisfies NativeFeatureWindowMessage);
  return { label, channel };
}

it.each([
  "foreground child",
  "background child",
  "focused sibling",
  "owner replaced",
  "source changed",
  "outdated result",
  "hidden owner",
  "minimized owner",
  "destroy reply rejected with child gone",
  "retried enable",
  "failed enable",
  "aborted",
] as const)(
  "restores owner focus only after an eligible native completion (%s)",
  async (scenario) => {
    const info = {
      connectionId: "diagram-focus",
      profileId: "profile",
      name: "SQLite",
      color: null,
      driver: "sqlite",
      serverVersion: "3",
      currentDatabase: "main",
      currentUser: null,
      tunnel: null,
      readOnly: true,
    } as const;
    const store = useConnectionsStore.getState();
    store.add(info);
    const connection = useConnectionsStore.getState().byId[info.connectionId]!;
    if (scenario === "owner replaced") native.liveWindows.mockResolvedValue(["another-window"]);
    if (scenario === "hidden owner") native.ownerVisible.mockResolvedValue(false);
    if (scenario === "minimized owner") native.ownerMinimized.mockResolvedValue(true);
    if (scenario === "destroy reply rejected with child gone")
      native.destroy.mockRejectedValueOnce(new Error("could not destroy"));
    const enabling = hold();
    native.enabled.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
      await enabling.promise;
      if (scenario === "owner replaced" || scenario.endsWith("enable"))
        throw new Error("could not enable");
    });
    if (scenario === "failed enable")
      native.enabled.mockRejectedValueOnce(new Error("owner is still disabled"));
    if (scenario === "owner replaced" || scenario.endsWith("enable"))
      native.ownerIsEnabled
        .mockResolvedValueOnce(true)
        .mockResolvedValueOnce(true)
        .mockResolvedValue(false);
    const lifecycle = new AbortController();
    const opening = openNativeFeatureWindow(
      { ...diagram, payload: { request: { connectionId: info.connectionId }, connection } },
      lifecycle.signal,
      undefined,
      async () => false,
    );
    let peer: NodeBroadcastChannel | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      const [label, { url }] = native.create.mock.calls[0]!;
      const token = nativeFeatureOwnerCapability(new URL(url).hash)!.token;
      const address = { label, rendererId: crypto.randomUUID(), revision: 0 };
      peer = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
      peer.postMessage({ ...address, type: "hello" });
      peer.postMessage({ ...address, type: "ready" });
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      native.focused.mockImplementation(
        async (window) =>
          (window === label && scenario !== "background child") ||
          (window === "another-window" && scenario === "focused sibling"),
      );

      peer.postMessage({
        ...address,
        type: "result",
        result: null,
        revision: scenario === "outdated result" ? 1 : address.revision,
      });
      await waitFor(() => expect(native.enabled).toHaveBeenLastCalledWith(true));
      expect(native.destroy).toHaveBeenCalledExactlyOnceWith(label);
      expect(native.ownerFocus).not.toHaveBeenCalled();
      if (scenario === "aborted") lifecycle.abort();
      if (scenario === "source changed") store.setInfo({ ...info, currentDatabase: "archive" });
      enabling.release();
      await expect(opening).resolves.toBeNull();
      expect(native.enabled.mock.calls).toEqual(
        scenario.endsWith("enable") ? [[false], [true], [true]] : [[false], [true]],
      );
      if (
        scenario === "foreground child" ||
        scenario === "retried enable" ||
        scenario === "destroy reply rejected with child gone"
      ) {
        expect(native.ownerFocus).toHaveBeenCalledOnce();
        expect(native.focused.mock.calls[0]).toEqual([label]);
        expect(native.focused.mock.invocationCallOrder[0]!).toBeLessThan(
          native.destroy.mock.invocationCallOrder[0]!,
        );
      } else expect(native.ownerFocus).not.toHaveBeenCalled();
    } finally {
      enabling.release();
      lifecycle.abort();
      peer?.close();
      await opening.catch(() => undefined);
    }
  },
);

it.each([
  ["csv-import", "database change"],
  ["diagram", "database change"],
  ["csv-import", "disconnect"],
] as const)(
  "mirrors the latest session to %s and clears its target during %s",
  async (feature, transition) => {
    const info = {
      connectionId: "fixture",
      profileId: "profile",
      name: "PostgreSQL",
      color: null,
      driver: "postgres",
      serverVersion: "18",
      currentDatabase: "reports",
      currentUser: "tester",
      tunnel: null,
      readOnly: false,
    } as const;
    const store = useConnectionsStore.getState();
    store.add(info);
    const connection = useConnectionsStore.getState().byId[info.connectionId]!;
    const lifecycle = new AbortController();
    const opening = openNativeFeatureWindow(
      {
        ...diagram,
        feature,
        payload: { connection, request: { connectionId: info.connectionId } },
      },
      lifecycle.signal,
    );
    let channel: NodeBroadcastChannel | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      const [label] = native.create.mock.calls[0]!;
      channel = new NodeBroadcastChannel(nativeFeatureChannelName(label));
      const messages: NativeFeatureWindowMessage[] = [];
      channel.onmessage = (event) => messages.push(event.data as NativeFeatureWindowMessage);
      store.setStatus(info.connectionId, "lost", "Server stopped responding");
      channel.postMessage({ type: "hello", label });
      await waitFor(() => expect(messages).toHaveLength(1));
      expect(messages[0]).toMatchObject({
        type: "open",
        connection: { status: "lost", message: "Server stopped responding" },
      });
      channel.postMessage({ type: "ready", label });
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());

      store.add({ ...info, connectionId: "other" });
      store.setStatus("other", "lost");
      store.setStatus(info.connectionId, "reconnecting");
      store.setStatus(info.connectionId, "connected");
      store.setSwitchingDatabase(info.connectionId, true);
      if (transition === "disconnect") {
        const record = useConnectionsStore.getState().byId[info.connectionId];
        useConnectionsStore.setState({ disconnecting: [info.connectionId] });
        expect(useConnectionsStore.getState().byId[info.connectionId]).toBe(record);
        await waitFor(() =>
          expect(messages.at(-1)).toMatchObject({ type: "connection", connection: null }),
        );
      } else store.setInfo({ ...info, currentDatabase: "different" });
      store.remove(info.connectionId);
      useConnectionsStore.setState({ disconnecting: [] });
      store.add(info);
      // A second hello provides a barrier behind all of the already queued status messages.
      channel.postMessage({ type: "hello", label });
      await waitFor(() =>
        expect(messages.filter((message) => message.type === "open")).toHaveLength(2),
      );
      const changes = messages.filter((message) => message.type === "connection");
      expect(
        changes.map((message) => [message.connectionId, message.connection?.status ?? null]),
      ).toEqual([
        [info.connectionId, "reconnecting"],
        [info.connectionId, "connected"],
        [info.connectionId, "connected"],
        [info.connectionId, null],
      ]);
      expect(changes[2]?.connection?.switchingDatabase).toBe(true);
      expect(messages.at(-1)).toMatchObject({ type: "open", connection: null });
      channel.postMessage({
        type: "result",
        label,
        result:
          feature === "diagram"
            ? { kind: "open-table", schema: "public", name: "reports", view: "table" }
            : null,
      });
      await expect(opening).resolves.toBeNull();
    } finally {
      lifecycle.abort();
      channel?.close();
      await opening.catch(() => undefined);
    }
  },
);

it("follows a fresh verified replacement and admits checks only for the current revision", async () => {
  const info = {
    connectionId: "opening-id",
    profileId: "profile",
    name: "PostgreSQL",
    color: null,
    driver: "postgres",
    serverVersion: "18",
    currentDatabase: "reports",
    currentUser: "tester",
    tunnel: null,
    readOnly: false,
  } as const;
  const store = useConnectionsStore.getState();
  store.add(info);
  store.setStatus(info.connectionId, "lost");
  const lifecycle = new AbortController();
  const original = useConnectionsStore.getState().byId[info.connectionId]!;
  const checking = hold();
  const check = vi
    .fn()
    .mockImplementationOnce(() => checking.promise.then(() => true))
    .mockResolvedValue(false);
  const opening = openNativeFeatureWindow(
    {
      ...diagram,
      payload: { request: { connectionId: info.connectionId }, connection: original },
    },
    lifecycle.signal,
    undefined,
    check,
  );
  let peer: NodeBroadcastChannel | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    const [label, { url }] = native.create.mock.calls[0]!;
    const token = nativeFeatureOwnerCapability(new URL(url).hash)!.token;
    const address = { label, rendererId: crypto.randomUUID() };
    peer = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
    const receive = vi.fn();
    peer.onmessage = ({ data }) => receive(data);
    peer.postMessage({ ...address, type: "hello" });
    await waitFor(() =>
      expect(receive).toHaveBeenCalledWith(expect.objectContaining({ type: "open" })),
    );
    peer.postMessage({ ...address, type: "ready" });
    await waitFor(() =>
      expect(receive).toHaveBeenCalledWith(expect.objectContaining({ type: "active" })),
    );
    const request = (revision: number) => ({
      ...address,
      revision,
      type: "owner-request",
      requestId: crypto.randomUUID(),
      request: { kind: "check-connection" },
    });
    const first = request(0);
    peer.postMessage(first);
    await waitFor(() => expect(check).toHaveBeenCalledOnce());

    const successor: OpenConnection = {
      ...original,
      info: { ...info, connectionId: "replacement-id" },
      status: "connected",
    };
    const replace = (previousId: string, connection: OpenConnection) => {
      const connectionId = connection.info.connectionId;
      useConnectionsStore.setState({
        byId: { [connectionId]: connection },
        order: [connectionId],
        activeId: connectionId,
        verifiedReplacement: { previousId, connectionId },
      });
    };
    replace(info.connectionId, successor);
    await waitFor(() =>
      expect(receive).toHaveBeenCalledWith({
        ...address,
        type: "connection-replaced",
        revision: 1,
        previousId: info.connectionId,
        connection: successor,
      }),
    );
    checking.release();
    await waitFor(() =>
      expect(receive).toHaveBeenCalledWith({
        ...address,
        type: "owner-reply",
        revision: 0,
        requestId: first.requestId,
        ok: true,
        value: true,
      }),
    );

    store.setStatus(successor.info.connectionId, "lost");
    peer.postMessage(request(0));
    const second = request(1);
    peer.postMessage(second);
    await waitFor(() =>
      expect(receive).toHaveBeenCalledWith({
        ...address,
        type: "owner-reply",
        revision: 1,
        requestId: second.requestId,
        ok: true,
        value: false,
      }),
    );
    expect(check.mock.calls).toEqual([[original], [{ ...successor, status: "lost" }]]);

    // Even an edge flagged as verified cannot move the dialog to another database.
    replace(successor.info.connectionId, {
      ...successor,
      info: { ...info, connectionId: "different-id", currentDatabase: "archive" },
    });
    await waitFor(() =>
      expect(receive).toHaveBeenCalledWith({
        ...address,
        type: "connection",
        revision: 1,
        connectionId: successor.info.connectionId,
        connection: null,
      }),
    );
  } finally {
    lifecycle.abort();
    checking.release();
    peer?.close();
    await opening.catch(() => undefined);
  }
});

it("admits only the pinned Diagram table request and stops after the first approval", async () => {
  const info = {
    connectionId: "diagram-source",
    profileId: "profile",
    name: "PostgreSQL",
    color: null,
    driver: "postgres",
    serverVersion: "18",
    currentDatabase: "reports",
    currentUser: "tester",
    tunnel: null,
    readOnly: false,
  } as const;
  const store = useConnectionsStore.getState();
  store.add(info);
  const connection = useConnectionsStore.getState().byId[info.connectionId]!;
  const pending = hold();
  const navigate = vi
    .fn()
    .mockResolvedValueOnce(false)
    .mockImplementationOnce(() => pending.promise.then(() => true));
  const lifecycle = new AbortController();
  const opening = openNativeFeatureWindow(
    {
      ...diagram,
      payload: { request: { connectionId: info.connectionId, schema: "public" }, connection },
    },
    lifecycle.signal,
    navigate,
    async () => false,
  );
  let peer: NodeBroadcastChannel | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    const [label, { url }] = native.create.mock.calls[0]!;
    const token = nativeFeatureOwnerCapability(new URL(url).hash)!.token;
    const address = { label, rendererId: crypto.randomUUID(), revision: 0 };
    const channel = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
    peer = channel;
    const messages: NativeFeatureWindowMessage[] = [];
    channel.onmessage = ({ data }) => messages.push(data as NativeFeatureWindowMessage);
    channel.postMessage({ ...address, type: "hello" });
    await waitFor(() => expect(messages).toContainEqual(expect.objectContaining({ type: "open" })));
    channel.postMessage({ ...address, type: "ready" });
    await waitFor(() => expect(messages).toContainEqual({ ...address, type: "active" }));

    const request = {
      kind: "open-table",
      connectionId: info.connectionId,
      database: info.currentDatabase,
      schema: "public",
      name: "posts",
      view: "table",
    };
    const send = (value: unknown = request, from = address, requestId = crypto.randomUUID()) => {
      channel.postMessage({ ...from, type: "owner-request", requestId, request: value });
      return requestId;
    };
    send({ ...request, connectionId: "another" });
    send({ ...request, database: "archive" });
    send({ ...request, schema: "another" });
    send(request, { ...address, rendererId: crypto.randomUUID() });
    send(request, { ...address, revision: 1 });
    const first = send();
    send(request, address, first);
    await waitFor(() =>
      expect(messages).toContainEqual({
        ...address,
        type: "owner-reply",
        requestId: first,
        ok: true,
        value: false,
      }),
    );
    expect(navigate).toHaveBeenCalledExactlyOnceWith(request);
    expect(native.destroy).not.toHaveBeenCalled();

    const second = send();
    await waitFor(() => expect(navigate).toHaveBeenCalledTimes(2));
    send();
    channel.postMessage({ ...address, type: "hello" });
    await waitFor(() => expect(messages.filter(({ type }) => type === "open")).toHaveLength(2));
    expect(navigate).toHaveBeenCalledTimes(2);
    pending.release();
    await waitFor(() =>
      expect(messages).toContainEqual({
        ...address,
        type: "owner-reply",
        requestId: second,
        ok: true,
        value: true,
      }),
    );
    send();
    channel.postMessage({ ...address, type: "result", result: null });
    await expect(opening).resolves.toBeNull();
    expect(navigate).toHaveBeenCalledTimes(2);
    expect(native.destroy).toHaveBeenCalledExactlyOnceWith(label);
  } finally {
    lifecycle.abort();
    pending.release();
    peer?.close();
    await opening.catch(() => undefined);
  }
});

it("clears the bridge when the exact session is removed, including before the child opens", async () => {
  const connection: OpenConnection = {
    info: {
      connectionId: "removed",
      profileId: "profile",
      name: "SQLite",
      color: null,
      driver: "sqlite",
      serverVersion: "3",
      currentDatabase: "main",
      currentUser: null,
      tunnel: null,
      readOnly: false,
    },
    status: "connected",
    message: null,
    currentSchema: null,
  };
  const store = useConnectionsStore.getState();
  store.add(connection.info);
  const subscribe = useConnectionsStore.subscribe;
  const stop = vi.fn();
  vi.spyOn(useConnectionsStore, "subscribe").mockImplementation((listener) => {
    const unsubscribe = subscribe(listener);
    return () => {
      stop();
      unsubscribe();
    };
  });
  const lifecycle = new AbortController();
  const opening = openNativeFeatureWindow(
    {
      ...diagram,
      payload: { connection, request: { connectionId: connection.info.connectionId } },
    },
    lifecycle.signal,
  );
  let channel: NodeBroadcastChannel | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    const [label] = native.create.mock.calls[0]!;
    channel = new NodeBroadcastChannel(nativeFeatureChannelName(label));
    const receive = vi.fn();
    channel.onmessage = (event) => receive(event.data);
    store.remove(connection.info.connectionId);
    store.add(connection.info);
    channel.postMessage({ type: "hello", label });
    await waitFor(() => expect(receive).toHaveBeenCalledOnce());
    expect(receive).toHaveBeenCalledWith(
      expect.objectContaining({ type: "open", connection: null }),
    );
  } finally {
    lifecycle.abort();
    channel?.close();
    await opening.catch(() => undefined);
  }
  expect(stop).toHaveBeenCalledOnce();
});

it.each(["csv-import", "diagram"] as const)(
  "checks only the active private %s target and ignores stale requests",
  async (feature) => {
    const info = {
      connectionId: "check-target",
      profileId: "check-profile",
      name: "PostgreSQL",
      color: null,
      driver: "postgres",
      serverVersion: "18",
      currentDatabase: "reports",
      currentUser: "tester",
      tunnel: null,
      readOnly: false,
    } as const;
    const store = useConnectionsStore.getState();
    store.add(info);
    store.setStatus(info.connectionId, "lost");
    const first = hold();
    const second = hold();
    const focus = hold();
    native.focus.mockReturnValueOnce(focus.promise);
    const check = vi
      .fn()
      .mockImplementationOnce(() => first.promise.then(() => true))
      .mockImplementationOnce(() => second.promise.then(() => true));
    const lifecycle = new AbortController();
    const opening = openNativeFeatureWindow(
      {
        ...diagram,
        feature,
        payload: {
          request: { connectionId: info.connectionId },
          connection: useConnectionsStore.getState().byId[info.connectionId],
        },
      },
      lifecycle.signal,
      undefined,
      check,
    );
    let peer: NodeBroadcastChannel | undefined;
    let publicChannel: NodeBroadcastChannel | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      const [label, { url }] = native.create.mock.calls[0]!;
      const token = new URLSearchParams(new URL(url).hash.slice(1)).get("feature-connection");
      expect(token).toHaveLength(36);
      const address = { label, rendererId: crypto.randomUUID(), revision: 0 };
      peer = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
      publicChannel = new NodeBroadcastChannel(nativeFeatureChannelName(label));
      const publicMessages = vi.fn();
      publicChannel.onmessage = publicMessages;
      const messages: NativeFeatureWindowMessage[] = [];
      peer.onmessage = (event) => messages.push(event.data as NativeFeatureWindowMessage);
      const request = () => ({
        ...address,
        type: "owner-request",
        requestId: crypto.randomUUID(),
        request: { kind: "check-connection" },
      });
      const hello = () => peer!.postMessage({ ...address, type: "hello" });
      const opened = () => messages.filter(({ type }) => type === "open");
      const replies = () => messages.filter(({ type }) => type === "owner-reply");
      hello();
      await waitFor(() => expect(opened()).toHaveLength(1));
      peer.postMessage(request());
      hello();
      await waitFor(() => expect(opened()).toHaveLength(2));
      expect(check).not.toHaveBeenCalled();
      peer.postMessage({ ...address, type: "ready" });
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      await waitFor(() => expect(messages).toContainEqual({ ...address, type: "active" }));

      publicChannel.postMessage(request());
      peer.postMessage({ ...request(), rendererId: crypto.randomUUID() });
      peer.postMessage({ ...request(), label: "wrong-label" });
      peer.postMessage({
        ...request(),
        request: { kind: "check-connection", connectionId: "other" },
      });
      peer.postMessage({ ...request(), request: { kind: "reconnect-profile" } });
      store.setSwitchingDatabase(info.connectionId, true);
      peer.postMessage(request());
      hello();
      await waitFor(() => expect(opened()).toHaveLength(3));
      expect(check).not.toHaveBeenCalled();
      store.setSwitchingDatabase(info.connectionId, false);
      const accepted = request();
      const duplicate = request();
      peer.postMessage(accepted);
      peer.postMessage(accepted);
      peer.postMessage(duplicate);
      hello();
      await waitFor(() => expect(opened()).toHaveLength(4));
      expect(check).toHaveBeenCalledTimes(1);
      store.setStatus(info.connectionId, "connected");
      first.release();
      await waitFor(() =>
        expect(replies()).toEqual([
          { ...address, type: "owner-reply", requestId: accepted.requestId, ok: true, value: true },
        ]),
      );
      expect(messages).toContainEqual(
        expect.objectContaining({
          ...address,
          type: "connection",
          connectionId: info.connectionId,
        }),
      );

      // Only a genuinely new request can check a subsequent loss.
      store.setStatus(info.connectionId, "lost");
      peer.postMessage(accepted);
      peer.postMessage(duplicate);
      peer.postMessage(request());
      await waitFor(() => expect(check).toHaveBeenCalledTimes(2));
      store.remove(info.connectionId);
      second.release();
      hello();
      await waitFor(() => expect(opened()).toHaveLength(5));
      expect(replies()).toHaveLength(1);
      expect(publicMessages).not.toHaveBeenCalled();
    } finally {
      lifecycle.abort();
      first.release();
      second.release();
      focus.release();
      peer?.close();
      publicChannel?.close();
      await opening.catch(() => undefined);
    }
  },
);

it("continues after the native owner was enabled but the acknowledgement did not arrive", async () => {
  const enable = hold();
  let enabled = true;
  native.ownerIsEnabled.mockImplementation(async () => enabled);
  native.enabled
    .mockImplementationOnce(async (value) => {
      enabled = value;
    })
    .mockImplementationOnce(async (value) => {
      enabled = value;
      await enable.promise;
    });
  const lifecycle = new AbortController();
  const opening = openNativeFeatureWindow(diagram, lifecycle.signal);
  const completed = vi.fn();
  void opening.then(completed, () => undefined);
  let child: ReturnType<typeof readyChild> | undefined;
  try {
    await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
    child = readyChild(0);
    await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
    expect(enabled).toBe(false);
    const answer = { table: "orders" };
    child.channel.postMessage({ type: "result", label: child.label, result: answer });
    await waitFor(() => expect(native.enabled).toHaveBeenLastCalledWith(true));
    expect(enabled).toBe(true);
    await waitFor(() => expect(completed).toHaveBeenCalledExactlyOnceWith(answer));
    expect(native.ownerIsEnabled).toHaveBeenCalledTimes(3);
    expect(native.enabled.mock.calls).toEqual([[false], [true]]);
  } finally {
    lifecycle.abort();
    enable.release();
    child?.channel.close();
    await opening.catch(() => undefined);
  }
});

it.each(["answered during focus", "aborted during disable"] as const)(
  "waits for the prior child to close and restore the owner when it is %s",
  async (end) => {
    const disable = hold();
    const destroy = hold();
    const enable = hold();
    const focus = hold();
    native.enabled
      .mockReturnValueOnce(end === "aborted during disable" ? disable.promise : Promise.resolve())
      .mockReturnValueOnce(enable.promise);
    native.destroy.mockReturnValueOnce(destroy.promise);
    if (end === "answered during focus") native.focus.mockReturnValueOnce(focus.promise);
    const first = new AbortController();
    const second = new AbortController();
    const opening = openNativeFeatureWindow(diagram, first.signal);
    let next: Promise<unknown> | undefined;
    let a: ReturnType<typeof readyChild> | undefined;
    let b: ReturnType<typeof readyChild> | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      a = readyChild(0);
      await waitFor(() => expect(native.enabled).toHaveBeenCalledExactlyOnceWith(false));
      if (end === "answered during focus")
        await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      next = openNativeFeatureWindow(diagram, second.signal);
      await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));

      const answer = { table: "orders" };
      if (end === "aborted during disable") {
        first.abort();
        // Let the previously admitted Promise queue drain with the native disable still pending.
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
        expect(native.create).toHaveBeenCalledOnce();
        disable.release();
      } else {
        a.channel.postMessage({ type: "result", label: a.label, result: answer });
      }
      await waitFor(() => expect(native.destroy).toHaveBeenCalledExactlyOnceWith(a!.label));
      expect(native.enabled).toHaveBeenCalledExactlyOnceWith(false);
      expect(native.create).toHaveBeenCalledOnce();
      destroy.release();
      await waitFor(() => expect(native.enabled).toHaveBeenLastCalledWith(true));
      expect(native.create).toHaveBeenCalledOnce();
      enable.release();

      await expect(opening).resolves.toEqual(end === "answered during focus" ? answer : null);
      await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));
      b = readyChild(1);
      await waitFor(() => expect(native.enabled.mock.calls).toEqual([[false], [true], [false]]));
      second.abort();
      await expect(next).resolves.toBeNull();
      expect(native.enabled.mock.calls).toEqual([[false], [true], [false], [true]]);
      expect(native.destroy.mock.calls).toEqual([[a.label], [b.label]]);
    } finally {
      first.abort();
      second.abort();
      disable.release();
      destroy.release();
      enable.release();
      focus.release();
      a?.channel.close();
      b?.channel.close();
      await Promise.allSettled([opening, next]);
    }
  },
);

it("destroys the abandoned feature child when native creation finishes after abort", async () => {
  let created!: () => void;
  native.created.mockImplementationOnce((accept) => (created = accept));
  native.destroy.mockRejectedValueOnce(new Error("The first window is still being created"));
  const first = new AbortController();
  const second = new AbortController();
  const opening = openNativeFeatureWindow(diagram, first.signal);
  let next: Promise<unknown> | undefined;
  try {
    await waitFor(() => expect(native.created).toHaveBeenCalledOnce());
    const [abandoned] = native.create.mock.calls[0]!;
    next = openNativeFeatureWindow(diagram, second.signal);
    await waitFor(() => expect(native.owner).toHaveBeenCalledTimes(2));
    first.abort();
    await expect(opening).resolves.toBeNull();
    await waitFor(() => expect(native.create).toHaveBeenCalledTimes(2));

    created();
    await waitFor(() => expect(native.destroy.mock.calls).toEqual([[abandoned], [abandoned]]));
    expect(native.enabled).not.toHaveBeenCalled();
    expect(native.focus).not.toHaveBeenCalled();
  } finally {
    first.abort();
    second.abort();
    await Promise.allSettled([opening, next]);
  }
});

it.each(["accepted", "denied", "pending"] as const)(
  "answers only fresh requests from the private shown Sync child with focus %s",
  async (foreground) => {
    let finishFocus!: () => void;
    const focusing = new Promise<void>((resolve, reject) => {
      finishFocus =
        foreground !== "denied"
          ? resolve
          : () => reject(new Error("Windows denied foreground focus"));
    });
    void focusing.catch(() => undefined);
    native.focus.mockReturnValueOnce(focusing);
    const handle = vi.fn(async (_request: unknown) => ["users"]);
    const lifecycle = new AbortController();
    const opening = openNativeFeatureWindow(
      { feature: "sync", title: "Sync Database", payload: null, width: 640, height: 480 },
      lifecycle.signal,
      handle,
    );
    let peer: NodeBroadcastChannel | undefined;
    let publicChannel: NodeBroadcastChannel | undefined;
    try {
      await waitFor(() => expect(native.create).toHaveBeenCalledOnce());
      const [label, { url }] = native.create.mock.calls[0]!;
      const capability = nativeFeatureOwnerCapability(new URL(url).hash);
      expect(capability?.scope).toBe("sync");
      const token = capability?.token;
      expect(token).toHaveLength(36);
      expect(token).not.toContain(label);
      const address = { label, rendererId: crypto.randomUUID() };
      const requestId = crypto.randomUUID();
      const request = { op: "pending-edits", profileId: "target", database: "reports" };
      const messages: NativeFeatureWindowMessage[] = [];
      const publicMessages = vi.fn();
      peer = new NodeBroadcastChannel(nativeFeatureChannelName(label, token));
      publicChannel = new NodeBroadcastChannel(nativeFeatureChannelName(label));
      peer.onmessage = (event) => messages.push(event.data as NativeFeatureWindowMessage);
      publicChannel.onmessage = publicMessages;
      publicChannel.postMessage({ ...address, type: "hello" });
      peer.postMessage({ ...address, type: "hello" });
      await waitFor(() =>
        expect(messages).toContainEqual(expect.objectContaining({ ...address, type: "open" })),
      );
      const sendRequest = { ...address, type: "owner-request", requestId, request };
      peer.postMessage(sendRequest);
      // The second hello on the same channel is a barrier behind the request from the hidden child.
      peer.postMessage({ ...address, type: "hello" });
      await waitFor(() => expect(messages.filter(({ type }) => type === "open")).toHaveLength(2));
      expect(handle).not.toHaveBeenCalled();
      peer.postMessage({ ...address, type: "ready" });
      await waitFor(() => expect(native.focus).toHaveBeenCalledOnce());
      if (foreground !== "pending") finishFocus();
      await Promise.race([
        waitFor(() => expect(messages).toContainEqual({ ...address, type: "active" })),
        opening.then(() => {
          throw new Error("The visible Sync child closed before its workspace activated.");
        }),
      ]);
      expect(native.destroy).not.toHaveBeenCalled();

      publicChannel.postMessage({ ...sendRequest, requestId: crypto.randomUUID() });
      peer.postMessage({ ...sendRequest, rendererId: crypto.randomUUID() });
      peer.postMessage(sendRequest);
      peer.postMessage(sendRequest);
      await waitFor(() =>
        expect(messages).toContainEqual({
          ...address,
          type: "owner-reply",
          requestId,
          ok: true,
          value: ["users"],
        }),
      );
      expect(handle).toHaveBeenCalledExactlyOnceWith(request);
      expect(publicMessages).not.toHaveBeenCalled();

      // A private-channel hello from a different renderer is a reload, not another Sync run.
      peer.postMessage({ ...address, type: "hello", rendererId: crypto.randomUUID() });
      await expect(opening).resolves.toBeNull();
      expect(native.destroy).toHaveBeenCalledOnce();
      expect(native.enabled).toHaveBeenLastCalledWith(true);
    } finally {
      lifecycle.abort();
      finishFocus();
      peer?.close();
      publicChannel?.close();
      await opening.catch(() => undefined);
    }
  },
);
