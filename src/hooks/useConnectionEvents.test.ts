import { QueryClient, QueryObserver } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  ipc,
  type ConnStatus,
  type ConnectionInfo,
  type ConnectionProfile,
  type ExplainResult,
  type QueryEvent,
} from "@/lib/ipc";
import { setCommitting } from "@/features/commit/store";
import { applyEncoding } from "@/features/connections/encoding";
import { closeDiagram, openDiagram, useDiagramStore } from "@/features/diagram/store";
import { cancelQuery, explainQuery, runQuery } from "@/features/editor/controller";
import { dropEditor, getEditorState, seedEditor } from "@/features/editor/editorStates";
import { newRun } from "@/features/editor/runModel";
import { closeImport, openImport, useImportStore } from "@/features/import/store";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { insertRow, pendingCount } from "@/features/staging/model";
import { rowKeys } from "@/features/table-tab/useTableRows";
import { BASE_CAPS } from "@/lib/caps";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { resultData } from "@/stores/resultData";
import { useTableTabsStore } from "@/stores/tableTabs";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import {
  applyStatus,
  bannerState,
  checkPinnedConnection,
  isReconnecting,
  PING_TIMEOUT_MS,
  pingWithDeadline,
  reconnectConnection,
  reconnectPinnedConnection,
  startKeepalive,
  statusFromPing,
  type KeepaliveOptions,
} from "./useConnectionEvents";

const toasts = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(vi.fn(), toasts) }));

function info(connectionId: string, profileId = "p-local-pg"): ConnectionInfo {
  return {
    connectionId,
    profileId,
    name: "Local PG",
    color: null,
    driver: "postgres",
    serverVersion: "17",
    currentDatabase: "postgres",
    currentUser: "postgres",
    tunnel: null,
    readOnly: false,
  };
}

function open(status: ConnStatus, message: string | null = null): OpenConnection {
  return { info: info("c1"), status, message, currentSchema: null };
}

const testClient = () => new QueryClient({ defaultOptions: { queries: { retry: false } } });

/**
 * A mounted query (like the open tab's grid) whose first fetch fails when `fails` is set; returns
 * how many times it has fetched.
 */
async function mountQuery(qc: QueryClient, queryKey: string[], fails: boolean) {
  let calls = 0;
  const observer = new QueryObserver(qc, {
    queryKey,
    queryFn: () => {
      calls++;
      return fails && calls === 1
        ? Promise.reject(new Error("connection lost"))
        : Promise.resolve([]);
    },
  });
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(qc.getQueryState(queryKey)?.fetchStatus).toBe("idle"));
  return { calls: () => calls, unsubscribe };
}

function resetStores() {
  useConnectionsStore.setState({
    byId: {},
    order: [],
    activeId: null,
    disconnecting: [],
    verifiedReplacement: null,
  });
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    queryCounter: 0,
    closeRequest: null,
  });
}

describe("bannerState", () => {
  it("is hidden for healthy connections", () => {
    expect(bannerState(null, false)).toBeNull();
    expect(bannerState(open("connected"), false)).toBeNull();
    expect(bannerState(open("disconnected"), false)).toBeNull();
  });

  it("offers a reconnect for a lost connection", () => {
    expect(bannerState(open("lost", "server closed the connection"), false)).toEqual({
      title: "Connection to Local PG lost",
      message: "server closed the connection",
      spinning: false,
      canReconnect: true,
    });
  });

  it("spins while reconnecting and disables the button only for its own attempt", () => {
    expect(bannerState(open("reconnecting"), false)).toMatchObject({
      title: "Reconnecting to Local PG…",
      spinning: true,
      canReconnect: true,
    });
    expect(bannerState(open("lost"), true)).toMatchObject({ spinning: true, canReconnect: false });
  });
});

describe("statusFromPing", () => {
  it("maps failures and unknown sessions to lost", () => {
    expect(statusFromPing("connected", null)).toBe("lost");
    expect(statusFromPing("connected", "disconnected")).toBe("lost");
    expect(statusFromPing("connected", "lost")).toBe("lost");
  });
  it("reports recovery and ignores no-ops", () => {
    expect(statusFromPing("lost", "connected")).toBe("connected");
    expect(statusFromPing("connected", "connected")).toBeNull();
    expect(statusFromPing("lost", "lost")).toBeNull();
  });
  it("does not interrupt a reconnect in flight", () => {
    expect(statusFromPing("reconnecting", null)).toBeNull();
    expect(statusFromPing("reconnecting", "connected")).toBe("connected");
  });
});

describe("checking the connection from an open dialog", () => {
  const store = useConnectionsStore.getState;

  beforeEach(() => resetStores());
  afterEach(() => vi.restoreAllMocks());

  it("reconciles a successful ping when the backend does not emit a status change", async () => {
    const target = open("lost", "Connection was interrupted");
    store().add(target.info);
    store().setStatus("c1", target.status, target.message);
    const ping = vi.spyOn(ipc.connections, "ping").mockResolvedValue("connected");
    const qc = testClient();
    const key = ["table", "c1"];
    const observer = await mountQuery(qc, key, true);
    try {
      await expect(checkPinnedConnection(target, qc)).resolves.toBe(true);
      expect(ping).toHaveBeenCalledExactlyOnceWith("c1");
      expect(store().byId.c1).toMatchObject({
        info: target.info,
        status: "connected",
        message: null,
      });
      await vi.waitFor(() => expect(observer.calls()).toBe(2));
    } finally {
      observer.unsubscribe();
    }
  });

  it("keeps the original lost status after an unsuccessful check and allows a fresh click", async () => {
    const target = open("lost", "The server is down");
    store().add(target.info);
    store().setStatus("c1", target.status, target.message);
    const ping = vi.spyOn(ipc.connections, "ping").mockResolvedValueOnce("lost");
    ping.mockResolvedValueOnce("connected");
    const qc = testClient();
    await expect(checkPinnedConnection(target, qc)).resolves.toBe(false);
    expect(store().byId.c1).toMatchObject({ status: "lost", message: "The server is down" });
    await expect(checkPinnedConnection(target, qc)).resolves.toBe(true);
    expect(ping.mock.calls).toEqual([["c1"], ["c1"]]);
  });

  it("ignores a delayed successful answer after the target switches away and back", async () => {
    const target = open("lost");
    store().add(target.info);
    store().setStatus("c1", "lost");
    let resolve!: (status: ConnStatus) => void;
    const ping = vi.spyOn(ipc.connections, "ping").mockReturnValueOnce(
      new Promise<ConnStatus>((done) => {
        resolve = done;
      }),
    );
    const result = checkPinnedConnection(target, testClient());
    expect(ping).toHaveBeenCalledExactlyOnceWith("c1");

    store().setSwitchingDatabase("c1", true);
    store().setInfo({ ...target.info, currentDatabase: "a_different_database" });
    store().setInfo(target.info);
    store().setSwitchingDatabase("c1", false);
    resolve("connected");

    await expect(result).resolves.toBe(false);
    expect(store().byId.c1?.status).toBe("lost");
  });

  it("skips checking after the original connection was replaced or began disconnecting", async () => {
    const target = open("lost");
    store().add(target.info);
    store().setStatus("c1", "lost");
    const ping = vi.spyOn(ipc.connections, "ping").mockResolvedValue("connected");

    useConnectionsStore.setState({ disconnecting: ["c1"] });
    const qc = testClient();
    await expect(checkPinnedConnection(target, qc)).resolves.toBe(false);
    useConnectionsStore.setState({ disconnecting: [] });
    store().remove("c1");
    store().add({ ...target.info, connectionId: "replacement" });
    await expect(checkPinnedConnection(target, qc)).resolves.toBe(false);
    expect(ping).not.toHaveBeenCalled();
  });
});

describe("recovering the original dialog target into a verified session", () => {
  const table = { schema: "public", name: "users" };

  beforeEach(() => resetStores());
  afterEach(() => {
    closeDiagram();
    closeImport();
    vi.restoreAllMocks();
  });

  function openDrafts() {
    const target = open("lost");
    const store = useConnectionsStore.getState();
    store.add(target.info);
    openImport({ connectionId: "c1", kind: "csv", table }, "/Users/me/Downloads/users.csv");
    openDiagram({ connectionId: "c1", schema: "public", tables: [table] });
    store.setStatus("c1", "lost");
    return target;
  }

  it("publishes the verified ID handoff atomically and keeps both draft generations", async () => {
    const target = openDrafts();
    const sameSource = vi.spyOn(ipc.connections, "sameSource").mockResolvedValue(true);
    const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue(info("c2"));
    const disconnect = vi.spyOn(ipc.connections, "disconnect").mockResolvedValue();
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const session = useImportStore.getState().session;
    const seq = useDiagramStore.getState().seq;
    const handoff = vi.fn();
    const stop = useConnectionsStore.subscribe((state, prev) => {
      if (state.verifiedReplacement !== prev.verifiedReplacement && state.verifiedReplacement) {
        handoff(state.verifiedReplacement, state.byId.c1?.status, state.byId.c2?.status);
      }
    });
    try {
      await expect(reconnectPinnedConnection(target, testClient())).resolves.toBe(true);
      expect(connect).toHaveBeenCalledExactlyOnceWith("p-local-pg", undefined, "postgres", "c1");
      expect(sameSource).toHaveBeenCalledExactlyOnceWith("c1", "c2");
      expect(disconnect).toHaveBeenCalledExactlyOnceWith("c1");
      expect(handoff).toHaveBeenCalledExactlyOnceWith(
        { previousId: "c1", connectionId: "c2" },
        undefined,
        "connected",
      );
      expect(useImportStore.getState()).toMatchObject({
        request: { connectionId: "c2", table },
        session,
      });
      expect(useDiagramStore.getState()).toMatchObject({
        request: { connectionId: "c2", tables: [table] },
        seq,
      });
    } finally {
      stop();
    }
  });

  it("keeps both drafts on the original ID when the replacement source cannot be verified", async () => {
    const target = openDrafts();
    vi.spyOn(ipc.connections, "sameSource").mockResolvedValue(false);
    vi.spyOn(ipc.connections, "connect").mockResolvedValue(info("c2"));
    const disconnect = vi.spyOn(ipc.connections, "disconnect").mockResolvedValue();
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");

    await expect(reconnectPinnedConnection(target, testClient())).resolves.toBe(false);
    expect(disconnect).toHaveBeenCalledExactlyOnceWith("c2");
    expect(useConnectionsStore.getState().verifiedReplacement).toBeNull();
    expect(useConnectionsStore.getState().byId.c1?.status).toBe("lost");
    expect(useImportStore.getState().request?.connectionId).toBe("c1");
    expect(useDiagramStore.getState().request?.connectionId).toBe("c1");
  });

  it("does not start a replacement if the original database switched while the ping was pending", async () => {
    const target = openDrafts();
    let resolve!: (status: ConnStatus) => void;
    vi.spyOn(ipc.connections, "ping").mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const connect = vi.spyOn(ipc.connections, "connect");
    const attempt = reconnectPinnedConnection(target, testClient());
    const store = useConnectionsStore.getState();
    store.setSwitchingDatabase("c1", true);
    store.setInfo({ ...target.info, currentDatabase: "another_database" });
    store.setSwitchingDatabase("c1", false);
    resolve("lost");

    await expect(attempt).resolves.toBe(false);
    expect(connect).not.toHaveBeenCalled();
    expect(useConnectionsStore.getState().verifiedReplacement).toBeNull();
  });

  it("keeps an owned SSH dialog's check on the existing tunnel and session", async () => {
    const target = openDrafts();
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const connect = vi.spyOn(ipc.connections, "connect");
    await expect(reconnectPinnedConnection(target, testClient(), true)).resolves.toBe(false);
    expect(connect).not.toHaveBeenCalled();
  });
});

describe("applyStatus", () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
    useConnectionsStore.getState().add(info("c1"));
  });

  it("toasts once on loss and once on recovery", () => {
    applyStatus("c1", "lost", "boom");
    applyStatus("c1", "lost", "boom");
    expect(useConnectionsStore.getState().byId.c1).toMatchObject({
      status: "lost",
      message: "boom",
    });
    expect(toasts.error).toHaveBeenCalledTimes(1);
    applyStatus("c1", "connected");
    expect(toasts.success).toHaveBeenCalledTimes(1);
  });

  it("ignores unknown connections", () => {
    applyStatus("nope", "lost");
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("refetches the connection's failed queries when it comes back", async () => {
    const qc = testClient();
    const failed = await mountQuery(qc, ["rows", "c1", "t"], true);
    const healthy = await mountQuery(qc, ["tables", "c1", "public"], false);
    const other = await mountQuery(qc, ["rows", "c2", "t"], true);
    expect(qc.getQueryState(["rows", "c1", "t"])?.status).toBe("error");

    applyStatus("c1", "lost", "boom", qc);
    applyStatus("c1", "connected", null, qc);
    await vi.waitFor(() => expect(qc.getQueryState(["rows", "c1", "t"])?.status).toBe("success"));
    expect(failed.calls()).toBe(2);
    // Healthy data and other connections are left alone.
    expect(healthy.calls()).toBe(1);
    expect(other.calls()).toBe(1);
    [failed, healthy, other].forEach((q) => q.unsubscribe());
  });
});

describe("pingWithDeadline", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("passes a prompt answer through and times out a silent server", async () => {
    await expect(pingWithDeadline(Promise.resolve("connected"))).resolves.toBe("connected");
    const silent = pingWithDeadline(new Promise<ConnStatus>(() => {}), 5_000);
    const settled = vi.fn();
    silent.catch(settled);
    await vi.advanceTimersByTimeAsync(4_999);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ code: "TIMEOUT" }));
  });
});

describe("startKeepalive", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function fakeDoc(initial: DocumentVisibilityState = "visible") {
    const target = new EventTarget();
    const doc = {
      visibilityState: initial,
      addEventListener: target.addEventListener.bind(target),
      removeEventListener: target.removeEventListener.bind(target),
    };
    return {
      doc: doc as unknown as NonNullable<KeepaliveOptions["doc"]>,
      set(v: DocumentVisibilityState) {
        doc.visibilityState = v;
        target.dispatchEvent(new Event("visibilitychange"));
      },
    };
  }

  function setup(ids = ["a", "b"], initial: DocumentVisibilityState = "visible") {
    const ping = vi.fn(async (_id: string): Promise<ConnStatus> => "connected");
    const onResult = vi.fn();
    const { doc, set } = fakeDoc(initial);
    const stop = startKeepalive({
      ping,
      connectionIds: () => ids,
      onResult,
      intervalMs: 60_000,
      doc,
    });
    return { ping, onResult, stop, setVisibility: set };
  }

  it("pings every open connection once per interval while visible", async () => {
    const { ping, onResult, stop } = setup();
    await vi.advanceTimersByTimeAsync(59_999);
    expect(ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(ping.mock.calls.map((c) => c[0])).toEqual(["a", "b"]);
    expect(onResult).toHaveBeenCalledWith("a", "connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(4);
    stop();
  });

  it("pauses while hidden and catches up when shown after a missed beat", async () => {
    const { ping, setVisibility, stop } = setup(["a"]);
    await vi.advanceTimersByTimeAsync(30_000);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(120_000);
    expect(ping).not.toHaveBeenCalled();
    setVisibility("visible");
    expect(ping).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(2);
    stop();
  });

  it("does not ping early when the window comes back quickly", async () => {
    const { ping, setVisibility, stop } = setup(["a"]);
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility("hidden");
    await vi.advanceTimersByTimeAsync(10_000);
    setVisibility("visible");
    expect(ping).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(1);
    stop();
  });

  it("starts paused when hidden", async () => {
    const { ping, stop } = setup(["a"], "hidden");
    await vi.advanceTimersByTimeAsync(180_000);
    expect(ping).not.toHaveBeenCalled();
    stop();
  });

  it("reports errors, skips connections whose ping is still in flight, and stops cleanly", async () => {
    let release: (s: ConnStatus) => void = () => {};
    const ping = vi.fn((id: string) =>
      id === "slow"
        ? new Promise<ConnStatus>((r) => (release = r))
        : Promise.reject(new Error("socket closed")),
    );
    const onResult = vi.fn();
    const { doc } = fakeDoc();
    const stop = startKeepalive({
      ping,
      connectionIds: () => ["slow", "bad"],
      onResult,
      intervalMs: 1_000,
      doc,
    });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(ping.mock.calls.map((c) => c[0])).toEqual(["slow", "bad", "bad"]);
    expect(onResult).toHaveBeenCalledWith("bad", null, expect.any(Error));
    stop();
    release("connected");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(onResult).not.toHaveBeenCalledWith("slow", "connected");
    expect(ping).toHaveBeenCalledTimes(3);
  });

  it("reports a ping that never answers (half-open socket) after the deadline", async () => {
    let release: (s: ConnStatus) => void = () => {};
    const ping = vi.fn(() => new Promise<ConnStatus>((r) => (release = r)));
    const onResult = vi.fn();
    const { doc } = fakeDoc();
    const stop = startKeepalive({
      ping,
      connectionIds: () => ["a"],
      onResult,
      intervalMs: 60_000,
      timeoutMs: 8_000,
      doc,
    });
    await vi.advanceTimersByTimeAsync(60_000 + 7_999);
    expect(ping).toHaveBeenCalledTimes(1);
    expect(onResult).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(onResult).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledWith("a", null, expect.objectContaining({ code: "TIMEOUT" }));
    // The hung ping is not stacked with more pings on later beats…
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(ping).toHaveBeenCalledTimes(1);
    expect(onResult).toHaveBeenCalledTimes(1);
    // …and its late answer still counts (the network came back).
    release("connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(onResult).toHaveBeenLastCalledWith("a", "connected");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ping).toHaveBeenCalledTimes(2);
    stop();
  });

  it("waits for the native ping without mistaking an IPC stall for a lost connection", async () => {
    let release: (status: ConnStatus) => void = () => {};
    const ping = vi.fn(() => new Promise<ConnStatus>((resolve) => (release = resolve)));
    const onResult = vi.fn();
    const { doc } = fakeDoc();
    const stop = startKeepalive({
      ping,
      connectionIds: () => ["a"],
      onResult,
      intervalMs: 60_000,
      timeoutMs: null,
      doc,
    });
    await vi.advanceTimersByTimeAsync(60_000 + 15_000);
    expect(ping).toHaveBeenCalledOnce();
    expect(onResult).not.toHaveBeenCalled();
    release("connected");
    await vi.advanceTimersByTimeAsync(0);
    expect(onResult).toHaveBeenCalledExactlyOnceWith("a", "connected");
    stop();
  });

  it("does not report a deadline that expires after stopping", async () => {
    const onResult = vi.fn();
    const { doc } = fakeDoc();
    const stop = startKeepalive({
      ping: () => new Promise<ConnStatus>(() => {}),
      connectionIds: () => ["a"],
      onResult,
      intervalMs: 1_000,
      timeoutMs: 8_000,
      doc,
    });
    await vi.advanceTimersByTimeAsync(1_000);
    stop();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(onResult).not.toHaveBeenCalled();
  });
});

describe("reconnectConnection", () => {
  beforeEach(() => {
    resetStores();
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  /** A promise with its resolve/reject handles. */
  function deferred<T>() {
    let resolve!: (v: T) => void;
    let reject!: (e: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  /** A real (mock-backend) session on the profile's default database, switched to `database`. */
  async function lostSessionOn(database: string) {
    const live = await ipc.connections.connect("p-local-pg");
    const switched = await ipc.connections.switchDatabase(live.connectionId, database);
    const conns = useConnectionsStore.getState();
    conns.add(live);
    conns.setInfo(switched);
    conns.setCurrentSchema(live.connectionId, "public");
    const tab = useTabsStore.getState().openTable(live.connectionId, {
      schema: "public",
      name: "users",
    });
    // A transport loss leaves its connection record available for source comparison.
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    conns.setStatus(live.connectionId, "lost", "server closed the connection unexpectedly");
    return { oldId: live.connectionId, defaultDb: live.currentDatabase, tab };
  }

  it("keeps the database the user had switched to on the new session", async () => {
    const { oldId, defaultDb, tab } = await lostSessionOn("ecommerce_sales");
    expect(defaultDb).not.toBe("ecommerce_sales");

    await expect(reconnectConnection(oldId, new QueryClient())).resolves.toBe("reconnected");

    const after = useConnectionsStore.getState();
    const fresh = after.activeId!;
    expect(fresh).not.toBe(oldId);
    expect(after.byId[fresh]?.info.currentDatabase).toBe("ecommerce_sales");
    expect(after.byId[fresh]?.currentSchema).toBe("public");
    const backend = (await ipc.connections.list()).find((c) => c.connectionId === fresh);
    expect(backend?.currentDatabase).toBe("ecommerce_sales");
    expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(fresh);
  });

  it.each([
    { driver: "duckdb", database: "qa_file", expected: "qa_file" },
    { driver: "postgres", database: "postgres", expected: null },
  ] as const)(
    "replaces an unselected $driver session with the appropriate catalog",
    async ({ driver, database, expected }) => {
      const caps = BASE_CAPS[driver];
      const fresh: ConnectionInfo = {
        ...info("c2", "qa-profile"),
        driver,
        currentDatabase: database,
        capabilities: { ...caps, namespaces: { ...caps.namespaces, databases: true } },
      };
      const old = { ...fresh, connectionId: "c1", currentDatabase: null };
      useConnectionsStore.getState().add(old);
      const tab = useTabsStore.getState().newQuery(old.connectionId);
      vi.spyOn(ipc.connections, "connect").mockResolvedValue(fresh);
      vi.spyOn(ipc.connections, "sameSource").mockResolvedValue(true);
      vi.spyOn(ipc.connections, "disconnect").mockResolvedValue(undefined);

      await expect(
        reconnectConnection(old.connectionId, testClient(), { force: true }),
      ).resolves.toBe("reconnected");

      expect(useConnectionsStore.getState().byId[fresh.connectionId]?.info.currentDatabase).toBe(
        expected,
      );
      expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(
        fresh.connectionId,
      );
    },
  );

  it("leaves the tabs alone when the database cannot be reopened", async () => {
    const { oldId, tab } = await lostSessionOn("ecommerce_sales");
    const before = new Set((await ipc.connections.list()).map((c) => c.connectionId));
    vi.spyOn(ipc.connections, "connect").mockRejectedValue({
      code: "QUERY_FAILED",
      message: 'database "ecommerce_sales" does not exist',
    });
    const disconnect = vi.spyOn(ipc.connections, "disconnect");

    await expect(reconnectConnection(oldId, new QueryClient())).resolves.toBe("failed");

    const after = useConnectionsStore.getState();
    expect(after.order).toEqual([oldId]);
    expect(after.byId[oldId]?.status).toBe("lost");
    expect(after.byId[oldId]?.message).toMatch(/database "ecommerce_sales" does not exist/);
    expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
    expect(disconnect).not.toHaveBeenCalled();
    const leftover = (await ipc.connections.list()).filter((c) => !before.has(c.connectionId));
    expect(leftover).toEqual([]);
    expect(toasts.error).toHaveBeenCalledWith(
      "Could not reconnect to Local Postgres",
      expect.anything(),
    );
  });

  it("does not wait minutes on a ping that never answers", async () => {
    const live = await ipc.connections.connect("p-local-pg");
    const oldId = live.connectionId;
    vi.useFakeTimers();
    useConnectionsStore.getState().add(live);
    useConnectionsStore.getState().setStatus(oldId, "lost");
    vi.spyOn(ipc.connections, "ping").mockReturnValue(new Promise<ConnStatus>(() => {}));
    const connect = vi.spyOn(ipc.connections, "connect");

    const outcome = reconnectConnection(oldId, new QueryClient());
    await vi.advanceTimersByTimeAsync(PING_TIMEOUT_MS - 1);
    expect(connect).not.toHaveBeenCalled();
    expect(useConnectionsStore.getState().byId[oldId]?.status).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(connect.mock.calls.map(([profileId]) => profileId)).toEqual(["p-local-pg"]);
    await expect(outcome).resolves.toBe("reconnected");
  });

  it("shares one attempt per connection", async () => {
    const live = await ipc.connections.connect("p-local-pg");
    const fresh = await ipc.connections.connect("p-local-pg");
    const oldId = live.connectionId;
    useConnectionsStore.getState().add(live);
    useConnectionsStore.getState().setStatus(oldId, "lost");
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const opened = deferred<ConnectionInfo>();
    const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(opened.promise);
    const qc = new QueryClient();

    const first = reconnectConnection(oldId, qc);
    const second = reconnectConnection(oldId, qc);
    expect(second).toBe(first);
    expect(isReconnecting(oldId)).toBe(true);
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
    opened.resolve(fresh);
    await expect(first).resolves.toBe("reconnected");
    expect(isReconnecting(oldId)).toBe(false);
    expect(connect).toHaveBeenCalledTimes(1);
    expect(useConnectionsStore.getState().order).toEqual([fresh.connectionId]);
  });

  it("closes the new session instead of resurrecting a connection the user disconnected", async () => {
    useConnectionsStore.getState().add(info("dead"));
    useConnectionsStore.getState().setStatus("dead", "lost");
    useTabsStore.getState().newQuery("dead");
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const opened = deferred<ConnectionInfo>();
    const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(opened.promise);
    const disconnect = vi.spyOn(ipc.connections, "disconnect").mockResolvedValue(undefined);

    const outcome = reconnectConnection("dead", new QueryClient());
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    // What useDisconnect does.
    useTabsStore.getState().closeForConnection("dead");
    useConnectionsStore.getState().remove("dead");
    opened.resolve(info("fresh"));

    await expect(outcome).resolves.toBe("failed");
    expect(useConnectionsStore.getState()).toMatchObject({ order: [], activeId: null, byId: {} });
    expect(disconnect).toHaveBeenCalledWith("fresh");
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("refetches what failed while the connection was down when the old session answers", async () => {
    const live = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(live);
    useConnectionsStore.getState().setStatus(live.connectionId, "lost", "timeout");
    const qc = testClient();
    const grid = await mountQuery(qc, ["rows", live.connectionId, "public.users"], true);
    await expect(reconnectConnection(live.connectionId, qc)).resolves.toBe("alive");
    await vi.waitFor(() => expect(grid.calls()).toBe(2));
    expect(qc.getQueryState(["rows", live.connectionId, "public.users"])?.status).toBe("success");
    grid.unsubscribe();
  });

  it("only flips the status back when the old session answers a ping", async () => {
    const live = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(live);
    useConnectionsStore.getState().setStatus(live.connectionId, "lost", "timeout");
    const qc = new QueryClient();
    await expect(reconnectConnection(live.connectionId, qc)).resolves.toBe("alive");
    expect(useConnectionsStore.getState().byId[live.connectionId]?.status).toBe("connected");
    expect(toasts.success).toHaveBeenCalledWith(`Reconnected to ${live.name}`, expect.anything());
  });

  it("opens a fresh connection and moves tabs, focus, order and schema onto it", async () => {
    const live = await ipc.connections.connect("p-local-pg");
    const oldId = live.connectionId;
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const conns = useConnectionsStore.getState();
    conns.add(live);
    conns.add(info("other", "p-shop-mysql"));
    conns.setActive(oldId);
    conns.setCurrentSchema(oldId, "inventory");
    conns.setStatus(oldId, "lost", "broken pipe");
    const tabs = useTabsStore.getState();
    const t1 = tabs.openTable(oldId, { schema: "inventory", name: "items" });
    const t2 = tabs.newQuery("other");
    const qc = new QueryClient();
    qc.setQueryData(["tables", oldId, "inventory"], []);
    qc.setQueryData(["tables", "other", "public"], []);

    await expect(reconnectConnection(oldId, qc)).resolves.toBe("reconnected");

    const after = useConnectionsStore.getState();
    const fresh = after.order[0]!;
    expect(fresh).not.toBe(oldId);
    expect(after.order).toEqual([fresh, "other"]);
    expect(after.activeId).toBe(fresh);
    expect(after.byId[oldId]).toBeUndefined();
    expect(after.byId[fresh]).toMatchObject({ status: "connected", currentSchema: "inventory" });
    expect(useTabsStore.getState().tabs.map((t) => [t.id, t.connectionId])).toEqual([
      [t1, fresh],
      [t2, "other"],
    ]);
    expect(qc.getQueryData(["tables", oldId, "inventory"])).toBeUndefined();
    expect(qc.getQueryData(["tables", "other", "public"])).toEqual([]);
    expect(toasts.success).toHaveBeenCalled();
  });

  it("keeps the connection marked lost when reconnecting fails", async () => {
    useConnectionsStore.getState().add(info("dead", "no-such-profile"));
    useConnectionsStore.getState().setStatus("dead", "lost");
    await expect(reconnectConnection("dead", new QueryClient())).resolves.toBe("failed");
    const conn = useConnectionsStore.getState().byId.dead;
    expect(conn?.status).toBe("lost");
    expect(conn?.message).toMatch(/no-such-profile/);
    expect(toasts.error).toHaveBeenCalledWith(
      "Could not reconnect to Local PG",
      expect.objectContaining({ description: expect.stringMatching(/no-such-profile/) }),
    );
  });

  it("preserves the original lost workspace when its SSH prompt is cancelled", async () => {
    const oldId = "cancelled-ssh-reconnect";
    const conns = useConnectionsStore.getState();
    conns.add({ ...info(oldId), tunnel: { localPort: 55000 } });
    conns.setStatus(oldId, "lost", "The SSH tunnel stopped");
    const tab = useTabsStore.getState().newQuery(oldId);
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    vi.spyOn(ipc.connections, "connect").mockRejectedValue({
      code: "CANCELLED",
      message: "query cancelled",
    });
    const sameSource = vi.spyOn(ipc.connections, "sameSource");
    const disconnect = vi.spyOn(ipc.connections, "disconnect");

    await expect(reconnectConnection(oldId, testClient())).resolves.toBe("cancelled");

    expect(useConnectionsStore.getState().byId[oldId]).toMatchObject({
      status: "lost",
      message: "The SSH tunnel stopped",
    });
    expect(useTabsStore.getState().activeId).toBe(tab);
    expect(sameSource).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(toasts.success).not.toHaveBeenCalled();
    expect(toasts.error).not.toHaveBeenCalled();
  });

  it("keeps a lost workspace when the old backend record is missing at reconnect preflight", async () => {
    const { oldId, tab } = await lostSessionOn("ecommerce_sales");
    await ipc.connections.disconnect(oldId);
    const before = await ipc.connections.list();
    const compare = vi.spyOn(ipc.connections, "sameSource");
    const disconnect = vi.spyOn(ipc.connections, "disconnect");
    const qc = testClient();
    const gridKey = ["rows", oldId, "public.users"];
    qc.setQueryData(gridKey, [{ id: 1, name: "Original user" }]);

    await expect(reconnectConnection(oldId, qc)).resolves.toBe("failed");

    const retained = useConnectionsStore.getState();
    expect(retained.order).toEqual([oldId]);
    expect(retained.byId[oldId]).toMatchObject({ status: "lost" });
    expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
    expect(qc.getQueryData(gridKey)).toEqual([{ id: 1, name: "Original user" }]);
    expect(compare).not.toHaveBeenCalled();
    expect(disconnect).not.toHaveBeenCalled();
    expect(await ipc.connections.list()).toEqual(before);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  it("only releases the new session when a lost workspace's source comparison fails after opening", async () => {
    const { oldId, tab } = await lostSessionOn("ecommerce_sales");
    const before = await ipc.connections.list();
    const compare = vi.spyOn(ipc.connections, "sameSource").mockRejectedValueOnce({
      code: "NOT_CONNECTED",
      message: "Could not compare the old session",
    });
    const disconnect = vi.spyOn(ipc.connections, "disconnect");
    const qc = testClient();
    const gridKey = ["rows", oldId, "public.users"];
    qc.setQueryData(gridKey, [{ id: 1, name: "Original user" }]);

    await expect(reconnectConnection(oldId, qc)).resolves.toBe("failed");

    const retained = useConnectionsStore.getState();
    expect(retained.order).toEqual([oldId]);
    expect(retained.byId[oldId]).toMatchObject({ status: "lost" });
    expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
    expect(qc.getQueryData(gridKey)).toEqual([{ id: 1, name: "Original user" }]);
    expect(compare).toHaveBeenCalledExactlyOnceWith(oldId, expect.any(String));
    const provisionalId = compare.mock.calls[0]![1];
    expect(provisionalId).not.toBe(oldId);
    expect(disconnect).toHaveBeenCalledExactlyOnceWith(provisionalId);
    expect(await ipc.connections.list()).toEqual(before);
    expect(toasts.success).not.toHaveBeenCalled();
  });

  describe("force (⇧⌘R, Connection ▸ Reconnect)", () => {
    /** A connected session that still answers a ping, with a table tab open on it. */
    async function healthySession() {
      const live = await ipc.connections.connect("p-local-pg");
      useConnectionsStore.getState().add(live);
      const tab = useTabsStore.getState().openTable(live.connectionId, {
        schema: "public",
        name: "users",
      });
      return { oldId: live.connectionId, live, tab };
    }

    function saveProfile(profile: ConnectionProfile) {
      return ipc.profiles.save({
        profile,
        clearPassword: false,
        password: null,
        sshPassword: null,
        sshPassphrase: null,
      });
    }

    async function openSavedProfile(overrides: Partial<ConnectionProfile> = {}) {
      const template = await ipc.profiles.get("p-local-pg");
      const profile = await saveProfile({
        ...template,
        id: crypto.randomUUID(),
        name: "Reconnect fixture",
        host: "original.example.test",
        updatedAt: "",
        ...overrides,
      });
      const live = await ipc.connections.connect(profile.id);
      useConnectionsStore.getState().add(live);
      const table = { schema: "public", name: "users" };
      const tab = useTabsStore.getState().openTable(live.connectionId, table);
      const cleanup = async () => {
        useTableTabsStore.getState().remove(tab);
        for (const connection of await ipc.connections.list()) {
          if (connection.profileId === profile.id)
            await ipc.connections.disconnect(connection.connectionId);
        }
        await ipc.profiles.delete(profile.id);
      };
      return { profile, live, oldId: live.connectionId, tab, table, cleanup };
    }

    it.each([false, true])(
      "keeps the old tab and table data after a host change with staged writes=%s",
      async (withStaging) => {
        const { profile, live, oldId, tab, table, cleanup } = await openSavedProfile();
        try {
          const qc = testClient();
          const req = { columns: null, filter: null, sort: [], limit: 4, offset: 0 };
          const key = rowKeys.page(oldId, table, req, 0);
          const oldRows = await ipc.browse.rows(oldId, { ...req, table });
          qc.setQueryData(key, oldRows);
          if (withStaging) {
            useTableTabsStore.getState().update(tab, ({ staging }) => ({
              staging: insertRow(staging, "new:0", []),
            }));
          }
          await saveProfile({
            ...profile,
            host: "replacement.example.test",
            ...(withStaging ? { options: { ...profile.options, bootstrapScript: "fail" } } : {}),
          });
          const compare = vi.spyOn(ipc.connections, "sameSource");
          const disconnect = vi.spyOn(ipc.connections, "disconnect");

          await expect(reconnectConnection(oldId, qc, { force: true })).resolves.toBe("failed");

          const retained = useConnectionsStore.getState();
          expect(retained.order).toEqual([oldId]);
          expect(retained.activeId).toBe(oldId);
          expect(retained.byId[oldId]).toMatchObject({ info: live, status: "connected" });
          expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
          expect(qc.getQueryData(key)).toEqual(oldRows);
          const staged = useTableTabsStore.getState().slices[tab]?.staging;
          expect(staged ? pendingCount(staged) : 0).toBe(withStaging ? 1 : 0);
          expect(compare).not.toHaveBeenCalled();
          expect(disconnect).not.toHaveBeenCalled();
          expect((await ipc.connections.list()).filter((c) => c.profileId === profile.id)).toEqual([
            live,
          ]);
          expect(toasts.success).not.toHaveBeenCalled();
          expect(toasts.error).toHaveBeenCalledExactlyOnceWith(
            `Could not reconnect to ${live.name}`,
            expect.objectContaining({
              description: expect.stringContaining("connection settings changed"),
            }),
          );
        } finally {
          await cleanup();
        }
      },
    );

    it("moves staged tabs normally after a cosmetic profile rename", async () => {
      const { profile, oldId, tab, cleanup } = await openSavedProfile();
      try {
        useTableTabsStore.getState().update(tab, ({ staging }) => ({
          staging: insertRow(staging, "new:0", []),
        }));
        await saveProfile({ ...profile, name: "Renamed reconnect fixture" });
        const compare = vi.spyOn(ipc.connections, "sameSource");
        const disconnect = vi.spyOn(ipc.connections, "disconnect");

        await expect(reconnectConnection(oldId, testClient(), { force: true })).resolves.toBe(
          "reconnected",
        );

        const { activeId, byId, order } = useConnectionsStore.getState();
        expect(activeId).not.toBe(oldId);
        expect(order).toEqual([activeId]);
        expect(byId[activeId!]?.info.name).toBe("Renamed reconnect fixture");
        expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(activeId);
        expect(pendingCount(useTableTabsStore.getState().slices[tab]!.staging)).toBe(1);
        expect(compare).toHaveBeenCalledExactlyOnceWith(oldId, activeId);
        expect(disconnect).toHaveBeenCalledExactlyOnceWith(oldId);
      } finally {
        await cleanup();
      }
    });

    it("recognizes the same source after reordering options and setting an omitted TLS field to null", async () => {
      const template = await ipc.profiles.get("p-local-pg");
      const options = { ...template.options };
      delete options.sslCertPath;
      const { profile, oldId, cleanup } = await openSavedProfile({ options });
      try {
        const { readOnly, sqliteForeignKeys, ...otherOptions } = profile.options;
        const reordered = { sqliteForeignKeys, readOnly, ...otherOptions, sslCertPath: null };
        expect(Object.keys(reordered)).not.toEqual(Object.keys(profile.options));
        await saveProfile({ ...profile, options: reordered });
        const compare = vi.spyOn(ipc.connections, "sameSource");

        await expect(reconnectConnection(oldId, testClient(), { force: true })).resolves.toBe(
          "reconnected",
        );

        const { activeId } = useConnectionsStore.getState();
        expect(activeId).not.toBe(oldId);
        expect(compare).toHaveBeenCalledExactlyOnceWith(oldId, activeId);
      } finally {
        await cleanup();
      }
    });

    it("opens the workspace's database directly after the saved default database changes", async () => {
      const { profile, oldId, tab, cleanup } = await openSavedProfile();
      try {
        const workspaceDatabase = "ecommerce_sales";
        const newDefault = "analytics";
        const switched = await ipc.connections.switchDatabase(oldId, workspaceDatabase);
        useConnectionsStore.getState().setInfo(switched);
        await saveProfile({ ...profile, database: newDefault });
        const connect = vi.spyOn(ipc.connections, "connect");
        const switchSession = vi.spyOn(ipc.connections, "switchDatabase");

        await expect(reconnectConnection(oldId, testClient(), { force: true })).resolves.toBe(
          "reconnected",
        );

        const { activeId, byId } = useConnectionsStore.getState();
        expect(activeId).not.toBe(oldId);
        expect(connect.mock.calls[0]?.[2]).toBe(workspaceDatabase);
        expect(switchSession).not.toHaveBeenCalled();
        expect(byId[activeId!]?.info.currentDatabase).toBe(workspaceDatabase);
        expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(activeId);
        expect((await ipc.profiles.get(profile.id)).database).toBe(newDefault);
      } finally {
        await cleanup();
      }
    });

    it("opens a new session although the old one still answers a ping", async () => {
      const { oldId, tab } = await healthySession();
      const ping = vi.spyOn(ipc.connections, "ping");
      const connect = vi.spyOn(ipc.connections, "connect");
      const disconnect = vi.spyOn(ipc.connections, "disconnect");

      await expect(reconnectConnection(oldId, new QueryClient(), { force: true })).resolves.toBe(
        "reconnected",
      );

      // No ping, one new session, the old one released exactly once.
      expect(ping).not.toHaveBeenCalled();
      expect(connect).toHaveBeenCalledTimes(1);
      expect(connect.mock.calls.map(([profileId]) => profileId)).toEqual(["p-local-pg"]);
      expect(disconnect).toHaveBeenCalledTimes(1);
      expect(disconnect).toHaveBeenCalledWith(oldId);
      const after = useConnectionsStore.getState();
      const fresh = after.order[0]!;
      expect(fresh).not.toBe(oldId);
      expect(after.order).toEqual([fresh]);
      expect(after.byId[fresh]?.status).toBe("connected");
      expect(after.byId[oldId]).toBeUndefined();
      // Tabs move onto the new session.
      expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(fresh);
      expect(toasts.success).toHaveBeenCalledWith(
        "Reconnected to Local Postgres",
        expect.objectContaining({ description: "Opened a new session; your tabs were kept." }),
      );
    });

    it.each(["before reconnect", "during source verification"])(
      "keeps the original session when a write is committing %s",
      async (when) => {
        const { oldId, tab } = await healthySession();
        const timeout = deferred<void>();
        const compare = ipc.connections.sameSource;
        const verification = vi
          .spyOn(ipc.connections, "sameSource")
          .mockImplementationOnce(async (...args) => {
            await timeout.promise;
            return compare(...args);
          });
        const connect = vi.spyOn(ipc.connections, "connect");
        const disconnect = vi.spyOn(ipc.connections, "disconnect");
        const qc = testClient();
        const duringVerification = when === "during source verification";
        if (!duringVerification) setCommitting(oldId, true);
        const attempt = reconnectConnection(oldId, qc, { force: true });
        try {
          if (duringVerification) {
            await vi.waitFor(() => expect(verification).toHaveBeenCalledOnce());
            setCommitting(oldId, true);
          }
          timeout.resolve();
          await expect(attempt).resolves.toBe("failed");
          expect(useConnectionsStore.getState().order).toEqual([oldId]);
          expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
          expect(disconnect).not.toHaveBeenCalledWith(oldId);
          if (duringVerification) {
            const provisionalId = verification.mock.calls[0]![1];
            expect(disconnect).toHaveBeenCalledExactlyOnceWith(provisionalId);
          } else expect(connect).not.toHaveBeenCalled();
          expect(toasts.message).toHaveBeenCalledWith(
            "Wait for the commit to finish",
            expect.anything(),
          );
        } finally {
          timeout.resolve();
          setCommitting(oldId, false);
          await attempt;
          verification.mockRestore();
        }
        await expect(reconnectConnection(oldId, qc, { force: true })).resolves.toBe("reconnected");
      },
    );

    it.each([false, true])(
      "keeps an invalid cell draft on its session and stages the corrected draft before retrying (force: %s)",
      async (force) => {
        const { oldId, tab } = await healthySession();
        if (!force) {
          useConnectionsStore.getState().setStatus(oldId, "lost", "server is unavailable");
          vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
        }
        const qc = testClient();
        const stage = vi
          .fn()
          .mockReturnValueOnce(false)
          .mockImplementationOnce(() => {
            useTableTabsStore.getState().update(tab, ({ staging }) => ({
              staging: insertRow(staging, "corrected-draft", []),
            }));
            return true;
          });
        const unregister = registerWindowWork(() => [
          { id: "cell-draft", tabId: tab, title: "Cell editor", count: 1, stage },
        ]);
        const disconnect = vi.spyOn(ipc.connections, "disconnect");
        try {
          await expect(reconnectConnection(oldId, qc, { force })).resolves.toBe("failed");
          expect(stage).toHaveBeenCalledOnce();
          expect(useConnectionsStore.getState().order).toEqual([oldId]);
          expect(disconnect).not.toHaveBeenCalledWith(oldId);
          expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
          expect(useConnectionsStore.getState().byId[oldId]?.status).toBe(
            force ? "connected" : "lost",
          );

          await expect(reconnectConnection(oldId, qc, { force })).resolves.toBe("reconnected");
          expect(stage).toHaveBeenCalledTimes(2);
          expect(disconnect).toHaveBeenCalledWith(oldId);
          expect(pendingCount(useTableTabsStore.getState().slices[tab]!.staging)).toBe(1);
        } finally {
          unregister();
          useTableTabsStore.getState().remove(tab);
        }
      },
    );

    it("without force the same healthy session is kept (ping first)", async () => {
      const { oldId } = await healthySession();
      const connect = vi.spyOn(ipc.connections, "connect");
      await expect(reconnectConnection(oldId, new QueryClient())).resolves.toBe("alive");
      expect(connect).not.toHaveBeenCalled();
      expect(useConnectionsStore.getState().order).toEqual([oldId]);
    });

    it("keeps the database the user had switched to", async () => {
      const { oldId, live } = await healthySession();
      const switched = await ipc.connections.switchDatabase(oldId, "ecommerce_sales");
      useConnectionsStore.getState().setInfo(switched);
      expect(switched.currentDatabase).not.toBe(live.currentDatabase);
      const connect = vi.spyOn(ipc.connections, "connect");
      const switchSession = vi.spyOn(ipc.connections, "switchDatabase");

      await expect(reconnectConnection(oldId, new QueryClient(), { force: true })).resolves.toBe(
        "reconnected",
      );
      const fresh = useConnectionsStore.getState().order[0]!;
      expect(connect.mock.calls[0]?.[2]).toBe("ecommerce_sales");
      expect(switchSession).not.toHaveBeenCalled();
      expect(useConnectionsStore.getState().byId[fresh]?.info.currentDatabase).toBe(
        "ecommerce_sales",
      );
    });

    it("preserves an empty workspace whose initial database has not been chosen", async () => {
      const live = await ipc.connections.connect("p-local-pg");
      useConnectionsStore.getState().add({ ...live, currentDatabase: null });
      const switchDatabase = vi.spyOn(ipc.connections, "switchDatabase");

      await expect(
        reconnectConnection(live.connectionId, new QueryClient(), { force: true }),
      ).resolves.toBe("reconnected");

      const { activeId, byId } = useConnectionsStore.getState();
      expect(activeId).not.toBe(live.connectionId);
      expect(byId[activeId!]?.info.currentDatabase).toBeNull();
      expect(switchDatabase).not.toHaveBeenCalled();
    });

    it("does not migrate newly staged tabs when the old workspace switches database during reconnect", async () => {
      const { oldId } = await healthySession();
      const nativeSwitch = ipc.connections.switchDatabase;
      useConnectionsStore.getState().setInfo(await nativeSwitch(oldId, "ecommerce_sales"));
      const nativeConnect = ipc.connections.connect;
      const opened = deferred<ConnectionInfo>();
      const pendingConnect = deferred<void>();
      vi.spyOn(ipc.connections, "connect").mockImplementation(async (...args) => {
        const fresh = await nativeConnect(...args);
        opened.resolve(fresh);
        await pendingConnect.promise;
        return fresh;
      });
      const disconnect = vi.spyOn(ipc.connections, "disconnect");
      const qc = new QueryClient();
      const reconnect = reconnectConnection(oldId, qc, { force: true });
      let tabId: string | undefined;
      try {
        const { connectionId: freshId } = await opened.promise;
        expect(freshId).not.toBe(oldId);

        await expect(switchDatabase(qc, oldId, "analytics")).resolves.toBe(true);
        tabId = useTabsStore.getState().openTable(oldId, { schema: "public", name: "events" });
        useTableTabsStore.getState().update(tabId, ({ staging }) => ({
          staging: insertRow(staging, "new:0", []),
        }));
        pendingConnect.resolve();

        await expect(reconnect).resolves.toBe("failed");
        const { activeId, byId, order } = useConnectionsStore.getState();
        expect(order).toEqual([oldId]);
        expect(activeId).toBe(oldId);
        expect(byId[oldId]?.info.currentDatabase).toBe("analytics");
        expect(useTabsStore.getState().tabs.find((tab) => tab.id === tabId)?.connectionId).toBe(
          oldId,
        );
        expect(pendingCount(useTableTabsStore.getState().slices[tabId]!.staging)).toBe(1);
        expect(disconnect).toHaveBeenCalledExactlyOnceWith(freshId);
        expect(toasts.success).not.toHaveBeenCalled();
      } finally {
        pendingConnect.resolve();
        await reconnect;
        if (tabId) useTableTabsStore.getState().remove(tabId);
      }
    });

    it("does not use an earlier source comparison after the old workspace switches database", async () => {
      const { oldId } = await healthySession();
      const checking = deferred<boolean>();
      const compare = vi.spyOn(ipc.connections, "sameSource").mockReturnValueOnce(checking.promise);
      const disconnect = vi.spyOn(ipc.connections, "disconnect");
      const qc = testClient();
      const reconnect = reconnectConnection(oldId, qc, { force: true });
      try {
        await vi.waitFor(() =>
          expect(compare).toHaveBeenCalledExactlyOnceWith(oldId, expect.any(String)),
        );
        const freshId = compare.mock.calls[0]![1];
        await expect(switchDatabase(qc, oldId, "analytics")).resolves.toBe(true);
        const tab = useTabsStore.getState().openTable(oldId, { schema: "public", name: "events" });
        checking.resolve(true);

        await expect(reconnect).resolves.toBe("failed");
        const current = useConnectionsStore.getState();
        expect(current.activeId).toBe(oldId);
        expect(current.byId[oldId]?.info.currentDatabase).toBe("analytics");
        expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
        expect(disconnect).toHaveBeenCalledExactlyOnceWith(freshId);
        expect(toasts.success).not.toHaveBeenCalled();
      } finally {
        checking.resolve(true);
        await reconnect;
      }
    });

    it("keeps a completed encoding change when an older forced reconnect finishes", async () => {
      const { oldId, tab } = await healthySession();
      const checking = deferred<boolean>();
      const compare = vi.spyOn(ipc.connections, "sameSource").mockReturnValueOnce(checking.promise);
      const disconnect = vi.spyOn(ipc.connections, "disconnect");
      const qc = testClient();
      const reconnect = reconnectConnection(oldId, qc, { force: true });
      try {
        await vi.waitFor(() =>
          expect(compare).toHaveBeenCalledExactlyOnceWith(oldId, expect.any(String)),
        );
        const freshId = compare.mock.calls[0]![1];
        await expect(applyEncoding(qc, oldId, "LATIN1")).resolves.toBe(true);
        expect(useConnectionsStore.getState().byId[oldId]?.info.readOnly).toBe(true);
        checking.resolve(true);

        await expect(reconnect).resolves.toBe("failed");
        const current = useConnectionsStore.getState();
        expect(current.activeId).toBe(oldId);
        expect(current.byId[oldId]?.info.readOnly).toBe(true);
        expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
        expect(disconnect).toHaveBeenCalledExactlyOnceWith(freshId);
        expect(toasts.message).toHaveBeenCalledWith("Reconnect stopped for an encoding change", {
          id: expect.any(String),
        });
      } finally {
        checking.resolve(true);
        await reconnect;
      }
    });

    it("leaves the old connection connected when the forced connect fails", async () => {
      const { oldId, tab } = await healthySession();
      vi.spyOn(ipc.connections, "connect").mockRejectedValue({
        code: "CONNECT_FAILED",
        message: "connection refused",
      });
      const disconnect = vi.spyOn(ipc.connections, "disconnect");

      await expect(reconnectConnection(oldId, new QueryClient(), { force: true })).resolves.toBe(
        "failed",
      );

      const after = useConnectionsStore.getState();
      expect(after.order).toEqual([oldId]);
      expect(after.byId[oldId]).toMatchObject({ status: "connected", message: null });
      expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(oldId);
      // The session that is still in use is never released.
      expect(disconnect).not.toHaveBeenCalled();
      expect(toasts.error).toHaveBeenCalledWith(
        "Could not reconnect to Local Postgres",
        expect.objectContaining({ description: "connection refused" }),
      );
    });

    it("keeps the old session when its database cannot be reopened", async () => {
      const { oldId, live } = await healthySession();
      useConnectionsStore.getState().setInfo({ ...live, currentDatabase: "ecommerce_sales" });
      vi.spyOn(ipc.connections, "connect").mockRejectedValue({
        code: "QUERY_FAILED",
        message: 'database "ecommerce_sales" does not exist',
      });
      const disconnect = vi.spyOn(ipc.connections, "disconnect");

      await expect(reconnectConnection(oldId, new QueryClient(), { force: true })).resolves.toBe(
        "failed",
      );
      expect(useConnectionsStore.getState().byId[oldId]?.status).toBe("connected");
      expect(useConnectionsStore.getState().order).toEqual([oldId]);
      expect(disconnect).not.toHaveBeenCalled();
    });

    it("also recovers a lost connection, without waiting for a ping", async () => {
      const { oldId } = await lostSessionOn("postgres");
      const ping = vi.spyOn(ipc.connections, "ping");
      await expect(reconnectConnection(oldId, new QueryClient(), { force: true })).resolves.toBe(
        "reconnected",
      );
      expect(ping).not.toHaveBeenCalled();
      const fresh = useConnectionsStore.getState().order[0]!;
      expect(fresh).not.toBe(oldId);
    });

    it("says that a running query was stopped", async () => {
      const { oldId } = await healthySession();
      const q = useTabsStore.getState().newQuery(oldId);
      updateQueryTab(q, {
        run: newRun("run-1", "select 1", 0),
      });

      await expect(reconnectConnection(oldId, new QueryClient(), { force: true })).resolves.toBe(
        "reconnected",
      );
      expect(toasts.success).toHaveBeenCalledWith(
        "Reconnected to Local Postgres",
        expect.objectContaining({
          description: expect.stringMatching(/new session; your tabs were kept\. .*stopped/),
        }),
      );
      useQueryTabsStore.setState({ slices: {} });
    });

    it.each(["original session answers", "replacement fails"])(
      "keeps an active Run when the %s",
      async (scenario) => {
        const { oldId } = await healthySession();
        const tab = useTabsStore.getState().newQuery(oldId);
        const run = newRun("original-run", "select 1", 0);
        updateQueryTab(tab, { run });
        const force = scenario === "replacement fails";
        const disconnect = vi.spyOn(ipc.connections, "disconnect");
        if (force) vi.spyOn(ipc.connections, "connect").mockRejectedValue(new Error("Offline"));
        else vi.spyOn(ipc.connections, "ping").mockResolvedValue("connected");

        try {
          await expect(reconnectConnection(oldId, testClient(), { force })).resolves.toBe(
            force ? "failed" : "alive",
          );
          expect(useConnectionsStore.getState().activeId).toBe(oldId);
          expect(disconnect).not.toHaveBeenCalled();
          expect(getQueryTab(tab).run).toBe(run);
        } finally {
          useQueryTabsStore.getState().remove(tab);
        }
      },
    );

    it("starts a fresh Run across reconnect while its old database lookup is held", async () => {
      const { oldId } = await healthySession();
      const tab = useTabsStore.getState().newQuery(oldId);
      const info = useConnectionsStore.getState().byId[oldId]!.info;
      useConnectionsStore.getState().setInfo({ ...info, currentDatabase: null });
      const oldLookup = deferred<ConnectionInfo[]>();
      const pending = vi.spyOn(ipc.connections, "list").mockReturnValueOnce(oldLookup.promise);
      const submit = vi.spyOn(ipc.query, "run");
      seedEditor(tab, "select 101");
      const original = runQuery(tab);
      try {
        await vi.waitFor(() => expect(pending).toHaveBeenCalledOnce());
        await expect(reconnectConnection(oldId, testClient(), { force: true })).resolves.toBe(
          "reconnected",
        );
        const fresh = useConnectionsStore.getState().activeId!;

        seedEditor(tab, "select 202");
        await runQuery(tab);
        expect(submit).toHaveBeenCalledExactlyOnceWith(
          fresh,
          expect.any(String),
          "select 202",
          expect.any(Object),
          expect.any(Function),
          { database: info.currentDatabase },
        );
        expect(getQueryTab(tab).run).toMatchObject({ sql: "select 202", status: "done" });
        oldLookup.resolve([info]);
        await original;
        expect(submit).toHaveBeenCalledOnce();
      } finally {
        oldLookup.resolve([info]);
        await original;
        dropEditor(tab);
      }
    });

    it("runs on the new session while the old query's stream and reply are still pending", async () => {
      const { oldId } = await healthySession();
      const tab = useTabsStore.getState().newQuery(oldId);
      const oldReply = deferred<void>();
      const oldStream = deferred<(e: QueryEvent) => void>();
      const cancel = vi.spyOn(ipc.query, "cancel");
      const dispatch = ipc.query.run;
      const hooks = { onSchemaChanged: vi.fn() };
      const sql = "select 101; select pg_sleep(45);";
      seedEditor(tab, sql);
      const ipcRun = vi
        .spyOn(ipc.query, "run")
        .mockImplementationOnce(async (connectionId, id, _sql, options, emit, target) => {
          const first = await dispatch(
            connectionId,
            id,
            "select 101",
            options,
            (e) => {
              if (e.event !== "done") emit(e);
            },
            target,
          );
          emit({
            event: "started",
            data: { index: 1, sql: "select pg_sleep(45)", span: { start: 12, end: 31, line: 1 } },
          });
          oldStream.resolve(emit);
          await oldReply.promise;
          // The old command can report changes now that its response is finally delivered.
          return [...first, { ...first[0]!, index: 1, sql: "create table old_history(i int)" }];
        });
      const original = runQuery(tab, "auto", hooks);
      try {
        const emit = await oldStream.promise;
        const before = getQueryTab(tab).run!;
        expect(before.status).toBe("running");
        await expect(reconnectConnection(oldId, testClient(), { force: true })).resolves.toBe(
          "reconnected",
        );
        const fresh = useConnectionsStore.getState().activeId!;
        expect(fresh).not.toBe(oldId);
        expect(useTabsStore.getState().tabs.find((t) => t.id === tab)?.connectionId).toBe(fresh);

        const stopped = getQueryTab(tab).run!;
        expect(stopped).toMatchObject({ id: before.id, status: "cancelled", cancelling: false });
        expect(stopped.statements.map((statement) => statement.status)).toEqual([
          "ok",
          "cancelled",
        ]);
        expect(getEditorState(tab)?.doc.toString()).toBe(sql);
        const retained = stopped.results[0]!;
        emit({ event: "rows", data: { index: 0, set: 0, rows: [[{ t: "int", v: 999 }]] } });
        emit({ event: "done", data: { totalMs: 45_000 } });
        expect(resultData.get(retained.id)?.rows).toEqual([[{ t: "int", v: 101 }]]);
        expect(getQueryTab(tab).run).toBe(stopped);
        await cancelQuery(tab);
        expect(cancel).not.toHaveBeenCalled();

        seedEditor(tab, "select 202");
        await runQuery(tab);
        expect(ipcRun.mock.calls.map(([connectionId]) => connectionId)).toEqual([oldId, fresh]);
        const current = getQueryTab(tab).run!;
        expect(current).toMatchObject({ sql: "select 202", status: "done" });
        expect(current.id).not.toBe(stopped.id);
        expect(resultData.get(current.results[0]!.id)?.rows).toEqual([[{ t: "int", v: 202 }]]);
        oldReply.resolve();
        await original;
        expect(getQueryTab(tab).run).toBe(current);
        expect(hooks.onSchemaChanged).not.toHaveBeenCalled();
      } finally {
        oldReply.resolve();
        await original;
        dropEditor(tab);
      }
    });

    it("allows a new Explain to finish while the preceding session's plan is still pending", async () => {
      const { oldId } = await healthySession();
      const tab = useTabsStore.getState().newQuery(oldId);
      const oldPlan = deferred<ExplainResult>();
      const sent = deferred<void>();
      const explain = vi.spyOn(ipc.query, "explain").mockImplementationOnce(() => {
        sent.resolve();
        return oldPlan.promise;
      });
      const stale = { columns: [], rows: [], text: "Old session plan", durationMs: 45_000 };
      seedEditor(tab, "select 101");
      const original = explainQuery(tab, "analyze");
      try {
        await sent.promise;
        const previousId = getQueryTab(tab).plan!.id;
        await expect(reconnectConnection(oldId, testClient(), { force: true })).resolves.toBe(
          "reconnected",
        );
        const fresh = useConnectionsStore.getState().activeId!;
        expect(getQueryTab(tab).plan).toMatchObject({
          id: previousId,
          status: "cancelled",
          result: null,
        });
        expect(getEditorState(tab)?.doc.toString()).toBe("select 101");

        seedEditor(tab, "select 202");
        await explainQuery(tab);
        expect(explain.mock.calls.map(([connectionId]) => connectionId)).toEqual([oldId, fresh]);
        const current = getQueryTab(tab).plan!;
        expect(current).toMatchObject({ sql: "select 202", status: "done" });
        expect(current.id).not.toBe(previousId);
        oldPlan.resolve(stale);
        await original;
        expect(getQueryTab(tab).plan).toBe(current);
      } finally {
        oldPlan.resolve(stale);
        await original;
        dropEditor(tab);
      }
    });

    it("a second forced call shares the attempt in flight", async () => {
      const { oldId } = await healthySession();
      const fresh = await ipc.connections.connect("p-local-pg");
      const opened = deferred<ConnectionInfo>();
      const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(opened.promise);
      const qc = new QueryClient();
      const first = reconnectConnection(oldId, qc, { force: true });
      const second = reconnectConnection(oldId, qc, { force: true });
      expect(second).toBe(first);
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
      opened.resolve(fresh);
      await expect(first).resolves.toBe("reconnected");
      expect(connect).toHaveBeenCalledTimes(1);
    });
  });
});
