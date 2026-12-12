import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getEditorState, seedEditor } from "@/features/editor/editorStates";
import {
  FILE_AUTOSAVE_DELAY_MS,
  queueQueryFileWrite,
  resetFileAutoSaveForTests,
  scheduleFileAutoSave,
} from "@/features/editor/fileAutoSave";
import { dropSplit, openSplit, splitKey } from "@/features/editor/split";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { ipc, type ConnectionInfo, type SortSpec } from "@/lib/ipc";
import {
  mockOpenedWindows,
  mockRoutedProfiles,
  mockWindowConnections,
  mockWorkspaceWindow,
} from "@/lib/ipc/mock/windows";
import * as windowDriver from "@/lib/windowDriver";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { resetPrefsForTests } from "@/stores/prefs";
import { updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { retainedTabs, useTabsStore, windowWork, type Tab } from "@/stores/tabs";
import { TabContent } from "./TabContent";
import {
  buildHandoff,
  handoffTab,
  handoffWorkspace,
  moveRefusal,
  moveTabToNewWindow,
  openNewWindow,
  openProfileInNewWindow,
  routeProfileToWorkspace,
  showListInWelcomeWindow,
} from "./windowHandoff";
import { showWorkspace } from "./workspaces";

const toast = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/stores/windowShape", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/stores/windowShape")>()),
  shapedWindows: true,
}));

const info: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Local PG",
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "shop",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};
const conn: OpenConnection = { info, status: "connected", message: null, currentSchema: "sales" };
const users = { schema: "public", name: "users" };

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null, splits: {} });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTableTabsStore.setState({ slices: {} });
  useQueryTabsStore.setState({ slices: {} });
  mockOpenedWindows.splice(0);
  mockWindowConnections.clear();
});
afterEach(() => toast.error.mockReset());

describe("handoff payloads", () => {
  it("carry the tab's connection (profile, database, schema) and the tab in session form", () => {
    const table: Tab = { id: "t", kind: "structure", connectionId: "c1", table: users, title: "U" };
    expect(buildHandoff(conn, table)).toEqual({
      profileId: "p1",
      database: "shop",
      schema: "sales",
      tab: { kind: "table", table: users, view: "structure", title: "U" },
    });
    // SQLite has one database: the profile's.
    expect(buildHandoff({ ...conn, info: { ...info, driver: "sqlite" } }).database).toBeNull();
    expect(buildHandoff(conn).tab).toBeNull();
  });

  it("carry a table tab's filter bar (a Move Tab to New Window keeps its filters, not its staged edits)", () => {
    const a: Tab = { id: "t", kind: "table", connectionId: "c1", table: users, title: "users" };
    // No state yet: no filters in the payload.
    expect(handoffTab(a)).toEqual({ kind: "table", table: users, view: "table", title: "users" });
    const row = { ...newFilterRow("id", "eq", "5"), value2: "" };
    let staging = emptyStaging();
    staging = insertRow(staging, "new:0", []);
    useTableTabsStore.getState().update("t", {
      filters: [row],
      filtersVisible: true,
      conjunction: "or",
      staging,
    });
    const payload = handoffTab(a);
    expect(payload).toEqual({
      kind: "table",
      table: users,
      view: "table",
      title: "users",
      filters: [row],
      filtersVisible: true,
      conjunction: "or",
    });
    // A copy: the live rows are not shared with the payload.
    expect(payload.kind === "table" && payload.filters?.[0]).not.toBe(row);
    // Given rows win over the tab's own (a tab that is not open here: a link's); null: none.
    const given = { filters: [{ ...row, id: "x", value: "9" }], filtersVisible: false };
    expect(handoffTab(a, undefined, given)).toMatchObject({
      filters: [{ id: "x", value: "9" }],
      filtersVisible: false,
    });
    expect(handoffTab(a, undefined, null)).toEqual({
      kind: "table",
      table: users,
      view: "table",
      title: "users",
    });
    // And the new window reads it back.
    const ws = handoffWorkspace({ profileId: "p1", database: null, schema: null, tab: payload });
    expect(ws?.tabs[0]).toMatchObject({ kind: "table", filters: [{ id: row.id, value: "5" }] });
  });

  it("move a query's text, caret and file; a clean file tab reopens from its file", () => {
    const q: Tab = { id: "q", kind: "query", connectionId: "c1", title: "Query 3", dirty: true };
    expect(handoffTab(q, { text: "select 1", cursor: 99, filePath: null })).toEqual({
      kind: "query",
      title: "Query 3",
      sql: "select 1",
      filePath: null,
      cursor: 8,
    });
    const clean: Tab = { ...q, dirty: false };
    expect(handoffTab(clean, { text: "x", cursor: 0, filePath: "/a.sql" })).toMatchObject({
      sql: null,
      filePath: "/a.sql",
    });
    const tool: Tab = {
      id: "o",
      kind: "tool",
      connectionId: "c1",
      tool: "overview",
      title: "Overview: public",
      params: { schema: "public" },
    };
    expect(handoffTab(tool)).toEqual({
      kind: "tool",
      tool: "overview",
      title: "Overview: public",
      params: { schema: "public" },
    });
  });

  it("keeps the protected source when moving a SQL preview to a new window", () => {
    const tab: Tab = { id: "q", kind: "query", connectionId: "c1", title: "dump-head.sql" };
    const sent = buildHandoff(conn, tab, {
      text: "SELECT 1;",
      cursor: 0,
      filePath: null,
      headOf: "C:\\QA\\dump.sql",
    });
    expect(handoffWorkspace(sent)?.tabs).toMatchObject([
      { sql: "SELECT 1;", filePath: null, headOf: "C:\\QA\\dump.sql" },
    ]);
  });

  it("are read back as a one-tab workspace (nothing for an empty window)", () => {
    const sent = buildHandoff(conn, {
      id: "t",
      kind: "table",
      connectionId: "c1",
      table: users,
      title: "users",
    });
    expect(handoffWorkspace(JSON.parse(JSON.stringify(sent)))).toEqual({
      profileId: "p1",
      open: true,
      database: "shop",
      schema: "sales",
      tabs: [{ kind: "table", table: users, view: "table", title: "users" }],
      activeTab: 0,
    });
    expect(handoffWorkspace(null)).toBeNull();
    expect(
      handoffWorkspace({ profileId: null, database: null, schema: null, tab: null }),
    ).toBeNull();
    expect(
      handoffWorkspace({ profileId: "p1", database: null, schema: null, tab: { kind: "junk" } }),
    ).toMatchObject({ tabs: [], activeTab: null });
  });
});

describe("moving a tab to a new window", () => {
  beforeEach(async () => {
    useConnectionsStore.getState().add(info);
    await ipc.windows.setConnections([info.connectionId]);
  });

  it("hands the query over and closes it here", async () => {
    const id = useTabsStore.getState().newQuery("c1");
    seedEditor(id, "select 42;");
    updateQueryTab(id, { filePath: null });
    useTabsStore.getState().setDirty(id, true);
    const open = vi.spyOn(ipc.windows, "open");
    expect(await moveTabToNewWindow(id)).toBe(true);
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ profileId: info.profileId }),
      false,
      expect.any(String),
      info.connectionId,
    );
    expect(mockOpenedWindows).toHaveLength(1);
    expect(mockOpenedWindows[0]!.handoff).toMatchObject({
      profileId: "p1",
      database: "shop",
      tab: { kind: "query", sql: "select 42;" },
    });
    // No "Discard changes?": the text went along.
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useTabsStore.getState().closeRequest).toBeNull();
  });

  it("leaves the dirty query in place if the source no longer owns its connection", async () => {
    const id = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(id, "select 42;");
    useTabsStore.getState().setDirty(id, true);
    await ipc.windows.setConnections([]);

    await expect(moveTabToNewWindow(id)).resolves.toBe(false);
    expect(mockOpenedWindows).toHaveLength(0);
    expect(useTabsStore.getState().activeId).toBe(id);
    expect(useTabsStore.getState().tabs).toMatchObject([{ id, dirty: true }]);
    expect(getEditorState(id)?.doc.toString()).toBe("select 42;");
  });

  it("hands both editor panes over when the query is split", async () => {
    const id = useTabsStore.getState().newQuery("c1");
    seedEditor(id, "select 42;");
    openSplit(id);
    seedEditor(splitKey(id), "select 73;");
    try {
      await expect(moveTabToNewWindow(id)).resolves.toBe(true);
      expect(mockOpenedWindows[0]?.handoff?.tab).toMatchObject({
        kind: "query",
        sql: "select 42;",
        split: { sql: "select 73;", cursor: 0, focused: true },
      });
    } finally {
      dropSplit(id);
    }
  });

  it("moves a table tab with its applied filters, separate draft, and explicit sort order", async () => {
    const id = useTabsStore.getState().openTable("c1", users);
    const row = newFilterRow("id", "eq", "5");
    const sort: SortSpec[] = [
      { column: "email", dir: "desc", nulls: "last" },
      { column: "id", dir: "asc", nulls: null },
    ];
    const filterDraft = { rows: [{ ...row, value: "7" }], conjunction: "or" as const };
    useTableTabsStore.getState().update(id, { filters: [row], filtersVisible: true, sort });
    useTableTabsStore.getState().update(id, { filterDraft });
    await expect(moveTabToNewWindow(id)).resolves.toBe(true);
    const moved = handoffWorkspace(mockOpenedWindows[0]?.handoff ?? null);
    expect(moved?.tabs[0]).toMatchObject({
      kind: "table",
      filters: [{ id: row.id, column: "id", op: "eq", value: "5", enabled: true }],
      filtersVisible: true,
      filterDraft,
      sort,
    });
    expect(useTabsStore.getState().tabs).toEqual([]);
  });

  it("keeps a table tab whose filter draft changes while its destination opens", async () => {
    const id = useTabsStore.getState().openTable("c1", users);
    const row = newFilterRow("id", "eq", "5");
    useTableTabsStore.getState().update(id, { filters: [row], filtersVisible: true });
    const opening = deferred<string>();
    const open = vi.spyOn(ipc.windows, "open").mockReturnValueOnce(opening.promise);
    const finish = vi.spyOn(ipc.windows, "finishTabMove").mockResolvedValue(true);
    try {
      const moving = moveTabToNewWindow(id);
      expect(open).toHaveBeenCalledOnce();
      const filterDraft = { rows: [{ ...row, value: "7" }], conjunction: "and" as const };
      useTableTabsStore.getState().update(id, { filterDraft });
      opening.resolve("w-2");

      await expect(moving).resolves.toBe(false);
      expect(finish).not.toHaveBeenCalledWith("w-2", expect.any(String), true);
      expect(useTabsStore.getState().tabs.some((tab) => tab.id === id)).toBe(true);
      expect(useTableTabsStore.getState().slices[id]?.filterDraft).toBe(filterDraft);
    } finally {
      open.mockRestore();
      finish.mockRestore();
    }
  });

  it("moves a table tab in the Index view", async () => {
    const tabs = useTabsStore.getState();
    const id = tabs.openTable("c1", users);
    tabs.setView(id, "structure", "indexes");

    await expect(moveTabToNewWindow(id)).resolves.toBe(true);
    const workspace = handoffWorkspace(mockOpenedWindows[0]?.handoff ?? null);
    expect(workspace?.tabs).toMatchObject([
      { kind: "table", table: users, view: "structure", section: "indexes" },
    ]);
    expect(useTabsStore.getState().tabs).toEqual([]);
  });

  it("hands over the cleared filter bar even when it has no rows", async () => {
    const id = useTabsStore.getState().openTable("c1", users);
    useTableTabsStore.getState().update(id, { filters: [], filtersVisible: false });

    await expect(moveTabToNewWindow(id)).resolves.toBe(true);
    const ws = handoffWorkspace(mockOpenedWindows[0]?.handoff ?? null);
    expect(ws?.tabs[0]).toMatchObject({ kind: "table", filters: [], filtersVisible: false });
  });

  it("keeps changes staged while the destination window is opening", async () => {
    const id = useTabsStore.getState().openTable("c1", users);
    const opening = deferred<string>();
    const open = vi.spyOn(ipc.windows, "open").mockReturnValueOnce(opening.promise);
    try {
      const moving = moveTabToNewWindow(id);
      const staging = insertRow(emptyStaging(), "new:0", []);
      useTableTabsStore.getState().update(id, { staging });
      opening.resolve("w-2");

      await expect(moving).resolves.toBe(false);
      expect(useTabsStore.getState().tabs.some((tab) => tab.id === id)).toBe(true);
      expect(useTableTabsStore.getState().slices[id]?.staging).toBe(staging);
    } finally {
      open.mockRestore();
    }
  });

  it("keeps a newer sort in the source and transfers it on retry", async () => {
    const id = useTabsStore.getState().openTable("c1", users);
    const table = useTableTabsStore.getState();
    table.update(id, { sort: [{ column: "email", dir: "asc", nulls: null }] });
    const waiting = deferred<void>();
    const openWindow = ipc.windows.open;
    const open = vi.spyOn(ipc.windows, "open").mockImplementationOnce(async (...args) => {
      const label = await openWindow(...args);
      await waiting.promise;
      return label;
    });
    const moving = moveTabToNewWindow(id);
    const currentSort = [{ column: "email", dir: "desc", nulls: null }] as const;
    try {
      await vi.waitFor(() => expect(mockOpenedWindows).toHaveLength(1));
      table.update(id, { sort: [...currentSort] });
      waiting.resolve();

      await expect(moving).resolves.toBe(false);
      expect(useTabsStore.getState().activeId).toBe(id);
      expect(useTableTabsStore.getState().slices[id]?.sort).toEqual(currentSort);

      await expect(moveTabToNewWindow(id)).resolves.toBe(true);
      expect(open).toHaveBeenCalledTimes(2);
      expect(open.mock.calls[1]![0]?.tab).toMatchObject({ kind: "table", sort: currentSort });
      expect(useTabsStore.getState().tabs).toEqual([]);
    } finally {
      waiting.resolve();
      await moving;
      open.mockRestore();
    }
  });

  it.each(["the moving tab", "another tab"] as const)(
    "keeps an inline grid draft created in %s while a destination opens",
    async (owner) => {
      const session = await ipc.connections.connect("p-local-pg");
      useConnectionsStore.getState().add(session);
      await ipc.windows.setConnections([session.connectionId]);
      const tabs = useTabsStore.getState();
      const tableTab = tabs.openTable(session.connectionId, users);
      const movingTab = owner === "the moving tab" ? tableTab : tabs.newQuery(session.connectionId);
      tabs.activate(tableTab);
      Element.prototype.hasPointerCapture ??= () => false;
      Element.prototype.setPointerCapture ??= () => {};
      Element.prototype.releasePointerCapture ??= () => {};
      const dimensions = (
        ["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const
      ).map((property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800));
      const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const opening = deferred<string>();
      const finishing = deferred<boolean>();
      const child = "w-cell-draft";
      const open = vi.spyOn(ipc.windows, "open").mockReturnValueOnce(opening.promise);
      const finish = vi
        .spyOn(ipc.windows, "finishTabMove")
        .mockImplementation((_child, _moveId, commit) =>
          commit ? finishing.promise : Promise.resolve(false),
        );
      const { unmount } = render(
        createElement(
          QueryClientProvider,
          { client: qc },
          createElement(TooltipProvider, null, createElement(TabContent)),
        ),
      );
      let moving: Promise<boolean> | undefined;
      try {
        const email = (await screen.findByText("ayu0@example.com")).closest("[data-cell]")!;
        act(() => {
          moving = moveTabToNewWindow(movingTab);
        });
        expect(open).toHaveBeenCalledOnce();
        fireEvent.pointerDown(email, { button: 0 });
        fireEvent.pointerUp(email, { button: 0 });
        fireEvent.keyDown(email.closest('[data-scope="grid"]')!, { key: "Enter" });
        const input = screen.getByRole("textbox", { name: "Edit email" });
        fireEvent.change(input, { target: { value: "draft kept in this editor" } });
        expect(windowWork()).toContainEqual(expect.objectContaining({ title: "Edit of email" }));

        await act(async () => opening.resolve(child));
        if (owner === "the moving tab") {
          expect(finish).toHaveBeenCalledExactlyOnceWith(child, expect.any(String), false);
          await expect(moving).resolves.toBe(false);
          expect(toast.error).toHaveBeenCalledWith("Could not move the tab to a new window", {
            description: "Finish or cancel the cell edit in “users” before moving it.",
          });
          await expect(moveTabToNewWindow(movingTab)).resolves.toBe(false);
          expect(open).toHaveBeenCalledOnce();
        } else {
          expect(finish).toHaveBeenCalledExactlyOnceWith(child, expect.any(String), true);
          await act(async () => {
            finishing.resolve(true);
            await moving;
          });
          await expect(moving).resolves.toBe(true);
        }
        expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([tableTab]);
        expect(input).toBeInTheDocument();
        expect(input).toHaveValue("draft kept in this editor");
      } finally {
        await act(async () => {
          opening.resolve(child);
          finishing.resolve(false);
          await moving;
        });
        unmount();
        qc.clear();
        dimensions.forEach((dimension) => dimension.mockRestore());
        finish.mockRestore();
        open.mockRestore();
        await ipc.connections.disconnect(session.connectionId);
      }
    },
  );

  it("does not move a tab while its source database is switching in place", async () => {
    const table = useTabsStore.getState().openTable("c1", users);
    const switching = deferred<ConnectionInfo>();
    const switchSession = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockReturnValueOnce(switching.promise);
    const changing = switchDatabase(new QueryClient(), "c1", "analytics");
    try {
      await vi.waitFor(() => expect(switchSession).toHaveBeenCalledWith("c1", "analytics"));
      await expect(moveTabToNewWindow(table)).resolves.toBe(false);
      expect(mockOpenedWindows).toEqual([]);
      expect(useTabsStore.getState().activeId).toBe(table);
    } finally {
      switching.resolve({ ...info, currentDatabase: "analytics" });
      await changing;
      switchSession.mockRestore();
    }
  });

  it("restores an unsaved query in the same slot if the destination fails after preparing", async () => {
    const id = useTabsStore.getState().newQuery("c1");
    useTabsStore.getState().newQuery("c1");
    useTabsStore.getState().activate(id);
    seedEditor(id, "select 42;");
    useTabsStore.getState().setDirty(id, true);
    const before = useTabsStore.getState();
    const finishing = deferred<boolean>();
    const finish = vi.spyOn(ipc.windows, "finishTabMove").mockReturnValueOnce(finishing.promise);
    try {
      const moving = moveTabToNewWindow(id);
      await vi.waitFor(() =>
        expect(finish).toHaveBeenCalledWith(expect.any(String), expect.any(String), true),
      );
      expect(useTabsStore.getState().transferring?.tab).toBe(before.tabs[0]);
      expect(retainedTabs(useTabsStore.getState())).toEqual(before.tabs);
      expect(useTabsStore.getState().tabs.some((tab) => tab.id === id)).toBe(false);
      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
      finishing.resolve(false);

      await expect(moving).resolves.toBe(false);
      expect(useTabsStore.getState()).toMatchObject({
        activeId: id,
        tabs: before.tabs,
        transferring: null,
        closed: [],
      });
      expect(getEditorState(id)?.doc.toString()).toBe("select 42;");
    } finally {
      finish.mockRestore();
    }
  });

  it("restores the source without leaving an empty workspace selected while the move was pending", async () => {
    useConnectionsStore.getState().add({
      ...info,
      connectionId: "c2",
      profileId: "p2",
      name: "Empty workspace",
    });
    const uninstall = installActiveSync();
    const id = useTabsStore.getState().newQuery("c1");
    seedEditor(id, "select 42;");
    useTabsStore.getState().setDirty(id, true);
    const finishing = deferred<boolean>();
    const opening = vi.spyOn(ipc.windows, "open").mockResolvedValueOnce("w-tentative");
    const finish = vi
      .spyOn(ipc.windows, "finishTabMove")
      .mockReturnValueOnce(finishing.promise)
      .mockResolvedValue(false);
    const moving = moveTabToNewWindow(id);
    try {
      await vi.waitFor(() =>
        expect(finish).toHaveBeenCalledWith("w-tentative", expect.any(String), true),
      );
      expect(useTabsStore.getState().transferring?.tab.id).toBe(id);
      expect(useTabsStore.getState().activeId).toBeNull();
      showWorkspace("c2");
      expect(useConnectionsStore.getState().activeId).toBe("c2");
      expect(useTabsStore.getState().activeId).toBeNull();
      finishing.resolve(false);

      await expect(moving).resolves.toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe("c2");
      expect(useTabsStore.getState().activeId).toBeNull();
      expect(useTabsStore.getState().tabs).toMatchObject([{ id, connectionId: "c1", dirty: true }]);
      expect(getEditorState(id)?.doc.toString()).toBe("select 42;");
    } finally {
      finishing.resolve(false);
      await moving;
      opening.mockRestore();
      finish.mockRestore();
      uninstall();
    }
  });

  it.each(["tabs", "empty workspaces"] as const)(
    "restores the moved draft without changing selection after a round trip across %s",
    async (route) => {
      useConnectionsStore
        .getState()
        .add(
          { ...info, connectionId: "c2", profileId: "p2", name: "Empty workspace" },
          { activate: false },
        );
      const uninstall = installActiveSync();
      const id = useTabsStore.getState().newQuery("c1");
      const neighbour = route === "tabs" ? useTabsStore.getState().newQuery("c1") : null;
      const alternate = route === "tabs" ? useTabsStore.getState().newQuery("c1") : null;
      useTabsStore.getState().activate(id);
      seedEditor(id, "select 42;");
      useTabsStore.getState().setDirty(id, true);
      const before = useTabsStore.getState().tabs;
      const finishing = deferred<boolean>();
      const finish = vi
        .spyOn(ipc.windows, "finishTabMove")
        .mockReturnValueOnce(finishing.promise)
        .mockResolvedValue(false);
      const moving = moveTabToNewWindow(id);
      try {
        await vi.waitFor(() =>
          expect(finish).toHaveBeenCalledWith(expect.any(String), expect.any(String), true),
        );
        expect(useTabsStore.getState().activeId).toBe(neighbour);
        if (route === "tabs") {
          useTabsStore.getState().activate(alternate!);
          expect(useTabsStore.getState().activeId).toBe(alternate);
          useTabsStore.getState().activate(neighbour!);
        } else {
          expect(showWorkspace("c2")).toBe(true);
          expect(useConnectionsStore.getState().activeId).toBe("c2");
          expect(useTabsStore.getState().activeId).toBeNull();
          expect(showWorkspace("c1")).toBe(true);
        }
        expect(useTabsStore.getState().activeId).toBe(neighbour);
        const { history, historyIndex } = useTabsStore.getState();

        finishing.resolve(false);
        await expect(moving).resolves.toBe(false);
        expect(useConnectionsStore.getState().activeId).toBe("c1");
        expect(useTabsStore.getState()).toMatchObject({
          tabs: before,
          transferring: null,
          activeId: neighbour,
          history,
          historyIndex,
        });
        expect(getEditorState(id)?.doc.toString()).toBe("select 42;");
      } finally {
        finishing.resolve(false);
        await moving;
        finish.mockRestore();
        uninstall();
      }
    },
  );

  it("waits for an already-started file write before transferring the tab", async () => {
    const id = useTabsStore.getState().newQuery("c1");
    const path = "C:\\qa\\pending.sql";
    seedEditor(id, "select 42;");
    updateQueryTab(id, { filePath: path });
    const writing = deferred<void>();
    const write = vi.spyOn(ipc.sqlFiles, "write").mockReturnValueOnce(writing.promise);
    const finish = vi.spyOn(ipc.windows, "finishTabMove");
    try {
      const saved = queueQueryFileWrite(id, () =>
        ipc.sqlFiles.write(path, "select 42;").then(() => true),
      );
      const moving = moveTabToNewWindow(id);
      await vi.waitFor(() => expect(mockOpenedWindows).toHaveLength(1));
      expect(finish).not.toHaveBeenCalled();
      expect(useTabsStore.getState().tabs[0]?.id).toBe(id);
      writing.resolve();

      await saved;
      await expect(moving).resolves.toBe(true);
      expect(finish).toHaveBeenCalledOnce();
      expect(useTabsStore.getState().transferring).toBeNull();
      expect(useTabsStore.getState().tabs).toEqual([]);
    } finally {
      write.mockRestore();
      finish.mockRestore();
    }
  });

  it.each([true, false])(
    "pauses scheduled file autosave while the destination opens and resumes only after rollback (%s)",
    async (accepted) => {
      vi.useFakeTimers();
      resetPrefsForTests();
      const id = useTabsStore.getState().newQuery("c1");
      const path = "C:\\qa\\moving-draft.sql";
      const text = "select 42;";
      seedEditor(id, text);
      updateQueryTab(id, { filePath: path, fileRevision: "source-revision" });
      useTabsStore.getState().setDirty(id, true);
      scheduleFileAutoSave(id);

      const opening = deferred<string>();
      const open = vi.spyOn(ipc.windows, "open").mockReturnValueOnce(opening.promise);
      const finish = vi
        .spyOn(ipc.windows, "finishTabMove")
        .mockImplementation(async (_child, _moveId, commit) => commit && accepted);
      const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockResolvedValue("saved-revision");
      const moving = moveTabToNewWindow(id);
      try {
        await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS * 2);
        opening.resolve("w-slow-move");
        await expect(moving).resolves.toBe(accepted);
        expect(write).not.toHaveBeenCalled();
        expect(open.mock.calls[0]?.[0]?.tab).toMatchObject({
          kind: "query",
          sql: text,
          filePath: path,
          fileRevision: "source-revision",
        });

        await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS);
        if (accepted) {
          expect(write).not.toHaveBeenCalled();
          expect(useTabsStore.getState().tabs).toEqual([]);
        } else {
          expect(write).toHaveBeenCalledExactlyOnceWith(path, text, "source-revision");
          expect(useTabsStore.getState().tabs).toMatchObject([{ id }]);
        }
      } finally {
        opening.resolve("w-slow-move");
        await moving;
        resetFileAutoSaveForTests();
        open.mockRestore();
        finish.mockRestore();
        write.mockRestore();
        vi.useRealTimers();
      }
    },
  );

  it("keeps the source usable when a file write outlasts the transfer", async () => {
    vi.useFakeTimers();
    const id = useTabsStore.getState().newQuery("c1");
    const path = "C:\\qa\\slow.sql";
    seedEditor(id, "select 42;");
    updateQueryTab(id, { filePath: path });
    const writing = deferred<void>();
    const write = vi
      .spyOn(ipc.sqlFiles, "write")
      .mockReturnValueOnce(writing.promise)
      .mockResolvedValueOnce(undefined);
    const finish = vi.spyOn(ipc.windows, "finishTabMove");
    try {
      const saved = queueQueryFileWrite(id, () =>
        ipc.sqlFiles.write(path, "select 42;").then(() => true),
      );
      const moving = moveTabToNewWindow(id);
      await vi.advanceTimersByTimeAsync(24_000);

      await expect(moving).resolves.toBe(false);
      expect(finish).toHaveBeenCalledWith(expect.any(String), expect.any(String), false);
      expect(useTabsStore.getState().tabs[0]?.id).toBe(id);
      writing.resolve();
      await saved;
      const retry = queueQueryFileWrite(id, () =>
        ipc.sqlFiles.write(path, "select 43;").then(() => true),
      );
      expect(retry).not.toBeNull();
      await retry;
    } finally {
      writing.resolve();
      write.mockRestore();
      finish.mockRestore();
      vi.useRealTimers();
    }
  });

  it("refuses a tab with staged changes", async () => {
    const id = useTabsStore.getState().openTable("c1", users);
    useTableTabsStore.getState().update(id, { staging: insertRow(emptyStaging(), "new:0", []) });
    expect(moveRefusal(useTabsStore.getState().tabs[0]!)).toMatch(/1 uncommitted change/);
    expect(await moveTabToNewWindow()).toBe(false);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(mockOpenedWindows).toHaveLength(0);
    expect(useTabsStore.getState().tabs).toHaveLength(1);
  });

  it("opens empty windows and connections in new windows", async () => {
    expect(await openNewWindow()).toBe(true);
    expect(await openProfileInNewWindow("p1")).toBe(true);
    expect(mockOpenedWindows.map((w) => w.handoff)).toEqual([
      null,
      { profileId: "p1", database: null, schema: null, tab: null },
    ]);
  });

  it("shares an in-flight Welcome open and makes a failed request retryable", async () => {
    const opening = deferred<string>();
    const focus = vi.spyOn(windowDriver, "focusWelcomeWindow").mockResolvedValue(false);
    const open = vi
      .spyOn(ipc.windows, "open")
      .mockReturnValueOnce(opening.promise)
      .mockResolvedValue("welcome");
    const first = openNewWindow();
    const repeated = openNewWindow();
    try {
      await vi.waitFor(() => expect(open).toHaveBeenCalled());
      expect(focus).toHaveBeenCalledTimes(1);
      expect(open).toHaveBeenCalledExactlyOnceWith(null, true);
      opening.reject(new Error("Could not open the first Welcome window"));

      await expect(Promise.all([first, repeated])).resolves.toEqual([false, false]);
      expect(toast.error).toHaveBeenCalledTimes(1);

      await expect(openNewWindow()).resolves.toBe(true);
      expect(focus).toHaveBeenCalledTimes(2);
      expect(open).toHaveBeenCalledTimes(2);
    } finally {
      opening.reject(new Error("Welcome open settled during test cleanup"));
      await Promise.allSettled([first, repeated]);
      focus.mockRestore();
      open.mockRestore();
    }
  });

  it("shares a slow focus request for an existing Welcome window", async () => {
    const focusing = deferred<boolean>();
    const focus = vi.spyOn(windowDriver, "focusWelcomeWindow").mockReturnValue(focusing.promise);
    const open = vi.spyOn(ipc.windows, "open");
    try {
      const first = openNewWindow();
      const repeated = openNewWindow();
      focusing.resolve(true);

      await expect(Promise.all([first, repeated])).resolves.toEqual([true, true]);
      expect(focus).toHaveBeenCalledTimes(1);
      expect(open).not.toHaveBeenCalled();
    } finally {
      focus.mockRestore();
      open.mockRestore();
    }
  });

  describe("the Welcome window's pick", () => {
    afterEach(() => {
      mockWorkspaceWindow.label = null;
      mockRoutedProfiles.length = 0;
    });

    it("stays in the Welcome window while no window holds a connection", async () => {
      const close = vi.fn(() => Promise.resolve());
      await expect(routeProfileToWorkspace("p1", close)).resolves.toBe(false);
      expect(mockRoutedProfiles).toEqual([]);
      expect(close).not.toHaveBeenCalled();
    });

    it("opens in the workspace window, and the Welcome window closes", async () => {
      mockWorkspaceWindow.label = "main";
      const close = vi.fn(() => Promise.resolve());
      await expect(routeProfileToWorkspace("p1", close)).resolves.toBe(true);
      expect(mockRoutedProfiles).toEqual(["p1"]);
      expect(close).toHaveBeenCalledTimes(1);
    });

    it("keeps the connection list in the one window of the browser mock", () => {
      useConnectionsStore.setState({ byId: { c1: conn }, order: ["c1"], activeId: "c1" });
      expect(showListInWelcomeWindow()).toBe(false);
      expect(mockOpenedWindows).toHaveLength(0);
    });
  });
});
