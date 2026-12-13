import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, renderHook } from "@testing-library/react";
import { Gauge } from "lucide-react";
import { createElement, type ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useOpenProfile } from "@/features/connections/openProfile";
import { useGuardedDisconnect } from "@/features/connections/useConnections";
import {
  applyToEditor,
  editorTabIds,
  getEditorState,
  seedEditor,
} from "@/features/editor/editorStates";
import { FILE_AUTOSAVE_DELAY_MS, resetFileAutoSaveForTests } from "@/features/editor/fileAutoSave";
import { installQueryTabLifecycle } from "@/features/editor/lifecycle";
import { LARGE_FILE_BYTES } from "@/features/editor/largeFile";
import { newRun, resultId } from "@/features/editor/runModel";
import {
  activeEditorKey,
  closeSplit,
  hasSplitDraft,
  isSplitOpen,
  openSplit,
  setFocusedPane,
  splitKey,
  useSplitStore,
} from "@/features/editor/split";
import { actions } from "@/features/palette/actions";
import { usePaletteStore } from "@/features/palette/store";
import { installResultsLifecycle, pinResult, setResultStaging } from "@/features/results/store";
import { connectWorkspace, switchDatabase } from "@/features/sidebar/switchDatabase";
import { insertRow } from "@/features/staging/model";
import { registerToolTab } from "@/features/tabs/toolTabs";
import { resetWindowLabelForTests } from "@/features/tabs/windowHandoff";
import { showWorkspace } from "@/features/tabs/workspaces";
import { migrateConnection } from "@/hooks/useConnectionEvents";
import * as unsavedGuard from "@/hooks/useUnsavedGuard";
import { ipc } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { mockSessionOwner } from "@/lib/ipc/mock/windows";
import { installActiveSync } from "./activeSync";
import * as closedWindows from "./closedWindowSessions";
import { claimWindowRecovery, writeWindowRecovery } from "./closedWindowSessions";
import { useConnectionsStore } from "./connections";
import { loadPrefs, PREFS_KEY, resetPrefsForTests, setPref } from "./prefs";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "./queryTabs";
import { resultData } from "./resultData";
import {
  parseSession,
  SESSION_KEY,
  SESSION_VERSION,
  type Session,
  type SessionWorkspace,
} from "./session";
import {
  currentSession,
  flushSession,
  installSessionPersistence,
  rememberedWorkspace,
  resetSessionForTests,
  SESSION_CLOSE_TIMEOUT_MS,
  SESSION_SAVE_DEBOUNCE_MS,
  setRemembered,
  snapshotWorkspaceForClose,
} from "./sessionPersist";
import {
  adoptSession,
  installSessionOwnership,
  openHandoff,
  pendingStartupRestore,
  prepareWorkspaceTabs,
  reopenLastClosedWorkspace,
  resetSessionRestoreForTests,
  restoreAtStartup,
  restoreWorkspaceTabs,
  waitForProfileConnection,
} from "./sessionRestore";
import { newFilterRow, useTableTabsStore } from "./tableTabs";
import { useTabsStore, type Tab } from "./tabs";
import { useUiStore } from "./ui";
import { linkOpening, useWindowShape } from "./windowShape";

const users = { schema: "public", name: "users" };

function resetStores() {
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    queryCounter: 0,
    closeRequest: null,
    history: [],
    historyIndex: -1,
    splits: {},
  });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useQueryTabsStore.setState({ slices: {} });
  useSplitStore.setState({ open: {}, focused: {}, drafts: {} });
  useTableTabsStore.setState({ slices: {} });
  usePaletteStore.setState({ connecting: [] });
  useUiStore.setState({ view: "launcher" });
}

/** Startup's open-profile flow, minus React Query: connect and register in the background. */
function openProfile(profileId: string): void {
  if (!usePaletteStore.getState().beginConnect(profileId)) return;
  ipc.connections
    .connect(profileId)
    .then((info) => useConnectionsStore.getState().add(info, { activate: false }))
    .catch(() => undefined)
    .finally(() => usePaletteStore.getState().endConnect(profileId));
}

async function connect(profileId: string): Promise<string> {
  const info = await ipc.connections.connect(profileId);
  useConnectionsStore.getState().add(info);
  return info.connectionId;
}

const workspace = (over: Partial<SessionWorkspace> = {}): SessionWorkspace => ({
  profileId: "p-local-pg",
  open: true,
  database: null,
  schema: null,
  tabs: [],
  activeTab: null,
  ...over,
});

const ofConnection = (connectionId: string) =>
  useTabsStore.getState().tabs.filter((t) => t.connectionId === connectionId);

let uninstallSync: () => void;

beforeEach(() => {
  resetStores();
  resetPrefsForTests();
  resetMockSettings();
  resetSessionForTests();
  resetSessionRestoreForTests();
  uninstallSync = installActiveSync();
});

afterEach(() => {
  uninstallSync();
  resetSessionForTests();
  resetSessionRestoreForTests();
  vi.restoreAllMocks();
});

const flush = () => new Promise((r) => setTimeout(r, 0));

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("prepareWorkspaceTabs", () => {
  it("checks tables and clean files before installing their editor and grid state", async () => {
    const c = await connect("p-local-pg");
    const filePath = "/q/prepared.sql";
    const sql = "select * from users;";
    const missing = {
      kind: "query",
      title: "Missing",
      sql: null,
      filePath: "/q/missing.sql",
      cursor: 9,
    } as const;
    await ipc.files.writeText(filePath, sql);
    const row = newFilterRow("id", "eq", "5");
    const editorIds = editorTabIds();
    const originalTabs = useTabsStore.getState();
    const originalQueries = useQueryTabsStore.getState();
    const originalTableState = useTableTabsStore.getState();

    const prepared = await prepareWorkspaceTabs(
      new QueryClient(),
      c,
      workspace({
        activeTab: 1,
        tabs: [
          { kind: "table", table: users, view: "table", title: "Users", filters: [row] },
          { kind: "query", title: "Prepared", sql: null, filePath, cursor: 7 },
          missing,
        ],
      }),
      { tables: true },
    );
    expect(prepared.result).toEqual({
      restored: 2,
      skipped: [],
      unreadableFiles: { activeTab: null, tabs: [missing] },
    });
    expect(useTabsStore.getState()).toBe(originalTabs);
    expect(useQueryTabsStore.getState()).toBe(originalQueries);
    expect(useTableTabsStore.getState()).toBe(originalTableState);
    expect(editorTabIds()).toEqual(editorIds);

    expect(prepared.activate()).toEqual(prepared.result);
    const [table, file] = ofConnection(c) as [Tab, Tab];
    expect(useTabsStore.getState().activeId).toBe(file.id);
    expect(getQueryTab(file.id).filePath).toBe(filePath);
    expect(file.kind === "query" && file.dirty).toBeFalsy();
    expect(getEditorState(file.id)?.doc.toString()).toBe(sql);
    expect(getEditorState(file.id)?.selection.main.head).toBe(7);
    expect(useTableTabsStore.getState().slices[table.id]?.filters).toEqual([row]);

    applyToEditor(file.id, () => ({ changes: { from: sql.length, insert: "\nselect 2;" } }));
    expect(prepared.activate()).toEqual(prepared.result);
    expect(ofConnection(c).map((t) => t.id)).toEqual([table.id, file.id]);
    expect(getEditorState(file.id)?.doc.toString()).toBe(`${sql}\nselect 2;`);
  });

  it("drops a preparation when its connection no longer points to the same database", async () => {
    const c = await connect("p-local-pg");
    const editorIds = editorTabIds();
    const prepared = await prepareWorkspaceTabs(
      new QueryClient(),
      c,
      workspace({
        tabs: [{ kind: "query", title: "Draft", sql: "select 42;", filePath: null, cursor: 0 }],
      }),
      { tables: true },
    );
    expect(prepared.result.restored).toBe(1);
    const connections = useConnectionsStore.getState();
    connections.setInfo({ ...connections.byId[c]!.info, currentDatabase: "analytics" });

    expect(prepared.activate()).toEqual({ restored: 0, skipped: [], interrupted: true });
    expect(ofConnection(c)).toEqual([]);
    expect(editorTabIds()).toEqual(editorIds);
  });
});

describe("restoreWorkspaceTabs", () => {
  it("remembers the active split SQL tab when its file finishes opening in the background", async () => {
    const other = await connect("p-shop-mysql");
    const otherTab = useTabsStore.getState().newQuery(other);
    const connection = await connect("p-local-pg");
    const path = "/q/background-split.sql";
    const fileSql = "select 42;";
    const splitSql = "select 99;";
    await ipc.files.writeText(path, fileSql);
    const read = ipc.sqlFiles.readHead;
    const resume = deferred<void>();
    const reading = deferred<void>();
    vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      reading.resolve();
      await resume.promise;
      return read(...args);
    });

    const restoring = restoreWorkspaceTabs(
      new QueryClient(),
      connection,
      workspace({
        activeTab: 1,
        tabs: [
          { kind: "query", title: "First query", sql: "select 1;", filePath: null, cursor: 0 },
          {
            kind: "query",
            title: "background-split.sql",
            sql: null,
            filePath: path,
            cursor: 5,
            split: { sql: splitSql, cursor: 8, focused: true },
          },
        ],
      }),
      { tables: true },
    );
    await reading.promise;
    showWorkspace(other);
    resume.resolve();
    await expect(restoring).resolves.toEqual({ restored: 2, skipped: [] });
    expect(useTabsStore.getState().activeId).toBe(otherTab);

    const [, file] = ofConnection(connection);
    expect(file).toBeDefined();
    showWorkspace(connection);
    expect(useTabsStore.getState().activeId).toBe(file!.id);
    expect(getQueryTab(file!.id).filePath).toBe(path);
    expect(getEditorState(file!.id)?.doc.toString()).toBe(fileSql);
    expect(activeEditorKey(file!.id)).toBe(splitKey(file!.id));
    expect(getEditorState(splitKey(file!.id))?.doc.toString()).toBe(splitSql);
  });

  it("reopens tables that still exist, query text, caret, files and the active tab", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    await ipc.files.writeText("/q/report.sql", "select * from posts;");
    const missing = {
      kind: "query",
      title: "gone.sql",
      sql: null,
      filePath: "/q/gone.sql",
      cursor: 6,
    } as const;
    const result = await restoreWorkspaceTabs(
      qc,
      c,
      workspace({
        activeTab: 2,
        tabs: [
          { kind: "table", table: users, view: "structure", title: "People" },
          {
            kind: "table",
            table: { schema: "public", name: "ghost" },
            view: "table",
            title: "ghost",
          },
          {
            kind: "query",
            title: "Query 7",
            sql: "select 1;\nselect 2;",
            filePath: null,
            cursor: 12,
          },
          { kind: "query", title: "report.sql", sql: null, filePath: "/q/report.sql", cursor: 3 },
          missing,
        ],
      }),
      { tables: true },
    );
    expect(result).toEqual({
      restored: 3,
      skipped: ["public.ghost"],
      unreadableFiles: { activeTab: null, tabs: [missing] },
    });
    const tabs = ofConnection(c);
    expect(tabs.map((t) => [t.kind, t.title])).toEqual([
      ["structure", "People"],
      ["query", "Query 7"],
      ["query", "report.sql"],
    ]);
    const [, untitled, file] = tabs as [Tab, Tab, Tab];
    expect(useTabsStore.getState().activeId).toBe(untitled.id);
    // Untitled text is unsaved work; a file reloads clean from disk.
    expect(untitled).toMatchObject({ dirty: true });
    expect(file.kind === "query" && file.dirty).toBeFalsy();
    const state = getEditorState(untitled.id)!;
    expect(state.doc.toString()).toBe("select 1;\nselect 2;");
    expect(state.selection.main.head).toBe(12);
    expect(getEditorState(file.id)!.doc.toString()).toBe("select * from posts;");
    expect(getQueryTab(file.id).filePath).toBe("/q/report.sql");
    // New query tabs continue the numbering.
    expect(useTabsStore.getState().newQuery(c)).toBeTruthy();
    expect(useTabsStore.getState().tabs.at(-1)?.title).toBe("Query 8");
  });

  it("reopens table tabs when the table lookup fails and reports them as unchecked", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    vi.spyOn(ipc.schema, "tables").mockRejectedValue(new Error("connection lost"));
    const prepared = await prepareWorkspaceTabs(
      qc,
      c,
      workspace({
        activeTab: 0,
        tabs: [{ kind: "table", table: users, view: "table", title: "users" }],
      }),
      { tables: true },
    );
    expect(prepared.result).toEqual({ restored: 1, skipped: [], unchecked: ["public.users"] });
    expect(ofConnection(c)).toEqual([]);
    expect(prepared.activate()).toEqual(prepared.result);
    expect(ofConnection(c).map((t) => t.title)).toEqual(["users"]);
  });

  it("does not read a big file at start-up: its clean tab is left out, a dirty one keeps its text", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    const read = vi.spyOn(ipc.sqlFiles, "readHead");
    const big = "/Users/me/dumps/big-dump.sql";
    const result = await restoreWorkspaceTabs(
      qc,
      c,
      workspace({
        activeTab: 0,
        tabs: [
          { kind: "query", title: "big-dump.sql", sql: null, filePath: big, cursor: 0 },
          { kind: "query", title: "edited.sql", sql: "select 1;", filePath: big, cursor: 0 },
        ],
      }),
      { tables: true },
    );
    expect(read).not.toHaveBeenCalled();
    expect(result.skipped).toEqual(["big-dump.sql"]);
    const tabs = ofConnection(c);
    expect(tabs.map((t) => t.title)).toEqual(["edited.sql (Recovered)"]);
    expect(getEditorState(tabs[0]!.id)!.doc.toString()).toBe("select 1;");
    expect(getQueryTab(tabs[0]!.id).filePath).toBeNull();
  });

  it("checks how far a small gzip expands before restoring it with no prompt", async () => {
    const c = await connect("p-local-pg");
    const path = "C:\\QA\\sales.sql.gz";
    const sql = "select 'recovered draft';";
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes: 64 * 1024, compressed: true });
    const head = vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValue({
      text: "select 'prefix only';",
      totalBytes: 64 * 1024,
      truncated: true,
      compressed: true,
      encoding: null,
    });
    const read = vi.spyOn(ipc.sqlFiles, "read");
    const result = await restoreWorkspaceTabs(
      new QueryClient(),
      c,
      workspace({
        tabs: [
          { kind: "query", title: "sales.sql.gz", sql: null, filePath: path, cursor: 0 },
          { kind: "query", title: "sales draft.sql", sql, filePath: path, cursor: 0 },
        ],
      }),
      { tables: true },
    );
    expect(head).toHaveBeenCalledExactlyOnceWith(path, 8 * 1024 * 1024);
    expect(read).not.toHaveBeenCalled();
    expect(result).toMatchObject({ restored: 1, skipped: ["sales.sql.gz"] });
    const [tab] = ofConnection(c);
    expect(tab).toMatchObject({ title: "sales draft.sql (Recovered)", dirty: true });
    expect(getQueryTab(tab!.id).filePath).toBeNull();
    expect(getEditorState(tab!.id)?.doc.toString()).toBe(sql);
  });

  it("recovers only the draft when a saved SQL file grows before the session read", async () => {
    const c = await connect("p-local-pg");
    const path = "C:\\QA\\growing.sql";
    const sql = "select 'local draft';";
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes: 32, compressed: false });
    const head = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementation(async (_path, limit) => ({
      text: "select 'new file contents';",
      totalBytes: 50 * 1024 * 1024,
      truncated: limit !== null,
      compressed: false,
      encoding: null,
      revision: limit === null ? "larger-file-revision" : null,
    }));
    const result = await restoreWorkspaceTabs(
      new QueryClient(),
      c,
      workspace({
        tabs: [
          { kind: "query", title: "growing.sql", sql: null, filePath: path, cursor: 0 },
          { kind: "query", title: "Draft", sql, filePath: path, cursor: 0 },
        ],
      }),
      { tables: true },
    );
    expect(result).toMatchObject({ restored: 1, skipped: ["growing.sql"] });
    expect(head).toHaveBeenCalledExactlyOnceWith(path, LARGE_FILE_BYTES);
    const [draft] = ofConnection(c);
    expect(draft).toMatchObject({ title: "Draft (Recovered)", dirty: true });
    expect(getQueryTab(draft!.id).filePath).toBeNull();
    expect(getEditorState(draft!.id)?.doc.toString()).toBe(sql);
  });

  it("brings tabs of one table back separately and keeps the Index view", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    const first = useTabsStore.getState().openTable(c, users);
    const second = useTabsStore.getState().openTable(c, users, "table", { newTab: true });
    const structure = useTabsStore.getState().openTable(c, users, "structure", { newTab: true });
    const index = useTabsStore.getState().openTable(c, users, "structure", { newTab: true });
    useTabsStore.getState().setView(index, "structure", "indexes");
    expect(new Set([first, second, structure, index]).size).toBe(4);
    // Save: the live workspace as it would be written, through JSON like the settings store.
    const saved = parseSession(JSON.parse(JSON.stringify(currentSession())));
    const ws = saved.workspaces[0]!;
    expect(ws.tabs).toEqual([
      { kind: "table", table: users, title: "users", view: "table" },
      { kind: "table", table: users, title: "users", view: "table" },
      { kind: "table", table: users, title: "users", view: "structure" },
      { kind: "table", table: users, title: "users", view: "structure", section: "indexes" },
    ]);
    // Restore into a fresh window: nothing is merged into one tab.
    resetStores();
    const again = await connect("p-local-pg");
    const result = await restoreWorkspaceTabs(qc, again, ws, { tables: true });
    expect(result).toEqual({ restored: 4, skipped: [] });
    const tabs = ofConnection(again);
    expect(tabs.map((t) => [t.kind, t.title])).toEqual([
      ["table", "users"],
      ["table", "users"],
      ["structure", "users"],
      ["structure", "users"],
    ]);
    expect(tabs[2]).not.toHaveProperty("section");
    expect(tabs[3]).toMatchObject({ section: "indexes" });
    expect(useTabsStore.getState().activeId).toBe(tabs[3]!.id);
    expect(new Set(tabs.map((t) => t.id)).size).toBe(4);
  });

  it("restores both workspace panes and their visible tabs after saving a session", async () => {
    const c = await connect("p-local-pg");
    const tabs = useTabsStore.getState();
    const left = tabs.newQuery(c);
    const visibleLeft = tabs.openTable(c, users);
    const visibleRight = tabs.newQuery(c);
    const right = tabs.newQuery(c);
    seedEditor(left, "select 1;");
    seedEditor(visibleRight, "select 2;");
    seedEditor(right, "select 3;");
    tabs.moveToGroup(visibleRight, 1);
    tabs.moveToGroup(right, 1);
    tabs.activate(visibleLeft);
    tabs.activate(visibleRight);

    const saved = parseSession(JSON.parse(JSON.stringify(currentSession()))).workspaces[0]!;
    resetStores();
    const again = await connect("p-local-pg");
    await expect(
      restoreWorkspaceTabs(new QueryClient(), again, saved, { tables: true }),
    ).resolves.toEqual({ restored: 4, skipped: [] });

    const restored = ofConnection(again);
    const id = (title: string) => restored.find((tab) => tab.title === title)!.id;
    expect(useTabsStore.getState().splits[again]).toEqual({
      right: [id("Query 2"), id("Query 3")],
      shown: [id("users"), id("Query 2")],
    });
    expect(useTabsStore.getState().activeId).toBe(id("Query 2"));
    expect(getEditorState(id("Query 2"))?.doc.toString()).toBe("select 2;");
    expect(restored.map((tab) => tab.id)).not.toContain(visibleRight);
  });

  it("keeps the existing tab visible when restoring tabs into an unsplit workspace", async () => {
    const c = await connect("p-local-pg");
    const existing = useTabsStore.getState().newQuery(c);
    await restoreWorkspaceTabs(
      new QueryClient(),
      c,
      workspace({
        activeTab: 1,
        tabs: [
          { kind: "table", table: users, view: "table", title: "users", shown: true },
          { kind: "query", title: "Draft", sql: "select 2;", filePath: null, cursor: 0, group: 1 },
        ],
      }),
      { tables: true },
    );
    expect(ofConnection(c).map((tab) => tab.title)).toEqual(["Query 1", "users", "Draft"]);
    expect(useTabsStore.getState().splits[c]).toBeUndefined();
    expect(useTabsStore.getState().activeId).toBe(existing);
  });

  it("seeds a handed-over table tab's filter bar before the tab mounts", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    const row = { ...newFilterRow("id", "eq", "5"), enabled: true };
    const raw = { ...newFilterRow("__raw_sql__", "eq", "id > 1"), enabled: false };
    const filterDraft = { rows: [{ ...row, value: "7" }], conjunction: "and" as const };
    const result = await restoreWorkspaceTabs(
      qc,
      c,
      workspace({
        tabs: [
          {
            kind: "table",
            table: users,
            view: "table",
            title: "users",
            filters: [row, raw],
            filtersVisible: true,
            conjunction: "or",
            filterDraft,
          },
          {
            kind: "table",
            table: { schema: "public", name: "posts" },
            view: "table",
            title: "posts",
          },
        ],
      }),
      { tables: true, autoSave: false },
    );
    expect(result.restored).toBe(2);
    const [usersTab, postsTab] = ofConnection(c) as [Tab, Tab];
    const slice = useTableTabsStore.getState().slices[usersTab.id]!;
    expect(slice.filters).toEqual([row, raw]);
    expect(slice.filters[0]).not.toBe(row);
    expect(slice.filterDraft).toEqual(filterDraft);
    expect(slice.filterDraft).not.toBe(filterDraft);
    expect(slice.filtersVisible).toBe(true);
    expect(slice.conjunction).toBe("or");
    expect(slice.offset).toBe(0);
    // A tab without filters has no state of its own yet.
    expect(useTableTabsStore.getState().slices[postsTab.id]).toBeUndefined();
  });

  it("restores a dirty file tab's edits and keeps it dirty against the file", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    await ipc.files.writeText("/q/a.sql", "select 'disk';");
    const fileRevision = (await ipc.sqlFiles.readHead("/q/a.sql", null)).revision!;
    await restoreWorkspaceTabs(
      qc,
      c,
      workspace({
        tabs: [
          {
            kind: "query",
            title: "a.sql",
            sql: "select 'mine';",
            filePath: "/q/a.sql",
            fileRevision,
            cursor: 0,
          },
        ],
      }),
      { tables: true },
    );
    const [tab] = ofConnection(c);
    expect(tab).toMatchObject({ kind: "query", dirty: true });
    expect(getEditorState(tab!.id)!.doc.toString()).toBe("select 'mine';");
    expect(getQueryTab(tab!.id)).toMatchObject({ filePath: "/q/a.sql", fileRevision });
    const saved = parseSession(JSON.parse(JSON.stringify(currentSession())));
    expect(saved.workspaces[0]?.tabs).toMatchObject([{ fileRevision }]);
  });

  it("keeps the protected source of an edited SQL preview across workspace restore", async () => {
    const c = await connect("p-local-pg");
    const path = "C:\\QA\\dump.sql";
    const draft = {
      kind: "query" as const,
      title: "dump-head.sql",
      sql: "SELECT 'preview draft';",
      filePath: null,
      headOf: path,
      cursor: 0,
    };
    const saved = parseSession({
      version: SESSION_VERSION,
      workspaces: [workspace({ tabs: [draft] })],
    });
    await restoreWorkspaceTabs(new QueryClient(), c, saved.workspaces[0]!, { tables: true });

    const [tab] = ofConnection(c);
    expect(getEditorState(tab!.id)!.doc.toString()).toBe(draft.sql);
    expect(getQueryTab(tab!.id)).toMatchObject({ filePath: null, headOf: path });
    expect(currentSession().workspaces[0]?.tabs).toMatchObject([{ headOf: path }]);
  });

  it.each(["changed", "legacy"] as const)(
    "recovers a dirty file draft without linking it to an unverified %s file",
    async (kind) => {
      const c = await connect("p-local-pg");
      const path = "C:\\QA\\daily.sql";
      const draft = "select 'local draft';";
      const external = "select 'external';";
      await ipc.sqlFiles.write(path, "select 'original';");
      const fileRevision = (await ipc.sqlFiles.readHead(path, null)).revision!;
      await ipc.sqlFiles.write(path, external);
      const ws = workspace({
        tabs: [
          {
            kind: "query",
            title: "daily.sql",
            sql: draft,
            filePath: path,
            ...(kind === "changed" ? { fileRevision } : {}),
            cursor: 2,
          },
        ],
      });

      const moved = await restoreWorkspaceTabs(new QueryClient(), c, ws, {
        tables: true,
        autoSave: false,
      });
      expect(moved).toEqual({ restored: 0, skipped: ["daily.sql"] });

      const restored = await restoreWorkspaceTabs(new QueryClient(), c, ws, { tables: true });
      expect(restored.restored).toBe(1);
      const [tab] = ofConnection(c);
      expect(tab).toMatchObject({ title: "daily.sql (Recovered)", dirty: true });
      expect(getQueryTab(tab!.id).filePath).toBeNull();
      expect(getEditorState(tab!.id)?.doc.toString()).toBe(draft);
      await expect(ipc.sqlFiles.read(path)).resolves.toBe(external);
    },
  );

  it("follows the auto-save setting and can leave table tabs out", async () => {
    setPref("autoSaveQueryTabs", "first");
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    await restoreWorkspaceTabs(
      qc,
      c,
      workspace({
        tabs: [
          { kind: "table", table: users, view: "table", title: "users" },
          { kind: "query", title: "Query 1", sql: "one", filePath: null, cursor: 0 },
          { kind: "query", title: "Query 2", sql: "two", filePath: null, cursor: 0 },
        ],
      }),
      { tables: false },
    );
    expect(ofConnection(c).map((t) => t.title)).toEqual(["Query 1"]);
  });
});

describe("waitForProfileConnection", () => {
  it("resolves with the new connection, or null once the connect failed", async () => {
    openProfile("p-local-pg");
    const id = await waitForProfileConnection("p-local-pg");
    expect(id && useConnectionsStore.getState().byId[id]?.info.profileId).toBe("p-local-pg");
    usePaletteStore.getState().beginConnect("p-missing");
    const pending = waitForProfileConnection("p-missing");
    usePaletteStore.getState().endConnect("p-missing");
    await expect(pending).resolves.toBeNull();
  });
});

describe("restoreAtStartup", () => {
  const stored = (session: Omit<Session, "version">) =>
    ipc.settings.set(SESSION_KEY, { version: SESSION_VERSION, ...session });

  it.each([
    [
      "a manual connection",
      () => {
        const profileId = "p-shop-mysql";
        usePaletteStore.getState().beginConnect(profileId);
        return () => usePaletteStore.getState().endConnect(profileId);
      },
    ],
    ["a file or link", linkOpening],
  ])("defers remembered workspace launches when %s is already opening", async (_, begin) => {
    setPref("startupAction", "workspaces");
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [workspace()],
    });
    const readProfiles = ipc.profiles.list;
    const resume = deferred<void>();
    const reading = deferred<void>();
    vi.spyOn(ipc.profiles, "list").mockImplementationOnce(async () => {
      reading.resolve();
      await resume.promise;
      return readProfiles();
    });
    const openAtLaunch = vi.fn(openProfile);
    const restoring = restoreAtStartup({
      qc: new QueryClient(),
      openProfile: openAtLaunch,
      prefsLoaded: async () => {},
    });
    await reading.promise;
    const end = begin();
    try {
      resume.resolve();
      await restoring;
      expect(openAtLaunch).not.toHaveBeenCalled();
      expect(useConnectionsStore.getState().order).toEqual([]);
      expect(currentSession().workspaces).toMatchObject([{ profileId: "p-local-pg", open: false }]);
    } finally {
      end();
    }
  });

  it("restores the saved workspace in the background when a file or link starts opening", async () => {
    setPref("startupAction", "workspaces");
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [
        workspace({
          activeTab: 0,
          tabs: [
            { kind: "query", title: "Saved draft", sql: "select 42;", filePath: null, cursor: 0 },
          ],
        }),
      ],
    });
    const release = deferred<void>();
    const connect = ipc.connections.connect;
    const held = vi.spyOn(ipc.connections, "connect").mockImplementationOnce(async (...args) => {
      await release.promise;
      return connect(...args);
    });
    const restoring = restoreAtStartup({
      qc: new QueryClient(),
      openProfile,
      prefsLoaded: async () => {},
    });

    let endLink: (() => void) | undefined;
    try {
      await vi.waitFor(() => expect(held).toHaveBeenCalledExactlyOnceWith("p-local-pg"));
      expect(useUiStore.getState().view).toBe("launcher");
      expect(useConnectionsStore.getState().activeId).toBeNull();
      endLink = linkOpening();
      release.resolve();
      await restoring;

      const { activeId, order, byId } = useConnectionsStore.getState();
      const [restored] = order;
      expect(restored && byId[restored]?.info.profileId).toBe("p-local-pg");
      const [draft] = ofConnection(restored!);
      expect(draft?.title).toBe("Saved draft");
      expect(getEditorState(draft!.id)?.doc.toString()).toBe("select 42;");
      expect(activeId).toBeNull();
      expect(useTabsStore.getState().activeId).toBeNull();
      expect(useUiStore.getState().view).toBe("launcher");
    } finally {
      endLink?.();
      release.resolve();
      await restoring;
    }
  });

  it("keeps the profile's startup restore pending until its database and linked query settle", async () => {
    setPref("startupAction", "workspaces");
    const profileId = "p-local-pg";
    const database = "analytics";
    const path = "/q/startup-restore-pending.sql";
    const sql = "select 87;";
    await ipc.files.writeText(path, sql);
    const fileRevision = (await ipc.sqlFiles.readHead(path, null)).revision!;
    await stored({
      activeProfileId: profileId,
      activeDatabase: database,
      workspaces: [
        workspace({
          database,
          activeTab: 0,
          tabs: [
            {
              kind: "query",
              title: "startup-restore-pending.sql",
              sql: null,
              filePath: path,
              fileRevision,
              cursor: 0,
            },
          ],
        }),
      ],
    });

    const releaseConnect = deferred<void>();
    const connect = ipc.connections.connect;
    const connecting = vi
      .spyOn(ipc.connections, "connect")
      .mockImplementationOnce(async (...args) => {
        await releaseConnect.promise;
        return connect(...args);
      });
    const releaseSwitch = deferred<void>();
    const switchDatabase = ipc.connections.switchDatabase;
    const switching = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockImplementationOnce(async (...args) => {
        await releaseSwitch.promise;
        return switchDatabase(...args);
      });
    const releaseFile = deferred<void>();
    const read = ipc.sqlFiles.readHead;
    const reading = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await releaseFile.promise;
      return read(...args);
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, unmount } = renderHook(() => useOpenProfile(false, { foreground: false }), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: qc }, children),
    });
    let restoring!: Promise<void>;
    act(() => {
      restoring = restoreAtStartup({
        qc,
        openProfile: result.current,
        prefsLoaded: async () => {},
      });
    });

    try {
      await act(async () => {
        await vi.waitFor(() => expect(connecting).toHaveBeenCalledExactlyOnceWith(profileId));
      });
      const pending = pendingStartupRestore(profileId);
      expect(pending).toBeDefined();
      expect(pendingStartupRestore("p-shop-mysql")).toBeUndefined();
      const settled = vi.fn(() => {
        const { order, byId } = useConnectionsStore.getState();
        const [connection] = order;
        const [tab] = ofConnection(connection!);
        return {
          database: byId[connection!]?.info.currentDatabase,
          sql: tab && getEditorState(tab.id)?.doc.toString(),
        };
      });
      const done = pending!.then(settled);

      await act(async () => {
        releaseConnect.resolve();
        await vi.waitFor(() => expect(switching).toHaveBeenCalledOnce());
      });
      const [connection] = useConnectionsStore.getState().order;
      expect(switching).toHaveBeenCalledWith(connection, database);
      expect(useConnectionsStore.getState().byId[connection!]?.info.currentDatabase).toBe(
        "tabler_dev",
      );
      expect(pendingStartupRestore(profileId)).toBe(pending);
      expect(settled).not.toHaveBeenCalled();

      await act(async () => {
        releaseSwitch.resolve();
        await vi.waitFor(() => expect(reading).toHaveBeenCalledOnce());
      });
      expect(useConnectionsStore.getState().byId[connection!]?.info.currentDatabase).toBe(database);
      expect(ofConnection(connection!)).toEqual([]);
      expect(pendingStartupRestore(profileId)).toBe(pending);
      expect(settled).not.toHaveBeenCalled();

      await act(async () => {
        releaseFile.resolve();
        await restoring;
      });
      await expect(done).resolves.toEqual({ database, sql });
      expect(pendingStartupRestore(profileId)).toBeUndefined();
      expect(getQueryTab(ofConnection(connection!)[0]!.id).filePath).toBe(path);
    } finally {
      await act(async () => {
        releaseConnect.resolve();
        releaseSwitch.resolve();
        releaseFile.resolve();
        await restoring;
      });
      unmount();
    }
  });

  it("reconnects the open workspaces in order and shows the one that was active", async () => {
    setPref("startupAction", "workspaces");
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [
        workspace({
          schema: "inventory",
          activeTab: 1,
          tabs: [
            { kind: "table", table: users, view: "table", title: "users" },
            { kind: "query", title: "Query 1", sql: "select now();", filePath: null, cursor: 4 },
          ],
        }),
        workspace({
          profileId: "p-shop-mysql",
          tabs: [
            { kind: "query", title: "Query 2", sql: "show tables;", filePath: null, cursor: 0 },
          ],
        }),
        workspace({ profileId: "p-sample-sqlite", open: false }),
      ],
    });
    await restoreAtStartup({
      qc: new QueryClient(),
      openProfile,
      prefsLoaded: async () => {},
    });
    const { order, byId, activeId } = useConnectionsStore.getState();
    expect(order.map((id) => byId[id]?.info.profileId)).toEqual(["p-local-pg", "p-shop-mysql"]);
    const pg = order[0]!;
    expect(activeId).toBe(pg);
    expect(byId[pg]?.currentSchema).toBe("inventory");
    expect(useUiStore.getState().view).toBe("workspace");
    const active = useTabsStore
      .getState()
      .tabs.find((t) => t.id === useTabsStore.getState().activeId);
    expect(active).toMatchObject({ connectionId: pg, title: "Query 1" });
    expect(ofConnection(order[1]!).map((t) => t.title)).toEqual(["Query 2"]);
  });

  it("keeps the user's workspace and query selected while later startup connections restore", async () => {
    setPref("startupAction", "workspaces");
    await stored({
      activeProfileId: "p-shop-mysql",
      workspaces: [
        workspace({
          activeTab: 0,
          tabs: [
            { kind: "query", title: "First draft", sql: "select 1;", filePath: null, cursor: 0 },
            { kind: "query", title: "Chosen draft", sql: "select 2;", filePath: null, cursor: 0 },
          ],
        }),
        workspace({
          profileId: "p-shop-mysql",
          activeTab: 0,
          tabs: [
            { kind: "query", title: "Saved active", sql: "select 3;", filePath: null, cursor: 0 },
          ],
        }),
        workspace({
          profileId: "p-sample-sqlite",
          activeTab: 0,
          tabs: [
            { kind: "query", title: "Late draft", sql: "select 4;", filePath: null, cursor: 0 },
          ],
        }),
      ],
    });

    const release = deferred<void>();
    const connect = ipc.connections.connect;
    const native = vi.spyOn(ipc.connections, "connect").mockImplementation(async (...args) => {
      if (args[0] === "p-sample-sqlite") await release.promise;
      return connect(...args);
    });
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, unmount } = renderHook(() => useOpenProfile(false, { foreground: false }), {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: qc }, children),
    });
    let restoring!: Promise<void>;
    act(() => {
      restoring = restoreAtStartup({
        qc,
        openProfile: result.current,
        prefsLoaded: async () => {},
      });
    });

    const changes: Array<string | null> = [];
    let unsubscribe: (() => void) | undefined;
    try {
      await act(async () => {
        await vi.waitFor(() =>
          expect(native.mock.calls.map(([profileId]) => profileId)).toContain("p-sample-sqlite"),
        );
      });
      const [first, savedActive] = useConnectionsStore.getState().order;
      expect(first).toBeDefined();
      expect(savedActive).toBeDefined();
      expect(ofConnection(first!).map((tab) => tab.title)).toEqual(["First draft", "Chosen draft"]);
      expect(ofConnection(savedActive!).map((tab) => tab.title)).toEqual(["Saved active"]);
      expect(useConnectionsStore.getState().activeId).toBe(savedActive);
      const chosen = ofConnection(first!)[1]!.id;
      act(() => {
        showWorkspace(first!);
        expect(useTabsStore.getState().navigate(chosen)).toBe(true);
      });
      unsubscribe = useConnectionsStore.subscribe((next, previous) => {
        if (next.activeId !== previous.activeId) {
          const active = next.activeId ? next.byId[next.activeId] : null;
          changes.push(active?.info.profileId ?? null);
        }
      });

      await act(async () => {
        release.resolve();
        await restoring;
      });

      const { order, byId, activeId } = useConnectionsStore.getState();
      expect(order.map((id) => byId[id]?.info.profileId)).toEqual([
        "p-local-pg",
        "p-shop-mysql",
        "p-sample-sqlite",
      ]);
      const [late] = ofConnection(order[2]!);
      expect(late?.title).toBe("Late draft");
      expect(getEditorState(late!.id)?.doc.toString()).toBe("select 4;");
      expect(changes).toEqual([]);
      expect(activeId).toBe(first);
      expect(useTabsStore.getState().activeId).toBe(chosen);
    } finally {
      unsubscribe?.();
      await act(async () => {
        release.resolve();
        await restoring;
      });
      unmount();
    }
  });

  it("does not retarget a manual connection opened before its saved database restores", async () => {
    setPref("startupAction", "workspaces");
    const startupProfile = "p-shop-mysql";
    const manualProfile = "p-local-pg";
    const manualDatabase = "tabler_dev";
    const savedDatabase = "analytics";
    const savedDraft = {
      kind: "query",
      title: "Analytics draft",
      sql: "select 42;",
      filePath: null,
      cursor: 0,
    } as const;
    await stored({
      activeProfileId: manualProfile,
      activeDatabase: savedDatabase,
      workspaces: [
        workspace({
          profileId: startupProfile,
          tabs: [
            { kind: "query", title: "Startup draft", sql: "select 1;", filePath: null, cursor: 0 },
          ],
        }),
        workspace({
          profileId: manualProfile,
          database: savedDatabase,
          tabs: [savedDraft],
          activeTab: 0,
        }),
      ],
    });

    const releaseStartup = deferred<void>();
    const releaseManual = deferred<void>();
    const connect = ipc.connections.connect;
    const native = vi.spyOn(ipc.connections, "connect").mockImplementation(async (...args) => {
      if (args[0] === startupProfile) await releaseStartup.promise;
      if (args[0] === manualProfile && !args[2]) await releaseManual.promise;
      return connect(...args);
    });
    const switchDatabase = vi.spyOn(ipc.connections, "switchDatabase");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { result, unmount } = renderHook(
      () => ({ startup: useOpenProfile(false, { foreground: false }), manual: useOpenProfile() }),
      {
        wrapper: ({ children }: { children: ReactNode }) =>
          createElement(QueryClientProvider, { client: qc }, children),
      },
    );
    let restoring!: Promise<void>;
    act(() => {
      restoring = restoreAtStartup({
        qc,
        openProfile: result.current.startup,
        prefsLoaded: async () => {},
      });
    });

    try {
      await act(async () => {
        await vi.waitFor(() => expect(native).toHaveBeenCalledExactlyOnceWith(startupProfile));
      });
      act(() => void result.current.manual(manualProfile));
      await act(async () => {
        await vi.waitFor(() => expect(native).toHaveBeenCalledWith(manualProfile));
        releaseStartup.resolve();
        await vi.waitFor(() =>
          expect(useTabsStore.getState().tabs.map((tab) => tab.title)).toContain("Startup draft"),
        );
        await flush();
      });

      await act(async () => {
        releaseManual.resolve();
        await restoring;
        await vi.waitFor(() => expect(usePaletteStore.getState().connecting).toEqual([]));
      });

      const { order, byId, activeId } = useConnectionsStore.getState();
      const manual = order.find((id) => byId[id]?.info.profileId === manualProfile);
      expect(manual && byId[manual]?.info.currentDatabase).toBe(manualDatabase);
      expect(manual).toBe(activeId);
      expect(switchDatabase).not.toHaveBeenCalled();
      expect(ofConnection(manual!)).toEqual([]);
      expect(rememberedWorkspace(manualProfile, savedDatabase, { exact: true })?.tabs).toEqual([
        savedDraft,
      ]);

      let analytic: string | null = null;
      await act(async () => {
        analytic = await connectWorkspace(qc, manualProfile, savedDatabase);
        expect(analytic).not.toBeNull();
        await vi.waitFor(() =>
          expect(ofConnection(analytic!).map((tab) => tab.title)).toEqual([savedDraft.title]),
        );
      });
      expect(getEditorState(ofConnection(analytic!)[0]!.id)?.doc.toString()).toBe(savedDraft.sql);
      expect(useConnectionsStore.getState().byId[manual!]?.info.currentDatabase).toBe(
        manualDatabase,
      );
      expect(switchDatabase).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        releaseStartup.resolve();
        releaseManual.resolve();
        await restoring;
      });
      unmount();
    }
  });

  it("keeps the connection picker open with legacy preferences and restores tabs on selection", async () => {
    await ipc.settings.set(PREFS_KEY, { startupAction: "welcome", reopenWorkspaces: true });
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [
        workspace({
          tabs: [
            { kind: "table", table: users, view: "table", title: "users" },
            { kind: "query", title: "Query 3", sql: "select 3;", filePath: null, cursor: 0 },
          ],
        }),
        workspace({ profileId: "p-shop-mysql" }),
      ],
    });
    const openAtLaunch = vi.fn(openProfile);
    await restoreAtStartup({
      qc: new QueryClient(),
      openProfile: openAtLaunch,
      prefsLoaded: loadPrefs,
    });
    expect(openAtLaunch).not.toHaveBeenCalled();
    expect(useConnectionsStore.getState().order).toEqual([]);
    expect(useUiStore.getState().view).toBe("launcher");

    const connection = await connect("p-local-pg");
    await vi.waitFor(() =>
      expect(ofConnection(connection).map((tab) => tab.title)).toEqual(["users", "Query 3"]),
    );
    expect(useConnectionsStore.getState().order).toEqual([connection]);
  });

  it("restores only query tabs on a later connect when table tab restoration is off", async () => {
    setPref("startupAction", "welcome");
    setPref("reopenWorkspaces", false);
    await stored({
      activeProfileId: null,
      workspaces: [
        workspace({
          tabs: [
            { kind: "table", table: users, view: "table", title: "users" },
            { kind: "query", title: "Query 3", sql: "select 3;", filePath: null, cursor: 0 },
          ],
        }),
      ],
    });
    await restoreAtStartup({ qc: new QueryClient(), openProfile, prefsLoaded: async () => {} });
    expect(useConnectionsStore.getState().order).toEqual([]);
    const c = await connect("p-local-pg");
    await vi.waitFor(() => expect(ofConnection(c).map((t) => t.title)).toEqual(["Query 3"]));
  });

  it("leaves a workspace whose connect fails closed and remembered", async () => {
    setPref("startupAction", "workspaces");
    await stored({
      activeProfileId: null,
      workspaces: [workspace({ profileId: "p-deleted" }), workspace({ profileId: "p-prod-pg" })],
    });
    const failing = vi.fn((profileId: string) => {
      usePaletteStore.getState().beginConnect(profileId);
      queueMicrotask(() => usePaletteStore.getState().endConnect(profileId));
    });
    await restoreAtStartup({
      qc: new QueryClient(),
      openProfile: failing,
      prefsLoaded: async () => {},
    });
    // The deleted profile is dropped up front; the other one was tried and stays closed.
    expect(failing.mock.calls.map(([id]) => id)).toEqual(["p-prod-pg"]);
    expect(useConnectionsStore.getState().order).toEqual([]);
    expect(currentSession().workspaces).toMatchObject([{ profileId: "p-prod-pg", open: false }]);
  });
});

describe("reopening a closed window's recovery", () => {
  const owner = "open-primary";
  const other = "still-open";
  const closed = "closed-secondary";
  const snapshot = (database: string, title: string, sql: string): Session => ({
    version: SESSION_VERSION,
    activeProfileId: "p-local-pg",
    workspaces: [
      workspace({
        database,
        tabs: [{ kind: "query", title, sql, filePath: null, cursor: sql.length }],
        activeTab: 0,
      }),
    ],
  });

  it.each(["primary session", "secondary recovery"] as const)(
    "keeps an unreadable linked query in the %s for an explicit reopen retry",
    async (source) => {
      const qc = new QueryClient();
      const filePath = "/q/reopen after sync Ω.sql";
      const sql = "select 'reopen without losing the caret';";
      await ipc.sqlFiles.write(filePath, sql);
      const { revision } = await ipc.sqlFiles.readHead(filePath, null);
      const remembered = workspace({
        open: false,
        database: "tabler_dev",
        activeTab: 0,
        tabs: [{ kind: "query", title: "Linked report", sql: null, filePath, cursor: 11 }],
      });
      if (source === "primary session") setRemembered([remembered]);
      else {
        await writeWindowRecovery(closed, closed, {
          version: SESSION_VERSION,
          activeProfileId: remembered.profileId,
          workspaces: [remembered],
        });
      }
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
      vi.spyOn(ipc.sqlFiles, "info").mockRejectedValueOnce(new Error("File is syncing"));
      installSessionPersistence();

      await reopenLastClosedWorkspace(qc);
      const connectionId = useConnectionsStore.getState().activeId!;
      expect(connectionId).toBeTruthy();
      expect(ofConnection(connectionId)).toEqual([]);
      await flushSession();
      const afterFailure = await ipc.settings.get();
      if (source === "primary session") {
        expect(parseSession(afterFailure[SESSION_KEY]).workspaces[0]?.tabs).toEqual(
          remembered.tabs,
        );
      } else {
        expect(afterFailure.closedWindowSessions).toEqual(expect.any(Array));
      }

      await reopenLastClosedWorkspace(qc);
      const [tab] = ofConnection(connectionId);
      expect(tab).toMatchObject({ kind: "query", title: "Linked report" });
      expect(getQueryTab(tab!.id)).toMatchObject({ filePath, fileRevision: revision });
      expect(getEditorState(tab!.id)?.doc.toString()).toBe(sql);
      expect(getEditorState(tab!.id)?.selection.main.head).toBe(11);
      expect(await ipc.sqlFiles.read(filePath)).toBe(sql);
      await flushSession();
      expect((await ipc.settings.get()).closedWindowSessions).toBeUndefined();
    },
  );

  it.each([
    { source: "primary session", restart: false, label: "from the primary session" },
    { source: "primary session", restart: true, label: "across a primary session restart" },
    { source: "secondary recovery", restart: false, label: "from secondary recovery" },
  ] as const)(
    "keeps only the unreadable file pending after a partial reopen $label",
    async ({ source, restart, label }) => {
      const qc = new QueryClient();
      const linked = {
        kind: "query",
        title: "Available report",
        filePath: "/q/partial reopen available Ω.sql",
        sql: null,
        cursor: 4,
      } as const;
      const missing = {
        kind: "query",
        title: "Missing report",
        filePath: `/q/partial reopen missing ${label} Ω.sql`,
        sql: null,
        cursor: 13,
      } as const;
      const availableSql = "select 'available before reopen';";
      const missingSql = "select 'arrived after reopen';";
      await ipc.sqlFiles.write(linked.filePath, availableSql);
      const availableRevision = (await ipc.sqlFiles.readHead(linked.filePath, null)).revision;
      const remembered = workspace({
        open: false,
        database: "tabler_dev",
        activeTab: 1,
        tabs: [linked, missing],
      });
      if (source === "primary session") setRemembered([remembered]);
      else {
        await writeWindowRecovery(closed, closed, {
          version: SESSION_VERSION,
          activeProfileId: remembered.profileId,
          workspaces: [remembered],
        });
      }
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
      installSessionPersistence();

      await reopenLastClosedWorkspace(qc);
      let connectionId = useConnectionsStore.getState().activeId!;
      const [first] = ofConnection(connectionId);
      expect(ofConnection(connectionId).map(({ title }) => title)).toEqual([linked.title]);
      expect(getQueryTab(first!.id)).toMatchObject({
        filePath: linked.filePath,
        fileRevision: availableRevision,
      });
      expect(getEditorState(first!.id)?.doc.toString()).toBe(availableSql);
      expect(getEditorState(first!.id)?.selection.main.head).toBe(linked.cursor);
      await flushSession();

      const checkpoint = await ipc.settings.get();
      const saved = parseSession(checkpoint[SESSION_KEY]);
      expect(saved.workspaces[0]?.tabs).toContainEqual(expect.objectContaining(linked));
      if (source === "primary session") {
        // Both identities survive a serialization round trip, with a single durable copy each.
        const serialized = JSON.stringify(checkpoint);
        expect.soft(serialized.split(JSON.stringify(linked.filePath))).toHaveLength(2);
        expect.soft(serialized.split(JSON.stringify(missing.filePath))).toHaveLength(2);
      } else {
        expect.soft(checkpoint.closedWindowSessions).toEqual([
          expect.objectContaining({
            id: closed,
            workspaces: [
              {
                index: 0,
                workspace: expect.objectContaining({ activeTab: 0, tabs: [missing] }),
              },
            ],
          }),
        ]);
      }

      let availableTabId = first!.id;
      if (restart) {
        resetSessionForTests();
        resetSessionRestoreForTests();
        resetStores();
        setPref("startupAction", "workspaces");
        await restoreAtStartup({ qc, openProfile, prefsLoaded: async () => {} });
        connectionId = useConnectionsStore.getState().activeId!;
        const tabsAfterRestart = ofConnection(connectionId);
        expect(tabsAfterRestart.map(({ title }) => title)).toEqual([linked.title]);
        availableTabId = tabsAfterRestart[0]!.id;
        expect(getEditorState(availableTabId)?.doc.toString()).toBe(availableSql);
        expect(getEditorState(availableTabId)?.selection.main.head).toBe(linked.cursor);
        await flushSession();
      }

      await ipc.sqlFiles.write(missing.filePath, missingSql);
      const missingRevision = (await ipc.sqlFiles.readHead(missing.filePath, null)).revision;
      await reopenLastClosedWorkspace(qc);
      const restored = ofConnection(connectionId);
      expect(restored.map(({ title }) => title)).toEqual([linked.title, missing.title]);
      expect(restored[0]?.id).toBe(availableTabId);
      const recovered = restored[1]!;
      expect(getQueryTab(recovered.id)).toMatchObject({
        filePath: missing.filePath,
        fileRevision: missingRevision,
      });
      expect(getEditorState(recovered.id)?.doc.toString()).toBe(missingSql);
      expect(getEditorState(recovered.id)?.selection.main.head).toBe(missing.cursor);
      await flushSession();
      const completed = await ipc.settings.get();
      expect(completed.closedWindowSessions).toBeUndefined();
      expect(parseSession(completed[SESSION_KEY]).workspaces[0]?.tabs).toEqual([
        expect.objectContaining(linked),
        expect.objectContaining(missing),
      ]);
      expect(JSON.stringify(completed).split(JSON.stringify(missing.filePath))).toHaveLength(2);

      await reopenLastClosedWorkspace(qc);
      expect(ofConnection(connectionId).map(({ id }) => id)).toEqual([
        availableTabId,
        recovered.id,
      ]);
    },
  );

  it("retries a failed partial checkpoint before reclaiming the unreadable SQL file", async () => {
    const qc = new QueryClient();
    const available = {
      kind: "query",
      title: "Available checkpoint report",
      filePath: "/q/partial checkpoint available.sql",
      sql: null,
      cursor: 5,
    } as const;
    const missing = {
      kind: "query",
      title: "Recovered checkpoint report",
      filePath: "/q/partial checkpoint missing.sql",
      sql: null,
      cursor: 12,
    } as const;
    const availableSql = "select 'restored before checkpoint';";
    const missingSql = "select 'file becomes readable on retry';";
    await ipc.sqlFiles.write(available.filePath, availableSql);
    const availableRevision = (await ipc.sqlFiles.readHead(available.filePath, null)).revision;
    await writeWindowRecovery(closed, closed, {
      version: SESSION_VERSION,
      activeProfileId: "p-local-pg",
      workspaces: [workspace({ database: "tabler_dev", activeTab: 1, tabs: [available, missing] })],
    });
    vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
    const readFileInfo = vi.spyOn(ipc.sqlFiles, "info");
    const storageError = vi.spyOn(toast, "error");
    const noWorkspace = vi.spyOn(toast, "info");
    const realCompare = ipc.settings.compareAndSet;
    const savedDestinations: Session[] = [];
    let blockCheckpoint = true;
    let rejectedCheckpoints = 0;
    let journalOnlyWrites = 0;
    vi.spyOn(ipc.settings, "compareAndSet").mockImplementation(async (expected, values) => {
      const destination = values[SESSION_KEY];
      if (!destination) journalOnlyWrites++;
      if (destination && blockCheckpoint) {
        rejectedCheckpoints++;
        return false;
      }
      const written = await realCompare(expected, values);
      if (written && destination) savedDestinations.push(parseSession(destination));
      return written;
    });
    installSessionPersistence();

    await reopenLastClosedWorkspace(qc);
    expect(rejectedCheckpoints).toBeGreaterThan(0);
    const connectionId = useConnectionsStore.getState().activeId!;
    const [first] = ofConnection(connectionId);
    expect(ofConnection(connectionId).map(({ title }) => title)).toEqual([available.title]);
    expect(getEditorState(first!.id)?.doc.toString()).toBe(availableSql);
    expect(getEditorState(first!.id)?.selection.main.head).toBe(available.cursor);
    const checkpoint = await ipc.settings.get();
    expect(parseSession(checkpoint[SESSION_KEY]).workspaces).toEqual([]);
    expect(checkpoint.closedWindowSessions).toEqual([
      expect.objectContaining({
        id: closed,
        workspaces: [
          {
            index: 0,
            workspace: expect.objectContaining({ activeTab: 1, tabs: [available, missing] }),
            claim: expect.objectContaining({ claimant: owner, token: expect.any(String) }),
          },
        ],
      }),
    ]);

    const claimWrites = journalOnlyWrites;
    const readCount = readFileInfo.mock.calls.length;
    const failedWrites = rejectedCheckpoints;
    await reopenLastClosedWorkspace(qc);
    expect(rejectedCheckpoints).toBeGreaterThan(failedWrites);
    expect(journalOnlyWrites).toBe(claimWrites);
    expect(readFileInfo).toHaveBeenCalledTimes(readCount);
    expect(savedDestinations).toEqual([]);
    expect(ofConnection(connectionId).map(({ id }) => id)).toEqual([first!.id]);
    expect(getEditorState(first!.id)?.selection.main.head).toBe(available.cursor);
    const stillPending = await ipc.settings.get();
    expect(stillPending[SESSION_KEY]).toEqual(checkpoint[SESSION_KEY]);
    expect(stillPending.closedWindowSessions).toEqual(checkpoint.closedWindowSessions);
    expect(storageError).toHaveBeenCalledWith("Could not reopen the workspace", {
      description: "Could not save the previously reopened tabs. Try again.",
    });
    expect(noWorkspace).not.toHaveBeenCalledWith("No recently closed workspace");

    await ipc.sqlFiles.write(missing.filePath, missingSql);
    const missingRevision = (await ipc.sqlFiles.readHead(missing.filePath, null)).revision;
    blockCheckpoint = false;
    await reopenLastClosedWorkspace(qc);
    const restored = ofConnection(connectionId);
    expect(restored.map(({ title }) => title)).toEqual([available.title, missing.title]);
    expect(restored[0]?.id).toBe(first!.id);
    expect(getQueryTab(first!.id)).toMatchObject({
      filePath: available.filePath,
      fileRevision: availableRevision,
    });
    expect(getEditorState(first!.id)?.selection.main.head).toBe(available.cursor);
    const recovered = restored[1]!;
    expect(getQueryTab(recovered.id)).toMatchObject({
      filePath: missing.filePath,
      fileRevision: missingRevision,
    });
    expect(getEditorState(recovered.id)?.doc.toString()).toBe(missingSql);
    expect(getEditorState(recovered.id)?.selection.main.head).toBe(missing.cursor);
    await flushSession();
    const completed = await ipc.settings.get();
    expect(completed.closedWindowSessions).toBeUndefined();
    expect(parseSession(completed[SESSION_KEY]).workspaces[0]?.tabs).toEqual([
      expect.objectContaining(available),
      expect.objectContaining(missing),
    ]);
    expect(
      savedDestinations.map((session) => session.workspaces[0]?.tabs.map((tab) => tab.title)),
    ).toEqual([[available.title], [available.title, missing.title]]);
  });

  it.each(["throws", "returns false"] as const)(
    "retries a failed reopen in the same window when releasing its claim %s",
    async (failure) => {
      const qc = new QueryClient();
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner, "w-2": other });
      installSessionPersistence();
      await writeWindowRecovery(
        closed,
        closed,
        snapshot("tabler_dev", "Closed draft", "select 196;"),
      );
      const nativeConnect = vi
        .spyOn(ipc.connections, "connect")
        .mockRejectedValueOnce(new Error("Connection unavailable"));
      const release = vi.spyOn(closedWindows, "settleWindowRecovery");
      if (failure === "throws")
        release.mockRejectedValueOnce(new Error("Settings temporarily unavailable"));
      else release.mockResolvedValueOnce(false);

      await reopenLastClosedWorkspace(qc);
      expect(useTabsStore.getState().tabs).toEqual([]);
      expect(release).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ claimant: owner }),
        false,
      );
      const failedClaim = release.mock.calls[0]![0];
      expect(await closedWindows.windowRecoveryClaimIsCurrent(failedClaim)).toBe(true);
      expect(await claimWindowRecovery(new Set([owner, other]), other)).toBeNull();

      await reopenLastClosedWorkspace(qc);
      expect(release).toHaveBeenCalledTimes(2);
      expect(release).toHaveBeenLastCalledWith(failedClaim, false);
      expect(nativeConnect).toHaveBeenCalledTimes(2);
      const recovered = useTabsStore.getState().tabs.filter((tab) => tab.title === "Closed draft");
      expect(recovered).toHaveLength(1);
      expect(getEditorState(recovered[0]!.id)?.doc.toString()).toBe("select 196;");

      await reopenLastClosedWorkspace(qc);
      expect(
        useTabsStore.getState().tabs.filter((tab) => tab.title === "Closed draft"),
      ).toHaveLength(1);
      expect(release).toHaveBeenCalledTimes(2);
      await flushSession();
      expect((await ipc.settings.get()).closedWindowSessions).toBeUndefined();
    },
  );

  it("appends only the closed draft to its already-open database and persists it exactly once", async () => {
    const qc = new QueryClient();
    const id = await connect("p-local-pg");
    const database = useConnectionsStore.getState().byId[id]!.info.currentDatabase!;
    const active = useTabsStore.getState().newQuery(id);
    seedEditor(active, "select 'owner';");
    const ids = new Set([owner, other]);
    vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner, "w-2": other });
    setRemembered([workspace({ open: false, database, closedAt: Date.now() - 1_000, tabs: [] })]);
    installSessionPersistence();
    await writeWindowRecovery(closed, closed, snapshot(database, "Closed draft", "select 193;"));
    await writeWindowRecovery(other, other, snapshot(database, "Still editing", "select 194;"));

    await reopenLastClosedWorkspace(qc);
    const recovered = ofConnection(id).find((t) => t.title === "Closed draft");
    expect(recovered).toBeDefined();
    expect(getEditorState(recovered!.id)?.doc.toString()).toBe("select 193;");
    expect(getEditorState(active)?.doc.toString()).toBe("select 'owner';");
    expect(ofConnection(id).map((t) => t.title)).toEqual(["Query 1", "Closed draft"]);

    await flushSession();
    const saved = parseSession((await ipc.settings.get())[SESSION_KEY]);
    expect(saved.workspaces[0]?.tabs).toMatchObject([
      { sql: "select 'owner';" },
      { sql: "select 193;" },
    ]);
    expect(await claimWindowRecovery(ids, owner)).toBeNull();
  });

  it("keeps the closed window's draft recoverable while its destination disconnects", async () => {
    const qc = new QueryClient();
    setPref("autoSaveQueryTabs", "all");
    const id = await connect("p-local-pg");
    const database = useConnectionsStore.getState().byId[id]!.info.currentDatabase!;
    vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
    installSessionPersistence();
    const recovery = snapshot(database, "Closed draft", "select 193;");
    recovery.workspaces[0]!.tabs.push({
      kind: "table",
      table: users,
      view: "table",
      title: "users",
    });
    await writeWindowRecovery(closed, closed, recovery);

    const catalogRead = deferred<void>();
    const releaseCatalog = deferred<void>();
    const tables = ipc.schema.tables;
    vi.spyOn(ipc.schema, "tables").mockImplementationOnce(async (...args) => {
      const response = await tables(...args);
      catalogRead.resolve();
      await releaseCatalog.promise;
      return response;
    });
    const disconnected = deferred<void>();
    const releaseDisconnect = deferred<void>();
    const disconnect = ipc.connections.disconnect;
    const nativeDisconnect = vi
      .spyOn(ipc.connections, "disconnect")
      .mockImplementationOnce(async (...args) => {
        await disconnect(...args);
        disconnected.resolve();
        await releaseDisconnect.promise;
      });
    const { result, unmount } = renderHook(useGuardedDisconnect, {
      wrapper: ({ children }: { children: ReactNode }) =>
        createElement(QueryClientProvider, { client: qc }, children),
    });
    const reopening = reopenLastClosedWorkspace(qc);
    try {
      await Promise.race([catalogRead.promise, reopening]);
      await act(async () => {
        expect(await result.current(id)).toBe(true);
      });
      await disconnected.promise;
      expect(useConnectionsStore.getState().disconnecting).toContain(id);
      releaseCatalog.resolve();
      await reopening;

      expect.soft(ofConnection(id)).toEqual([]);
      await flushSession();
      expect.soft((await ipc.settings.get()).closedWindowSessions).toEqual(expect.any(Array));
    } finally {
      releaseCatalog.resolve();
      releaseDisconnect.resolve();
      await reopening;
      if (nativeDisconnect.mock.calls.length > 0)
        await vi.waitFor(() => expect(useConnectionsStore.getState().byId[id]).toBeUndefined());
      unmount();
    }
    await flushSession();
    expect.soft((await ipc.settings.get()).closedWindowSessions).toEqual(expect.any(Array));

    // The newer disconnect snapshot is opened before consuming the secondary window's draft.
    await reopenLastClosedWorkspace(qc);
    await reopenLastClosedWorkspace(qc);
    const recovered = useTabsStore.getState().tabs.filter((t) => t.title === "Closed draft");
    expect(recovered).toHaveLength(1);
    expect(getEditorState(recovered[0]!.id)?.doc.toString()).toBe("select 193;");
    await flushSession();
    expect((await ipc.settings.get()).closedWindowSessions).toBeUndefined();
  });

  it("reopens the secondary window's visible database and tab before its other workspaces", async () => {
    const qc = new QueryClient();
    vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
    installSessionPersistence();
    const source = snapshot("tabler_dev", "First in rail", "select 193;");
    source.activeDatabase = "postgres";
    source.workspaces.push(
      workspace({
        database: "postgres",
        activeTab: 1,
        tabs: [
          { kind: "query", title: "First tab", sql: "select 194;", filePath: null, cursor: 0 },
          {
            kind: "query",
            title: "Visible at close",
            sql: "select 195;",
            filePath: null,
            cursor: 4,
            split: { sql: "select 196;", cursor: 7, focused: true },
          },
        ],
      }),
    );
    await writeWindowRecovery(closed, closed, source);

    await reopenLastClosedWorkspace(qc);
    const { byId, activeId } = useConnectionsStore.getState();
    expect(byId[activeId!]?.info.currentDatabase).toBe("postgres");
    const { tabs, activeId: tabId } = useTabsStore.getState();
    expect(tabs.find((tab) => tab.id === tabId)?.title).toBe("Visible at close");
    const focusedPane = activeEditorKey(tabId!);
    expect(focusedPane).toBe(splitKey(tabId!));
    expect(getEditorState(focusedPane)?.doc.toString()).toBe("select 196;");
    expect(getEditorState(focusedPane)?.selection.main.head).toBe(7);

    await flushSession();
    await reopenLastClosedWorkspace(qc);
    const { byId: next, activeId: nextId } = useConnectionsStore.getState();
    expect(next[nextId!]?.info.currentDatabase).toBe("tabler_dev");
    expect(ofConnection(nextId!).map((tab) => tab.title)).toEqual(["First in rail"]);
    await flushSession();
    expect(await claimWindowRecovery(new Set([owner]), owner)).toBeNull();
  });

  it.each(["already open", "reconnecting"] as const)(
    "keeps the newly selected split editor while recovering into the %s workspace",
    async (destination) => {
      const qc = new QueryClient();
      const existing = destination === "already open" ? await connect("p-local-pg") : null;
      const tabs = useTabsStore.getState();
      const existingTab = existing ? tabs.newQuery(existing) : null;
      const origin = await connect("p-shop-mysql");
      expect(showWorkspace(origin)).toBe(true);
      const start = tabs.newQuery(origin);
      const current = tabs.newQuery(origin);
      const split = splitKey(current);
      tabs.activate(start);
      openSplit(current);
      setFocusedPane(current, "split");
      seedEditor(split, "select 42;");
      applyToEditor(split, () => ({ selection: { anchor: 7 } }));

      const started = deferred<void>();
      const release = deferred<void>();
      const instances = { main: owner };
      const windows = vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue(instances);
      installSessionPersistence();
      await writeWindowRecovery(closed, closed, snapshot("tabler_dev", "Recovered", "select 193;"));
      if (existing) {
        windows.mockImplementationOnce(async () => {
          started.resolve();
          await release.promise;
          return instances;
        });
      } else {
        const connectIpc = ipc.connections.connect;
        vi.spyOn(ipc.connections, "connect")
          .mockRejectedValueOnce(new Error("Connection unavailable"))
          .mockImplementationOnce(async (...args) => {
            started.resolve();
            await release.promise;
            return connectIpc(...args);
          });
        await reopenLastClosedWorkspace(qc);
        expect(useConnectionsStore.getState().activeId).toBe(origin);
        expect(useTabsStore.getState().activeId).toBe(start);
      }

      const reopening = reopenLastClosedWorkspace(qc);
      try {
        await Promise.race([started.promise, reopening]);
        tabs.activate(current);
      } finally {
        release.resolve();
        await reopening;
      }

      expect(useConnectionsStore.getState().activeId).toBe(origin);
      expect(useTabsStore.getState().activeId).toBe(current);
      expect(activeEditorKey(current)).toBe(split);
      expect(getEditorState(split)?.doc.toString()).toBe("select 42;");
      expect(getEditorState(split)?.selection.main.head).toBe(7);
      const recovered = useTabsStore.getState().tabs.find((tab) => tab.title === "Recovered");
      expect(recovered).toBeDefined();
      expect(getEditorState(recovered!.id)?.doc.toString()).toBe("select 193;");
      await flushSession();
      expect(await claimWindowRecovery(new Set([owner]), owner)).toBeNull();

      expect(showWorkspace(recovered!.connectionId)).toBe(true);
      expect(useTabsStore.getState().activeId).toBe(existingTab ?? recovered!.id);
    },
  );

  it.each(["already open", "newly opened"] as const)(
    "keeps the recovery solely in its journal while the %s workspace checks its tabs",
    async (destination) => {
      const database = "tabler_dev";
      if (destination === "already open") {
        const id = await connect("p-local-pg");
        seedEditor(useTabsStore.getState().newQuery(id), "select 'owner';");
      }
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
      installSessionPersistence();
      const source = snapshot(database, "Closed draft", "select 193;");
      source.workspaces[0]!.tabs.push({
        kind: "table",
        table: users,
        view: "table",
        title: "users",
      });
      await writeWindowRecovery(closed, closed, source);

      const checkStarted = deferred<void>();
      const finishCheck = deferred<void>();
      const listTables = ipc.schema.tables;
      vi.spyOn(ipc.schema, "tables").mockImplementationOnce(async (...args) => {
        checkStarted.resolve();
        await finishCheck.promise;
        return listTables(...args);
      });
      const reopening = reopenLastClosedWorkspace(new QueryClient());
      try {
        await Promise.race([checkStarted.promise, reopening]);
        await flushSession();
        const during = await ipc.settings.get();
        const saved = parseSession(during[SESSION_KEY]);
        const liveTitles = destination === "already open" ? ["Query 1"] : [];
        expect(saved.workspaces[0]?.tabs.map((tab) => tab.title)).toEqual(liveTitles);
        expect(during.closedWindowSessions).toEqual(expect.any(Array));
      } finally {
        finishCheck.resolve();
        await reopening;
      }

      await flushSession();
      const after = await ipc.settings.get();
      const saved = parseSession(after[SESSION_KEY]);
      expect(saved.workspaces[0]?.tabs.filter((tab) => tab.title === "Closed draft")).toHaveLength(
        1,
      );
      expect(after.closedWindowSessions).toBeUndefined();
    },
  );

  it("keeps a recovered draft claimed until the autosave preference can persist it", async () => {
    setPref("autoSaveQueryTabs", "first");
    const qc = new QueryClient();
    const id = await connect("p-local-pg");
    const database = useConnectionsStore.getState().byId[id]!.info.currentDatabase!;
    const active = useTabsStore.getState().newQuery(id);
    seedEditor(active, "select 'owner';");
    vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
    installSessionPersistence();
    await writeWindowRecovery(closed, closed, snapshot(database, "Closed draft", "select 195;"));

    await reopenLastClosedWorkspace(qc);
    await flushSession();
    const before = await ipc.settings.get();
    expect(parseSession(before[SESSION_KEY]).workspaces[0]?.tabs).toMatchObject([
      { sql: "select 'owner';" },
    ]);
    expect(before.closedWindowSessions).toEqual(expect.any(Array));
    await reopenLastClosedWorkspace(qc);
    expect(ofConnection(id).filter((tab) => tab.title === "Closed draft")).toHaveLength(1);

    setPref("autoSaveQueryTabs", "all");
    await flushSession();
    const after = await ipc.settings.get();
    expect(parseSession(after[SESSION_KEY]).workspaces[0]?.tabs).toMatchObject([
      { sql: "select 'owner';" },
      { sql: "select 195;" },
    ]);
    expect(after.closedWindowSessions).toBeUndefined();
  });

  it.each(["first", "none"] as const)(
    "retries an unreadable file without duplicating a recovered draft with auto-save set to %s",
    async (mode) => {
      setPref("autoSaveQueryTabs", mode);
      const qc = new QueryClient();
      const id = await connect("p-local-pg");
      const database = useConnectionsStore.getState().byId[id]!.info.currentDatabase!;
      const current = useTabsStore.getState().newQuery(id);
      const currentSql = "select 'already in the active window';";
      seedEditor(current, currentSql);
      const available = {
        kind: "query",
        title: "Available linked report",
        filePath: `/q/recovery-autosave-${mode}-available.sql`,
        sql: null,
        cursor: 5,
      } as const;
      const missing = {
        kind: "query",
        title: "Temporarily unavailable report",
        filePath: `/q/recovery-autosave-${mode}-missing.sql`,
        sql: null,
        cursor: 10,
      } as const;
      const draft = {
        kind: "query",
        title: "Recovered untitled draft",
        filePath: null,
        sql: "select 'draft from the closed window';",
        cursor: 14,
      } as const;
      await ipc.sqlFiles.write(available.filePath, "select 'available';");
      await writeWindowRecovery(closed, closed, {
        version: SESSION_VERSION,
        activeProfileId: "p-local-pg",
        workspaces: [workspace({ database, activeTab: 1, tabs: [available, missing, draft] })],
      });
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
      installSessionPersistence();

      await reopenLastClosedWorkspace(qc);
      const [original, linked, untitled] = ofConnection(id);
      expect(original?.id).toBe(current);
      expect(linked?.title).toBe(available.title);
      expect(untitled?.title).toBe(draft.title);
      expect(getEditorState(untitled!.id)?.doc.toString()).toBe(draft.sql);
      expect(getEditorState(untitled!.id)?.selection.main.head).toBe(draft.cursor);

      const recoveredSql = "select 'the linked report is ready now';";
      await ipc.sqlFiles.write(missing.filePath, recoveredSql);
      const { revision } = await ipc.sqlFiles.readHead(missing.filePath, null);
      await reopenLastClosedWorkspace(qc);
      const reopened = ofConnection(id);
      expect(reopened).toHaveLength(4);
      expect(reopened.filter((tab) => tab.title === available.title).map((tab) => tab.id)).toEqual([
        linked!.id,
      ]);
      expect(reopened.filter((tab) => tab.title === draft.title).map((tab) => tab.id)).toEqual([
        untitled!.id,
      ]);
      const recovered = reopened.find((tab) => tab.title === missing.title)!;
      expect(getQueryTab(recovered.id)).toMatchObject({
        filePath: missing.filePath,
        fileRevision: revision,
      });
      expect(getEditorState(recovered.id)?.doc.toString()).toBe(recoveredSql);
      expect(getEditorState(recovered.id)?.selection.main.head).toBe(missing.cursor);
      expect(getEditorState(untitled!.id)?.doc.toString()).toBe(draft.sql);
      expect(getEditorState(untitled!.id)?.selection.main.head).toBe(draft.cursor);

      await flushSession();
      const saved = await ipc.settings.get();
      expect(parseSession(saved[SESSION_KEY]).workspaces[0]?.tabs).toEqual([
        ...(mode === "first" ? [expect.objectContaining({ sql: currentSql })] : []),
        expect.objectContaining(available),
        expect.objectContaining(missing),
      ]);
      expect(JSON.stringify(saved.closedWindowSessions)).toContain(JSON.stringify(draft.sql));

      await reopenLastClosedWorkspace(qc);
      expect(ofConnection(id).map((tab) => tab.id)).toEqual(reopened.map((tab) => tab.id));

      setPref("autoSaveQueryTabs", "all");
      await flushSession();
      const completed = await ipc.settings.get();
      const savedTabs = parseSession(completed[SESSION_KEY]).workspaces[0]?.tabs;
      expect(savedTabs).toHaveLength(4);
      expect(savedTabs).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ sql: currentSql }),
          expect.objectContaining(available),
          expect.objectContaining(draft),
          expect.objectContaining(missing),
        ]),
      );
      expect(completed.closedWindowSessions).toBeUndefined();
      expect(ofConnection(id).map((tab) => tab.id)).toEqual(reopened.map((tab) => tab.id));
    },
  );

  it.each([
    { label: "after a session write", flushBeforeReopen: true },
    { label: "when reopening immediately", flushBeforeReopen: false },
  ])(
    "keeps a sibling draft leased when closing a held draft $label",
    async ({ flushBeforeReopen }) => {
      setPref("autoSaveQueryTabs", "none");
      const qc = new QueryClient();
      const variant = flushBeforeReopen ? "flushed" : "immediate";
      const available = {
        kind: "query",
        title: "Already available",
        filePath: `/q/held-sibling-close-${variant}-available.sql`,
        sql: null,
        cursor: 4,
      } as const;
      const missing = {
        kind: "query",
        title: "Available after retry",
        filePath: `/q/held-sibling-close-${variant}-missing.sql`,
        sql: null,
        cursor: 7,
      } as const;
      const closedDraft = {
        kind: "query",
        title: "Draft closed individually",
        filePath: null,
        sql: "select 'close this draft';",
        cursor: 11,
      } as const;
      const heldDraft = {
        kind: "query",
        title: "Draft still in the editor",
        filePath: null,
        sql: "select 'keep this draft where it is';",
        cursor: 14,
      } as const;
      await ipc.sqlFiles.write(available.filePath, "select 'first file';");
      await writeWindowRecovery(closed, closed, {
        version: SESSION_VERSION,
        activeProfileId: "p-local-pg",
        workspaces: [
          workspace({
            database: "tabler_dev",
            activeTab: 1,
            tabs: [available, missing, closedDraft, heldDraft],
          }),
        ],
      });
      vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
      installSessionPersistence();

      await reopenLastClosedWorkspace(qc);
      const id = useConnectionsStore.getState().activeId!;
      expect(ofConnection(id).map((tab) => tab.title)).toEqual([
        available.title,
        closedDraft.title,
        heldDraft.title,
      ]);
      await ipc.sqlFiles.write(missing.filePath, "select 'second file';");
      await reopenLastClosedWorkspace(qc);
      await flushSession();
      const opened = ofConnection(id);
      const firstFile = opened.find((tab) => tab.title === available.title)!;
      const secondFile = opened.find((tab) => tab.title === missing.title)!;
      const closedTab = opened.find((tab) => tab.title === closedDraft.title)!;
      const heldTab = opened.find((tab) => tab.title === heldDraft.title)!;
      expect(opened).toHaveLength(4);

      expect(useTabsStore.getState().requestClose([closedTab.id])).toBe(false);
      expect(useTabsStore.getState().confirmClose()?.ids).toEqual([closedTab.id]);
      if (flushBeforeReopen) await flushSession();
      else await reopenLastClosedWorkspace(qc);
      expect(ofConnection(id).some((tab) => tab.id === closedTab.id)).toBe(false);
      const checkpoint = await ipc.settings.get();
      expect.soft(checkpoint.closedWindowSessions).toEqual([
        expect.objectContaining({
          id: closed,
          workspaces: expect.arrayContaining([
            expect.objectContaining({
              claim: expect.objectContaining({ claimant: owner }),
              workspace: expect.objectContaining({ tabs: expect.arrayContaining([heldDraft]) }),
            }),
          ]),
        }),
      ]);

      if (flushBeforeReopen) await reopenLastClosedWorkspace(qc);
      const reopened = ofConnection(id);
      for (const tab of [firstFile, secondFile, heldTab]) {
        expect
          .soft(reopened.filter((candidate) => candidate.title === tab.title).map(({ id }) => id))
          .toEqual([tab.id]);
      }
      expect(getEditorState(heldTab.id)?.doc.toString()).toBe(heldDraft.sql);
      expect(getEditorState(heldTab.id)?.selection.main.head).toBe(heldDraft.cursor);
      const revived = reopened.filter((tab) => tab.title === closedDraft.title);
      expect(revived).toHaveLength(1);
      expect(revived[0]?.id).not.toBe(closedTab.id);
    },
  );

  it("does not overwrite a newer primary session when the atomic recovery write is rejected", async () => {
    const qc = new QueryClient();
    const id = await connect("p-local-pg");
    const database = useConnectionsStore.getState().byId[id]!.info.currentDatabase!;
    vi.spyOn(ipc.windows, "sessionInstances").mockResolvedValue({ main: owner });
    installSessionPersistence();
    await writeWindowRecovery(closed, closed, snapshot(database, "Closed draft", "select 197;"));
    await reopenLastClosedWorkspace(qc);

    const newer = snapshot(database, "Newer primary", "select 198;");
    const realCompare = ipc.settings.compareAndSet;
    let changed = false;
    const compare = vi
      .spyOn(ipc.settings, "compareAndSet")
      .mockImplementation(async (expected, values) => {
        if (!changed && Object.hasOwn(values, SESSION_KEY)) {
          changed = true;
          await ipc.settings.set(SESSION_KEY, newer);
        }
        return realCompare(expected, values);
      });

    await expect(flushSession()).resolves.toBeNull();
    const after = await ipc.settings.get();
    expect(compare).toHaveBeenCalled();
    expect(after[SESSION_KEY]).toEqual(newer);
    expect(after.closedWindowSessions).toEqual(expect.any(Array));
  });
});

describe("restoring onto another database", () => {
  const stored = (session: Omit<Session, "version">) =>
    ipc.settings.set(SESSION_KEY, { version: SESSION_VERSION, ...session });
  const savedTabs: SessionWorkspace["tabs"] = [
    { kind: "table", table: users, view: "table", title: "users" },
    { kind: "query", title: "Query 1", sql: "select 1;", filePath: null, cursor: 0 },
    { kind: "query", title: "Query 2", sql: "select 2;", filePath: null, cursor: 0 },
  ];
  const restoreOnce = () =>
    restoreAtStartup({ qc: new QueryClient(), openProfile, prefsLoaded: async () => {} });
  const titles = () => {
    const [id] = useConnectionsStore.getState().order;
    return ofConnection(id!).map((t) => t.title);
  };

  it("keeps the SQL tabs and says so when the saved database cannot be opened", async () => {
    setPref("startupAction", "workspaces");
    const warning = vi.spyOn(toast, "warning");
    vi.spyOn(ipc.connections, "switchDatabase").mockRejectedValue(new Error("gone"));
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [workspace({ database: "analytics", tabs: savedTabs })],
    });
    await restoreOnce();
    // The text is not lost; the table tab is not opened on the wrong database.
    expect(titles()).toEqual(["Query 1", "Query 2"]);
    expect(warning).toHaveBeenCalledTimes(1);
    expect(warning).toHaveBeenCalledWith(
      "Restored 2 SQL tabs on tabler_dev (was analytics)",
      expect.anything(),
    );
  });

  it("says so too when the switch lands on another database", async () => {
    setPref("startupAction", "workspaces");
    const warning = vi.spyOn(toast, "warning");
    const real = ipc.connections.switchDatabase;
    vi.spyOn(ipc.connections, "switchDatabase").mockImplementation((id) => real(id, "postgres"));
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [workspace({ database: "analytics", tabs: savedTabs.slice(0, 2) })],
    });
    await restoreOnce();
    expect(titles()).toEqual(["Query 1"]);
    expect(warning).toHaveBeenCalledWith(
      "Restored 1 SQL tab on postgres (was analytics)",
      expect.anything(),
    );
  });

  it("is quiet when the workspace is back on its database", async () => {
    setPref("startupAction", "workspaces");
    const warning = vi.spyOn(toast, "warning");
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [workspace({ database: "postgres", tabs: savedTabs })],
    });
    await restoreOnce();
    expect(titles()).toEqual(["users", "Query 1", "Query 2"]);
    expect(warning).not.toHaveBeenCalled();
  });

  it("keeps the saved tabs on their database when the user switches during schema lookup", async () => {
    const qc = new QueryClient();
    const catalog = deferred<Awaited<ReturnType<typeof ipc.schema.schemas>>>();
    const lookup = vi.spyOn(ipc.schema, "schemas").mockReturnValueOnce(catalog.promise);
    setRemembered([
      workspace({ open: false, database: "tabler_dev", schema: "inventory", tabs: savedTabs }),
    ]);

    const reopening = reopenLastClosedWorkspace(qc);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const id = useConnectionsStore.getState().activeId!;
    expect(await switchDatabase(qc, id, "postgres")).toBe(true);
    catalog.resolve([{ name: "inventory", isDefault: false }]);
    await reopening;

    const current = useConnectionsStore.getState().byId[id];
    expect(current?.info.currentDatabase).toBe("postgres");
    expect({ schema: current?.currentSchema, tabs: ofConnection(id) }).toEqual({
      schema: null,
      tabs: [],
    });
    expect(currentSession().workspaces).toMatchObject([
      { database: "postgres", open: true, tabs: [] },
      { database: "tabler_dev", open: false, tabs: savedTabs },
    ]);
  });

  it("leaves the user's schema selection in place while reopening saved tabs", async () => {
    const qc = new QueryClient();
    const catalog = deferred<Awaited<ReturnType<typeof ipc.schema.schemas>>>();
    const lookup = vi.spyOn(ipc.schema, "schemas").mockReturnValueOnce(catalog.promise);
    setRemembered([
      workspace({ open: false, database: "tabler_dev", schema: "inventory", tabs: savedTabs }),
    ]);

    const reopening = reopenLastClosedWorkspace(qc);
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const id = useConnectionsStore.getState().activeId!;
    useConnectionsStore.getState().setCurrentSchema(id, "public");
    catalog.resolve([{ name: "inventory", isDefault: false }]);
    await reopening;

    expect(useConnectionsStore.getState().byId[id]?.currentSchema).toBe("public");
    expect(ofConnection(id).map((tab) => tab.title)).toEqual(["users", "Query 1", "Query 2"]);
  });

  it("retries interrupted saved tabs in the workspace left open by a failed database switch", async () => {
    const qc = new QueryClient();
    const catalog = deferred<Awaited<ReturnType<typeof ipc.schema.schemas>>>();
    const lookup = vi.spyOn(ipc.schema, "schemas").mockReturnValueOnce(catalog.promise);
    const releaseSwitch = deferred<void>();
    const switching = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockImplementationOnce(async () => {
        await releaseSwitch.promise;
        throw new Error("Database unavailable");
      });
    const reconnect = vi.spyOn(ipc.connections, "connect");
    setRemembered([
      workspace({ open: false, database: "tabler_dev", schema: "inventory", tabs: savedTabs }),
    ]);

    const reopening = reopenLastClosedWorkspace(qc);
    let id: string;
    let switchingDatabase: Promise<boolean> | undefined;
    try {
      await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1), { timeout: 5_000 });
      id = useConnectionsStore.getState().activeId!;
      switchingDatabase = switchDatabase(qc, id, "postgres");
      await vi.waitFor(() => expect(switching).toHaveBeenCalledTimes(1));
      catalog.resolve([{ name: "inventory", isDefault: false }]);
      await reopening;
      expect.soft(useConnectionsStore.getState().byId[id]?.currentSchema).toBeNull();
      expect(ofConnection(id)).toEqual([]);
    } finally {
      catalog.resolve([]);
      releaseSwitch.resolve();
      await Promise.all([reopening, switchingDatabase]);
    }
    expect(await switchingDatabase).toBe(false);

    const current = useTabsStore.getState().newQuery(id);
    useTabsStore.getState().rename(current, "Current draft");
    seedEditor(current, "select 123;");
    useConnectionsStore.getState().setCurrentSchema(id, "public");
    const expectedTabs = [{ title: "Current draft", sql: "select 123;" }, ...savedTabs];
    installSessionPersistence();
    await flushSession();
    // A close after the failed switch can write the session before the user tries Reopen again.
    const interrupted = parseSession((await ipc.settings.get())[SESSION_KEY]);
    expect.soft(interrupted.workspaces[0]?.tabs).toMatchObject(expectedTabs);
    const tablesReady = deferred<void>();
    const listTables = ipc.schema.tables;
    const loadingTables = vi.spyOn(ipc.schema, "tables").mockImplementationOnce(async (...args) => {
      await tablesReady.promise;
      return listTables(...args);
    });
    const retry = reopenLastClosedWorkspace(qc);
    try {
      await vi.waitFor(() => expect(loadingTables).toHaveBeenCalledOnce());
      expect(currentSession().workspaces[0]?.tabs).toMatchObject(expectedTabs);
    } finally {
      tablesReady.resolve();
      await retry;
    }

    expect(ofConnection(id).map((tab) => tab.title)).toEqual([
      "Current draft",
      "users",
      "Query 1",
      "Query 2",
    ]);
    expect(useTabsStore.getState().activeId).toBe(current);
    expect(getEditorState(current)?.doc.toString()).toBe("select 123;");
    expect(useConnectionsStore.getState().byId[id]?.currentSchema).toBe("public");
    expect(reconnect).toHaveBeenCalledOnce();
    await flushSession();
    const restored = parseSession((await ipc.settings.get())[SESSION_KEY]);
    expect(restored.workspaces[0]?.tabs).toMatchObject(expectedTabs);
  });

  it("a later connect on another database brings back the SQL tabs only, and says so", async () => {
    setPref("startupAction", "welcome");
    const warning = vi.spyOn(toast, "warning");
    await stored({
      activeProfileId: null,
      workspaces: [workspace({ database: "analytics", tabs: savedTabs })],
    });
    await restoreOnce();
    const c = await connect("p-local-pg");
    await vi.waitFor(() =>
      expect(ofConnection(c).map((t) => t.title)).toEqual(["Query 1", "Query 2"]),
    );
    await vi.waitFor(() =>
      expect(warning).toHaveBeenCalledWith(
        "Restored 2 SQL tabs on tabler_dev (was analytics)",
        expect.anything(),
      ),
    );
  });
});

describe("session persistence", () => {
  function editDraft(q: string, pane: "main" | "split", sql: string): string {
    const key = pane === "split" ? splitKey(q) : q;
    if (pane === "split") openSplit(q);
    seedEditor(key, "");
    applyToEditor(key, () => ({ changes: { from: 0, insert: sql } }));
    return key;
  }

  it("writes the live workspaces to the app settings", async () => {
    installSessionPersistence();
    const c = await connect("p-local-pg");
    useTabsStore.getState().openTable(c, users, "structure");
    const q = useTabsStore.getState().newQuery(c);
    useTabsStore.getState().rename(q, "Daily report");
    await flushSession();
    const saved = (await ipc.settings.get())[SESSION_KEY] as Session;
    expect(saved.activeProfileId).toBe("p-local-pg");
    expect(saved.workspaces).toEqual([
      {
        profileId: "p-local-pg",
        open: true,
        database: "tabler_dev",
        schema: null,
        activeTab: 1,
        tabs: [
          { kind: "table", table: users, view: "structure", title: "users" },
          { kind: "query", title: "Daily report", sql: "", filePath: null, cursor: 0 },
        ],
      },
    ]);
  });

  it.each([false, true])(
    "retries a failed background session write once (persistent failure: %s)",
    async (persistentFailure) => {
      const c = await connect("p-local-pg");
      const q = useTabsStore.getState().newQuery(c);
      const newDraft = "select 'latest draft';";
      seedEditor(q, "select 1;");
      installSessionPersistence();
      await flushSession();
      const savedTab = async () =>
        parseSession((await ipc.settings.get())[SESSION_KEY]).workspaces[0]?.tabs[0];

      vi.spyOn(console, "warn").mockImplementation(() => {});
      const failure = new Error("database or disk is full");
      const write = vi.spyOn(ipc.settings, "set").mockRejectedValueOnce(failure);
      if (persistentFailure) write.mockRejectedValue(failure);

      vi.useFakeTimers();
      try {
        seedEditor(q, newDraft);
        await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
        expect(write).toHaveBeenCalledTimes(1);
        expect(await savedTab()).toHaveProperty("sql", "select 1;");

        await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
        expect(write).toHaveBeenCalledTimes(2);
        expect(await savedTab()).toHaveProperty("sql", persistentFailure ? "select 1;" : newDraft);
        await vi.advanceTimersByTimeAsync(3 * SESSION_SAVE_DEBOUNCE_MS);
        expect(write).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("leaves a queued explicit session flush in charge after a background write fails", async () => {
    const c = await connect("p-local-pg");
    const q = useTabsStore.getState().newQuery(c);
    seedEditor(q, "select 1;");
    installSessionPersistence();
    await flushSession();

    const failure = new Error("database or disk is full");
    let rejectBackground!: (error: Error) => void;
    const background = new Promise<void>((_, reject) => {
      rejectBackground = reject;
    });
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const write = vi
      .spyOn(ipc.settings, "set")
      .mockReturnValueOnce(background)
      .mockRejectedValue(failure);

    vi.useFakeTimers();
    try {
      seedEditor(q, "select 2;");
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(write).toHaveBeenCalledTimes(1);

      const explicit = flushSession();
      rejectBackground(failure);
      expect(await explicit).toBeNull();
      expect(write).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(3 * SESSION_SAVE_DEBOUNCE_MS);
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("saves split changes on their own and brings the second pane back at startup", async () => {
    const c = await connect("p-local-pg");
    const q = useTabsStore.getState().newQuery(c);
    const key = splitKey(q);
    const main = "select 1;";
    const scratch = "select 'draft';";
    seedEditor(q, main);
    installSessionPersistence();
    await flushSession();
    const savedTab = async () =>
      parseSession((await ipc.settings.get())[SESSION_KEY]).workspaces[0]!.tabs[0];

    vi.useFakeTimers();
    try {
      openSplit(q);
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(await savedTab()).toHaveProperty("split", { sql: "", cursor: 0, focused: true });
      seedEditor(key, scratch);
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(await savedTab()).toHaveProperty("split.sql", scratch);
      applyToEditor(key, () => ({ selection: { anchor: 9 } }));
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(await savedTab()).toHaveProperty("split.cursor", 9);
      setFocusedPane(q, "main");
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(await savedTab()).toHaveProperty("split.focused", false);
      setFocusedPane(q, "split");
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(await savedTab()).toHaveProperty("split.focused", true);
    } finally {
      vi.useRealTimers();
    }

    resetSessionForTests();
    resetStores();
    setPref("startupAction", "workspaces");
    await restoreAtStartup({ qc: new QueryClient(), openProfile, prefsLoaded: async () => {} });
    const [tab] = useTabsStore.getState().tabs;
    expect(tab?.kind).toBe("query");
    expect(tab?.id).not.toBe(q);
    const restored = tab!.id;
    const restoredKey = splitKey(restored);
    expect(getEditorState(restored)?.doc.toString()).toBe(main);
    expect(activeEditorKey(restored)).toBe(restoredKey);
    expect(getEditorState(restoredKey)?.doc.toString()).toBe(scratch);
    expect(getEditorState(restoredKey)?.selection.main.head).toBe(9);
    expect(hasSplitDraft(restored)).toBe(true);

    const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
    expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    await vi.waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(expect.any(Function)));
    expect(useTabsStore.getState().closeRequest).toBeNull();

    // Accepting Close Split Pane makes the next saved session omit the second pane.
    await flushSession();
    vi.useFakeTimers();
    try {
      closeSplit(restored);
      await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
      expect(await savedTab()).not.toHaveProperty("split");
    } finally {
      vi.useRealTimers();
    }
  });

  it("recovers scratch SQL when reopening a workspace whose file is unavailable", async () => {
    const c = await connect("p-local-pg");
    const q = useTabsStore.getState().newQuery(c);
    const path = "/q/missing-split-primary.sql";
    const key = splitKey(q);
    const scratch = "select 'recover me';";
    seedEditor(q, "select 'disk';");
    useTabsStore.getState().rename(q, "missing-split-primary.sql");
    updateQueryTab(q, { filePath: path });
    openSplit(q);
    seedEditor(key, scratch);
    applyToEditor(key, () => ({ selection: { anchor: 6 } }));
    snapshotWorkspaceForClose(c);
    useTabsStore.getState().closeForConnection(c);
    useConnectionsStore.getState().remove(c);
    await ipc.connections.disconnect(c);

    const warning = vi.spyOn(toast, "warning");
    await reopenLastClosedWorkspace(new QueryClient());
    const [tab] = useTabsStore.getState().tabs;
    expect(tab?.kind).toBe("query");
    const restored = tab!.id;
    expect(getQueryTab(restored).filePath).toBeNull();
    expect(getEditorState(restored)?.doc.toString()).toBe("");
    expect(activeEditorKey(restored)).toBe(splitKey(restored));
    expect(getEditorState(splitKey(restored))?.doc.toString()).toBe(scratch);
    expect(getEditorState(splitKey(restored))?.selection.main.head).toBe(6);
    expect(warning).toHaveBeenCalledWith("Could not reopen missing-split-primary.sql", {
      description: "Recovered the second pane’s SQL in a query tab without a file.",
    });
  });

  it("keeps a recently closed SQL tab's second pane even with session autosave disabled", async () => {
    setPref("autoSaveQueryTabs", "none");
    installQueryTabLifecycle();
    const c = await connect("p-local-pg");
    const tabs = useTabsStore.getState();
    const q = tabs.newQuery(c);
    const key = splitKey(q);
    seedEditor(q, "select 1;");
    openSplit(q);
    seedEditor(key, "select 2;");
    applyToEditor(key, () => ({ selection: { anchor: 4 } }));

    tabs.close(q);
    expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 1 }]);
    tabs.confirmClose();
    expect(useTabsStore.getState().tabs).toEqual([]);
    tabs.reopenClosed();
    expect(useTabsStore.getState().activeId).toBe(q);
    expect(activeEditorKey(q)).toBe(key);
    expect(getEditorState(key)?.doc.toString()).toBe("select 2;");
    expect(getEditorState(key)?.selection.main.head).toBe(4);
    expect(currentSession().workspaces[0]?.tabs).toEqual([]);
  });

  it("keeps remembered workspaces of profiles that are not open", async () => {
    installSessionPersistence();
    setRemembered([workspace({ profileId: "p-shop-mysql" })]);
    await flushSession();
    const saved = (await ipc.settings.get())[SESSION_KEY] as Session;
    expect(saved.workspaces).toMatchObject([{ profileId: "p-shop-mysql" }]);
  });

  it.each(["main", "split"] as const)(
    "asks about the %s draft if the session write fails during close",
    async (pane) => {
      const c = await connect("p-local-pg");
      const q = useTabsStore.getState().newQuery(c);
      const key = editDraft(q, pane, "select 'unsaved';");
      const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      vi.spyOn(ipc.settings, "set").mockRejectedValueOnce(new Error("Disk full"));
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      installSessionPersistence();

      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
      expect(useTabsStore.getState().closeRequest).toBeNull();
      await vi.waitFor(
        () => {
          expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 1 }]);
        },
        { timeout: 250 },
      );
      expect(close).not.toHaveBeenCalled();
      expect(getEditorState(key)?.doc.toString()).toBe("select 'unsaved';");
    },
  );

  it.each(["main", "split"] as const)(
    "waits for the in-progress %s autosave before letting the window close",
    async (pane) => {
      const c = await connect("p-local-pg");
      const q = useTabsStore.getState().newQuery(c);
      editDraft(q, pane, "select 42;");
      const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      let finish!: () => void;
      const request = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const write = vi.spyOn(ipc.settings, "set").mockReturnValueOnce(request);
      installSessionPersistence();
      const saving = flushSession();

      try {
        await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
        expect(useTabsStore.getState().requestWindowClose()).toBe(false);
        await flush();
        expect(useTabsStore.getState().closeRequest).toBeNull();
        expect(close).not.toHaveBeenCalled();
        finish();
        await saving;
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
      } finally {
        finish();
      }
    },
  );

  it.each(["main", "split"] as const)(
    "asks before closing when a newer %s draft was entered during the session write",
    async (pane) => {
      const c = await connect("p-local-pg");
      const q = useTabsStore.getState().newQuery(c);
      const key = editDraft(q, pane, "select 42;");
      const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      let finish!: () => void;
      const request = new Promise<void>((resolve) => {
        finish = resolve;
      });
      const write = vi.spyOn(ipc.settings, "set").mockReturnValueOnce(request);
      installSessionPersistence();

      try {
        expect(useTabsStore.getState().requestWindowClose()).toBe(false);
        await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
        expect(useTabsStore.getState().closeRequest).toBeNull();
        applyToEditor(key, (state) => ({
          changes: { from: state.doc.length, insert: "\nselect 73;" },
        }));
        finish();

        await vi.waitFor(() => {
          expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 1 }]);
        });
        expect(close).not.toHaveBeenCalled();
        expect(getEditorState(key)?.doc.toString()).toBe("select 42;\nselect 73;");
      } finally {
        finish();
      }
    },
  );

  it("asks about a split edit made after the settings write and before close preparation completes", async () => {
    const c = await connect("p-local-pg");
    const q = useTabsStore.getState().newQuery(c);
    const key = editDraft(q, "split", "select 42;");
    const destroyed = vi.fn(async () => {});
    const first = deferred<void>();
    const second = deferred<void>();
    const prepareClose = vi
      .fn(async () => {})
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const guard = unsavedGuard.createWindowCloseGuard(
      {
        onCloseRequested: async () => () => undefined,
        prepareClose,
        destroy: destroyed,
      },
      {
        isDirty: () => true,
        request: () => useTabsStore.getState().requestWindowClose(),
        subscribe: () => () => undefined,
      },
    );
    vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (validate) => {
      await guard.closeNow(validate);
    });
    installSessionPersistence();

    try {
      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
      await vi.waitFor(() => expect(prepareClose).toHaveBeenCalledTimes(1));
      expect(useTabsStore.getState().closeRequest).toBeNull();
      applyToEditor(key, (state) => ({
        changes: { from: state.doc.length, insert: "\nselect 73;" },
      }));
      first.resolve();
      await vi.waitFor(() => {
        expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 1 }]);
      });
      expect(destroyed).not.toHaveBeenCalled();

      useTabsStore.getState().cancelClose();
      expect(getEditorState(key)?.doc.toString()).toBe("select 42;\nselect 73;");
      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
      await vi.waitFor(() => expect(prepareClose).toHaveBeenCalledTimes(2));
      second.resolve();
      await vi.waitFor(() => expect(destroyed).toHaveBeenCalledTimes(1));
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({
        workspaces: [{ tabs: [{ split: { sql: "select 42;\nselect 73;" } }] }],
      });
    } finally {
      guard.dispose();
    }
  });

  it("keeps a split draft open when another window cancels quit during its snapshot write", async () => {
    const c = await connect("p-local-pg");
    const q = useTabsStore.getState().newQuery(c);
    const key = editDraft(q, "split", "select 'keep me';");
    const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const set = ipc.settings.set;
    const write = vi.spyOn(ipc.settings, "set").mockImplementationOnce(async (...args) => {
      await pending;
      await set(...args);
    });
    const quit = vi.fn(async () => {});
    installSessionPersistence();

    try {
      unsavedGuard.handleQuitRequest(
        "cancelled-during-snapshot",
        undefined,
        quit,
        async () => {},
        async () => {},
      );
      await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
      unsavedGuard.handleQuitCancelled("cancelled-during-snapshot");
      finish();
      await flushSession();
      expect(close).not.toHaveBeenCalled();
      expect(quit).not.toHaveBeenCalled();
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect(getEditorState(key)?.doc.toString()).toBe("select 'keep me';");
      expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({
        workspaces: [{ tabs: [{ split: { sql: "select 'keep me';" } }] }],
      });
    } finally {
      finish();
      unsavedGuard.forgetQuitRequest();
    }
  });

  it.each(["main", "split"] as const)(
    "offers to keep editing when saving the %s draft reaches the close deadline",
    async (pane) => {
      const c = await connect("p-local-pg");
      const q = useTabsStore.getState().newQuery(c);
      editDraft(q, pane, "select 42;");
      const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      let finish!: () => void;
      const request = new Promise<void>((resolve) => {
        finish = resolve;
      });
      vi.spyOn(ipc.settings, "set").mockReturnValueOnce(request);
      vi.useFakeTimers();
      try {
        installSessionPersistence();
        expect(useTabsStore.getState().requestWindowClose()).toBe(false);
        expect(useTabsStore.getState().closeRequest).toBeNull();
        await vi.advanceTimersByTimeAsync(SESSION_CLOSE_TIMEOUT_MS);

        expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 1 }]);
        expect(close).not.toHaveBeenCalled();
        expect(useTabsStore.getState().requestWindowClose()).toBe(false);
        finish();
        await flushSession();
        expect(close).not.toHaveBeenCalled();
        expect(useTabsStore.getState().closeRequest?.kind).toBe("window");
        useTabsStore.getState().cancelClose();
      } finally {
        finish();
        vi.useRealTimers();
      }
    },
  );

  it.each(["all", "first", "none"] as const)(
    "only exempts split drafts covered by autosave %s",
    async (mode) => {
      setPref("autoSaveQueryTabs", mode);
      const c = await connect("p-local-pg");
      const tabs = useTabsStore.getState();
      const first = tabs.newQuery(c);
      const second = tabs.newQuery(c);
      seedEditor(first, "select 'file';");
      updateQueryTab(first, { filePath: "/q/clean-with-split.sql" });
      editDraft(first, "split", "select 1;");
      editDraft(second, "split", "select 2;");
      const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      installSessionPersistence();

      expect(tabs.requestWindowClose()).toBe(false);
      if (mode === "all") {
        await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
        expect(useTabsStore.getState().closeRequest).toBeNull();
      } else {
        await vi.waitFor(() => {
          const request = useTabsStore.getState().closeRequest;
          expect(request?.dirty.map((d) => d.id)).toEqual(
            mode === "first" ? [second] : [first, second],
          );
        });
        expect(close).not.toHaveBeenCalled();
      }
      await flushSession();
      const saved = parseSession((await ipc.settings.get())[SESSION_KEY]).workspaces[0]!.tabs;
      expect(saved[0]).toMatchObject({ sql: null, filePath: "/q/clean-with-split.sql" });
      expect(saved.flatMap((t) => (t.kind === "query" && t.split ? [t.split.sql] : []))).toEqual(
        mode === "all" ? ["select 1;", "select 2;"] : mode === "first" ? ["select 1;"] : [],
      );
    },
  );

  it("still asks about an edited SQL file when only its split draft is exempt", async () => {
    const c = await connect("p-local-pg");
    const q = useTabsStore.getState().newQuery(c);
    updateQueryTab(q, { filePath: "/q/dirty-with-split.sql" });
    editDraft(q, "main", "select 1;");
    editDraft(q, "split", "select 2;");
    const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
    installSessionPersistence();

    expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    await vi.waitFor(() => {
      expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 1 }]);
    });
    expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({
      workspaces: [{ tabs: [{ sql: "select 1;", split: { sql: "select 2;" } }] }],
    });
    expect(close).not.toHaveBeenCalled();
  });

  it.each(["main", "split"] as const)(
    "asks again if the autosaved %s draft changes during window-close confirmation",
    async (pane) => {
      const c = await connect("p-local-pg");
      const tabs = useTabsStore.getState();
      const scratch = tabs.newQuery(c);
      const file = tabs.newQuery(c);
      editDraft(scratch, pane, "select 1;");
      updateQueryTab(file, { filePath: "/q/dirty-at-close.sql" });
      editDraft(file, "main", "select 2;");
      installSessionPersistence();

      expect(tabs.requestWindowClose()).toBe(false);
      await vi.waitFor(() => {
        expect(useTabsStore.getState().closeRequest?.dirty.map((item) => item.id)).toEqual([file]);
      });

      const key = pane === "main" ? scratch : splitKey(scratch);
      applyToEditor(key, (state) => ({
        changes: { from: state.doc.length, insert: "\nselect 3;" },
      }));

      expect(tabs.confirmClose()).toBeNull();
      expect(useTabsStore.getState().closeRequest?.dirty.map((item) => item.id)).toEqual([
        scratch,
        file,
      ]);
      expect(getEditorState(key)?.doc.toString()).toBe("select 1;\nselect 3;");
    },
  );

  it("still asks about both drafts when a duplicate workspace was omitted from the session", async () => {
    const primary = await connect("p-local-pg");
    const duplicate = await connect("p-local-pg");
    expect(duplicate).not.toBe(primary);
    const q = useTabsStore.getState().newQuery(duplicate);
    editDraft(q, "main", "select 1;");
    editDraft(q, "split", "select 2;");
    const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
    installSessionPersistence();

    expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    await vi.waitFor(() => {
      expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id: q, count: 2 }]);
    });
    expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({ workspaces: [{ tabs: [] }] });
    expect(close).not.toHaveBeenCalled();
  });

  it("closes the window without asking about auto-saved query tabs, but asks about files", async () => {
    const c = await connect("p-local-pg");
    const first = useTabsStore.getState().newQuery(c);
    const second = useTabsStore.getState().newQuery(c);
    seedEditor(first, "");
    applyToEditor(first, () => ({ changes: { from: 0, insert: "select 42;" } }));
    useTabsStore.getState().setDirty(second, true);

    // The window closes after the session write when the only changes are auto-saved drafts.
    const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
    installSessionPersistence();
    expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    expect(useTabsStore.getState().closeRequest).toBeNull();
    await vi.waitFor(() => expect(close).toHaveBeenCalledTimes(1));
    expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({
      workspaces: [{ tabs: [{ sql: "select 42;" }, { sql: "" }] }],
    });
    // A file with unsaved edits still asks.
    useQueryTabsStore.getState().update(second, { filePath: "/q/x.sql" });
    expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    await vi.waitFor(() =>
      expect(useTabsStore.getState().closeRequest?.dirty.map((d) => d.id)).toEqual([second]),
    );
  });

  it.each(["current", "pinned"])(
    "asks about staged edits in the %s result while saving the query draft",
    async (source) => {
      installQueryTabLifecycle();
      installResultsLifecycle();
      installSessionPersistence();
      const c = await connect("p-local-pg");
      const tabs = useTabsStore.getState();
      const q = tabs.newQuery(c);
      const sql = "select * from users;";
      seedEditor(q, "");
      applyToEditor(q, () => ({ changes: { from: 0, insert: sql } }));
      editDraft(q, "split", "select 'scratch';");
      const result = {
        id: resultId(q, 0, 0),
        statementIndex: 0,
        set: 0,
        columns: [],
        done: true,
        truncated: false,
        durationMs: 1,
      };
      updateQueryTab(q, { run: { ...newRun(q, sql, 0), status: "done", results: [result] } });
      resultData.setColumns(result.id, result.columns);
      setResultStaging(q, result.id, (s) => insertRow(s, "new-row", []));
      if (source === "pinned") expect(pinResult(q, result, "Users", sql)).not.toBeNull();

      expect(tabs.requestWindowClose()).toBe(false);
      await vi.waitFor(() =>
        expect(useTabsStore.getState().closeRequest).toMatchObject({
          kind: "window",
          dirty: [{ id: q, count: 1 }],
          total: 1,
        }),
      );
      expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({
        workspaces: [{ tabs: [{ sql, split: { sql: "select 'scratch';" } }] }],
      });
    },
  );

  it.each([false, true])(
    "asks before stopping a running query when its draft is dirty: %s",
    async (dirty) => {
      installQueryTabLifecycle();
      installSessionPersistence();
      const c = await connect("p-local-pg");
      const tabs = useTabsStore.getState();
      const q = tabs.newQuery(c);
      tabs.setDirty(q, dirty);
      editDraft(q, "split", "select 'scratch';");
      updateQueryTab(q, { run: newRun(q, "select 42;", 0) });

      expect(tabs.requestWindowClose()).toBe(false);
      await vi.waitFor(() =>
        expect(useTabsStore.getState().closeRequest).toMatchObject({
          kind: "window",
          dirty: [{ id: q, count: 1, running: true }],
          total: 1,
        }),
      );
    },
  );
});

describe("several workspaces of one profile", () => {
  const stored = (session: Omit<Session, "version">) =>
    ipc.settings.set(SESSION_KEY, { version: SESSION_VERSION, ...session });

  it("reopens each on its own database and shows the one that was on screen", async () => {
    setPref("startupAction", "workspaces");
    await stored({
      activeProfileId: "p-local-pg",
      activeDatabase: "ecommerce_sales",
      workspaces: [
        workspace({
          database: "tabler_dev",
          tabs: [{ kind: "query", title: "Dev", sql: "select 1;", filePath: null, cursor: 0 }],
        }),
        workspace({
          database: "ecommerce_sales",
          tabs: [{ kind: "query", title: "Sales", sql: "select 2;", filePath: null, cursor: 0 }],
          activeTab: 0,
        }),
      ],
    });
    await restoreAtStartup({ qc: new QueryClient(), openProfile, prefsLoaded: async () => {} });
    const { order, byId, activeId } = useConnectionsStore.getState();
    expect(order.map((id) => byId[id]?.info.currentDatabase)).toEqual([
      "tabler_dev",
      "ecommerce_sales",
    ]);
    expect(activeId).toBe(order[1]);
    expect(ofConnection(order[0]!).map((t) => t.title)).toEqual(["Dev"]);
    expect(ofConnection(order[1]!).map((t) => t.title)).toEqual(["Sales"]);
    // Both are saved again, each with its database.
    const session = currentSession();
    expect(session.workspaces.map((w) => [w.database, w.tabs.length])).toEqual([
      ["tabler_dev", 1],
      ["ecommerce_sales", 1],
    ]);
    expect(session.activeDatabase).toBe("ecommerce_sales");
  });
});

describe("a profile's second workspace and reconnects", () => {
  const stored = (session: Omit<Session, "version">) =>
    ipc.settings.set(SESSION_KEY, { version: SESSION_VERSION, ...session });
  const queryTab = (title: string, sql: string): SessionWorkspace["tabs"][number] => ({
    kind: "query",
    title,
    sql,
    filePath: null,
    cursor: 0,
  });

  /** Two closed workspaces of p-local-pg are remembered. */
  async function startWithTwoClosedWorkspaces(qc: QueryClient) {
    await stored({
      activeProfileId: null,
      workspaces: [
        workspace({
          open: false,
          database: "tabler_dev",
          tabs: [queryTab("Dev", "select 1;")],
        }),
        workspace({
          open: false,
          database: "ecommerce_sales",
          tabs: [queryTab("Sales", "select 2;")],
        }),
      ],
    });
    await restoreAtStartup({ qc, openProfile, prefsLoaded: async () => {} });
    expect(useConnectionsStore.getState().order).toEqual([]);
  }

  it("restores the second workspace's remembered tabs and keeps its saved entry", async () => {
    const qc = new QueryClient();
    await startWithTwoClosedWorkspaces(qc);
    const dev = await connect("p-local-pg");
    await vi.waitFor(() => expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]));

    // The open-database action: another workspace of the profile while the first stays open.
    const sales = await connectWorkspace(qc, "p-local-pg", "ecommerce_sales");
    expect(sales).not.toBeNull();
    expect(useConnectionsStore.getState().byId[sales!]?.info.currentDatabase).toBe(
      "ecommerce_sales",
    );
    await vi.waitFor(() => expect(ofConnection(sales!).map((t) => t.title)).toEqual(["Sales"]));
    expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]);

    // Both workspaces are live now and saved with their own tabs.
    const session = currentSession();
    expect(session.workspaces.map((w) => [w.database, w.open, w.tabs.map((t) => t.title)])).toEqual(
      [
        ["tabler_dev", true, ["Dev"]],
        ["ecommerce_sales", true, ["Sales"]],
      ],
    );
  });

  it("a third database opened while the profile is open takes no other workspace's tabs", async () => {
    const qc = new QueryClient();
    await startWithTwoClosedWorkspaces(qc);
    const dev = await connect("p-local-pg");
    await vi.waitFor(() => expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]));

    // A database with no remembered workspace: it starts empty, "Sales" is not for it.
    const analytics = await connectWorkspace(qc, "p-local-pg", "analytics");
    expect(analytics).not.toBeNull();
    expect(useConnectionsStore.getState().byId[analytics!]?.info.currentDatabase).toBe("analytics");
    await flush();
    await flush();
    expect(ofConnection(analytics!)).toEqual([]);
    expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]);
    // "Sales" is still remembered (closed), beside the live workspaces.
    expect(
      currentSession().workspaces.map((w) => [w.database, w.open, w.tabs.map((t) => t.title)]),
    ).toEqual([
      ["tabler_dev", true, ["Dev"]],
      ["analytics", true, []],
      ["ecommerce_sales", false, ["Sales"]],
    ]);

    // So opening its database later still brings its tabs back.
    const sales = await connectWorkspace(qc, "p-local-pg", "ecommerce_sales");
    expect(sales).not.toBeNull();
    await vi.waitFor(() => expect(ofConnection(sales!).map((t) => t.title)).toEqual(["Sales"]));
    expect(ofConnection(analytics!)).toEqual([]);
  });

  it("keeps the second workspace remembered when its connect brings nothing back yet", async () => {
    const qc = new QueryClient();
    await startWithTwoClosedWorkspaces(qc);
    const dev = await connect("p-local-pg");
    await vi.waitFor(() => expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]));
    // The second workspace is still remembered, closed, while only the first is open.
    expect(
      currentSession().workspaces.map((w) => [w.database, w.open, w.tabs.map((t) => t.title)]),
    ).toEqual([
      ["tabler_dev", true, ["Dev"]],
      ["ecommerce_sales", false, ["Sales"]],
    ]);
  });

  it.each(["before", "after"] as const)(
    "recovers a closed workspace when its first file read finishes %s reopening",
    async (finishOldRead) => {
      const qc = new QueryClient();
      const filePath = "/q/interrupted-session-restore.sql";
      const sql = "select 'saved draft';";
      await ipc.files.writeText(filePath, "select 1;");
      const fileRevision = (await ipc.sqlFiles.readHead(filePath, null)).revision!;
      const info = await ipc.sqlFiles.info(filePath);
      const pending = deferred<typeof info>();
      const inspectFile = vi.spyOn(ipc.sqlFiles, "info").mockReturnValueOnce(pending.promise);
      await stored({
        activeProfileId: null,
        workspaces: [
          workspace({
            open: false,
            database: "tabler_dev",
            tabs: [{ kind: "query", title: "Draft", sql, filePath, fileRevision, cursor: 7 }],
          }),
        ],
      });
      await restoreAtStartup({ qc, openProfile, prefsLoaded: async () => {} });

      const first = await connect("p-local-pg");
      expect(inspectFile).toHaveBeenCalledTimes(1);
      expect(ofConnection(first)).toEqual([]);
      snapshotWorkspaceForClose(first);
      useConnectionsStore.getState().remove(first);
      await ipc.connections.disconnect(first);

      const finish = async () => {
        pending.resolve(info);
        await vi.waitFor(() => expect(readFile.mock.calls.length).toBeGreaterThan(0));
        await flush();
      };
      const readFile = vi.spyOn(ipc.sqlFiles, "readHead");
      if (finishOldRead === "before") {
        await finish();
        expect(currentSession().workspaces).toMatchObject([
          { database: "tabler_dev", open: false, tabs: [{ title: "Draft", sql }] },
        ]);
      }

      const second = await connect("p-local-pg");
      try {
        await vi.waitFor(() => expect(ofConnection(second).map((t) => t.title)).toEqual(["Draft"]));
        const restored = ofConnection(second)[0]!;
        expect(restored).toMatchObject({ dirty: true });
        expect(getEditorState(restored.id)?.doc.toString()).toBe(sql);
      } finally {
        if (finishOldRead === "after") await finish();
      }
      expect(ofConnection(first)).toEqual([]);
      expect(currentSession().workspaces).toMatchObject([
        { database: "tabler_dev", open: true, tabs: [{ title: "Draft", sql }] },
      ]);
    },
  );

  it("does not restore again on a reconnect (the old connection is swapped for a new one)", async () => {
    const qc = new QueryClient();
    await startWithTwoClosedWorkspaces(qc);
    const dev = await connect("p-local-pg");
    await vi.waitFor(() => expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]));

    // What the reconnect does: one store update removes the old id and adds the new one.
    const info = await ipc.connections.connect("p-local-pg");
    expect(migrateConnection(dev, info, qc)).toBe(true);
    await flush();
    await flush();
    // The tabs followed; the other workspace's "Sales" did not land on this connection.
    expect(ofConnection(info.connectionId).map((t) => t.title)).toEqual(["Dev"]);
    expect(
      currentSession().workspaces.map((w) => [w.database, w.open, w.tabs.map((t) => t.title)]),
    ).toEqual([
      ["tabler_dev", true, ["Dev"]],
      ["ecommerce_sales", false, ["Sales"]],
    ]);
  });

  it("finishes opening the saved tabs on a replacement connection while the old lookup is pending", async () => {
    const qc = new QueryClient();
    const filePath = "/q/replaced-session-restore.sql";
    const sql = "select 'recovered after reconnect';";
    await ipc.files.writeText(filePath, sql);
    const info = await ipc.sqlFiles.info(filePath);
    const pending = deferred<typeof info>();
    const inspectFile = vi.spyOn(ipc.sqlFiles, "info").mockReturnValueOnce(pending.promise);
    await stored({
      activeProfileId: null,
      workspaces: [
        workspace({
          open: false,
          database: "tabler_dev",
          tabs: [{ kind: "query", title: "Draft", sql: null, filePath, cursor: 0 }],
        }),
        workspace({
          open: false,
          database: "ecommerce_sales",
          tabs: [queryTab("Sales", "select 2;")],
        }),
      ],
    });
    await restoreAtStartup({ qc, openProfile, prefsLoaded: async () => {} });
    const first = await connect("p-local-pg");
    expect(inspectFile).toHaveBeenCalledTimes(1);

    try {
      const sales = await connectWorkspace(qc, "p-local-pg", "ecommerce_sales");
      expect(sales).not.toBeNull();
      await vi.waitFor(() => expect(ofConnection(sales!).map((t) => t.title)).toEqual(["Sales"]));

      const replacement = await ipc.connections.connect("p-local-pg");
      expect(migrateConnection(first, replacement, qc)).toBe(true);
      await vi.waitFor(() =>
        expect(ofConnection(replacement.connectionId).map((t) => t.title)).toEqual(["Draft"]),
      );
      const restored = ofConnection(replacement.connectionId)[0]!;
      expect(getEditorState(restored.id)?.doc.toString()).toBe(sql);
      expect(useConnectionsStore.getState().activeId).toBe(sales);
      expect(useTabsStore.getState().activeId).toBe(ofConnection(sales!)[0]!.id);
    } finally {
      pending.resolve(info);
      await flush();
    }
    expect(ofConnection(first)).toEqual([]);
  });

  it("does not restore twice for a second connection of the same workspace", async () => {
    const qc = new QueryClient();
    await startWithTwoClosedWorkspaces(qc);
    const dev = await connect("p-local-pg");
    await vi.waitFor(() => expect(ofConnection(dev).map((t) => t.title)).toEqual(["Dev"]));

    // Another connection on the same profile and database while the first one is open.
    const again = await connect("p-local-pg");
    await flush();
    await flush();
    expect(ofConnection(again)).toEqual([]);
    expect(currentSession().workspaces.find((w) => w.database === "ecommerce_sales")).toMatchObject(
      { open: false, tabs: [{ title: "Sales" }] },
    );
  });
});

describe("tool tabs in the session", () => {
  let unregister: () => void = () => {};
  beforeEach(() => {
    unregister = registerToolTab<{ schema: string }>("overview-test", {
      component: () => null,
      icon: Gauge,
      title: (p) => `Overview: ${p.schema}`,
      persist: true,
      restore: (raw) =>
        typeof (raw as { schema?: unknown } | null)?.schema === "string"
          ? { schema: (raw as { schema: string }).schema }
          : null,
    });
  });
  afterEach(() => unregister());

  it("are saved when their tool keeps them and reopened with the table tabs", async () => {
    const qc = new QueryClient();
    const c = await connect("p-local-pg");
    useTabsStore.getState().open({
      id: "o1",
      kind: "tool",
      connectionId: c,
      tool: "overview-test",
      title: "Overview: public",
      params: { schema: "public" },
    });
    const saved = currentSession().workspaces[0]!;
    expect(saved.tabs).toEqual([
      {
        kind: "tool",
        tool: "overview-test",
        title: "Overview: public",
        params: { schema: "public" },
      },
    ]);
    useTabsStore.getState().forceClose(["o1"]);
    const result = await restoreWorkspaceTabs(
      qc,
      c,
      {
        ...saved,
        tabs: [
          ...saved.tabs,
          { kind: "tool", tool: "overview-test", title: "Bad", params: { schema: 4 } },
          { kind: "tool", tool: "unknown", title: "Gone", params: null },
        ],
      },
      { tables: true },
    );
    expect(result).toEqual({ restored: 1, skipped: ["Bad", "Gone"] });
    expect(ofConnection(c)).toMatchObject([
      { kind: "tool", tool: "overview-test", params: { schema: "public" } },
    ]);
    // Off the saved database (tables: false) they stay closed.
    useTabsStore.getState().forceClose(ofConnection(c).map((t) => t.id));
    await restoreWorkspaceTabs(qc, c, saved, { tables: false });
    expect(ofConnection(c)).toEqual([]);
  });
});

describe("a window's handoff", () => {
  it.each([true, false])(
    "starts autosave for the moved file only after confirmation (%s)",
    async (accepted) => {
      const filePath = "C:\\qa\\handoff-autosave.sql";
      const original = "select 1;";
      const edited = "select 42;";
      await ipc.sqlFiles.write(filePath, original);
      const { revision } = await ipc.sqlFiles.readHead(filePath, null);
      vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
        profileId: "p-local-pg",
        database: "tabler_dev",
        schema: null,
        tab: {
          kind: "query",
          title: "Moving",
          sql: edited,
          filePath,
          fileRevision: revision,
          cursor: 0,
        },
        moveId: "move-autosave",
      });
      vi.spyOn(ipc.windows, "prepareTabMove").mockResolvedValue(true);
      const confirmation = deferred<boolean>();
      const confirm = vi.spyOn(ipc.windows, "confirmTabMove").mockReturnValue(confirmation.promise);
      const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
      vi.useFakeTimers();
      const moving = openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });
      try {
        await vi.waitFor(() =>
          expect(confirm).toHaveBeenCalledExactlyOnceWith("move-autosave", true),
        );
        const [tab] = useTabsStore.getState().tabs;
        expect(tab).toMatchObject({ kind: "query", dirty: true });
        expect(useWindowShape.getState().preparingTabMove).toBe(true);
        await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS * 2);
        expect(write).not.toHaveBeenCalled();

        confirmation.resolve(accepted);
        await expect(moving).resolves.toBe(accepted ? tab!.connectionId : null);
        await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS);
        if (accepted) {
          expect(write).toHaveBeenCalledExactlyOnceWith(filePath, edited, revision);
          expect(await ipc.sqlFiles.read(filePath)).toBe(edited);
          expect(useTabsStore.getState().tabs[0]).toMatchObject({ kind: "query", dirty: false });
        } else {
          expect(write).not.toHaveBeenCalled();
          expect(await ipc.sqlFiles.read(filePath)).toBe(original);
          expect(useTabsStore.getState().tabs).toEqual([]);
        }
      } finally {
        confirmation.resolve(false);
        await moving;
        resetFileAutoSaveForTests();
        vi.useRealTimers();
      }
    },
  );

  it("keeps a file-backed move inactive until the source accepts it", async () => {
    setPref("autoSaveQueryTabs", "none");
    const filePath = "/q/moving.sql";
    const sql = "select 42;";
    const scratch = "select 'scratch';";
    await ipc.files.writeText(filePath, sql);
    const handoff = {
      profileId: "p-local-pg",
      database: "tabler_dev",
      schema: null,
      tab: {
        kind: "query",
        title: "Moving",
        sql: null,
        filePath,
        cursor: 3,
        split: { sql: scratch, cursor: 8, focused: true },
      },
      moveId: "move-1",
    };
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue(handoff);
    let acceptMove!: (approved: boolean) => void;
    const decision = new Promise<boolean>((resolve) => {
      acceptMove = resolve;
    });
    const ready = vi.spyOn(ipc.windows, "prepareTabMove").mockReturnValue(decision);
    let guardReady!: (ready: boolean) => void;
    const guard = new Promise<boolean>((resolve) => {
      guardReady = resolve;
    });
    const attachGuard = vi.spyOn(unsavedGuard, "ensureNativeUnsavedGuard").mockReturnValue(guard);
    let confirmMove!: (confirmed: boolean) => void;
    const confirmation = new Promise<boolean>((resolve) => {
      confirmMove = resolve;
    });
    const confirm = vi.spyOn(ipc.windows, "confirmTabMove").mockReturnValue(confirmation);
    const editorIds = editorTabIds();
    const originalSplitState = useSplitStore.getState();
    const createQuery = vi.fn();
    const unregister = actions.register("tab.new-query", createQuery);

    try {
      const moving = openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });
      await vi.waitFor(() => expect(ready).toHaveBeenCalledWith("move-1", true));
      expect(useWindowShape.getState().preparingTabMove).toBe(true);
      expect(useTabsStore.getState().tabs).toEqual([]);
      expect(editorTabIds()).toEqual(editorIds);
      expect(useQueryTabsStore.getState().slices).toEqual({});
      expect(useSplitStore.getState()).toBe(originalSplitState);
      expect(attachGuard).not.toHaveBeenCalled();
      expect(confirm).not.toHaveBeenCalled();
      await expect(actions.run("tab.new-query")).resolves.toBe(false);
      expect(createQuery).not.toHaveBeenCalled();

      acceptMove(true);
      await vi.waitFor(() => expect(attachGuard).toHaveBeenCalledOnce());
      expect(confirm).not.toHaveBeenCalled();
      const [tab] = useTabsStore.getState().tabs;
      expect(useWindowShape.getState().preparingTabMove).toBe(true);
      expect(tab).toMatchObject({ kind: "query", title: "Moving" });
      expect(getEditorState(tab!.id)?.doc.toString()).toBe(sql);
      expect(getEditorState(tab!.id)?.selection.main.head).toBe(3);
      expect(getQueryTab(tab!.id).filePath).toBe(filePath);
      expect(isSplitOpen(tab!.id)).toBe(true);
      expect(activeEditorKey(tab!.id)).toBe(splitKey(tab!.id));
      expect(getEditorState(splitKey(tab!.id))?.doc.toString()).toBe(scratch);
      expect(getEditorState(splitKey(tab!.id))?.selection.main.head).toBe(8);
      await expect(actions.run("tab.new-query")).resolves.toBe(false);
      expect(createQuery).not.toHaveBeenCalled();

      guardReady(true);
      await vi.waitFor(() => expect(confirm).toHaveBeenCalledExactlyOnceWith("move-1", true));
      confirmMove(true);
      await expect(moving).resolves.toBe(tab!.connectionId);
      expect(ready).toHaveBeenCalledTimes(1);
      expect(useWindowShape.getState().preparingTabMove).toBe(false);
      const saved = currentSession().workspaces[0]?.tabs[0];
      expect(saved).toMatchObject({ kind: "query", filePath });
      expect(saved).not.toHaveProperty("split");
      await expect(actions.run("tab.new-query")).resolves.toBe(true);
      expect(createQuery).toHaveBeenCalledOnce();
    } finally {
      acceptMove(false);
      guardReady(false);
      confirmMove(false);
      unregister();
    }
  });

  it.each(["missing-file", "bad-connection", "different-database"])(
    "rejects a move destination with a %s without activating it",
    async (cause) => {
      const handoff = {
        profileId: cause === "bad-connection" ? "p-missing" : "p-local-pg",
        database: cause === "different-database" ? "analytics" : "tabler_dev",
        schema: null,
        tab:
          cause === "different-database"
            ? { kind: "query", title: "Draft", sql: "select 42;", filePath: null, cursor: 0 }
            : {
                kind: "query",
                title: "Missing",
                sql: null,
                filePath: "/q/missing.sql",
                cursor: 0,
                split: { sql: "select 'source draft';", cursor: 0, focused: true },
              },
        moveId: "move-2",
      };
      if (cause === "different-database") {
        const otherDatabase = await ipc.connections.connect("p-local-pg");
        vi.spyOn(ipc.connections, "connect").mockResolvedValue(otherDatabase);
      }
      vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue(handoff);
      const ready = vi.spyOn(ipc.windows, "prepareTabMove").mockResolvedValue(false);
      const confirm = vi.spyOn(ipc.windows, "confirmTabMove");
      const editorIds = editorTabIds();

      await expect(
        openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} }),
      ).resolves.toBeNull();
      expect(ready).toHaveBeenCalledExactlyOnceWith("move-2", false);
      expect(confirm).not.toHaveBeenCalled();
      expect(useTabsStore.getState().tabs).toEqual([]);
      expect(editorTabIds()).toEqual(editorIds);
      expect(useConnectionsStore.getState().order).toEqual([]);
      expect(useWindowShape.getState().preparingTabMove).toBe(false);
    },
  );

  it("keeps a ready move unmounted after the source cancels", async () => {
    const handoff = {
      profileId: "p-local-pg",
      database: "tabler_dev",
      schema: null,
      tab: { kind: "query", title: "Draft", sql: "select 42;", filePath: null, cursor: 0 },
      moveId: "move-3",
    };
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue(handoff);
    const ready = vi.spyOn(ipc.windows, "prepareTabMove").mockResolvedValue(false);
    const confirm = vi.spyOn(ipc.windows, "confirmTabMove");
    const editorIds = editorTabIds();

    await expect(
      openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} }),
    ).resolves.toBeNull();
    expect(ready).toHaveBeenCalledExactlyOnceWith("move-3", true);
    expect(confirm).not.toHaveBeenCalled();
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(editorTabIds()).toEqual(editorIds);
    expect(useConnectionsStore.getState().order).toEqual([]);
    expect(useUiStore.getState().view).toBe("launcher");
    expect(useWindowShape.getState().preparingTabMove).toBe(false);
  });

  it("removes only the provisional tab when the final acknowledgement fails", async () => {
    const existingConnection = await connect("p-shop-mysql");
    const existing = useTabsStore.getState().openTable(existingConnection, users);
    const handoff = {
      profileId: "p-local-pg",
      database: "tabler_dev",
      schema: null,
      tab: { kind: "query", title: "Draft", sql: "select 42;", filePath: null, cursor: 0 },
      moveId: "move-4",
    };
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue(handoff);
    vi.spyOn(ipc.windows, "prepareTabMove").mockResolvedValue(true);
    const confirm = vi.spyOn(ipc.windows, "confirmTabMove").mockResolvedValue(false);
    const editorIds = editorTabIds();

    await expect(
      openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} }),
    ).resolves.toBeNull();
    expect(confirm).toHaveBeenCalledExactlyOnceWith("move-4", true);
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([existing]);
    expect(useTabsStore.getState().closed).toEqual([]);
    expect(editorTabIds()).toEqual(editorIds);
    expect(useQueryTabsStore.getState().slices).toEqual({});
    expect(useConnectionsStore.getState().order).toEqual([existingConnection]);
    expect(useWindowShape.getState().preparingTabMove).toBe(false);
  });

  it("reports an unsuccessful activation to the source if the destination changes after readiness", async () => {
    const handoff = {
      profileId: "p-local-pg",
      database: "tabler_dev",
      schema: null,
      tab: { kind: "query", title: "Draft", sql: "select 42;", filePath: null, cursor: 0 },
      moveId: "move-5",
    };
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue(handoff);
    vi.spyOn(ipc.windows, "prepareTabMove").mockImplementation(async () => {
      const { activeId, byId, setInfo } = useConnectionsStore.getState();
      setInfo({ ...byId[activeId!]!.info, currentDatabase: "analytics" });
      return true;
    });
    const confirm = vi.spyOn(ipc.windows, "confirmTabMove").mockResolvedValue(false);
    const editorIds = editorTabIds();

    await expect(
      openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} }),
    ).resolves.toBeNull();
    expect(confirm).toHaveBeenCalledExactlyOnceWith("move-5", false);
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(editorTabIds()).toEqual(editorIds);
    expect(useWindowShape.getState().preparingTabMove).toBe(false);
  });

  it("connects to the handed-over database and rebuilds the moved tab, whatever auto-save says", async () => {
    setPref("autoSaveQueryTabs", "none");
    const finishHandoff = vi.spyOn(ipc.windows, "finishHandoff");
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: "ecommerce_sales",
      schema: "inventory",
      tab: { kind: "query", title: "Moved", sql: "select 42;", filePath: null, cursor: 3 },
    });
    const id = await openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });
    expect(id).not.toBeNull();
    const conn = useConnectionsStore.getState().byId[id!]!;
    expect(conn.info.currentDatabase).toBe("ecommerce_sales");
    expect(conn.currentSchema).toBe("inventory");
    const [tab] = ofConnection(id!);
    expect(tab).toMatchObject({ kind: "query", title: "Moved", dirty: true });
    expect(getEditorState(tab!.id)?.doc.toString()).toBe("select 42;");
    expect(useTabsStore.getState().activeId).toBe(tab!.id);
    expect(finishHandoff).toHaveBeenCalledOnce();
  });

  it("releases a workspace handoff only after its delayed connection fails", async () => {
    const connecting = deferred<void>();
    const connect = vi.spyOn(ipc.connections, "connect").mockImplementation(async () => {
      await connecting.promise;
      throw new Error("Fixture connection refused");
    });
    const finishHandoff = vi.spyOn(ipc.windows, "finishHandoff");
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: null,
      schema: null,
      tab: null,
    });
    const opening = openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });

    try {
      await vi.waitFor(() => expect(connect).toHaveBeenCalledOnce());
      expect(finishHandoff).not.toHaveBeenCalled();
    } finally {
      connecting.resolve();
    }
    await expect(opening).resolves.toBeNull();
    expect(finishHandoff).toHaveBeenCalledOnce();
  });

  it("opens a handed-over tab while the full profile list is loading", async () => {
    const inventory = deferred<Awaited<ReturnType<typeof ipc.profiles.list>>>();
    vi.spyOn(ipc.profiles, "list").mockReturnValue(inventory.promise);
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: "postgres",
      schema: null,
      tab: { kind: "query", title: "Moved", sql: "select 42;", filePath: null, cursor: 3 },
    });
    const qc = new QueryClient();
    // The connection list can be loading independently in the new window.
    const loading = qc.fetchQuery({ queryKey: ["profiles"], queryFn: ipc.profiles.list });
    const opening = openHandoff({ qc, prefsLoaded: async () => {} });

    try {
      await vi.waitFor(() => expect(useTabsStore.getState().tabs[0]?.title).toBe("Moved"));
      expect(await opening).toBe(useConnectionsStore.getState().activeId);
      expect(qc.getQueryState(["profiles"])?.fetchStatus).toBe("fetching");
    } finally {
      inventory.resolve([]);
      await Promise.all([loading, opening]);
    }
  });

  it("shows a handed-over table with the link's filter applied", async () => {
    const row = { ...newFilterRow("id", "eq", "5"), value2: "" };
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: null,
      schema: "public",
      tab: {
        kind: "table",
        table: users,
        view: "table",
        title: "users",
        filters: [row],
        filtersVisible: true,
      },
    });
    const id = await openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });
    const [tab] = ofConnection(id!);
    expect(tab).toMatchObject({ kind: "table", title: "users" });
    expect(useTableTabsStore.getState().slices[tab!.id]).toMatchObject({
      filters: [{ column: "id", op: "eq", value: "5", enabled: true }],
      filtersVisible: true,
      offset: 0,
    });
  });

  it("seeds the destination tab with an explicitly cleared filter bar", async () => {
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: "tabler_dev",
      schema: "public",
      tab: {
        kind: "table",
        table: users,
        view: "table",
        title: "users",
        filters: [],
        filtersVisible: false,
      },
    });

    const id = await openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });
    const [tab] = ofConnection(id!);
    // The regular table mount attempts to seed its remembered state only if no slice exists.
    const slice = useTableTabsStore.getState().ensure(tab!.id, {
      filters: [newFilterRow("id", "eq", "99")],
      filtersVisible: true,
    });
    expect(slice).toMatchObject({ filters: [], filtersVisible: false, offset: 0 });
  });

  it("installs the moved table's explicit sort before the destination mounts", async () => {
    const sort = [
      { column: "email", dir: "desc", nulls: "last" },
      { column: "id", dir: "asc", nulls: null },
    ];
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: "tabler_dev",
      schema: "public",
      tab: {
        kind: "table",
        table: users,
        title: "users",
        filters: [],
        filtersVisible: false,
        sort: [...sort, { column: "invalid", dir: "unknown", nulls: null }],
      },
      moveId: "move-sorted-table",
    });
    vi.spyOn(ipc.windows, "prepareTabMove").mockResolvedValue(true);
    const confirm = vi.spyOn(ipc.windows, "confirmTabMove").mockResolvedValue(true);

    const id = await openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} });
    expect(confirm).toHaveBeenCalledExactlyOnceWith("move-sorted-table", true);
    const [tab] = ofConnection(id!);
    expect(useTableTabsStore.getState().slices[tab!.id]).toMatchObject({
      filters: [],
      filtersVisible: false,
      sort,
      offset: 0,
    });
  });

  it("keeps a linked table on its original target when the new window switches databases", async () => {
    const qc = new QueryClient();
    const row = newFilterRow("id", "eq", "5");
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue({
      profileId: "p-local-pg",
      database: null,
      schema: "public",
      tab: {
        kind: "table",
        table: users,
        view: "table",
        title: "users",
        filters: [row],
        filtersVisible: true,
      },
    });
    const catalog = deferred<Awaited<ReturnType<typeof ipc.schema.schemas>>>();
    const lookup = vi.spyOn(ipc.schema, "schemas").mockReturnValueOnce(catalog.promise);

    const opening = openHandoff({ qc, prefsLoaded: async () => {} });
    await vi.waitFor(() => expect(lookup).toHaveBeenCalledTimes(1), { timeout: 5_000 });
    const id = useConnectionsStore.getState().activeId!;
    try {
      expect(await switchDatabase(qc, id, "postgres")).toBe(true);
    } finally {
      catalog.resolve([{ name: "public", isDefault: true }]);
      await opening;
    }

    expect(useConnectionsStore.getState().byId[id]?.info.currentDatabase).toBe("postgres");
    expect(ofConnection(id)).toEqual([]);
    expect(useTableTabsStore.getState().slices).toEqual({});
  });

  it("opens nothing for an empty window", async () => {
    vi.spyOn(ipc.windows, "takeHandoff").mockResolvedValue(null);
    await expect(
      openHandoff({ qc: new QueryClient(), prefsLoaded: async () => {} }),
    ).resolves.toBeNull();
    expect(useConnectionsStore.getState().order).toEqual([]);
  });
});

describe("another window keeps the session once the main one closed", () => {
  const stored = (session: Omit<Session, "version">) =>
    ipc.settings.set(SESSION_KEY, { version: SESSION_VERSION, ...session });

  afterEach(() => {
    mockSessionOwner.label = "main";
    resetWindowLabelForTests();
  });

  it("keeps the closed window's workspaces remembered but closed, and its own live", async () => {
    // What the main window wrote as it closed.
    await stored({
      activeProfileId: "p-shop-mysql",
      workspaces: [workspace({ profileId: "p-shop-mysql" }), workspace({ open: false })],
    });
    const c = await connect("p-sample-sqlite");
    useTabsStore.getState().newQuery(c);
    const qc = new QueryClient();
    await expect(adoptSession(qc)).resolves.toBe(true);
    // Once per window.
    await expect(adoptSession(qc)).resolves.toBe(false);
    await flushSession();
    const saved = (await ipc.settings.get())[SESSION_KEY] as Session;
    expect(saved.workspaces.map((w) => [w.profileId, w.open])).toEqual([
      ["p-sample-sqlite", true],
      ["p-shop-mysql", false],
      ["p-local-pg", false],
    ]);
    expect(saved.activeProfileId).toBe("p-sample-sqlite");
  });

  it("keeps saving when session ownership changes before the event listener is ready", async () => {
    await stored({
      activeProfileId: "p-local-pg",
      workspaces: [
        workspace({
          tabs: [
            { kind: "query", title: "Previous draft", sql: "select 1;", filePath: null, cursor: 0 },
          ],
        }),
      ],
    });
    const c = await connect("p-sample-sqlite");
    useTabsStore.getState().newQuery(c);
    resetWindowLabelForTests();
    vi.spyOn(ipc.windows, "label").mockResolvedValue("w-2");
    vi.spyOn(ipc.windows, "isSessionOwner").mockImplementation(
      async () => mockSessionOwner.label === "w-2",
    );
    const registration = deferred<void>();
    const listen = events.listenWindowEvent;
    const pendingListener = vi
      .spyOn(events, "listenWindowEvent")
      .mockImplementationOnce(async (name, handler) => {
        await registration.promise;
        return listen(name, handler);
      });
    const uninstall = installSessionOwnership(new QueryClient());
    try {
      await flush();
      mockSessionOwner.label = "w-2";
      mockEmit("window:session-owner", null);
      registration.resolve();
      await pendingListener.mock.results[0]?.value;
      await vi.waitFor(async () => {
        await flushSession();
        const saved = (await ipc.settings.get())[SESSION_KEY] as Session;
        expect(saved.activeProfileId).toBe("p-sample-sqlite");
        expect(saved.workspaces).toMatchObject([
          { profileId: "p-sample-sqlite", open: true, tabs: [{ title: "Query 1" }] },
          { profileId: "p-local-pg", open: false, tabs: [{ title: "Previous draft" }] },
        ]);
      });
    } finally {
      uninstall();
    }
  });

  it("takes over when told, or at startup when the backend says it is the keeper", async () => {
    await stored({ activeProfileId: null, workspaces: [workspace({ profileId: "p-shop-mysql" })] });
    const qc = new QueryClient();
    // The main window (this test's) is not told anything at startup: it restores itself.
    const owner = vi.spyOn(ipc.windows, "isSessionOwner");
    const uninstall = installSessionOwnership(qc);
    await vi.waitFor(() => expect(owner).not.toHaveBeenCalled());
    await connect("p-local-pg");
    await vi.waitFor(async () => {
      // Told once its listener is up (adopting twice is a no-op).
      mockEmit("window:session-owner", null);
      await flushSession();
      const saved = (await ipc.settings.get())[SESSION_KEY] as Session;
      expect(saved.workspaces.map((w) => [w.profileId, w.open])).toEqual([
        ["p-local-pg", true],
        ["p-shop-mysql", false],
      ]);
    });
    uninstall();

    // A window opened later that the backend names the keeper adopts it at startup.
    resetSessionForTests();
    resetSessionRestoreForTests();
    resetWindowLabelForTests();
    vi.spyOn(ipc.windows, "label").mockResolvedValue("w-2");
    mockSessionOwner.label = "w-2";
    owner.mockResolvedValue(true);
    const again = installSessionOwnership(qc);
    await vi.waitFor(() => expect(owner).toHaveBeenCalled());
    await vi.waitFor(async () => {
      await flushSession();
      const saved = (await ipc.settings.get())[SESSION_KEY] as Session;
      expect(saved.workspaces.every((w) => !w.open || w.profileId === "p-local-pg")).toBe(true);
      expect(saved.workspaces.some((w) => w.profileId === "p-shop-mysql")).toBe(true);
    });
    again();
  });
});
