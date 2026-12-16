import { QueryClient } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { ipc, type TableMeta } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { finishStructureCommit, reloadStructure } from "./commitFinish";
import { useStructureStore } from "./store";

afterEach(() => {
  vi.restoreAllMocks();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useStructureStore.setState({ byTab: {}, reloadingAfterDiscard: new Set() });
});

it.each(["another database", "the original database again"] as const)(
  "does not publish old metadata or discard drafts after switching to %s",
  async (destination) => {
    const info = await ipc.connections.connect("p-local-pg");
    const table = { schema: "public", name: "users" };
    const qc = new QueryClient();
    let release!: (meta: TableMeta) => void;
    try {
      const old = await ipc.schema.table(info.connectionId, table);
      useConnectionsStore.getState().add(info);
      const tab = useTabsStore.getState().openTable(info.connectionId, table, "structure");
      useStructureStore
        .getState()
        .stage(tab, () => [{ op: "renameTable", table, newName: "people" }]);
      const staged = useStructureStore.getState().byTab[tab];
      const read = vi
        .spyOn(ipc.schema, "table")
        .mockReturnValueOnce(new Promise<TableMeta>((resolve) => (release = resolve)));
      const refresh = reloadStructure(qc, info.connectionId, tab, table, true);
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      useConnectionsStore.getState().setSwitchingDatabase(info.connectionId, true);
      useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "another" });
      if (destination === "the original database again")
        useConnectionsStore.getState().setInfo(info);
      useConnectionsStore.getState().setSwitchingDatabase(info.connectionId, false);
      const key = schemaKeys.table(info.connectionId, table.schema, table.name);
      const current = { ...old, columns: [] };
      qc.setQueryData(key, current);

      release(old);
      await expect(refresh).resolves.toBe(0);
      expect(qc.getQueryData(key)).toBe(current);
      expect(useStructureStore.getState().byTab[tab]).toBe(staged);
      expect(useStructureStore.getState().reloadingAfterDiscard.has(tab)).toBe(false);
    } finally {
      release?.({} as TableMeta);
      qc.clear();
      await ipc.connections.disconnect(info.connectionId);
    }
  },
);

it.each(["unchanged", "newer"] as const)(
  "settles only the %s applied draft when the session changes during refresh",
  async (draft) => {
    const info = await ipc.connections.connect("p-local-pg");
    const table = { schema: "public", name: "users" };
    const qc = new QueryClient();
    let release!: (meta: TableMeta) => void;
    try {
      const meta = await ipc.schema.table(info.connectionId, table);
      useConnectionsStore.getState().add(info);
      const tab = useTabsStore.getState().openTable(info.connectionId, table, "structure");
      const store = useStructureStore.getState();
      store.stage(tab, () => [{ op: "renameTable", table, newName: "people" }]);
      const ops = useStructureStore.getState().byTab[tab]!.ops;
      const read = vi
        .spyOn(ipc.schema, "table")
        .mockReturnValueOnce(new Promise<TableMeta>((resolve) => (release = resolve)));
      const refresh = reloadStructure(qc, info.connectionId, tab, table, true, { table, ops });
      await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
      if (draft === "newer")
        store.stage(tab, (current) => [
          ...current,
          { op: "renameTable", table, newName: "accounts" },
        ]);
      const latest = useStructureStore.getState().byTab[tab];
      useConnectionsStore.getState().setSwitchingDatabase(info.connectionId, true);
      release(meta);
      await expect(refresh).resolves.toBe(0);
      expect(useStructureStore.getState().byTab[tab]).toBe(draft === "newer" ? latest : undefined);
    } finally {
      release?.({} as TableMeta);
      qc.clear();
      await ipc.connections.disconnect(info.connectionId);
    }
  },
);

it("does not follow an old rename into a different database's tabs", async () => {
  const info = await ipc.connections.connect("p-local-pg");
  const table = { schema: "public", name: "users" };
  const qc = new QueryClient();
  try {
    useConnectionsStore.getState().add(info);
    const tabs = useTabsStore.getState();
    const oldTab = tabs.openTable(info.connectionId, table, "structure");
    useStructureStore
      .getState()
      .stage(oldTab, () => [{ op: "renameTable", table, newName: "people" }]);
    const ops = useStructureStore.getState().byTab[oldTab]!.ops;
    tabs.forceClose([oldTab]);
    useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "another" });
    const newTab = tabs.openTable(info.connectionId, table, "structure");

    await finishStructureCommit(qc, info.connectionId, oldTab, table, ops);
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === newTab)).toMatchObject({ table });
    expect(useStructureStore.getState().byTab[oldTab]).toBeUndefined();
  } finally {
    qc.clear();
    await ipc.connections.disconnect(info.connectionId);
  }
});

it("clears the acknowledged rename after its retargeted refresh is interrupted", async () => {
  const info = await ipc.connections.connect("p-local-pg");
  const table = { schema: "public", name: "users" };
  const qc = new QueryClient();
  let release!: (meta: TableMeta) => void;
  try {
    const meta = await ipc.schema.table(info.connectionId, table);
    useConnectionsStore.getState().add(info);
    const tab = useTabsStore.getState().openTable(info.connectionId, table, "structure");
    useStructureStore
      .getState()
      .stage(tab, () => [{ op: "renameTable", table, newName: "people" }]);
    const ops = useStructureStore.getState().byTab[tab]!.ops;
    const read = vi
      .spyOn(ipc.schema, "table")
      .mockReturnValueOnce(new Promise<TableMeta>((resolve) => (release = resolve)));
    const finishing = finishStructureCommit(qc, info.connectionId, tab, table, ops);
    await vi.waitFor(() => expect(read).toHaveBeenCalledOnce());
    expect(useStructureStore.getState().byTab[tab]?.ops).not.toBe(ops);
    useConnectionsStore.getState().setSwitchingDatabase(info.connectionId, true);
    release(meta);
    await finishing;
    expect(useStructureStore.getState().byTab[tab]).toBeUndefined();
  } finally {
    release?.({} as TableMeta);
    qc.clear();
    await ipc.connections.disconnect(info.connectionId);
  }
});
