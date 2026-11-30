import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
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
import { ipc, type ConnectionInfo, type ExportTablesRequest } from "@/lib/ipc";
import { profile } from "@/lib/ipc/mock/fixtures";
import { usePaletteStore } from "@/features/palette/store";
import { useConnectionsStore } from "@/stores/connections";
import { profileKeys, useConnect, useDisconnect } from "./useConnections";

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  resetExportStore();
  usePaletteStore.getState().setOpen(false);
});
afterEach(() => vi.restoreAllMocks());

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
    vi.spyOn(ipc.connections, "connect").mockResolvedValue(info);
    const qc = new QueryClient();
    qc.setQueryData(profileKeys.all, [saved]);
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
        expect(cancel).toHaveBeenCalledExactlyOnceWith("export-first");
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
