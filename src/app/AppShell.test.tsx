import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getEditorState, getEditorView, seedEditor } from "@/features/editor/editorStates";
import { createBoard } from "@/features/metrics/store";
import { openItemOverview } from "@/features/objects/store";
import { actions } from "@/features/palette/actions";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { MRU_STORAGE_KEY, readMru } from "@/features/palette/mru";
import { usePaletteStore } from "@/features/palette/store";
import { resetSavedQueriesStore, useSavedQueriesStore } from "@/features/queries/store";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { pendingCount } from "@/features/staging/model";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore } from "@/stores/connections";
import { mostRecentlyClosedWorkspace } from "@/stores/sessionPersist";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { useWindowShape } from "@/stores/windowShape";
import { AppShell } from "./AppShell";

vi.mock("@/features/tabs/SessionHost", () => ({ SessionHost: () => null }));
vi.mock("./WindowShapeHost", () => ({ WindowShapeHost: () => null }));

// CodeMirror measures the selection using browser layout APIs that jsdom does not implement.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();
Element.prototype.scrollIntoView ??= () => {};

afterEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null });
  usePaletteStore.getState().setOpen(false);
  useWindowShape.setState({ shape: null });
  useUiStore.setState({ view: "launcher" });
  vi.restoreAllMocks();
});

function WorkspaceWithShortcuts() {
  useDefaultActions();
  return (
    <KeyboardProvider>
      <AppShell />
    </KeyboardProvider>
  );
}

it("switches between metrics and the existing database tabs from the workspace rail", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const connection = await ipc.connections.connect("p-local-pg");
  const { connectionId } = connection;
  useConnectionsStore.getState().add(connection);
  const tabId = useTabsStore.getState().newQuery(connectionId);
  useTabsStore.getState().rename(tabId, "Database query");
  useUiStore.setState({ view: "workspace" });
  const board = await createBoard(connection.profileId, "Workspace test board");
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  try {
    const rail = within(screen.getByRole("navigation", { name: "Open connections" }));
    const metrics = rail.getByRole("button", { name: "Metrics Boards" });
    const database = rail.getByRole("button", { name: /Local Postgres/ });
    expect(screen.getByRole("tab", { name: "Database query", selected: true })).toBeVisible();
    fireEvent.click(metrics);

    const workspace = screen.getByRole("main", { name: "Metrics Board" });
    expect(screen.queryByRole("tab", { name: "Database query" })).toBeNull();
    expect(metrics).toHaveAttribute("aria-current", "true");
    expect(database).not.toHaveAttribute("aria-current");
    fireEvent.click(await within(workspace).findByRole("button", { name: /Sales overview/ }));
    await waitFor(() => expect(document.title).toBe("Sales overview"));
    fireEvent.click(within(workspace).getByRole("button", { name: board.name }));
    await waitFor(() => expect(document.title).toBe(board.name));
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([tabId]);

    fireEvent.click(database);
    expect(database).toHaveAttribute("aria-current", "true");
    expect(screen.queryByRole("main", { name: "Metrics Board" })).toBeNull();
    expect(screen.getByRole("tab", { name: "Database query", selected: true })).toBeVisible();
    await waitFor(() => expect(document.title).toContain("SQL Query"));
    fireEvent.click(metrics);
    expect(screen.getByRole("button", { name: board.name, pressed: true })).toBeVisible();
    await waitFor(() => expect(document.title).toBe(board.name));
  } finally {
    unmount();
    await ipc.metrics.deleteBoard(board.id);
    await ipc.connections.disconnect(connectionId);
    qc.clear();
  }
});

it("shows the fallback database tabs after disconnecting the active metrics connection", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const [fallback, current] = await Promise.all([
    ipc.connections.connect("p-local-pg"),
    ipc.connections.connect("p-shop-mysql"),
  ]);
  const stopSync = installActiveSync();
  const connections = useConnectionsStore.getState();
  connections.add(fallback);
  const tab = useTabsStore.getState().newQuery(fallback.connectionId);
  useTabsStore.getState().rename(tab, "Fallback query");
  connections.add(current);
  useTabsStore.getState().newQuery(current.connectionId);
  useUiStore.setState({ view: "workspace" });
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  try {
    await act(() => actions.run("metrics.open"));
    expect(screen.getByRole("main", { name: "Metrics Board" })).toBeVisible();
    const rail = within(screen.getByRole("navigation", { name: "Open connections" }));
    fireEvent.contextMenu(rail.getByRole("button", { name: /Shop MySQL/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    await waitFor(() =>
      expect(useConnectionsStore.getState().order).toEqual([fallback.connectionId]),
    );
    expect(useConnectionsStore.getState().activeId).toBe(fallback.connectionId);
    expect(useUiStore.getState().view).toBe("workspace");
    expect(screen.getByRole("tab", { name: "Fallback query", selected: true })).toBeVisible();
  } finally {
    unmount();
    stopSync();
    await ipc.connections.disconnect(fallback.connectionId);
    qc.clear();
  }
});

it("keeps an invalid cell draft during Items search and stages it after correction", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const connection = await ipc.connections.connect("p-local-pg");
  const { connectionId } = connection;
  useConnectionsStore.getState().add(connection);
  useConnectionsStore.getState().setCurrentSchema(connectionId, "public");
  const tabs = useTabsStore.getState();
  const tabId = tabs.openTable(connectionId, { schema: "public", name: "users" });
  useUiStore.setState({ view: "workspace", sidebarOpen: true });
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
    (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
  );
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  try {
    const email = await screen.findByText("ayu0@example.com");
    const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.pointerUp(cell, { button: 0 });
    fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter", code: "Enter" });
    const editor = screen.getByRole("textbox", { name: "Edit id" });
    const search = screen.getByRole("textbox", { name: "Search for item" });
    const openSearch = () =>
      fireEvent.keyDown(editor, {
        key: "F",
        code: "KeyF",
        ctrlKey: !isMac,
        metaKey: isMac,
        shiftKey: true,
      });
    const openFirstMatch = () => fireEvent.keyDown(search, { key: "Enter", code: "Enter" });

    fireEvent.change(editor, { target: { value: "invalid draft" } });
    expect(editor).toHaveFocus();
    openSearch();
    expect(search).toHaveFocus();
    expect(editor).toBeInTheDocument();

    fireEvent.change(search, { target: { value: "^qa_no_such_table$" } });
    openFirstMatch();
    expect(search).toHaveFocus();
    expect(useTabsStore.getState().activeId).toBe(tabId);

    fireEvent.change(search, { target: { value: "^posts$" } });
    const sidebar = within(screen.getByRole("complementary", { name: "Database sidebar" }));
    await sidebar.findByText("posts", { exact: true });
    openFirstMatch();
    expect(useTabsStore.getState().activeId).toBe(tabId);
    expect(editor).toHaveValue("invalid draft");
    expect(editor).toHaveAttribute("aria-invalid", "true");
    expect(editor).toHaveFocus();

    fireEvent.change(editor, { target: { value: "216" } });
    openSearch();
    expect(search).toHaveFocus();
    expect(search).toHaveValue("^posts$");
    openFirstMatch();
    expect(screen.getByRole("tab", { name: "public.posts", selected: true })).toBeVisible();
    const staging = useTableTabsStore.getState().slices[tabId]!.staging;
    expect(pendingCount(staging)).toBe(1);
    expect([...staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
  } finally {
    unmount();
    size.forEach((mock) => mock.mockRestore());
    await ipc.connections.disconnect(connectionId);
    qc.clear();
  }
});

it("returns keyboard focus to an existing grid when opening its profile from Connection Manager", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const table = await ipc.connections.connect("p-local-pg");
  const other = await ipc.connections.connect("p-shop-mysql");
  const stopSync = installActiveSync();
  const connections = useConnectionsStore.getState();
  connections.add(table);
  connections.add(other);
  connections.setCurrentSchema(table.connectionId, "public");
  const tabs = useTabsStore.getState();
  const tableId = tabs.openTable(table.connectionId, { schema: "public", name: "users" });
  tabs.newQuery(other.connectionId);
  useUiStore.setState({ view: "workspace" });
  const connect = vi.spyOn(ipc.connections, "connect");
  const { container, unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  try {
    for (let visit = 0; visit < 2; visit++) {
      await act(() => actions.run("ui.launcher"));
      const search = await screen.findByRole("textbox", { name: "Search connections" });
      act(() => search.focus());
      fireEvent.change(search, { target: { value: "Local Postgres" } });
      await screen.findByRole("option", { name: /Local Postgres/, selected: true });
      fireEvent.keyDown(search, { key: "Enter", code: "Enter" });

      expect(useConnectionsStore.getState().activeId).toBe(table.connectionId);
      expect(useTabsStore.getState().activeId).toBe(tableId);
      expect(connect).not.toHaveBeenCalled();
      const grid = await waitFor(() => {
        const surface = container.querySelector('[data-scope="grid"]');
        expect(surface).toBeInTheDocument();
        return surface;
      });
      await waitFor(() => expect(grid).toHaveFocus());
    }
  } finally {
    unmount();
    stopSync();
    await Promise.all(
      [table, other].map(({ connectionId }) => ipc.connections.disconnect(connectionId)),
    );
    qc.clear();
  }
});

it("guards the saved query's Open and Run shortcuts from an unstaged cell draft", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const connection = await ipc.connections.connect("p-local-pg");
  const { connectionId, profileId } = connection;
  useConnectionsStore.getState().add(connection);
  useConnectionsStore.getState().setCurrentSchema(connectionId, "public");
  const tabId = useTabsStore.getState().openTable(connectionId, {
    schema: "public",
    name: "users",
  });
  useUiStore.setState({ view: "workspace" });
  const saved = {
    id: "qa-saved-query-cell-draft",
    name: "QA saved query for cell draft",
    sql: "SELECT 707;",
    profileId,
    keyword: null,
    folderId: null,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  useSavedQueriesStore.setState({ loaded: true, queries: [saved] });
  const previousMru = localStorage.getItem(MRU_STORAGE_KEY);
  localStorage.removeItem(MRU_STORAGE_KEY);
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
    (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
  );
  const run = vi.spyOn(ipc.query, "run");
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  try {
    const email = await screen.findByText("ayu0@example.com");
    const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
    fireEvent.pointerDown(cell, { button: 0 });
    fireEvent.pointerUp(cell, { button: 0 });
    fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter", code: "Enter" });
    const editor = screen.getByRole("textbox", { name: "Edit id" });
    const chooseSavedQuery = async (runQuery = false) => {
      fireEvent.keyDown(editor, { key: "p", code: "KeyP", ctrlKey: !isMac, metaKey: isMac });
      const palette = await screen.findByRole("combobox");
      expect(palette).toHaveFocus();
      expect(editor).toBeInTheDocument();
      fireEvent.change(palette, { target: { value: saved.name } });
      await screen.findByRole("option", { name: /^QA saved query for cell draft/ });
      fireEvent.keyDown(palette, {
        key: "Enter",
        code: "Enter",
        ctrlKey: runQuery && !isMac,
        metaKey: runQuery && isMac,
      });
      await waitFor(() => expect(palette).not.toBeInTheDocument());
    };

    for (const runQuery of [false, true]) {
      const invalid = runQuery ? "invalid for Run" : "invalid for Open";
      fireEvent.change(editor, { target: { value: invalid } });
      expect(editor).toHaveFocus();
      await chooseSavedQuery(runQuery);
      await waitFor(() => expect(editor).toHaveAttribute("aria-invalid", "true"));
      expect(useTabsStore.getState().activeId).toBe(tabId);
      expect(screen.queryByRole("tab", { name: saved.name })).not.toBeInTheDocument();
      expect(editor).toHaveFocus();
      expect(editor).toHaveValue(invalid);
      expect(run).not.toHaveBeenCalled();
      expect(readMru()).not.toContain(`query:${saved.id}`);
    }

    fireEvent.change(editor, { target: { value: "216" } });
    await chooseSavedQuery();
    await screen.findByRole("tab", { name: saved.name, selected: true });
    const staging = useTableTabsStore.getState().slices[tabId]!.staging;
    expect(pendingCount(staging)).toBe(1);
    expect([...staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
    expect(run).not.toHaveBeenCalled();
    expect(readMru()).toContain(`query:${saved.id}`);
  } finally {
    unmount();
    resetSavedQueriesStore();
    if (previousMru === null) localStorage.removeItem(MRU_STORAGE_KEY);
    else localStorage.setItem(MRU_STORAGE_KEY, previousMru);
    size.forEach((mock) => mock.mockRestore());
    await ipc.connections.disconnect(connectionId);
    qc.clear();
  }
});

it("blocks new query drafts during Disconnect and opens them on the next session", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const original = await ipc.connections.connect("p-local-pg");
  const { connectionId } = original;
  useConnectionsStore.getState().add(original);
  const query = useTabsStore.getState().newQuery(connectionId);
  const sql = "select 'retained on reconnect';";
  seedEditor(query, sql, { dialect: "postgres" });
  useUiStore.setState({ view: "workspace" });
  let finish!: () => void;
  const pending = new Promise<void>((resolve) => (finish = resolve));
  const disconnect = ipc.connections.disconnect;
  const close = vi.spyOn(ipc.connections, "disconnect").mockImplementationOnce(async (id) => {
    await pending;
    await disconnect(id);
  });
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const newQuery = () =>
    fireEvent.keyDown(document.body, { key: "t", code: "KeyT", ctrlKey: !isMac, metaKey: isMac });

  try {
    await act(() => actions.run("connection.disconnect"));
    await waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(connectionId));
    newQuery();
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(screen.getByText("Disconnecting…", { selector: '[role="status"]' })).toBeVisible();
    expect(screen.getByRole("button", { name: "New query" })).toBeDisabled();

    expect(mostRecentlyClosedWorkspace()?.tabs).toMatchObject([{ kind: "query", sql }]);
    await act(() => actions.run("connection.disconnect"));
    expect(mostRecentlyClosedWorkspace()?.tabs).toMatchObject([{ kind: "query", sql }]);

    finish();
    const list = await screen.findByRole("listbox", { name: "Connections" });
    fireEvent.doubleClick(
      (await within(list).findByText("Local Postgres")).closest('[role="option"]')!,
    );
    await waitFor(() => {
      const active = useConnectionsStore.getState().activeId;
      expect(active).not.toBeNull();
      expect(active).not.toBe(connectionId);
    });
    newQuery();
    expect(useTabsStore.getState().tabs).toMatchObject([
      { kind: "query", connectionId: useConnectionsStore.getState().activeId },
    ]);
  } finally {
    finish();
    await waitFor(() => expect(useConnectionsStore.getState().disconnecting).toEqual([]));
    unmount();
    const newId = useConnectionsStore.getState().activeId;
    if (newId && newId !== connectionId) await disconnect(newId);
    qc.clear();
  }
});

it("returns to a usable workspace with its draft while another Disconnect still waits", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const [ready, current, closing] = await Promise.all([
    ipc.connections.connect("p-local-pg"),
    ipc.connections.connect("p-shop-mysql"),
    ipc.connections.connect("p-sample-sqlite"),
  ]);
  const stopSync = installActiveSync();
  const connections = useConnectionsStore.getState();
  connections.add(ready);
  const tab = useTabsStore.getState().newQuery(ready.connectionId);
  const draft = "select 'keep this workspace draft';";
  seedEditor(tab, draft, { dialect: "postgres" });
  useTabsStore.getState().setDirty(tab, true);
  connections.add(current);
  connections.add(closing, { activate: false });
  useUiStore.setState({ view: "workspace" });
  const disconnect = ipc.connections.disconnect;
  let finish!: () => void;
  const held = new Promise<void>((resolve) => (finish = resolve));
  const close = vi.spyOn(ipc.connections, "disconnect").mockImplementation(async (id) => {
    if (id === closing.connectionId) await held;
    await disconnect(id);
  });
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <WorkspaceWithShortcuts />
      </TooltipProvider>
    </QueryClientProvider>,
  );

  try {
    const rail = within(screen.getByRole("navigation", { name: "Open connections" }));
    fireEvent.contextMenu(rail.getByRole("button", { name: /Tabler Sample/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    await waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(closing.connectionId));
    expect(useConnectionsStore.getState().activeId).toBe(current.connectionId);

    await act(() => actions.run("connection.disconnect"));
    await waitFor(() =>
      expect(useConnectionsStore.getState().byId[current.connectionId]).toBeUndefined(),
    );
    expect(useConnectionsStore.getState().disconnecting).toEqual([closing.connectionId]);
    expect(useConnectionsStore.getState().activeId).toBe(ready.connectionId);
    expect(useTabsStore.getState().activeId).toBe(tab);
    expect(screen.queryByText("Disconnecting…", { selector: '[role="status"]' })).toBeNull();
    await waitFor(() => expect(getEditorView(tab)?.contentDOM).toBeVisible());
    expect(getEditorView(tab)?.state.doc.toString()).toBe(draft);

    finish();
    await waitFor(() => expect(useConnectionsStore.getState().disconnecting).toEqual([]));
    expect(useConnectionsStore.getState().activeId).toBe(ready.connectionId);
    expect(getEditorView(tab)?.state.doc.toString()).toBe(draft);
  } finally {
    finish();
    await waitFor(() => expect(useConnectionsStore.getState().disconnecting).toEqual([]));
    unmount();
    stopSync();
    await Promise.all(
      [ready, current, closing].map(({ connectionId }) => disconnect(connectionId)),
    );
    qc.clear();
  }
});

it("loads the Item Overview tool from the workspace shell", async () => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const info = await ipc.connections.connect("p-local-pg");
  const load = vi.spyOn(ipc.objects, "overview").mockResolvedValue([]);
  useConnectionsStore.getState().add(info);
  openItemOverview({ connectionId: info.connectionId, dialect: "postgres", schema: "public" });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <AppShell />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "Item Overview" })).toBeVisible();
  expect(load).toHaveBeenCalledWith(info.connectionId, "public");
});

it.each(["editor", "another control"])(
  "keeps focus on %s after a database switch fails",
  async (focus) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const info = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(info);
    useUiStore.setState({ view: "workspace" });
    const query = useTabsStore.getState().newQuery(info.connectionId);
    const draft = "select 'keep this draft';";
    seedEditor(query, draft, { dialect: "postgres" });
    useTabsStore.getState().setDirty(query, true);
    let rejectSwitch!: (error: Error) => void;
    vi.spyOn(ipc.connections, "switchDatabase").mockReturnValueOnce(
      new Promise<ConnectionInfo>((_resolve, reject) => {
        rejectSwitch = reject;
      }),
    );
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <AppShell />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(actions.has("query.open")).toBe(true));
    const editor = getEditorView(query)!;
    const surface = editor.contentDOM;
    const other = screen.getByRole("button", { name: "Toggle sidebar" });
    act(() => editor.focus());
    expect(surface).toHaveFocus();

    let result!: Promise<boolean>;
    act(() => {
      result = switchDatabase(qc, info.connectionId, "ecommerce_sales");
      useTabsStore.getState().confirmClose();
    });
    expect(await screen.findByText("Switching database…")).toHaveAttribute("role", "status");
    expect(surface.closest("[inert]")).toBeInTheDocument();
    expect(actions.has("query.open")).toBe(false);
    // jsdom does not remove focus when the workspace becomes inert.
    act(() => {
      surface.blur();
      if (focus === "another control") other.focus();
    });
    await act(async () => {
      rejectSwitch(new Error("The fixture database is unavailable"));
      await expect(result).resolves.toBe(false);
    });

    expect(screen.queryByText("Switching database…")).toBeNull();
    expect(document.querySelector(".cm-content")).toBe(surface);
    expect(surface.closest("[inert]")).toBeNull();
    expect(actions.has("query.open")).toBe(true);
    expect(getEditorState(query)?.doc.toString()).toBe(draft);
    if (focus === "editor") await waitFor(() => expect(surface).toHaveFocus());
    else {
      await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
      expect(other).toHaveFocus();
    }
  },
);

it.each(["the database picker", "another control"])(
  "keeps keyboard focus on %s after switching in the current workspace",
  async (focus) => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const info = await ipc.connections.connect("p-local-pg");
    const target = "ecommerce_sales";
    useConnectionsStore.getState().add(info);
    useUiStore.setState({ view: "workspace" });
    const query = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(query, "SELECT 1;", { dialect: "postgres" });
    vi.spyOn(ipc.schema, "databases").mockResolvedValue([
      { name: target, owner: null, encoding: "UTF8", isCurrent: false },
    ]);
    let finishSwitch!: (connection: ConnectionInfo) => void;
    const nativeSwitch = vi.spyOn(ipc.connections, "switchDatabase").mockReturnValueOnce(
      new Promise<ConnectionInfo>((resolve) => {
        finishSwitch = resolve;
      }),
    );
    const { unmount } = render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <WorkspaceWithShortcuts />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    try {
      await screen.findByRole("textbox", { name: "SQL editor" });
      const editor = getEditorView(query)!;
      const picker = screen.getByRole("button", { name: "Open database" });
      const other = screen.getByRole("button", { name: "Toggle sidebar" });
      act(() => editor.focus());
      await act(async () => {
        await actions.run("palette.databases");
      });
      const destination = await screen.findByRole("option", { name: new RegExp(target) });
      fireEvent.contextMenu(destination);
      fireEvent.click(screen.getByRole("menuitem", { name: "Open in Current Workspace" }));
      await waitFor(() =>
        expect(nativeSwitch).toHaveBeenCalledExactlyOnceWith(info.connectionId, target),
      );
      if (focus === "another control") act(() => other.focus());

      await act(async () => finishSwitch({ ...info, currentDatabase: target }));

      expect(editor.contentDOM).not.toBeInTheDocument();
      expect(useConnectionsStore.getState().byId[info.connectionId]?.info.currentDatabase).toBe(
        target,
      );
      if (focus === "the database picker") await waitFor(() => expect(picker).toHaveFocus());
      else {
        await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        expect(other).toHaveFocus();
      }
    } finally {
      finishSwitch({ ...info, currentDatabase: target });
      unmount();
      await ipc.connections.disconnect(info.connectionId);
      qc.clear();
    }
  },
);
