import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import * as controller from "@/features/editor/controller";
import { getEditorState, seedEditor } from "@/features/editor/editorStates";
import { closeImport, openImport, useImportStore } from "@/features/import/store";
import { useLockStore } from "@/features/lock/store";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { resetMockSavedQueries } from "@/lib/ipc/mock/queries";
import { REVEAL_LABEL } from "@/lib/platform";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { closeSavedQueryDialog, openAddToQueries, useSavedQueryDialogStore } from "./dialogStore";
import { COLLAPSED_FOLDERS_KEY, QueriesPane } from "./QueriesPane";
import { QueriesHost } from "./QueriesHost";
import { resetSavedQueriesStore, useSavedQueriesStore } from "./store";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

// The mock library (src/lib/ipc/mock/queries.ts), as Local Postgres sees it:
//   Maintenance/  Active sessions            (Local Postgres only)
//                 Table sizes (MySQL)        (Shop MySQL only: hidden here)
//   Reports/      Posts per user  [ppu]      (Local Postgres only)
//                 User by id      [uid]
//   Recent users  [recent]
function connection(): OpenConnection {
  const info: ConnectionInfo = {
    connectionId: "c1",
    profileId: "p-local-pg",
    name: "Local Postgres",
    color: null,
    driver: "postgres",
    serverVersion: "17.6",
    currentDatabase: "tabler_dev",
    currentUser: "tabler",
    tunnel: null,
    readOnly: false,
  };
  return { info, status: "connected", message: null, currentSchema: "public" };
}

function setup() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <QueriesPane connection={connection()} />
      <QueriesHost />
    </QueryClientProvider>,
  );
  // The first render of a file pays for loading the menus and dialogs: allow it some time.
  const row = async (name: string) => screen.findByRole("treeitem", { name }, { timeout: 5000 });
  const names = () => screen.queryAllByRole("treeitem").map((r) => r.getAttribute("aria-label"));
  return { row, names };
}

/** A DataTransfer stand-in (jsdom has none). */
function dataTransfer() {
  const data = new Map<string, string>();
  return {
    setData: (type: string, value: string) => void data.set(type, value),
    getData: (type: string) => data.get(type) ?? "",
    get types() {
      return [...data.keys()];
    },
    dropEffect: "none",
    effectAllowed: "all",
  };
}

const tabs = () => useTabsStore.getState().tabs;

beforeEach(() => {
  closeImport();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useUiStore.setState({ view: "workspace" });
  useLockStore.setState({ status: "unlocked", lockCount: 0 });
  closeSavedQueryDialog();
  resetMockSavedQueries();
  resetSavedQueriesStore();
  resetPrefsForTests();
  localStorage.removeItem(COLLAPSED_FOLDERS_KEY);
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    closeRequest: null,
    queryCounter: 0,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

describe("QueriesPane", () => {
  it("lists folders, then queries, of this connection and of every connection", async () => {
    const { row, names } = setup();
    await row("Recent users");
    expect(names()).toEqual([
      "Maintenance",
      "Active sessions",
      "Reports",
      "Posts per user",
      "User by id",
      "Recent users",
    ]);
    // Counts what the folder holds for this connection; keywords show next to the name.
    expect(within(await row("Maintenance")).getByText("1")).toBeInTheDocument();
    expect(within(await row("Recent users")).getByText("recent")).toBeInTheDocument();
  });

  it("collapses and expands folders, and remembers it", async () => {
    const { row, names } = setup();
    fireEvent.click(await row("Reports"));
    expect(names()).not.toContain("Posts per user");
    expect((await row("Reports")).getAttribute("aria-expanded")).toBe("false");
    expect(JSON.parse(localStorage.getItem(COLLAPSED_FOLDERS_KEY)!)).toEqual(["f-reports"]);
    fireEvent.keyDown(await row("Reports"), { key: "ArrowRight" });
    expect(names()).toContain("Posts per user");
  });

  it("moves right only to an actual child of an expanded folder", async () => {
    const list = ipc.savedQueries.list;
    vi.spyOn(ipc.savedQueries, "list").mockImplementation(async () => {
      const library = await list();
      return {
        ...library,
        folders: [
          { id: "f-empty", name: "Empty", parentId: null, createdAt: "2026-12-08T00:00:00Z" },
          ...library.folders,
        ],
      };
    });
    const { row } = setup();
    const empty = await row("Empty");
    act(() => empty.focus());
    fireEvent.keyDown(empty, { key: "ArrowRight" });
    expect(empty).toHaveFocus();

    const reports = await row("Reports");
    act(() => reports.focus());
    fireEvent.keyDown(reports, { key: "ArrowRight" });
    expect(await row("Posts per user")).toHaveFocus();
  });

  it("searches names, keywords and SQL, opening the folders of the matches", async () => {
    const { row, names } = setup();
    fireEvent.click(await row("Reports"));
    fireEvent.change(screen.getByRole("textbox", { name: "Search queries" }), {
      target: { value: "uid" },
    });
    expect(names()).toEqual(["Reports", "User by id"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search queries" }), {
      target: { value: "pg_stat" },
    });
    expect(names()).toEqual(["Maintenance", "Active sessions"]);
    fireEvent.change(screen.getByRole("textbox", { name: "Search queries" }), {
      target: { value: "nothing like it" },
    });
    expect(screen.getByText("No matches")).toBeInTheDocument();
  });

  it("runs a query in a new tab on double-click", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const { row } = setup();
    fireEvent.doubleClick(await row("Recent users"));
    expect(tabs()).toHaveLength(1);
    const tab = tabs()[0]!;
    expect(tab.title).toBe("Recent users");
    expect(getEditorState(tab.id)?.doc.toString()).toContain("from users");
    expect(run).toHaveBeenCalledWith(tab.id, "auto", expect.any(Object));
  });

  it.each([false, true])(
    "runs a saved query only on a fresh Enter (with Ctrl: %s)",
    async (ctrlKey) => {
      const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
      const { row } = setup();
      const query = await row("Recent users");
      fireEvent.keyDown(query, { key: "Enter", ctrlKey, isComposing: true });
      fireEvent.keyDown(query, { key: "Enter", ctrlKey, repeat: true });
      expect(tabs()).toHaveLength(0);
      expect(run).not.toHaveBeenCalled();

      fireEvent.keyDown(query, { key: "Enter", ctrlKey });
      fireEvent.keyDown(query, { key: "Enter", ctrlKey, repeat: true });
      expect(tabs()).toHaveLength(1);
      expect(run).toHaveBeenCalledExactlyOnceWith(tabs()[0]!.id, "auto", expect.any(Object));
    },
  );

  it("inserts into the SQL editor on double-click with “Double Click to Insert”", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const tabId = useTabsStore.getState().newQuery("c1");
    seedEditor(tabId, "-- mine\n");
    setPref("queriesDoubleClickInsert", true);
    const { row } = setup();
    fireEvent.doubleClick(await row("User by id"));
    expect(tabs()).toHaveLength(1);
    expect(getEditorState(tabId)?.doc.toString()).toContain("select * from users where id = :id;");
    expect(run).not.toHaveBeenCalled();
  });

  it("switches double-click to insert from the ⚙ menu", async () => {
    setup();
    fireEvent.pointerDown(screen.getByRole("button", { name: "Queries options" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(
      await screen.findByRole("menuitemcheckbox", { name: "Double Click to Insert" }),
    );
    expect(getPrefs().queriesDoubleClickInsert).toBe(true);
  });

  it("offers the item menu: open, insert, copy, edit", async () => {
    const write = vi.fn().mockResolvedValue(undefined);
    Object.assign(navigator, { clipboard: { writeText: write } });
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const { row } = setup();

    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in New Tab" }));
    expect(tabs().map((t) => t.title)).toEqual(["Recent users"]);
    expect(run).not.toHaveBeenCalled();

    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Run/ }));
    expect(tabs()).toHaveLength(2);
    expect(run).toHaveBeenCalledTimes(1);

    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Copy/ }));
    await waitFor(() => expect(write).toHaveBeenCalledWith(expect.stringContaining("from users")));

    fireEvent.contextMenu(await row("User by id"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Edit…" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Query" });
    expect(within(dialog).getByLabelText("Keyword")).toHaveValue("uid");
  });

  it("lists Run, Copy, Import…, Open in New Tab, Insert in the item menu, in TablePlus' order", async () => {
    const { row } = setup();
    fireEvent.contextMenu(await row("Recent users"));
    const items = screen.getAllByRole("menuitem").map((m) => (m.textContent ?? "").trim());
    const at = (re: RegExp) => items.findIndex((n) => re.test(n));
    expect(at(/^Run/)).toBe(0);
    expect(at(/^Copy/)).toBe(1);
    expect(at(/^Import…/)).toBe(2);
    expect(at(/^Open in New Tab/)).toBe(3);
    expect(at(/^Insert to SQL Editor/)).toBe(4);
    // Between Copy and Open in New Tab, not a second "Import…" of the folder kind.
    expect(items.filter((n) => n.startsWith("Import…"))).toHaveLength(1);
  });

  it("Import… runs the query's .sql file through the SQL import wizard", async () => {
    useConnectionsStore.getState().add(connection().info);
    const path = vi.spyOn(ipc.savedQueries, "path");
    const { row } = setup();
    fireEvent.contextMenu(await row("User by id"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Import…" }));
    await waitFor(() => expect(useImportStore.getState().request).not.toBeNull());
    expect(path).toHaveBeenCalledWith("q-user-by-id");
    const { request, path: file } = useImportStore.getState();
    // The SQL wizard, on this connection, started on the query's file (no file panel).
    expect(request).toEqual({ connectionId: "c1", kind: "sql", table: null });
    expect(file).toMatch(/User by id\.sql$/);
    // Nothing was opened in the editor and nothing was added to the library.
    expect(tabs()).toHaveLength(0);
  });

  it("says why when the query's file cannot be found", async () => {
    useConnectionsStore.getState().add(connection().info);
    vi.spyOn(ipc.savedQueries, "path").mockRejectedValue(new Error("the query no longer exists"));
    const { row } = setup();
    fireEvent.contextMenu(await row("User by id"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Import…" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalled());
    expect(useImportStore.getState().request).toBeNull();
  });

  it.each(["database", "workspace", "disconnect", "launcher", "lock then unlock"] as const)(
    "does not open an Import from a saved query after a %s change during file lookup",
    async (change) => {
      const info = connection().info;
      const connections = useConnectionsStore.getState();
      connections.add(info);
      let finish!: (path: string) => void;
      const path = vi.spyOn(ipc.savedQueries, "path").mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const { row } = setup();
      fireEvent.contextMenu(await row("User by id"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Import…" }));
      await waitFor(() => expect(path).toHaveBeenCalledWith("q-user-by-id"));
      act(() => {
        if (change === "database") connections.setInfo({ ...info, currentDatabase: "other_db" });
        if (change === "workspace") connections.add({ ...info, connectionId: "c2" });
        if (change === "disconnect") connections.remove(info.connectionId);
        if (change === "launcher") useUiStore.setState({ view: "launcher" });
        if (change === "lock then unlock") {
          useLockStore.setState({ status: "locked", lockCount: 1 });
          useLockStore.setState({ status: "unlocked" });
        }
      });
      await act(async () => finish("/queries/User by id.sql"));
      expect(useImportStore.getState().request).toBeNull();
      if (change === "launcher" || change === "lock then unlock") {
        expect(toast.error).not.toHaveBeenCalled();
      } else {
        expect(toast.error).toHaveBeenCalledWith("The import target changed", expect.anything());
      }
    },
  );

  it("only opens the newest saved query lookup when two imports start on the same workspace", async () => {
    useConnectionsStore.getState().add(connection().info);
    let finishOld!: (path: string) => void;
    let finishNew!: (path: string) => void;
    const older = new Promise<string>((resolve) => {
      finishOld = resolve;
    });
    const newer = new Promise<string>((resolve) => {
      finishNew = resolve;
    });
    const path = vi
      .spyOn(ipc.savedQueries, "path")
      .mockReturnValueOnce(older)
      .mockReturnValueOnce(newer);
    const { row } = setup();
    for (const name of ["User by id", "Recent users"]) {
      fireEvent.contextMenu(await row(name));
      fireEvent.click(screen.getByRole("menuitem", { name: "Import…" }));
    }
    expect(path.mock.calls).toEqual([["q-user-by-id"], ["q-recent-users"]]);
    await act(async () => finishOld("/queries/User by id.sql"));
    expect(useImportStore.getState().request).toBeNull();
    await act(async () => finishNew("/queries/Recent users.sql"));
    expect(useImportStore.getState().path).toBe("/queries/Recent users.sql");
  });

  it("leaves a newer file import open when a favorite's lookup finishes late", async () => {
    const info = connection().info;
    useConnectionsStore.getState().add(info);
    let finish!: (path: string) => void;
    const path = vi.spyOn(ipc.savedQueries, "path").mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const { row } = setup();
    fireEvent.contextMenu(await row("User by id"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Import…" }));
    await waitFor(() => expect(path).toHaveBeenCalled());
    act(() =>
      openImport({ connectionId: info.connectionId, kind: "csv", table: null }, "/new.csv"),
    );

    await act(async () => finish("/queries/User by id.sql"));
    expect(useImportStore.getState()).toMatchObject({
      request: { connectionId: info.connectionId, kind: "csv" },
      path: "/new.csv",
    });
  });

  it("names the folder menu's and the + menu's file import “Add Files to Queries…”", async () => {
    const { row } = setup();
    fireEvent.contextMenu(await row("Reports"));
    expect(screen.getByRole("menuitem", { name: "Add Files to Queries…" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Import…" })).toBeNull();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
  });

  it("renames inline", async () => {
    const save = vi.spyOn(ipc.savedQueries, "save");
    const { row } = setup();
    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
    const input = await screen.findByRole("textbox", { name: "Name" });
    expect(input).toHaveClass("focus-visible:ring-2", "focus-visible:ring-ring/50");
    fireEvent.change(input, { target: { value: "Newest users" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await row("Newest users")).toHaveFocus();
    await waitFor(() =>
      expect(useSavedQueriesStore.getState().queries.map((q) => q.name)).toContain("Newest users"),
    );
    // A rename must not write the pane's copy of the SQL back: the file's own stays.
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0]![0]).toMatchObject({
      id: "q-recent-users",
      name: "Newest users",
      keepSql: true,
    });
  });

  it.each(["Recent users", "Reports"])(
    "continues keyboard navigation on %s when inline rename is canceled",
    async (name) => {
      const save = vi.spyOn(ipc.savedQueries, "save");
      const { row } = setup();
      const target = await row(name);
      act(() => target.focus());
      fireEvent.keyDown(document.activeElement!, { key: "F2" });
      const nameInput = screen.getByRole("textbox", { name: "Name" });
      expect(nameInput).toHaveFocus();
      fireEvent.change(nameInput, { target: { value: "Abandoned name" } });
      fireEvent.keyDown(nameInput, { key: "Escape" });
      expect(target).toHaveFocus();
      expect(save).not.toHaveBeenCalled();

      fireEvent.keyDown(document.activeElement!, { key: "F2" });
      const reopened = screen.getByRole("textbox", { name: "Name" });
      expect(reopened).toHaveFocus();
      expect(reopened).toHaveValue(name);
    },
  );

  it("keeps focus where the user moved it when inline rename saves on blur", async () => {
    const { row } = setup();
    const target = await row("Recent users");
    fireEvent.keyDown(target, { key: "F2" });
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), {
      target: { value: "Newest users" },
    });

    const search = screen.getByRole("textbox", { name: "Search queries" });
    act(() => search.focus());
    expect(await row("Newest users")).toBeInTheDocument();
    expect(search).toHaveFocus();
  });

  it.each(["Enter", "Escape"])("leaves inline rename open on composing %s", async (key) => {
    const save = vi.spyOn(ipc.savedQueries, "save");
    const { row } = setup();
    const query = await row("Recent users");
    fireEvent.keyDown(query, { key: "F2" });
    const input = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(input, { target: { value: "新しい名前" } });
    fireEvent.keyDown(input, { key, isComposing: true });
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    expect(input).toBeInTheDocument();
    expect(input).toHaveValue("新しい名前");
    expect(save).not.toHaveBeenCalled();

    fireEvent.keyDown(input, { key: "Enter" });
    expect(await row("新しい名前")).toBeInTheDocument();
    expect(save).toHaveBeenCalledOnce();
  });

  it("creates a folder and names it", async () => {
    const { row } = setup();
    await row("Recent users");
    fireEvent.pointerDown(screen.getByRole("button", { name: "New" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Folder…" }));
    const input = await screen.findByRole("textbox", { name: "Name" });
    expect(input).toHaveValue("New Folder");
    fireEvent.change(input, { target: { value: "Drafts" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await row("Drafts")).toBeInTheDocument();
  });

  it("moves a query into a folder by dragging it, or with Move to Folder", async () => {
    const save = vi.spyOn(ipc.savedQueries, "save");
    const { row } = setup();
    const dt = dataTransfer();
    fireEvent.dragStart(await row("Recent users"), { dataTransfer: dt });
    fireEvent.dragOver(await row("Maintenance"), { dataTransfer: dt });
    fireEvent.drop(await row("Maintenance"), { dataTransfer: dt });
    await waitFor(() =>
      expect(
        useSavedQueriesStore.getState().queries.find((q) => q.id === "q-recent-users")?.folderId,
      ).toBe("f-maintenance"),
    );

    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.pointerMove(screen.getByRole("menuitem", { name: "Move to Folder" }));
    fireEvent.keyDown(screen.getByRole("menuitem", { name: "Move to Folder" }), {
      key: "ArrowRight",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Top Level" }));
    await waitFor(() =>
      expect(
        useSavedQueriesStore.getState().queries.find((q) => q.id === "q-recent-users")?.folderId,
      ).toBeNull(),
    );
    // Both moves keep the file's SQL.
    expect(save).toHaveBeenCalledTimes(2);
    expect(save.mock.calls[0]![0]).toMatchObject({ folderId: "f-maintenance", keepSql: true });
    expect(save.mock.calls[1]![0]).toMatchObject({ folderId: null, keepSql: true });
  });

  it("renames a saved query in its destination while an earlier move is still saving", async () => {
    let releaseMove!: () => void;
    const moving = new Promise<void>((resolve) => (releaseMove = resolve));
    const saveQuery = ipc.savedQueries.save;
    const save = vi.spyOn(ipc.savedQueries, "save").mockImplementationOnce(async (input) => {
      await moving;
      return saveQuery(input);
    });
    const { row } = setup();
    const query = await row("Recent users");
    const folder = await row("Reports");
    const dt = dataTransfer();
    try {
      fireEvent.dragStart(query, { dataTransfer: dt });
      fireEvent.dragOver(folder, { dataTransfer: dt });
      fireEvent.drop(folder, { dataTransfer: dt });
      expect(save).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ name: "Recent users", folderId: "f-reports" }),
      );

      act(() => query.focus());
      fireEvent.keyDown(query, { key: "F2" });
      const input = await screen.findByRole("textbox", { name: "Name" });
      fireEvent.change(input, { target: { value: "Recently active users" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(save).toHaveBeenCalledOnce();

      await act(async () => releaseMove());
      await row("Recently active users");
      expect(save).toHaveBeenCalledTimes(2);
      expect(save.mock.calls[1]?.[0]).toMatchObject({
        name: "Recently active users",
        folderId: "f-reports",
        keepSql: true,
      });
      expect(
        (await ipc.savedQueries.list()).queries.find((q) => q.id === "q-recent-users"),
      ).toMatchObject({ name: "Recently active users", folderId: "f-reports" });
    } finally {
      releaseMove();
    }
  });

  it("deletes after asking", async () => {
    const { row, names } = setup();
    const reports = await row("Reports");
    act(() => reports.focus());
    fireEvent.keyDown(reports, { key: "Delete" });
    const alert = await screen.findByRole("alertdialog");
    expect(alert).toHaveTextContent("Delete the folder “Reports”?");
    expect(alert).toHaveTextContent("The 2 queries inside it will be deleted too.");
    fireEvent.click(within(alert).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(names()).not.toContain("Reports"));
    expect(names()).not.toContain("User by id");
    await waitFor(() =>
      expect(screen.getByRole("treeitem", { name: "Recent users" })).toHaveFocus(),
    );
  });

  it("restores the original query after Cancel and ignores a held Delete key", async () => {
    const remove = vi.spyOn(ipc.savedQueries, "delete");
    const { row } = setup();
    const query = await row("Recent users");
    act(() => query.focus());
    fireEvent.keyDown(query, { key: "Delete" });
    const alert = await screen.findByRole("alertdialog");
    fireEvent.click(within(alert).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(query).toHaveFocus());

    fireEvent.keyDown(query, { key: "Delete", repeat: true });
    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(remove).not.toHaveBeenCalled();

    fireEvent.keyDown(query, { key: "Delete" });
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Recent users");
  });

  it("leaves focus in the search when a saved query finishes deleting", async () => {
    let finish!: () => void;
    const hold = new Promise<void>((resolve) => (finish = resolve));
    const remove = ipc.savedQueries.delete;
    vi.spyOn(ipc.savedQueries, "delete").mockImplementation(async (id) => {
      await hold;
      return remove(id);
    });
    const { row } = setup();
    const query = await row("Recent users");
    const search = screen.getByRole("textbox", { name: "Search queries" });
    try {
      act(() => query.focus());
      fireEvent.keyDown(query, { key: "Delete" });
      const alert = await screen.findByRole("alertdialog");
      fireEvent.click(within(alert).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(query).toHaveFocus());
      act(() => search.focus());
      await act(async () => finish());
      await waitFor(() => expect(query).not.toBeInTheDocument());
      expect(search).toHaveFocus();
    } finally {
      finish();
    }
  });

  it("keeps the clicked row highlighted", async () => {
    const { row } = setup();
    const recent = await row("Recent users");
    expect(recent.getAttribute("aria-selected")).toBe("false");
    // A mouse click focuses the row; that is the selection Delete, ⌘C and F2 act on.
    act(() => recent.focus());
    expect(recent.getAttribute("aria-selected")).toBe("true");
    act(() => screen.getByRole("treeitem", { name: "Reports" }).focus());
    expect(recent.getAttribute("aria-selected")).toBe("false");
    expect((await row("Reports")).getAttribute("aria-selected")).toBe("true");
  });

  it("offers New Query… on the empty pane and on a right-click of the empty list", async () => {
    resetMockSavedQueries({ empty: true });
    setup();
    expect(await screen.findByText("No saved queries")).toBeInTheDocument();
    fireEvent.contextMenu(screen.getByRole("tree", { name: "Saved queries" }));
    for (const name of [
      "New Query…",
      "New Folder…",
      "Add Files to Queries…",
      "Add Folder to Favorites…",
    ])
      expect(await screen.findByRole("menuitem", { name })).toBeInTheDocument();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    fireEvent.click(screen.getByRole("button", { name: "New Query…" }));
    expect(await screen.findByRole("dialog", { name: "Add to Queries" })).toBeInTheDocument();
  });

  it("right-clicking a row opens only that row's menu", async () => {
    const { row } = setup();
    fireEvent.contextMenu(await row("Recent users"));
    expect(await screen.findByRole("menuitem", { name: /^Run/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "New Folder…" })).toBeNull();
  });

  it("retries after the library could not be read", async () => {
    vi.spyOn(ipc.savedQueries, "list").mockRejectedValueOnce(new Error("disk is busy"));
    const { row } = setup();
    expect(await screen.findByText("Could not load the queries")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await row("Recent users")).toBeInTheDocument();
  });
});

describe("Saved query popup: unsaved edits", () => {
  const openRecent = async () => {
    const { row } = setup();
    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit…" }));
  };
  const editRecent = async () => {
    await openRecent();
    return screen.findByRole("dialog", { name: "Edit Query" });
  };
  const escape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });

  it("closes at once while nothing changed", async () => {
    await editRecent();
    escape();
    await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("asks before Escape or Cancel throws away edited SQL", async () => {
    const dialog = await editRecent();
    fireEvent.change(within(dialog).getByLabelText("SQL"), { target: { value: "select 2;" } });
    escape();
    const ask = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    fireEvent.click(within(ask).getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(useSavedQueryDialogStore.getState().request).not.toBeNull();
    expect(within(dialog).getByLabelText("SQL")).toHaveValue("select 2;");

    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    const again = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
    fireEvent.click(within(again).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
    expect(
      useSavedQueriesStore.getState().queries.find((q) => q.id === "q-recent-users")?.sql,
    ).not.toBe("select 2;");
  });

  it.each(["succeeds", "fails"])(
    "waits to save manually while the older autosave %s",
    async (outcome) => {
      setPref("queriesAutoSave", true);
      const saveFile = ipc.savedQueries.save;
      let finishOlder!: () => void;
      const save = vi.spyOn(ipc.savedQueries, "save").mockImplementationOnce(
        (input) =>
          new Promise((resolve, reject) => {
            finishOlder = () => {
              if (outcome === "fails") reject(new Error("Could not save the earlier draft"));
              else resolve(saveFile(input));
            };
          }),
      );
      const dialog = await editRecent();
      const sql = within(dialog).getByLabelText("SQL");
      fireEvent.change(sql, { target: { value: "select 'older autosave';" } });
      await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 3000 });
      fireEvent.change(sql, { target: { value: "select 'manual save';" } });
      fireEvent.click(within(dialog).getByRole("button", { name: /Save/ }));

      await act(async () => {
        // If the two writes overlapped, make the old one the last write to reach disk.
        await save.mock.results[1]?.value;
        finishOlder();
        await save.mock.results[0]?.value.catch(() => undefined);
      });

      await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
      const query = (await ipc.savedQueries.list()).queries.find((q) => q.id === "q-recent-users");
      expect(query?.sql).toBe("select 'manual save';");
      expect(save.mock.calls.map(([input]) => input.sql)).toEqual([
        "select 'older autosave';",
        "select 'manual save';",
      ]);
    },
  );

  it("keeps later typing if a manual save is still finishing", async () => {
    setPref("queriesAutoSave", false);
    const saveFile = ipc.savedQueries.save;
    let finishFirst!: () => void;
    const save = vi.spyOn(ipc.savedQueries, "save").mockImplementationOnce(
      (input) =>
        new Promise((resolve) => {
          finishFirst = () => resolve(saveFile(input));
        }),
    );
    const dialog = await editRecent();
    const sql = within(dialog).getByLabelText("SQL");
    fireEvent.change(sql, { target: { value: "select 'first save';" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce());
    fireEvent.change(sql, { target: { value: "select 'new typing';" } });

    await act(async () => {
      finishFirst();
      await save.mock.results[0]?.value;
    });

    expect(screen.getByRole("dialog", { name: "Edit Query" })).toBeInTheDocument();
    expect(sql).toHaveValue("select 'new typing';");
    fireEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
    const query = (await ipc.savedQueries.list()).queries.find((q) => q.id === "q-recent-users");
    expect(query?.sql).toBe("select 'new typing';");
  });

  function deferAutosave(failure?: Error) {
    const saveFile = ipc.savedQueries.save;
    let settle!: () => Promise<void>;
    const save = vi.spyOn(ipc.savedQueries, "save").mockImplementationOnce(
      (input) =>
        new Promise((resolve, reject) => {
          settle = async () => {
            if (failure) reject(failure);
            else resolve(await saveFile(input));
          };
        }),
    );
    return { save, finish: () => settle() };
  }

  it.each(["Escape", "Cancel"])(
    "waits before closing a reverted draft through %s",
    async (method) => {
      setPref("queriesAutoSave", true);
      const { save, finish } = deferAutosave();
      const dialog = await editRecent();
      const sql = within(dialog).getByLabelText<HTMLTextAreaElement>("SQL");
      const original = sql.value;
      fireEvent.change(sql, { target: { value: "select 'earlier autosave';" } });
      await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 3000 });
      fireEvent.change(sql, { target: { value: original } });

      if (method === "Escape") escape();
      else fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      const requestStayedOpen = useSavedQueryDialogStore.getState().request !== null;
      const decidedBeforeWrite = screen.queryByRole("alertdialog") !== null;
      await act(finish);

      expect(requestStayedOpen).toBe(true);
      expect(decidedBeforeWrite).toBe(false);
      const confirm = await screen.findByRole("alertdialog", { name: "Discard unsaved changes?" });
      expect(sql).toHaveValue(original);
      expect(save).toHaveBeenCalledOnce();
      fireEvent.click(within(confirm).getByRole("button", { name: "Discard" }));
      await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
      const query = (await ipc.savedQueries.list()).queries.find((q) => q.id === "q-recent-users");
      expect(query?.sql).toBe("select 'earlier autosave';");
    },
  );

  it("keeps the latest draft available for retry if the outstanding autosave fails", async () => {
    setPref("queriesAutoSave", true);
    const { save, finish } = deferAutosave(new Error("The queries folder is unavailable"));
    const dialog = await editRecent();
    const sql = within(dialog).getByLabelText("SQL");
    const latest = "select 'keep this draft';";
    fireEvent.change(sql, { target: { value: "select 'earlier autosave';" } });
    await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 3000 });
    fireEvent.change(sql, { target: { value: latest } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await act(finish);

    expect(dialog).toHaveTextContent("The queries folder is unavailable");
    expect(sql).toHaveValue(latest);
    expect(screen.queryByRole("alertdialog")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
    const query = (await ipc.savedQueries.list()).queries.find((q) => q.id === "q-recent-users");
    expect(query?.sql).toBe(latest);
  });

  it("reopens the native form with its reverted draft after waiting and choosing Keep Editing", async () => {
    setPref("queriesAutoSave", true);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const opened: {
      spec: nativePrompt.NativePromptSpec;
      handlers: nativePrompt.NativePromptHandlers | undefined;
      finish: (result: nativePrompt.NativePromptResult | null) => void;
    }[] = [];
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, _signal, handlers) => new Promise((finish) => opened.push({ spec, handlers, finish })),
    );
    const { save, finish } = deferAutosave();
    await openRecent();
    await waitFor(() => expect(opened).toHaveLength(1));
    const [edit] = opened;
    expect(edit!.spec.title).toBe("Edit Query");
    const original = String(edit!.spec.fields?.find((field) => field.id === "sql")?.value);
    act(() => edit!.handlers?.onValuesChange?.({ sql: "select 'earlier autosave';" }));
    await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 3000 });

    await act(async () => edit!.finish({ buttonId: "cancel", values: { sql: original } }));
    const requestStayedOpen = useSavedQueryDialogStore.getState().request !== null;
    const promptCount = opened.length;
    await act(finish);

    expect(requestStayedOpen).toBe(true);
    expect(promptCount).toBe(1);
    await waitFor(() => expect(opened[1]?.spec.title).toBe("Discard unsaved changes?"));
    await act(async () => opened[1]!.finish({ buttonId: "keep", values: {} }));
    await waitFor(() => expect(opened[2]?.spec.title).toBe("Edit Query"));
    expect(opened[2]?.spec.fields?.find((field) => field.id === "sql")?.value).toBe(original);
    await waitFor(() => expect(save).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(save.mock.calls[1]?.[0].sql).toBe(original);
  });
});

describe("Add to Queries popup", () => {
  it("saves name, keyword and SQL with ⌘S, for this connection or all", async () => {
    const { row } = setup();
    await row("Recent users");
    act(() =>
      openAddToQueries({
        sql: "select count(*) from posts;",
        connection: { profileId: "p-local-pg", name: "Local Postgres" },
      }),
    );
    const dialog = await screen.findByRole("dialog", { name: "Add to Queries" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("select count(*) from posts");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Post count" } });
    fireEvent.change(within(dialog).getByLabelText("Keyword"), { target: { value: "two words" } });
    expect(dialog).toHaveTextContent("The keyword must be a single word.");
    expect(within(dialog).getByRole("button", { name: /Save/ })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Keyword"), { target: { value: "pc" } });
    fireEvent.keyDown(within(dialog).getByLabelText("SQL"), { key: "s", metaKey: true });
    await waitFor(() => expect(useSavedQueryDialogStore.getState().request).toBeNull());
    const saved = useSavedQueriesStore.getState().queries.find((q) => q.name === "Post count");
    expect(saved).toMatchObject({
      keyword: "pc",
      sql: "select count(*) from posts;",
      profileId: null,
    });
    expect(await row("Post count")).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Added “Post count” to Queries");
  });
});

describe("Queries files", () => {
  it("imports .sql files, adds a folder from disk and shows items in the file manager", async () => {
    const { row } = setup();
    await row("Recent users");
    const prompt = vi
      .spyOn(window, "prompt")
      .mockReturnValueOnce("/Users/me/queries/sample.sql, /Users/me/queries/nightly.sql.gz");
    fireEvent.pointerDown(screen.getByRole("button", { name: "New" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add Files to Queries…" }));
    expect(await row("sample")).toBeInTheDocument();
    expect(await row("nightly")).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Imported 2 queries");

    prompt.mockReturnValueOnce("/Users/me/queries");
    fireEvent.pointerDown(screen.getByRole("button", { name: "New" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Add Folder to Favorites…" }));
    expect(await row("queries")).toBeInTheDocument();
    expect(await row("orders by day")).toBeInTheDocument();

    const reveal = vi.spyOn(ipc.savedQueries, "reveal");
    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(await screen.findByRole("menuitem", { name: REVEAL_LABEL }));
    expect(reveal).toHaveBeenCalledWith("q-recent-users", false);
    fireEvent.contextMenu(await row("Reports"));
    fireEvent.click(await screen.findByRole("menuitem", { name: REVEAL_LABEL }));
    expect(reveal).toHaveBeenLastCalledWith("f-reports", true);
  });

  it("auto saves an edited query with Auto Save Favorite", async () => {
    setPref("queriesAutoSave", true);
    const save = vi.spyOn(ipc.savedQueries, "save");
    const { row } = setup();
    fireEvent.contextMenu(await row("Recent users"));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit…" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit Query" });
    expect(dialog).toHaveTextContent("Changes save automatically");
    fireEvent.change(within(dialog).getByLabelText("SQL"), { target: { value: "select 1;" } });
    await waitFor(() => expect(save).toHaveBeenCalledOnce(), { timeout: 3000 });
    expect(save.mock.calls[0]![0]).toMatchObject({ id: "q-recent-users", sql: "select 1;" });
    // The dialog edits the SQL: its saves write it.
    expect(save.mock.calls[0]![0]).not.toHaveProperty("keepSql");
    expect(await within(dialog).findByText("Saved automatically")).toBeInTheDocument();
    // The dialog stays open (Close ends it).
    expect(useSavedQueryDialogStore.getState().request).not.toBeNull();
  });
});
