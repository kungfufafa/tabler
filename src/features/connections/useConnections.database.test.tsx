import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cancelExport,
  exportProgressToast,
  openExportTables,
  reopenExport,
  resetExportStore,
  runExportTables,
  useExportStore,
} from "@/features/export/store";
import { installConnectionClaims } from "@/features/tabs/windowHandoff";
import { useCurrentSchema, useTables } from "@/features/sidebar/useSchemaTree";
import { reconnectConnection } from "@/hooks/useConnectionEvents";
import { BASE_CAPS } from "@/lib/caps";
import { ipc, type ConnectionInfo, type ExportTablesRequest } from "@/lib/ipc";
import { profile } from "@/lib/ipc/mock/fixtures";
import { usePaletteStore } from "@/features/palette/store";
import { useConnectionsStore } from "@/stores/connections";
import { useUiStore } from "@/stores/ui";
import { useConnect, useDisconnect } from "./useConnections";

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  resetExportStore();
  usePaletteStore.getState().setOpen(false);
});
afterEach(() => vi.restoreAllMocks());

it("opens an Ask profile using the native form ticket instead of prompting again", async () => {
  const saved = profile({ id: "p1", name: "Local", driver: "postgres", database: "postgres" });
  vi.spyOn(ipc.profiles, "get").mockResolvedValue({
    ...saved,
    options: { ...saved.options, passwordMode: "ask" },
  });
  const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue({
    profileId: saved.id,
    connectionId: "c1",
    name: saved.name,
    driver: saved.driver,
    currentDatabase: saved.database,
    currentUser: "qa",
    serverVersion: "18.4",
    color: null,
    tunnel: null,
    readOnly: false,
  });
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useConnect(), { wrapper });
  await act(async () => {
    await result.current.mutateAsync({ profileId: saved.id, passwordTicket: "test-ticket" });
  });
  expect(connect).toHaveBeenCalledExactlyOnceWith(
    saved.id,
    undefined,
    undefined,
    undefined,
    "test-ticket",
  );
  expect(useConnectionsStore.getState().activeId).toBe("c1");
});

it.each([
  { driver: "mysql" as const, database: null, connectedDatabase: null },
  { driver: "mysql" as const, database: "shop", connectedDatabase: "shop" },
  { driver: "postgres" as const, database: null, connectedDatabase: "postgres" },
])(
  "opens an empty workspace, never the database list, on connect ($driver, $database)",
  async ({ driver, database, connectedDatabase }) => {
    const saved = profile({ id: "p1", name: "Local", driver, database });
    const info: ConnectionInfo = {
      connectionId: "c1",
      profileId: "p1",
      name: "Local",
      driver,
      currentDatabase: connectedDatabase,
      currentUser: "me",
      serverVersion: "8",
      color: null,
      tunnel: null,
      readOnly: false,
    };
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(saved);
    vi.spyOn(ipc.connections, "connect").mockResolvedValue(info);
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useConnect(), { wrapper });
    await act(async () => {
      await result.current.mutateAsync("p1");
    });
    expect(usePaletteStore.getState().open).toBe(false);
    expect(useConnectionsStore.getState().activeId).toBe("c1");
    expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe(database);
  },
);

it.each([
  { chooseDatabase: false, database: "tabler_dev" },
  { chooseDatabase: true, database: null },
])(
  "keeps the foreground request current while a background connection prepares $database",
  async ({ chooseDatabase, database }) => {
    useUiStore.setState({ view: "launcher" });
    const info = (id: string): ConnectionInfo => ({
      connectionId: id,
      profileId: id,
      name: id,
      driver: "postgres",
      currentDatabase: "tabler_dev",
      currentUser: "qa",
      serverVersion: "17",
      color: null,
      tunnel: null,
      readOnly: false,
    });
    let finish!: (value: ConnectionInfo) => void;
    const pending = new Promise<ConnectionInfo>((resolve) => (finish = resolve));
    vi.spyOn(ipc.profiles, "get").mockImplementation(async (id) =>
      profile({
        id,
        name: id,
        driver: "postgres",
        database: id === "background" ? null : "tabler_dev",
      }),
    );
    const connect = vi
      .spyOn(ipc.connections, "connect")
      .mockImplementation(async (id) => (id === "foreground" ? pending : info(id)));
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(
      () => ({
        foreground: useConnect(),
        background: useConnect({ foreground: false, chooseDatabase }),
      }),
      { wrapper },
    );
    let foreground!: Promise<ConnectionInfo>;
    act(() => {
      foreground = result.current.foreground.mutateAsync("foreground");
    });
    try {
      await waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith("foreground"));
      await act(async () => {
        await result.current.background.mutateAsync("background");
      });
      expect(useConnectionsStore.getState().order).toEqual(["background"]);
      expect(useConnectionsStore.getState().byId.background?.info.currentDatabase).toBe(database);
      expect(useConnectionsStore.getState().activeId).toBeNull();
      expect(useUiStore.getState().view).toBe("launcher");
    } finally {
      await act(async () => {
        finish(info("foreground"));
        await foreground;
      });
    }
    expect(useConnectionsStore.getState().order).toEqual(["background", "foreground"]);
    expect(useConnectionsStore.getState().activeId).toBe("foreground");
    expect(useUiStore.getState().view).toBe("workspace");
  },
);

it.each([false, true])("opens the catalog of a DuckDB file (form ticket: %s)", async (ticket) => {
  const saved = profile({
    id: "duckdb-profile",
    name: "Local DuckDB file",
    driver: "duckdb",
    database: null,
    sqlitePath: "C:/databases/inventory.duckdb",
  });
  const base = BASE_CAPS.duckdb;
  vi.spyOn(ipc.profiles, "get").mockResolvedValue(saved);
  vi.spyOn(ipc.connections, "connect").mockResolvedValue({
    profileId: saved.id,
    connectionId: "duckdb-session",
    name: saved.name,
    driver: "duckdb",
    currentDatabase: "inventory",
    currentUser: null,
    serverVersion: "DuckDB v1.5.6",
    color: null,
    tunnel: null,
    readOnly: false,
    capabilities: {
      ...base,
      namespaces: {
        ...base.namespaces,
        databases: true,
        schemas: "schemas",
        defaultSchema: "main",
      },
    },
  });
  vi.spyOn(ipc.schema, "schemas").mockResolvedValue([{ name: "main", isDefault: true }]);
  const tables = vi.spyOn(ipc.schema, "tables").mockResolvedValue([]);
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(
    () => {
      const activeId = useConnectionsStore((s) => s.activeId);
      useTables(activeId, useCurrentSchema(activeId));
      return useConnect();
    },
    { wrapper },
  );
  await act(async () => {
    await result.current.mutateAsync(
      ticket ? { profileId: saved.id, passwordTicket: "native-form-ticket" } : saved.id,
    );
  });
  expect(useConnectionsStore.getState().byId["duckdb-session"]?.info.currentDatabase).toBe(
    "inventory",
  );
  await waitFor(() => expect(tables).toHaveBeenCalledExactlyOnceWith("duckdb-session", "main"));
});

it.each([false, true])(
  "disconnects after the whole export ends (canceled: %s), keeping its progress visible",
  async (canceled) => {
    const info = await ipc.connections.connect("p-local-pg");
    const id = info.connectionId;
    useConnectionsStore.getState().add(info);
    const disconnect = vi.spyOn(ipc.connections, "disconnect");
    const report = vi.fn().mockResolvedValue(undefined);
    const off = installConnectionClaims(report);
    const qc = new QueryClient();
    const wrapper = ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={qc}>{children}</QueryClientProvider>
    );
    const { result } = renderHook(() => useDisconnect(), { wrapper });
    const table = { schema: "public", name: "users" };
    const requests: ExportTablesRequest[] = ["first", "second"].map((database) => ({
      exportId: `export-${database}`,
      database,
      tables: [table],
      target: `/tmp/${database}`,
      format: { format: "html" },
      encoding: "utf8",
      createFolder: true,
      layout: "filePerTable",
    }));
    const runTables = ipc.exports.runTables;
    let release!: () => void;
    const first = new Promise<void>((resolve) => (release = resolve));
    const run = vi.spyOn(ipc.exports, "runTables").mockImplementationOnce(async (...args) => {
      await first;
      if (canceled) throw { code: "CANCELLED", message: "export cancelled" };
      return runTables(...args);
    });
    const cancel = vi.spyOn(ipc.exports, "cancel").mockResolvedValue(undefined);
    try {
      openExportTables(id, [table]);
      let job!: ReturnType<typeof runExportTables>;
      act(() => {
        job = runExportTables(id, requests);
      });
      let closing!: Promise<void>;
      await act(async () => {
        closing = result.current.mutateAsync(id);
      });
      expect(useConnectionsStore.getState().byId[id]).toBeUndefined();
      expect(useExportStore.getState().open).toBe(false);
      expect(exportProgressToast(useExportStore.getState())?.title).toMatch(/Exporting/);
      reopenExport();
      expect(useExportStore.getState().open).toBe(false);
      expect(report).toHaveBeenLastCalledWith([id]);
      expect(disconnect).not.toHaveBeenCalled();
      if (canceled) {
        await act(() => cancelExport());
        expect(cancel).toHaveBeenCalledExactlyOnceWith("export-first", true);
      }
      await act(async () => {
        release();
        const exported = await job;
        if (canceled) expect(exported).toBeNull();
        else expect(exported?.tables).toHaveLength(2);
        await closing;
      });
      expect(run).toHaveBeenCalledTimes(canceled ? 1 : 2);
      expect(disconnect).toHaveBeenCalledExactlyOnceWith(id);
      expect(report).toHaveBeenLastCalledWith([]);
      expect(exportProgressToast(useExportStore.getState())).toBeNull();
    } finally {
      off();
    }
  },
);

it("does not reopen a workspace that is still disconnecting after a reconnect verified its source", async () => {
  const original: ConnectionInfo = {
    connectionId: "original",
    profileId: "pg",
    name: "Postgres over SSH",
    driver: "postgres",
    currentDatabase: "app",
    currentUser: "qa",
    serverVersion: "17",
    color: null,
    tunnel: { localPort: 4567 },
    readOnly: false,
  };
  const replacement = { ...original, connectionId: "replacement" };
  useConnectionsStore.getState().add(original);
  let finishVerification!: (matches: boolean) => void;
  const verified = new Promise<boolean>((resolve) => (finishVerification = resolve));
  let finishDisconnect!: () => void;
  const closed = new Promise<void>((resolve) => (finishDisconnect = resolve));
  vi.spyOn(ipc.connections, "connect").mockResolvedValue(replacement);
  const sameSource = vi.spyOn(ipc.connections, "sameSource").mockReturnValue(verified);
  const disconnect = vi.spyOn(ipc.connections, "disconnect").mockImplementation(async (id) => {
    if (id === original.connectionId) await closed;
  });
  const qc = new QueryClient();
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
  const { result } = renderHook(() => useDisconnect(), { wrapper });

  const reconnecting = reconnectConnection(original.connectionId, qc, { force: true });
  let disconnecting: Promise<void> | undefined;
  try {
    await waitFor(() => expect(sameSource).toHaveBeenCalledWith("original", "replacement"));
    act(() => {
      disconnecting = result.current.mutateAsync(original.connectionId);
    });
    await waitFor(() => expect(disconnect).toHaveBeenCalledWith(original.connectionId));
    // The server had already compared the sessions. Its reply can arrive while the old tunnel
    // is still shutting down and before the renderer removes the workspace.
    await act(async () => {
      finishVerification(true);
      await expect(reconnecting).resolves.toBe("failed");
    });
    expect(disconnect.mock.calls).toEqual([["original"], ["replacement"]]);
    expect(useConnectionsStore.getState().order).toEqual(["original"]);
  } finally {
    await act(async () => {
      finishVerification(true);
      finishDisconnect();
      await Promise.all([reconnecting, disconnecting]);
    });
  }
  expect(useConnectionsStore.getState()).toMatchObject({
    order: [],
    activeId: null,
    disconnecting: [],
  });
});
