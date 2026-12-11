import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  holdRestoreEdits,
  isCommitting,
  releaseRestoreEdits,
  resetCommitStore,
  RESTORE_BUSY_REASON,
} from "@/features/commit/store";
import { emptyStaging, insertRow, pendingCount } from "@/features/staging/model";
import {
  openExportTables,
  resetExportStore,
  runExportTables,
  useExportStore,
} from "@/features/export/store";
import {
  ipc,
  type ConnectionInfo,
  type ExportTablesRequest,
  type ExportTablesResult,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import * as passwords from "@/features/connections/passwordPromptStore";
import { applyEncoding } from "@/features/connections/encoding";
import { useConnectionSessionChanges } from "@/features/connections/sessionChange";
import {
  applyToEditor,
  dropEditor,
  getEditorState,
  seedEditor,
} from "@/features/editor/editorStates";
import {
  FILE_AUTOSAVE_DELAY_MS,
  installFileAutoSave,
  resetFileAutoSaveForTests,
} from "@/features/editor/fileAutoSave";
import { usePaletteStore } from "@/features/palette/store";
import { railOrder, showWorkspace } from "@/features/tabs/workspaces";
import { profile } from "@/lib/ipc/mock/fixtures";
import { installActiveSync } from "@/stores/activeSync";
import { resetPrefsForTests } from "@/stores/prefs";
import { updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { currentSession, rememberClosedWorkspace, setRemembered } from "@/stores/sessionPersist";
import { useUiStore } from "@/stores/ui";
import {
  connectWorkspace,
  openDatabaseWorkspace,
  switchDatabase,
  useDatabaseSwitchStore,
  workspaceOf,
} from "./switchDatabase";

const toast = vi.hoisted(() => ({ error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const info: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Local PG",
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};

const savedProfile = profile({
  id: info.profileId,
  name: info.name,
  driver: info.driver,
  database: info.currentDatabase,
});

const opened = (connectionId: string, database: string): ConnectionInfo => ({
  ...info,
  connectionId,
  currentDatabase: database,
});

function setup() {
  useConnectionsStore.getState().add(info);
  useConnectionsStore.getState().setCurrentSchema("c1", "inventory");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(["rows", "c1", "public.orders"], { rows: [] });
  const tab = useTabsStore.getState().openTable("c1", { schema: "public", name: "orders" });
  return { qc, tab };
}

it("finishes a server-only login in the same connection when a database is chosen", async () => {
  const qc = new QueryClient();
  useConnectionsStore.getState().add({ ...info, driver: "mysql", currentDatabase: null });
  useTabsStore.getState().newQuery("c1");
  useUiStore.setState({ view: "launcher" });
  let finish!: (info: ConnectionInfo) => void;
  const result = new Promise<ConnectionInfo>((resolve) => (finish = resolve));
  const switchSpy = vi.spyOn(ipc.connections, "switchDatabase").mockReturnValue(result);
  const connectSpy = vi.spyOn(ipc.connections, "connect");
  const opening = openDatabaseWorkspace(qc, "c1", "shop");
  try {
    await vi.waitFor(() => expect(switchSpy).toHaveBeenCalledExactlyOnceWith("c1", "shop"));
    await expect(openDatabaseWorkspace(qc, "c1", "shop")).resolves.toBe(false);
  } finally {
    finish({ ...info, driver: "mysql", currentDatabase: "shop" });
    await opening;
  }
  await expect(opening).resolves.toBe(true);
  expect(switchSpy).toHaveBeenCalledOnce();
  expect(connectSpy).not.toHaveBeenCalled();
  expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe("shop");
  expect(useTabsStore.getState().activeId).toBeNull();
  expect(useUiStore.getState().view).toBe("workspace");
});

it("shows an already open database from a server-only workspace", async () => {
  const qc = new QueryClient();
  const connections = useConnectionsStore.getState();
  connections.add({ ...info, driver: "mysql", currentDatabase: null });
  connections.add({ ...opened("c2", "shop"), driver: "mysql" }, { activate: false });
  const nativeSwitch = vi.spyOn(ipc.connections, "switchDatabase");
  const connect = vi.spyOn(ipc.connections, "connect");

  await expect(openDatabaseWorkspace(qc, "c1", "shop")).resolves.toBe(true);

  expect(useConnectionsStore.getState().activeId).toBe("c2");
  expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBeNull();
  expect(nativeSwitch).not.toHaveBeenCalled();
  expect(connect).not.toHaveBeenCalled();
});

/** Each backend switch waits until the test settles it. */
function holdSwitch() {
  let resolve!: (info: ConnectionInfo) => void;
  const spy = vi.spyOn(ipc.connections, "switchDatabase").mockImplementation(
    () =>
      new Promise((res) => {
        resolve = res;
      }),
  );
  return { spy, resolve: (database: string) => resolve({ ...info, currentDatabase: database }) };
}

it("finishes a server-only switch in the background after the user opens Connection Manager", async () => {
  const qc = new QueryClient();
  useConnectionsStore.getState().add({ ...info, currentDatabase: null });
  useUiStore.setState({ view: "workspace" });
  const held = holdSwitch();
  const pending = openDatabaseWorkspace(qc, "c1", "shop");
  await vi.waitFor(() => expect(held.spy).toHaveBeenCalledExactlyOnceWith("c1", "shop"));

  useUiStore.getState().setView("launcher");
  held.resolve("shop");

  await expect(pending).resolves.toBe(false);
  expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe("shop");
  expect(useUiStore.getState().view).toBe("launcher");
});

beforeEach(() => {
  resetExportStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  useDatabaseSwitchStore.setState({ pending: {} });
});

afterEach(() => {
  resetCommitStore();
  vi.restoreAllMocks();
  toast.error.mockReset();
  toast.message.mockReset();
});

describe("switchDatabase", () => {
  it("preserves the drafts of both workspaces when the destination is already open", async () => {
    const { qc } = setup();
    const tabs = useTabsStore.getState();
    const sourceTab = tabs.newQuery("c1");
    useConnectionsStore.getState().add(opened("c2", "shop"), { activate: false });
    const targetTab = tabs.newQuery("c2");
    const sourceSql = "SELECT 'source draft';";
    const targetSql = "SELECT 'destination draft';";
    seedEditor(sourceTab, sourceSql);
    seedEditor(targetTab, targetSql);
    tabs.setDirty(targetTab, true);
    const nativeSwitch = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue(opened("c1", "shop"));

    try {
      const switched = await switchDatabase(qc, "c1", "shop");
      const { workspaces } = currentSession();
      expect(workspaces.find(({ database }) => database === "shop")?.tabs).toContainEqual(
        expect.objectContaining({ kind: "query", sql: targetSql }),
      );
      expect(workspaces.find(({ database }) => database === "app")?.tabs).toContainEqual(
        expect.objectContaining({ kind: "query", sql: sourceSql }),
      );
      expect(switched).toBe(false);
      expect(nativeSwitch).not.toHaveBeenCalled();
    } finally {
      dropEditor(sourceTab);
      dropEditor(targetTab);
    }
  });

  it("keeps a previously closed destination draft in the next session snapshot", async () => {
    const { qc } = setup();
    const previousSql = "SELECT 'closed draft';";
    const recentSql = "SELECT 'new draft';";
    setRemembered([
      {
        profileId: "p1",
        database: "shop",
        schema: null,
        open: false,
        activeTab: 0,
        tabs: [
          { kind: "query", title: "Previous SQL", sql: previousSql, cursor: 4, filePath: null },
        ],
      },
    ]);
    vi.spyOn(ipc.connections, "switchDatabase").mockResolvedValue(opened("c1", "shop"));
    let queryId: string | undefined;
    const savedDestination = () =>
      currentSession().workspaces.find(({ database }) => database === "shop");

    try {
      await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(true);
      expect(savedDestination()?.tabs).toEqual([
        expect.objectContaining({ kind: "query", sql: previousSql, cursor: 4 }),
      ]);

      queryId = useTabsStore.getState().newQuery("c1");
      seedEditor(queryId, recentSql);
      rememberClosedWorkspace("c1");
      useConnectionsStore.getState().remove("c1");
      expect(savedDestination()).toMatchObject({
        open: false,
        tabs: [
          expect.objectContaining({ kind: "query", sql: recentSql }),
          expect.objectContaining({ kind: "query", sql: previousSql, cursor: 4 }),
        ],
      });
    } finally {
      if (queryId) dropEditor(queryId);
      setRemembered([]);
    }
  });

  it("rechecks when the destination was opened while Discard was awaiting consent", async () => {
    const { qc, tab } = setup();
    useTableTabsStore.getState().update(tab, { staging: insertRow(emptyStaging(), "n", []) });
    const nativeSwitch = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue(opened("c1", "shop"));
    const changing = switchDatabase(qc, "c1", "shop");
    expect(useTabsStore.getState().closeRequest).toMatchObject({ connectionId: "c1", total: 1 });

    useConnectionsStore.getState().add(opened("c2", "shop"), { activate: false });
    useTabsStore.getState().confirmClose();

    await expect(changing).resolves.toBe(false);
    expect(nativeSwitch).not.toHaveBeenCalled();
    expect(pendingCount(useTableTabsStore.getState().slices[tab]!.staging)).toBe(1);
  });

  it("does not switch into a database while another workspace is opening it", async () => {
    const { qc } = setup();
    useConnectionsStore.getState().add(opened("c2", "reports"), { activate: false });
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
    let finish!: (info: ConnectionInfo) => void;
    const connected = new Promise<ConnectionInfo>((resolve) => (finish = resolve));
    const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(connected);
    const nativeSwitch = vi.spyOn(ipc.connections, "switchDatabase");
    const opening = openDatabaseWorkspace(qc, "c2", "shop");

    try {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith("p1", null, "shop"));
      await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(false);
      expect(nativeSwitch).not.toHaveBeenCalled();
      expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe("app");
    } finally {
      finish(opened("c3", "shop"));
      await opening;
    }
  });

  it("protects a destination being opened directly for workspace recovery", async () => {
    const { qc } = setup();
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
    let finish!: (info: ConnectionInfo) => void;
    const connected = new Promise<ConnectionInfo>((resolve) => (finish = resolve));
    const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(connected);
    const nativeSwitch = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue(opened("c1", "shop"));
    const recovering = connectWorkspace(qc, "p1", "shop", { activate: false });

    try {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith("p1", null, "shop"));
      await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(false);
      expect(nativeSwitch).not.toHaveBeenCalled();
    } finally {
      finish(opened("c2", "shop"));
      await recovering;
    }
  });

  it("does not directly reopen a workspace while another one is switching to its database", async () => {
    const { qc } = setup();
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
    const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue(opened("c2", "shop"));
    const held = holdSwitch();
    const switching = switchDatabase(qc, "c1", "shop");

    try {
      await vi.waitFor(() => expect(held.spy).toHaveBeenCalledOnce());
      await expect(connectWorkspace(qc, "p1", "shop", { activate: false })).resolves.toBeNull();
      expect(connect).not.toHaveBeenCalled();
    } finally {
      held.resolve("shop");
      await switching;
    }
  });

  it("blocks entering the Restore target from another database until the reservation is released", async () => {
    const { qc, tab } = setup();
    useConnectionsStore.getState().add({ ...opened("c2", "shop"), profileId: "p-restore" });
    const nativeSwitch = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue({ ...info, currentDatabase: "shop" });
    holdRestoreEdits("restore", ["c2"], ["c1", "c2"]);

    expect(isCommitting("c1")).toBe(false);
    const refused = switchDatabase(qc, "c1", "shop");
    expect(useConnectionSessionChanges.getState().pending.has("c1")).toBe(false);
    await expect(refused).resolves.toBe(false);
    expect(nativeSwitch).not.toHaveBeenCalled();
    expect(useTabsStore.getState().closeRequest).toBeNull();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);
    expect(toast.message).toHaveBeenCalledExactlyOnceWith(RESTORE_BUSY_REASON, expect.anything());

    releaseRestoreEdits("restore");
    await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(true);
    expect(nativeSwitch).toHaveBeenCalledExactlyOnceWith("c1", "shop");
  });

  it("checks again before switching after the Discard confirmation", async () => {
    const { qc, tab } = setup();
    useTableTabsStore.getState().update(tab, { staging: insertRow(emptyStaging(), "n", []) });
    const nativeSwitch = vi.spyOn(ipc.connections, "switchDatabase");
    const switching = switchDatabase(qc, "c1", "shop");
    expect(useConnectionSessionChanges.getState().pending.get("c1")).toBe("database");
    expect(useTabsStore.getState().closeRequest).not.toBeNull();

    useTabsStore.getState().confirmClose();
    holdRestoreEdits("restore", [], ["c1"]);

    await expect(switching).resolves.toBe(false);
    expect(nativeSwitch).not.toHaveBeenCalled();
    expect(useConnectionSessionChanges.getState().pending.has("c1")).toBe(false);
    expect(pendingCount(useTableTabsStore.getState().slices[tab]!.staging)).toBe(1);
    expect(toast.message).toHaveBeenCalledExactlyOnceWith(RESTORE_BUSY_REASON, expect.anything());
  });

  it("waits for the original encoding result before switching that connection's database", async () => {
    const { qc, tab } = setup();
    const other = { ...info, connectionId: "c2", profileId: "p2" };
    useConnectionsStore.getState().add(other);
    let finishEncoding!: (info: ConnectionInfo) => void;
    const changing = new Promise<ConnectionInfo>((resolve) => (finishEncoding = resolve));
    vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(changing);
    const nativeSwitch = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockImplementation(async (id, database) => ({
        ...useConnectionsStore.getState().byId[id]!.info,
        currentDatabase: database,
      }));
    const encoding = applyEncoding(qc, "c1", "latin1");

    try {
      await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(false);
      expect(nativeSwitch).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("Wait for the encoding change to finish.");
      expect(useTabsStore.getState().tabs).toMatchObject([{ id: tab, connectionId: "c1" }]);
      await expect(switchDatabase(qc, "c2", "reports")).resolves.toBe(true);
      expect(nativeSwitch).toHaveBeenCalledExactlyOnceWith("c2", "reports");
    } finally {
      finishEncoding({ ...info, readOnly: true });
      await encoding;
    }

    await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(true);
    expect(useConnectionsStore.getState().byId.c1!.info).toMatchObject({
      currentDatabase: "shop",
      readOnly: true,
    });
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(qc.getQueryData(["rows", "c1", "public.orders"])).toBeUndefined();
  });

  it.each(["confirming discard", "waiting for the native reply"] as const)(
    "blocks an encoding change while switching databases and %s",
    async (phase) => {
      const { qc } = setup();
      const confirming = phase === "confirming discard";
      if (confirming) {
        const tabs = useTabsStore.getState();
        tabs.setDirty(tabs.newQuery("c1"), true);
      }
      const held = holdSwitch();
      const setEncoding = vi
        .spyOn(ipc.connections, "setEncoding")
        .mockImplementation(async (id) => ({
          ...useConnectionsStore.getState().byId[id]!.info,
          readOnly: true,
        }));
      const switching = switchDatabase(qc, "c1", "shop");
      try {
        if (confirming) expect(useTabsStore.getState().closeRequest).not.toBeNull();
        else await vi.waitFor(() => expect(held.spy).toHaveBeenCalledOnce());

        await expect(applyEncoding(qc, "c1", "latin1")).resolves.toBe(false);
        expect(setEncoding).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledWith("Wait for the database switch to finish.");
      } finally {
        if (confirming) useTabsStore.getState().cancelClose();
        else held.resolve("shop");
        await switching;
      }

      await expect(applyEncoding(qc, "c1", "latin1")).resolves.toBe(true);
      expect(useConnectionsStore.getState().byId.c1!.info).toMatchObject({
        currentDatabase: confirming ? "app" : "shop",
        readOnly: true,
      });
    },
  );

  it("keeps the current database and its tabs until every export request finishes", async () => {
    const { qc, tab } = setup();
    const swap = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue({ ...info, currentDatabase: "shop" });
    const req = {
      exportId: "app",
      target: "/tmp/app.csv",
      tables: [{ schema: "public", name: "orders" }],
    } as ExportTablesRequest;
    const result: ExportTablesResult = {
      tables: [],
      paths: [],
      rows: 0,
      bytes: 0,
      durationMs: 0,
      replaced: 0,
    };
    let finish!: (result: ExportTablesResult) => void;
    const run = vi
      .spyOn(ipc.exports, "runTables")
      .mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      )
      .mockResolvedValueOnce(result);
    const exporting = runExportTables("c1", [
      req,
      { ...req, exportId: "other", database: "other" },
    ]);
    await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(false);
    expect(swap).not.toHaveBeenCalled();
    expect(useTabsStore.getState().tabs.some((t) => t.id === tab)).toBe(true);
    finish(result);
    await exporting;
    expect(run).toHaveBeenCalledTimes(2);
    await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(true);
  });

  it("invalidates the old database's export form and refuses new exports during a switch", async () => {
    const { qc } = setup();
    openExportTables("c1", [{ schema: "public", name: "orders" }]);
    expect(useExportStore.getState().open).toBe(true);
    const { resolve } = holdSwitch();
    const switched = switchDatabase(qc, "c1", "shop");
    expect(useExportStore.getState().open).toBe(false);
    openExportTables("c1", [{ schema: "public", name: "orders" }]);
    expect(useExportStore.getState().open).toBe(false);
    resolve("shop");
    await expect(switched).resolves.toBe(true);
  });

  it("switches, drops the connection's tabs and everything cached for the old database", async () => {
    const { qc } = setup();
    const spy = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue({ ...info, currentDatabase: "shop" });
    await expect(switchDatabase(qc, "c1", "shop")).resolves.toBe(true);
    expect(spy).toHaveBeenCalledWith("c1", "shop");
    const conn = useConnectionsStore.getState().byId.c1!;
    expect(conn.info.currentDatabase).toBe("shop");
    // The new database picks its own default schema.
    expect(conn.currentSchema).toBeNull();
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(qc.getQueryData(["rows", "c1", "public.orders"])).toBeUndefined();
    expect(useDatabaseSwitchStore.getState().pending).toEqual({});
  });

  it("does nothing for the current database", async () => {
    const { qc, tab } = setup();
    const spy = vi.spyOn(ipc.connections, "switchDatabase");
    await expect(switchDatabase(qc, "c1", "app")).resolves.toBe(true);
    expect(spy).not.toHaveBeenCalled();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);
  });

  it("asks before dropping unsaved work, and keeps everything on cancel", async () => {
    const { qc, tab } = setup();
    useTableTabsStore.getState().update(tab, { staging: insertRow(emptyStaging(), "n", []) });
    const spy = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockResolvedValue({ ...info, currentDatabase: "shop" });

    const cancelled = switchDatabase(qc, "c1", "shop");
    expect(useTabsStore.getState().closeRequest).toMatchObject({ kind: "tabs", total: 1 });
    useTabsStore.getState().cancelClose();
    await expect(cancelled).resolves.toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);

    const confirmed = switchDatabase(qc, "c1", "shop");
    useTabsStore.getState().confirmClose();
    await expect(confirmed).resolves.toBe(true);
    expect(spy).toHaveBeenCalledOnce();
    expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe("shop");
  });

  it("reports a failed switch and leaves the connection as it was", async () => {
    const { qc } = setup();
    vi.spyOn(ipc.connections, "switchDatabase").mockRejectedValue(new Error("no such database"));
    await expect(switchDatabase(qc, "c1", "gone")).resolves.toBe(false);
    expect(toast.error).toHaveBeenCalledWith("Could not switch database", {
      description: "no such database",
    });
    const conn = useConnectionsStore.getState().byId.c1!;
    expect(conn.info.currentDatabase).toBe("app");
    expect(conn.currentSchema).toBe("inventory");
    expect(useDatabaseSwitchStore.getState().pending).toEqual({});
  });

  it("runs one switch at a time per connection", async () => {
    const { qc } = setup();
    const held = holdSwitch();
    const first = switchDatabase(qc, "c1", "shop");
    await vi.waitFor(() => expect(held.spy).toHaveBeenCalledOnce());
    expect(useDatabaseSwitchStore.getState().pending).toEqual({ c1: "shop" });
    await expect(switchDatabase(qc, "c1", "sys")).resolves.toBe(false);
    held.resolve("shop");
    await expect(first).resolves.toBe(true);
    expect(held.spy).toHaveBeenCalledOnce();
    expect(useDatabaseSwitchStore.getState().pending).toEqual({});
  });

  it("ignores connections that are gone", async () => {
    const spy = vi.spyOn(ipc.connections, "switchDatabase");
    await expect(switchDatabase(new QueryClient(), "c9", "shop")).resolves.toBe(false);
    expect(spy).not.toHaveBeenCalled();
  });

  it("ignores a completed switch after its workspace was disconnected", async () => {
    const { qc } = setup();
    const held = holdSwitch();
    const pending = switchDatabase(qc, "c1", "shop");
    await vi.waitFor(() => expect(held.spy).toHaveBeenCalledOnce());
    useTabsStore.getState().closeForConnection("c1");
    useConnectionsStore.getState().remove("c1");
    useConnectionsStore.getState().add({ ...info, connectionId: "c2", profileId: "p2" });
    const other = useTabsStore.getState().newQuery("c2");
    held.resolve("shop");

    await expect(pending).resolves.toBe(false);
    expect(useConnectionsStore.getState().activeId).toBe("c2");
    expect(useTabsStore.getState().tabs).toMatchObject([{ id: other, connectionId: "c2" }]);
    expect(useDatabaseSwitchStore.getState().pending).toEqual({});
  });
});

describe("per-database workspaces", () => {
  beforeEach(() => {
    useUiStore.setState({ railOrder: [], view: "workspace" });
    usePaletteStore.setState({ connecting: [] });
  });

  it("opens another database in a new workspace next to this one", async () => {
    const { qc, tab } = setup();
    useConnectionsStore.getState().add({ ...info, connectionId: "c2", profileId: "p2" });
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
    const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue(opened("c3", "shop"));
    await expect(openDatabaseWorkspace(qc, "c1", "shop")).resolves.toBe(true);
    expect(connect).toHaveBeenCalledWith("p1", null, "shop");
    const conns = useConnectionsStore.getState();
    expect(conns.activeId).toBe("c3");
    // This workspace keeps its database and its tabs.
    expect(conns.byId.c1!.info.currentDatabase).toBe("app");
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);
    expect(railOrder()).toEqual(["c1", "c3", "c2"]);
    expect(workspaceOf("p1", "shop")).toBe("c3");
    expect(useDatabaseSwitchStore.getState().pending).toEqual({});

    // Open already: shown, not opened twice.
    useConnectionsStore.getState().setActive("c1");
    await expect(openDatabaseWorkspace(qc, "c1", "shop")).resolves.toBe(true);
    expect(useConnectionsStore.getState().activeId).toBe("c3");
    await expect(openDatabaseWorkspace(qc, "c3", "app")).resolves.toBe(true);
    expect(useConnectionsStore.getState().activeId).toBe("c1");
    expect(connect).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    "reuses a workspace switching to the requested database unless navigation changes: %s",
    async (navigates) => {
      const { qc } = setup();
      const connections = useConnectionsStore.getState();
      const sibling = opened("c2", "shop");
      connections.add(sibling, { activate: false });
      connections.add({ ...opened("c3", "other"), profileId: "p2" }, { activate: false });
      let finish!: (result: ConnectionInfo) => void;
      const response = new Promise<ConnectionInfo>((resolve) => (finish = resolve));
      const nativeSwitch = vi.spyOn(ipc.connections, "switchDatabase").mockReturnValue(response);
      vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
      const connect = vi
        .spyOn(ipc.connections, "connect")
        .mockResolvedValue(opened("c4", "reports"));

      const switching = switchDatabase(qc, "c2", "reports");
      await vi.waitFor(() => expect(nativeSwitch).toHaveBeenCalledExactlyOnceWith("c2", "reports"));
      const opening = openDatabaseWorkspace(qc, "c1", "reports");
      try {
        expect(useConnectionsStore.getState().activeId).toBe("c1");
        if (navigates) showWorkspace("c3");
        finish({ ...sibling, currentDatabase: "reports" });

        await expect(switching).resolves.toBe(true);
        await expect(opening).resolves.toBe(!navigates);
        expect(connect).not.toHaveBeenCalled();
        expect(useConnectionsStore.getState().activeId).toBe(navigates ? "c3" : "c2");
        expect(workspaceOf("p1", "reports")).toBe("c2");
        expect(useDatabaseSwitchStore.getState().pending).toEqual({});
      } finally {
        finish({ ...sibling, currentDatabase: "reports" });
        await Promise.all([switching, opening]);
      }
    },
  );

  it.each([
    { navigation: "switching workspaces", returnToOrigin: false },
    { navigation: "leaving and returning to the source", returnToOrigin: true },
  ])(
    "keeps the latest workspace active when a database opens after $navigation",
    async ({ returnToOrigin }) => {
      const { qc, tab } = setup();
      const connections = useConnectionsStore.getState();
      const tabs = useTabsStore.getState();
      connections.add({ ...info, connectionId: "c2", profileId: "p2" }, { activate: false });
      const otherTab = tabs.newQuery("c2");
      tabs.activate(tab);
      const stopSync = installActiveSync();

      vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
      let finishConnect!: (result: ConnectionInfo) => void;
      const response = new Promise<ConnectionInfo>((resolve) => (finishConnect = resolve));
      const connect = vi.spyOn(ipc.connections, "connect").mockReturnValue(response);
      const changes: Array<string | null> = [];
      const unsubscribe = useConnectionsStore.subscribe((current, previous) => {
        if (current.activeId !== previous.activeId) changes.push(current.activeId);
      });
      const pending = openDatabaseWorkspace(qc, "c1", "shop");
      const newWorkspace = opened("c3", "shop");
      try {
        await vi.waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith("p1", null, "shop"));
        expect(useDatabaseSwitchStore.getState().pending).toEqual({ c1: "shop" });
        showWorkspace("c2");
        expect(useTabsStore.getState().activeId).toBe(otherTab);
        if (returnToOrigin) showWorkspace("c1");

        finishConnect(newWorkspace);
        await pending;

        expect(useConnectionsStore.getState().byId.c3?.info).toEqual(newWorkspace);
        expect(workspaceOf("p1", "shop")).toBe("c3");
        expect(railOrder()).toEqual(["c1", "c3", "c2"]);
        expect(useDatabaseSwitchStore.getState().pending).toEqual({});
        expect(changes).toEqual(returnToOrigin ? ["c2", "c1"] : ["c2"]);
        expect(useConnectionsStore.getState().activeId).toBe(returnToOrigin ? "c1" : "c2");
        expect(useTabsStore.getState().activeId).toBe(returnToOrigin ? tab : otherTab);
      } finally {
        finishConnect(newWorkspace);
        await pending;
        unsubscribe();
        stopSync();
      }
    },
  );

  it("keeps an invalid cell draft in place when selecting an already-open database", async () => {
    const { qc, tab } = setup();
    useConnectionsStore.getState().add(opened("c2", "shop"), { activate: false });
    const stopSync = installActiveSync();
    const connect = vi.spyOn(ipc.connections, "connect");
    const stage = vi.fn().mockReturnValueOnce(false).mockReturnValue(true);
    const unregisterDraft = registerWindowWork(() => [
      { id: "cell-draft", title: "orders", count: 1, tabId: tab, stage },
    ]);
    try {
      await openDatabaseWorkspace(qc, "c1", "shop");
      expect(useConnectionsStore.getState().activeId).toBe("c1");
      expect(useTabsStore.getState().activeId).toBe(tab);
      expect(stage).toHaveBeenCalledTimes(1);

      await expect(openDatabaseWorkspace(qc, "c1", "shop")).resolves.toBe(true);
      expect(stage).toHaveBeenCalledTimes(2);
      expect(useConnectionsStore.getState().activeId).toBe("c2");
      expect(connect).not.toHaveBeenCalled();
    } finally {
      unregisterDraft();
      stopSync();
    }
  });

  it("reports a database that cannot be opened", async () => {
    const { qc } = setup();
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(savedProfile);
    vi.spyOn(ipc.connections, "connect").mockRejectedValue(new Error("no such database"));
    await expect(openDatabaseWorkspace(qc, "c1", "gone")).resolves.toBe(false);
    expect(toast.error).toHaveBeenCalledWith("Could not open gone", {
      description: "no such database",
    });
    expect(useConnectionsStore.getState().order).toEqual(["c1"]);
  });

  it("asks when an uncached workspace profile needs a password the backend no longer has", async () => {
    const qc = new QueryClient();
    vi.spyOn(ipc.profiles, "get").mockResolvedValue({
      ...savedProfile,
      options: { ...savedProfile.options, passwordMode: "ask" },
    });
    const connect = vi
      .spyOn(ipc.connections, "connect")
      .mockRejectedValueOnce({ code: "AUTH_FAILED", message: "enter the password" })
      .mockResolvedValue(opened("c5", "app"));
    const asked = vi.spyOn(passwords, "askConnectionPassword").mockResolvedValue("secret");
    await expect(connectWorkspace(qc, "p1", "app")).resolves.toBe("c5");
    expect(connect.mock.calls).toEqual([
      ["p1", null, "app"],
      ["p1", "secret", "app"],
    ]);
    expect(asked).toHaveBeenCalledOnce();
    expect(usePaletteStore.getState().connecting).toEqual([]);
  });

  it("keeps a workspace's place in the rail when it switches database in place", async () => {
    const { qc } = setup();
    useConnectionsStore.getState().add({ ...info, connectionId: "c2", profileId: "p2" });
    useUiStore.setState({ railOrder: ["p2\u0000app", "p1\u0000app"] });
    expect(railOrder()).toEqual(["c2", "c1"]);
    vi.spyOn(ipc.connections, "switchDatabase").mockResolvedValue({
      ...info,
      currentDatabase: "shop",
    });
    await switchDatabase(qc, "c1", "shop");
    expect(useUiStore.getState().railOrder).toEqual(["p2\u0000app", "p1\u0000shop"]);
    expect(railOrder()).toEqual(["c2", "c1"]);
  });
});

describe("switchDatabase when the backend refuses", () => {
  it("pauses linked SQL autosave during a confirmed switch and resumes it after failure", async () => {
    const { qc } = setup();
    const queryId = useTabsStore.getState().newQuery("c1");
    const path = "/tmp/failed-switch-autosave.sql";
    const original = "select 1;";
    const draft = "select 1;\nselect 2;";
    const failure = new Error("no such database");
    installFileAutoSave();
    resetPrefsForTests();
    await ipc.sqlFiles.write(path, original);
    const { revision } = await ipc.sqlFiles.readHead(path, null);
    expect(revision).toEqual(expect.any(String));
    seedEditor(queryId, original);
    updateQueryTab(queryId, { filePath: path, fileRevision: revision });
    const query = () => useTabsStore.getState().tabs.find((tab) => tab.id === queryId);
    let rejectSwitch: ((error: Error) => void) | undefined;
    const nativeSwitch = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockImplementationOnce(() => new Promise((_, reject) => (rejectSwitch = reject)));
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    let switching: Promise<boolean> | undefined;

    vi.useFakeTimers();
    try {
      applyToEditor(queryId, (state) => ({
        changes: { from: 0, to: state.doc.length, insert: draft },
      }));
      switching = switchDatabase(qc, "c1", "gone");
      expect(useTabsStore.getState().closeRequest).toMatchObject({ keepTabs: true, total: 1 });
      useTabsStore.getState().confirmClose();
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      expect(nativeSwitch).toHaveBeenCalledExactlyOnceWith("c1", "gone");
      expect(query()).toMatchObject({ dirty: true });
      expect(getEditorState(queryId)?.doc.toString()).toBe(draft);
      expect(write).not.toHaveBeenCalled();
      expect(await ipc.sqlFiles.read(path)).toBe(original);

      rejectSwitch?.(failure);
      await expect(switching).resolves.toBe(false);
      expect(query()).toMatchObject({ dirty: true });
      expect(getEditorState(queryId)?.doc.toString()).toBe(draft);
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      expect(write).toHaveBeenCalledExactlyOnceWith(path, draft, revision);
      expect(await ipc.sqlFiles.read(path)).toBe(draft);
      expect(query()).toMatchObject({ dirty: false });
    } finally {
      useTabsStore.getState().cancelClose();
      rejectSwitch?.(failure);
      await switching;
      resetFileAutoSaveForTests();
      dropEditor(queryId);
      useQueryTabsStore.getState().remove(queryId);
      vi.useRealTimers();
    }
  });

  it("closes nothing: tabs and staged edits survive a failed switch after a confirmed Discard", async () => {
    const { qc, tab } = setup();
    useTableTabsStore.getState().update(tab, { staging: insertRow(emptyStaging(), "n", []) });
    vi.spyOn(ipc.connections, "switchDatabase").mockRejectedValue(new Error("no such database"));
    const result = switchDatabase(qc, "c1", "gone");
    expect(useTabsStore.getState().closeRequest).toMatchObject({ keepTabs: true });
    useTabsStore.getState().confirmClose();
    await expect(result).resolves.toBe(false);
    expect(toast.error).toHaveBeenCalled();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);
    expect(pendingCount(useTableTabsStore.getState().slices[tab]!.staging)).toBe(1);
  });

  it("keeps the tabs while the backend is still switching", async () => {
    const { qc, tab } = setup();
    const { resolve } = holdSwitch();
    const switched = switchDatabase(qc, "c1", "shop");
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);
    resolve("shop");
    await expect(switched).resolves.toBe(true);
    expect(useTabsStore.getState().tabs).toEqual([]);
  });
});
