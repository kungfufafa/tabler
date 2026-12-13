import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  createEvent,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { HistorySheet } from "@/features/editor/HistorySheet";
import * as controller from "@/features/editor/controller";
import { getEditorState } from "@/features/editor/editorStates";
import { closeSavedQueryDialog, useSavedQueryDialogStore } from "@/features/queries/dialogStore";
import { ipc, IpcError, type ConnectionInfo } from "@/lib/ipc";
import { resetMockQueryState } from "@/lib/ipc/mock/query";
import type { OpenConnection } from "@/stores/connections";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import { HistoryPane } from "./HistoryPane";
import { entryTime, HISTORY_SEARCH_OPTIONS_KEY, writeHistorySearchOptions } from "./historyEntry";
import {
  OPTIONS_STORAGE_KEY,
  reloadSidebarPrefs,
  setSidebarOption,
  useSidebarPrefs,
} from "./sidebarPrefs";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

// Seeded mock history of profile `p-local-pg`, newest first:
//   4 select count(*) from events_big                     10 min ago
//   3 update posts set views = views + 1 where id = 7     1 day ago
//   2 selec * from posts            (failed)              1 day 1 h ago
//   1 select * from users limit 50                        3 days ago
const NEWEST = "select count(*) from events_big";
const UPDATE = "update posts set views = views + 1 where id = 7";
const FAILED = "selec * from posts";
const USERS = "select * from users limit 50";

function connection(
  profileId = "p-local-pg",
  name = "Local Postgres",
  connectionId = "c1",
): OpenConnection {
  const info: ConnectionInfo = {
    connectionId,
    profileId,
    name,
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

function setup(conn = connection()) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const pane = (connection: OpenConnection) => (
    <QueryClientProvider client={qc}>
      <HistoryPane connection={connection} />
    </QueryClientProvider>
  );
  const { rerender } = render(pane(conn));
  const entry = async (sql: string) => (await screen.findByText(sql)).closest("button")!;
  const search = () => screen.getByRole("textbox", { name: "Search history" });
  const switchConnection = (connection: OpenConnection) => rerender(pane(connection));
  return { entry, search, switchConnection };
}

const tabs = () => useTabsStore.getState().tabs;
const sqlOf = (tabId: string) => getEditorState(tabId)?.doc.toString();
const wait = (ms: number) => act(() => new Promise<void>((r) => setTimeout(r, ms)));

describe("HistoryPane", () => {
  it("badges the statements an MCP client ran", async () => {
    const base = (await ipc.history.list({ search: null, limit: 1 }))[0]!;
    vi.spyOn(ipc.history, "list").mockResolvedValue([
      { ...base, id: 9, sql: "select 9", source: "mcp" },
      { ...base, id: 8, sql: "select 8", source: "editor" },
    ]);
    const { entry } = setup();
    expect(within(await entry("select 9")).getByText("MCP")).toBeInTheDocument();
    expect(within(await entry("select 8")).queryByText("MCP")).toBeNull();
  });

  beforeEach(() => {
    // Only the clock is fixed (mid-afternoon), so "Today" / "Yesterday" never straddle midnight.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(2026, 9, 12, 15, 0, 0));
    resetMockQueryState();
    useTabsStore.setState({
      tabs: [],
      activeId: null,
      closed: [],
      closeRequest: null,
      queryCounter: 0,
    });
    localStorage.removeItem(OPTIONS_STORAGE_KEY);
    reloadSidebarPrefs();
    toast.success.mockClear();
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("lists the connection's statements newest first, grouped by day", async () => {
    const { entry } = setup();
    await entry(NEWEST);
    const groups = screen.getAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([
      "Today",
      "Yesterday",
      expect.stringMatching(/Fri, 9 Oct|Fri, Oct 9/),
    ]);
    expect(within(groups[0]!).getByText(NEWEST)).toBeInTheDocument();
    expect(
      within(groups[1]!)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual([`${UPDATE}15:00`, `${FAILED}14:00`]);
    expect(within(groups[2]!).getByText(USERS)).toBeInTheDocument();
    expect(within(await entry(NEWEST)).getByText("10 min ago")).toBeInTheDocument();
    expect(within(await entry(UPDATE)).getByText("15:00")).toBeInTheDocument();
    expect(within(await entry(FAILED)).getByRole("img", { name: "Failed" })).toBeInTheDocument();
  });

  it("filters by the active connection unless “All connections” is on", async () => {
    const list = vi.spyOn(ipc.history, "list");
    setup(connection("p-other", "Shop"));
    expect(await screen.findByText("No history yet")).toBeInTheDocument();
    expect(screen.getByText("Statements you run on Shop appear here.")).toBeInTheDocument();
    const noOptions = { matchCase: false, wholeWord: false, regex: false };
    expect(list).toHaveBeenLastCalledWith({
      profileId: "p-other",
      search: null,
      limit: 200,
      ...noOptions,
    });

    const toggle = screen.getByRole("button", { name: "All connections" });
    expect(toggle).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(toggle);
    expect(await screen.findByText(NEWEST)).toBeInTheDocument();
    expect(list).toHaveBeenLastCalledWith({
      profileId: null,
      search: null,
      limit: 200,
      ...noOptions,
    });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    expect(useSidebarPrefs.getState().options.historyAllConnections).toBe(true);
    expect(JSON.parse(localStorage.getItem(OPTIONS_STORAGE_KEY)!)).toMatchObject({
      historyAllConnections: true,
    });
  });

  it.each(["switching profiles", "turning off All connections"] as const)(
    "only runs history of the active profile while its list loads after %s",
    async (route) => {
      const previous = connection();
      const target = connection("p-other", "Shop", "c2");
      const foreign = (await ipc.history.list({ search: null, limit: 1 }))[0]!;
      const local = {
        ...foreign,
        id: 42,
        profileId: target.info.profileId,
        connectionName: target.info.name,
        database: target.info.currentDatabase,
        sql: "select 42 as local_result",
      };
      let reply!: (rows: (typeof local)[]) => void;
      const pending = new Promise<(typeof local)[]>((resolve) => (reply = resolve));
      const list = vi.spyOn(ipc.history, "list").mockImplementation(async ({ profileId } = {}) => {
        if (profileId === target.info.profileId) return pending;
        return profileId === null ? [foreign, local] : [foreign];
      });
      const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
      const all = route === "turning off All connections";
      if (all) setSidebarOption("historyAllConnections", true);
      const { entry, search, switchConnection } = setup(all ? target : previous);
      const foreignRow = await entry(foreign.sql);
      const pressRun = () => {
        search().focus();
        fireEvent.keyDown(search(), { key: "ArrowDown" });
        fireEvent.keyDown(document.activeElement!, { key: "Enter", ctrlKey: true });
      };
      const expectRun = (sql: string) => {
        const tab = tabs().at(-1)!;
        expect(tab).toMatchObject({ kind: "query", connectionId: target.info.connectionId });
        expect(sqlOf(tab.id)).toBe(sql);
        expect(run).toHaveBeenLastCalledWith(tab.id, "auto", expect.any(Object));
      };

      try {
        if (all) {
          fireEvent.contextMenu(foreignRow);
          fireEvent.click(screen.getByRole("menuitem", { name: /Run in New Tab/ }));
          expect(tabs().at(-1)).toMatchObject({ connectionId: target.info.connectionId });
          expect(sqlOf(tabs().at(-1)!.id)).toBe(foreign.sql);
          expect(run).not.toHaveBeenCalled();
          fireEvent.click(screen.getByRole("button", { name: "All connections" }));
        } else switchConnection(target);
        await waitFor(() =>
          expect(list).toHaveBeenLastCalledWith(expect.objectContaining({ profileId: "p-other" })),
        );

        pressRun();
        if (all) expectRun(local.sql);
        else {
          expect(run).not.toHaveBeenCalled();
          expect(screen.getByRole("status")).toHaveTextContent("Loading history");
        }
        expect(foreignRow).not.toBeInTheDocument();

        await act(async () => reply([local]));
        await entry(local.sql);
        pressRun();
        expectRun(local.sql);
      } finally {
        reply([local]);
      }
    },
  );

  it("filters as you type, and says when nothing matches", async () => {
    const { entry, search } = setup();
    await entry(NEWEST);
    fireEvent.change(search(), { target: { value: "POSTS" } });
    // At once, before the debounced fetch.
    expect(screen.queryByText(NEWEST)).toBeNull();
    expect(screen.getByText(UPDATE)).toBeInTheDocument();
    expect(screen.getByText(FAILED)).toBeInTheDocument();
    fireEvent.change(search(), { target: { value: "nothing like this" } });
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    // Esc clears the search.
    fireEvent.keyDown(search(), { key: "Escape" });
    expect(search()).toHaveValue("");
    expect(await screen.findByText(NEWEST)).toBeInTheDocument();
  });

  it("only selects on a click, and opens a new query tab on a double-click without running it", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const { entry } = setup();
    const update = await entry(UPDATE);
    fireEvent.click(update, { detail: 1 });
    // A click selects the entry (to copy it, say): no tab opens, now or later.
    await wait(500);
    expect(tabs()).toHaveLength(0);
    expect(update.getAttribute("aria-selected")).toBe("true");
    expect(run).not.toHaveBeenCalled();

    const row = await entry(USERS);
    fireEvent.click(row, { detail: 1 });
    fireEvent.click(row, { detail: 2 });
    fireEvent.doubleClick(row);
    await wait(500);
    expect(tabs()).toHaveLength(1);
    const first = tabs()[0]!;
    expect(first).toMatchObject({ kind: "query", connectionId: "c1" });
    expect(useTabsStore.getState().activeId).toBe(first.id);
    expect(sqlOf(first.id)).toBe(USERS);
    // Opening is not running: a double-click on an old DELETE / UPDATE must be harmless.
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps the current tab when its inspector draft blocks opening or running history", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const current = useTabsStore.getState().openTable("c1", { schema: "public", name: "users" });
    const stage = vi.fn(() => false);
    const unregister = registerWindowWork(() => [
      { id: "cell", tabId: current, title: "Edit of age", count: 1, surface: "inspector", stage },
    ]);

    try {
      const { entry, search } = setup();
      const row = await entry(NEWEST);
      fireEvent.doubleClick(row);
      expect(stage).toHaveBeenCalledTimes(1);
      expect(tabs().map((tab) => tab.id)).toEqual([current]);
      expect(useTabsStore.getState().activeId).toBe(current);

      fireEvent.keyDown(search(), { key: "ArrowDown" });
      expect(row).toHaveFocus();
      fireEvent.keyDown(row, { key: "Enter", ctrlKey: true });
      expect(stage).toHaveBeenCalledTimes(2);
      expect(tabs().map((tab) => tab.id)).toEqual([current]);
      expect(useTabsStore.getState().activeId).toBe(current);
      expect(run).not.toHaveBeenCalled();

      stage.mockReturnValue(true);
      fireEvent.keyDown(row, { key: "Enter", ctrlKey: true });
      expect(stage).toHaveBeenCalledTimes(3);
      expect(tabs()).toHaveLength(2);
      const query = tabs()[1]!;
      expect(query).toMatchObject({ kind: "query", connectionId: "c1" });
      expect(useTabsStore.getState().activeId).toBe(query.id);
      expect(sqlOf(query.id)).toBe(NEWEST);
      expect(run).toHaveBeenCalledExactlyOnceWith(query.id, "auto", expect.any(Object));
    } finally {
      unregister();
    }
  });

  it("moves through the entries with the keyboard: ↓ from the search, Enter, ⌘↩, ⌘⌫", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const { entry, search } = setup();
    await entry(NEWEST);
    fireEvent.keyDown(search(), { key: "ArrowDown" });
    expect(await entry(NEWEST)).toHaveFocus();
    fireEvent.keyDown(await entry(NEWEST), { key: "ArrowDown" });
    expect(await entry(UPDATE)).toHaveFocus();
    fireEvent.keyDown(await entry(UPDATE), { key: "ArrowUp" });
    fireEvent.keyDown(await entry(NEWEST), { key: "ArrowUp" });
    expect(search()).toHaveFocus();

    // Enter (a keyboard click, the double-click of the keyboard) opens without running; ⌘↩ opens
    // and runs.
    fireEvent.click(await entry(NEWEST), { detail: 0 });
    expect(tabs()).toHaveLength(1);
    expect(sqlOf(tabs()[0]!.id)).toBe(NEWEST);
    expect(run).not.toHaveBeenCalled();
    fireEvent.keyDown(await entry(FAILED), { key: "Enter", metaKey: true });
    expect(tabs()).toHaveLength(2);
    expect(run).toHaveBeenCalledExactlyOnceWith(tabs()[1]!.id, "auto", expect.any(Object));

    fireEvent.keyDown(await entry(FAILED), { key: "Backspace", metaKey: true });
    await waitFor(() => expect(screen.queryByText(FAILED)).toBeNull());
    expect((await ipc.history.list({})).map((e) => e.sql)).not.toContain(FAILED);
  });

  it("opens or runs history only once per fresh Enter and leaves IME composition alone", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const { entry } = setup();
    const row = await entry(NEWEST);
    fireEvent.keyDown(row, { key: "Enter", ctrlKey: true, isComposing: true });
    fireEvent.keyDown(row, { key: "Enter", ctrlKey: true, repeat: true });
    const repeatedOpen = createEvent.keyDown(row, { key: "Enter", repeat: true });
    fireEvent(row, repeatedOpen);
    expect(repeatedOpen.defaultPrevented).toBe(true);
    expect(tabs()).toHaveLength(0);
    expect(run).not.toHaveBeenCalled();

    fireEvent.click(row, { detail: 0 });
    expect(tabs()).toHaveLength(1);
    expect(run).not.toHaveBeenCalled();
    fireEvent.keyDown(row, { key: "Enter", ctrlKey: true });
    fireEvent.keyDown(row, { key: "Enter", ctrlKey: true, repeat: true });
    expect(tabs()).toHaveLength(2);
    expect(run).toHaveBeenCalledExactlyOnceWith(tabs()[1]!.id, "auto", expect.any(Object));
  });

  it.each(["profile", "database"])(
    "opens foreign-%s history for review from both Run controls without executing",
    async (mismatch) => {
      const active = connection();
      const source = (await ipc.history.list({ search: null, limit: 1 }))[0]!;
      const foreign = {
        ...source,
        profileId: mismatch === "profile" ? "p-shop" : active.info.profileId,
        connectionName: mismatch === "profile" ? "Shop" : active.info.name,
        database: mismatch === "database" ? "reporting" : active.info.currentDatabase,
        sql: "select 71 as foreign_history",
      };
      vi.spyOn(ipc.history, "list").mockResolvedValue([foreign]);
      const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
      setSidebarOption("historyAllConnections", true);
      const { entry } = setup(active);
      const row = await entry(foreign.sql);

      fireEvent.keyDown(row, { key: "Enter", ctrlKey: true });
      fireEvent.contextMenu(row);
      fireEvent.click(screen.getByRole("menuitem", { name: /Run in New Tab/ }));
      expect(tabs()).toHaveLength(2);
      for (const tab of tabs()) {
        expect(tab).toMatchObject({ kind: "query", connectionId: active.info.connectionId });
        expect(sqlOf(tab.id)).toBe(foreign.sql);
      }
      expect(run).not.toHaveBeenCalled();
    },
  );

  it("lists Copy, Run, Open in New Tab, Insert in that order in the context menu", async () => {
    const { entry } = setup();
    fireEvent.contextMenu(await entry(UPDATE));
    const names = screen.getAllByRole("menuitem").map((m) => (m.textContent ?? "").trim());
    const at = (label: RegExp) => names.findIndex((n) => label.test(n));
    expect(at(/^Copy SQL/)).toBe(0);
    expect(at(/^Run in New Tab/)).toBe(1);
    expect(at(/^Open in New Tab/)).toBe(2);
    expect(at(/^Insert to SQL Editor/)).toBe(3);
  });

  it("offers Open in New Tab, Run in New Tab, Copy SQL and Delete Entry in the context menu", async () => {
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { entry } = setup();

    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in New Tab" }));
    expect(tabs()).toHaveLength(1);
    expect(sqlOf(tabs()[0]!.id)).toBe(UPDATE);

    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Run in New Tab/ }));
    expect(tabs()).toHaveLength(2);
    expect(run).toHaveBeenCalledOnce();

    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Copy SQL/ }));
    expect(writeText).toHaveBeenCalledWith(UPDATE);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied SQL"));

    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete Entry/ }));
    await waitFor(() => expect(screen.queryByText(UPDATE)).toBeNull());
    expect(screen.getByText(NEWEST)).toBeInTheDocument();
  });

  it("selects several entries with ⌘-click / ⇧-click and copies them all with ⌘C", async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
    const { entry } = setup();
    fireEvent.click(await entry(NEWEST), { metaKey: true, detail: 1 });
    fireEvent.click(await entry(FAILED), { shiftKey: true, detail: 1 });
    await wait(400);
    // Selecting opens nothing.
    expect(tabs()).toHaveLength(0);
    expect((await entry(UPDATE)).getAttribute("aria-selected")).toBe("true");
    expect((await entry(USERS)).getAttribute("aria-selected")).toBe("false");
    fireEvent.keyDown(await entry(UPDATE), { key: "c", metaKey: true });
    expect(writeText).toHaveBeenCalledWith(`${NEWEST};\n${UPDATE};\n${FAILED};`);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith("Copied 3 statements"));
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Delete 3 Entries/ }));
    // Several entries ask first and say how many went.
    const ask = await screen.findByRole("alertdialog", { name: "Delete 3 history entries?" });
    expect(screen.getByText(UPDATE)).toBeInTheDocument();
    fireEvent.click(within(ask).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(screen.queryByText(UPDATE)).toBeNull());
    expect(screen.getByText(USERS)).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Deleted 3 entries");
  });

  it("deletes one entry with Delete at once, and asks before deleting everything after ⌘A", async () => {
    const remove = vi.spyOn(ipc.history, "delete");
    const { entry } = setup();
    fireEvent.keyDown(await entry(UPDATE), { key: "Delete" });
    await waitFor(() => expect(screen.queryByText(UPDATE)).toBeNull());
    expect(remove).toHaveBeenCalledExactlyOnceWith([3]);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.keyDown(await entry(NEWEST), { key: "a", metaKey: true });
    fireEvent.keyDown(await entry(NEWEST), { key: "Delete" });
    const ask = await screen.findByRole("alertdialog", { name: "Delete 3 history entries?" });
    fireEvent.click(within(ask).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(remove).toHaveBeenCalledOnce();
    expect(screen.getByText(USERS)).toBeInTheDocument();
  });

  it("dismisses the selected-entry Delete confirmation when the workspace changes", async () => {
    const remove = vi.spyOn(ipc.history, "delete").mockResolvedValue();
    const { entry, switchConnection } = setup();
    const row = await entry(NEWEST);
    fireEvent.keyDown(row, { key: "a", ctrlKey: true });
    fireEvent.keyDown(row, { key: "Delete" });
    const ask = await screen.findByRole("alertdialog", { name: "Delete 4 history entries?" });
    const confirm = within(ask).getByRole("button", { name: "Delete" });

    switchConnection(connection("p-other", "Shop", "c2"));
    await act(async () => {
      if (confirm.isConnected) fireEvent.click(confirm);
    });
    expect(remove).not.toHaveBeenCalled();
    expect(ask).not.toBeInTheDocument();
  });

  it("ignores an old native selected-entry Delete reply across an All connections change", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const requests: Array<{
      resolve: (result: nativePrompt.NativePromptResult) => void;
      signal?: AbortSignal;
    }> = [];
    const show = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation(
        (_spec, signal) => new Promise((resolve) => requests.push({ resolve, signal })),
      );
    const remove = vi.spyOn(ipc.history, "delete").mockResolvedValue();
    const { entry } = setup();
    const askToDelete = async () => {
      const row = await entry(NEWEST);
      fireEvent.click(row, { detail: 1 });
      fireEvent.click(await entry(UPDATE), { ctrlKey: true, detail: 1 });
      fireEvent.keyDown(row, { key: "Delete" });
    };
    await askToDelete();
    await waitFor(() => expect(show).toHaveBeenCalledOnce());

    act(() => setSidebarOption("historyAllConnections", true));
    expect(requests[0]?.signal?.aborted).toBe(true);
    await askToDelete();
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));

    const confirm = { buttonId: "delete", values: {} };
    await act(async () => requests[0]!.resolve(confirm));
    expect(remove).not.toHaveBeenCalled();
    await act(async () => requests[1]!.resolve(confirm));
    expect(remove).toHaveBeenCalledExactlyOnceWith([4, 3]);
  });

  it.each([{ key: "Delete" }, { key: "Backspace", ctrlKey: true }])(
    "deletes one entry per press when $key moves focus to the next row",
    async (shortcut) => {
      const remove = vi.spyOn(ipc.history, "delete");
      const { entry } = setup();
      const first = await entry(NEWEST);
      const next = await entry(UPDATE);
      act(() => first.focus());
      fireEvent.keyDown(first, shortcut);
      await waitFor(() => expect(next).toHaveFocus());

      await act(async () => {
        fireEvent.keyDown(next, { ...shortcut, repeat: true });
      });
      expect(remove).toHaveBeenCalledExactlyOnceWith([4]);
      expect(next).toBeInTheDocument();

      fireEvent.keyUp(next, shortcut);
      fireEvent.keyDown(next, shortcut);
      await waitFor(() => expect(remove).toHaveBeenNthCalledWith(2, [3]));
    },
  );

  it.each(["stays in the list", "returns to the search"])(
    "handles keyboard focus after deleting an entry while history reloads when the user %s",
    async (route) => {
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const readHistory = ipc.history.list;
      const list = vi
        .spyOn(ipc.history, "list")
        .mockImplementationOnce(readHistory)
        .mockImplementation(async (...args) => {
          await held;
          return readHistory(...args);
        });
      const { entry, search } = setup();
      const removed = await entry(NEWEST);
      const next = await entry(UPDATE);

      try {
        search().focus();
        fireEvent.keyDown(search(), { key: "ArrowDown" });
        expect(removed).toHaveFocus();
        fireEvent.keyDown(removed, { key: "Delete" });
        await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
        // Give any premature focus callback a chance to run while the old row is still rendered.
        await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
        expect(removed).toHaveFocus();
        if (route === "returns to the search") search().focus();

        await act(async () => release());
        await waitFor(() => expect(removed).not.toBeInTheDocument());
        expect(route === "stays in the list" ? next : search()).toHaveFocus();
        if (route === "stays in the list") {
          fireEvent.keyDown(next, { key: "ArrowDown" });
          expect(await entry(FAILED)).toHaveFocus();
        }
      } finally {
        release();
      }
    },
  );

  it("offers Retry when the history could not be read", async () => {
    vi.spyOn(ipc.history, "list").mockRejectedValueOnce(new Error("database is locked"));
    const { entry } = setup();
    expect(await screen.findByText("Could not load the history")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await entry(NEWEST)).toBeInTheDocument();
  });

  it("keeps the sidebar search and the reopened editor history on the same options", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const conn = connection();
    function WorkspaceHistory() {
      const [open, setOpen] = useState(false);
      return (
        <QueryClientProvider client={qc}>
          <HistoryPane connection={conn} />
          <button onClick={() => setOpen(true)}>Open Query History</button>
          <HistorySheet
            tabId="t-history"
            open={open}
            onOpenChange={setOpen}
            onInsert={vi.fn()}
            onRun={vi.fn()}
          />
        </QueryClientProvider>
      );
    }
    render(<WorkspaceHistory />);
    const list = vi.spyOn(ipc.history, "list");
    const openHistory = () =>
      fireEvent.click(screen.getByRole("button", { name: "Open Query History" }));
    const sidebarSearch = screen.getByRole("textbox", { name: "Search history" });
    fireEvent.change(sidebarSearch, { target: { value: "USERS" } });
    expect(await screen.findByText(USERS)).toBeInTheDocument();

    openHistory();
    fireEvent.click(screen.getByRole("button", { name: "Match Case" }));
    fireEvent.keyDown(screen.getByRole("combobox", { name: "Search history" }), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    expect(sidebarSearch).toHaveValue("USERS");
    expect(screen.getByRole("button", { name: "History options" })).toHaveAttribute(
      "title",
      "Match Case",
    );
    expect(await screen.findByText("No matches")).toBeInTheDocument();
    expect(list).toHaveBeenCalledWith(
      expect.objectContaining({ search: "USERS", matchCase: true }),
    );

    fireEvent.pointerDown(screen.getByRole("button", { name: "History options" }), {
      button: 0,
      ctrlKey: false,
    });
    const wholeWord = screen.getByRole("menuitemcheckbox", { name: "Whole Word" });
    fireEvent.click(wholeWord);
    fireEvent.keyDown(wholeWord, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    openHistory();
    expect(screen.getByRole("button", { name: "Match Case" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(screen.getByRole("button", { name: "Whole Word" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("keeps unfiltered and superseded rows inactive while a complex regex waits for history", async () => {
    const storedRows = await ipc.history.list({ search: null, limit: 12 });
    const previous = storedRows.find((row) => row.sql === UPDATE)!;
    const earlierMatch = { ...previous, id: 70, sql: "select 7 as earlier_match" };
    const exactMatch = { ...previous, id: 42, sql: "select 42 as exact_match" };
    const earlierPattern = String.raw`^(select\s+)+7\b`;
    const exactPattern = String.raw`^(select\s+)+42\b`;
    let finishEarlier!: (rows: (typeof previous)[]) => void;
    let finishExact!: (rows: (typeof previous)[]) => void;
    const earlier = new Promise<(typeof previous)[]>((resolve) => (finishEarlier = resolve));
    const exact = new Promise<(typeof previous)[]>((resolve) => (finishExact = resolve));
    const list = vi.spyOn(ipc.history, "list").mockImplementation(async (options) => {
      if (options?.search === earlierPattern) return earlier;
      if (options?.search === exactPattern) return exact;
      return [previous];
    });
    const run = vi.spyOn(controller, "runQuery").mockResolvedValue();
    writeHistorySearchOptions({ regex: true, matchCase: false, wholeWord: false });
    const { entry, search } = setup();

    const tryToRunFromSearch = () => {
      search().focus();
      fireEvent.keyDown(search(), { key: "ArrowDown" });
      fireEvent.keyDown(document.activeElement!, { key: "Enter", ctrlKey: true });
      expect(run).not.toHaveBeenCalled();
      expect(tabs()).toHaveLength(0);
      expect(search()).toHaveFocus();
    };

    try {
      const previousRow = await entry(previous.sql);
      fireEvent.click(previousRow, { detail: 1 });
      expect(previousRow).toHaveAttribute("aria-selected", "true");

      fireEvent.change(search(), { target: { value: earlierPattern } });
      tryToRunFromSearch();
      expect(previousRow).not.toBeInTheDocument();
      await waitFor(() =>
        expect(list).toHaveBeenCalledWith(
          expect.objectContaining({ search: earlierPattern, regex: true }),
        ),
      );

      fireEvent.change(search(), { target: { value: exactPattern } });
      await waitFor(() =>
        expect(list).toHaveBeenCalledWith(
          expect.objectContaining({ search: exactPattern, regex: true }),
        ),
      );
      await act(async () => finishEarlier([earlierMatch]));

      expect(await screen.findByText("Searching history…")).toHaveAttribute("role", "status");
      expect(screen.queryByText(earlierMatch.sql)).toBeNull();
      expect(screen.queryByText("No matches")).toBeNull();
      tryToRunFromSearch();

      await act(async () => finishExact([exactMatch]));
      const row = await entry(exactMatch.sql);
      expect(screen.queryByText("Searching history…")).toBeNull();
      expect(screen.queryByText(earlierMatch.sql)).toBeNull();
      expect(previousRow).not.toBeInTheDocument();
      expect(row).toHaveAttribute("aria-selected", "false");
      fireEvent.keyDown(search(), { key: "ArrowDown" });
      expect(row).toHaveFocus();
      fireEvent.click(row, { detail: 1 });
      expect(row).toHaveAttribute("aria-selected", "true");
      expect(run).not.toHaveBeenCalled();
      fireEvent.keyDown(row, { key: "Enter", ctrlKey: true });
      const [tab] = tabs();
      expect(sqlOf(tab!.id)).toBe(exactMatch.sql);
      expect(run).toHaveBeenCalledExactlyOnceWith(tab!.id, "auto", expect.any(Object));
    } finally {
      await act(async () => {
        finishEarlier([earlierMatch]);
        finishExact([exactMatch]);
      });
      localStorage.removeItem(HISTORY_SEARCH_OPTIONS_KEY);
    }
  });

  it("accepts Rust regex flags and displays an invalid pattern only after the history response", async () => {
    const [oldRow] = await ipc.history.list({ search: null, limit: 1 });
    const matches = [{ ...oldRow!, id: 17, sql: "select 17 as case_insensitive_hit" }];
    const rustPattern = "(?i)^SELECT";
    const invalidPattern = "(?i";
    const list = vi.spyOn(ipc.history, "list").mockImplementation(async (options) => {
      if (options?.search === rustPattern) return matches;
      if (options?.search === invalidPattern)
        throw new IpcError({
          code: "INVALID_INPUT",
          message: "invalid regular expression: unclosed group",
        });
      return [oldRow!];
    });
    writeHistorySearchOptions({ regex: true, matchCase: false, wholeWord: false });
    const { entry, search } = setup();

    try {
      await entry(oldRow!.sql);
      fireEvent.change(search(), { target: { value: rustPattern } });
      expect(screen.queryByText("Invalid regular expression")).toBeNull();
      expect(await entry(matches[0]!.sql)).toBeInTheDocument();
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ search: rustPattern, regex: true }),
      );

      fireEvent.change(search(), { target: { value: invalidPattern } });
      expect(screen.queryByText("Invalid regular expression")).toBeNull();
      expect(await screen.findByText("Invalid regular expression")).toBeVisible();
      expect(list).toHaveBeenCalledWith(
        expect.objectContaining({ search: invalidPattern, regex: true }),
      );
      expect(screen.queryByText(matches[0]!.sql)).toBeNull();
    } finally {
      localStorage.removeItem(HISTORY_SEARCH_OPTIONS_KEY);
    }
  });

  it("searches with Match Case / Whole Word / Regex from the filter menu", async () => {
    const list = vi.spyOn(ipc.history, "list");
    const { entry, search } = setup();
    await entry(NEWEST);
    fireEvent.pointerDown(screen.getByRole("button", { name: "History options" }), {
      button: 0,
      ctrlKey: false,
    });
    fireEvent.click(await screen.findByRole("menuitemcheckbox", { name: "Regex" }));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    fireEvent.change(search(), { target: { value: "^(select|update)\\b" } });
    await waitFor(() =>
      expect(list).toHaveBeenLastCalledWith(
        expect.objectContaining({ search: "^(select|update)\\b", regex: true }),
      ),
    );
    expect(await screen.findByText(UPDATE)).toBeInTheDocument();
    expect(screen.queryByText(FAILED)).toBeNull();
    fireEvent.change(search(), { target: { value: "(" } });
    expect(await screen.findByText("Invalid regular expression")).toBeInTheDocument();
    localStorage.removeItem("tabler.history.searchOptions");
  });

  it("clears the history older than a day, and all of it", async () => {
    const { entry } = setup();
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear History Older Than/ }));
    const date = await screen.findByLabelText("Clear history before");
    // Before yesterday afternoon: the 3-day-old entry and the failed one (1 day 1 h ago) go.
    fireEvent.change(date, { target: { value: "2026-10-11" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    await waitFor(() => expect(screen.queryByText(USERS)).toBeNull());
    expect(screen.getByText(UPDATE)).toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledWith("Deleted 1 entry");

    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear All History/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Clear History" }));
    expect(await screen.findByText("No history yet")).toBeInTheDocument();
  });

  it("cancels Clear All when a different profile becomes active", async () => {
    const clear = vi.spyOn(ipc.history, "clear").mockResolvedValue();
    const { entry, switchConnection } = setup();
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear All History/ }));
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Local Postgres");

    switchConnection(connection("p-other", "Shop", "c2"));
    const staleButton = screen.queryByRole("button", { name: "Clear History" });
    if (staleButton) fireEvent.click(staleButton);
    expect(clear).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();

    switchConnection(connection());
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear All History/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Clear History" }));
    expect(clear).toHaveBeenCalledExactlyOnceWith("p-local-pg");
  });

  it("cancels Clear Older when All connections would broaden its scope", async () => {
    const clearBefore = vi.spyOn(ipc.history, "clearBefore").mockResolvedValue(1);
    const { entry } = setup();
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear History Older Than/ }));
    const date = await screen.findByLabelText("Clear history before");
    fireEvent.change(date, { target: { value: "2026-10-11" } });

    act(() => setSidebarOption("historyAllConnections", true));
    const staleButton = screen.queryByRole("button", { name: "Clear" });
    if (staleButton) fireEvent.click(staleButton);
    expect(clearBefore).not.toHaveBeenCalled();
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear History Older Than/ }));
    const reopenedDate = await screen.findByLabelText("Clear history before");
    fireEvent.change(reopenedDate, { target: { value: "2026-10-10" } });
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    expect(clearBefore).toHaveBeenCalledExactlyOnceWith(
      new Date("2026-10-10T00:00:00").toISOString(),
      null,
    );
  });

  it("ignores a native response from a closed history scope after another confirmation opens", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const requests: Array<{
      resolve: (result: nativePrompt.NativePromptResult) => void;
      signal?: AbortSignal;
    }> = [];
    const show = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation(
        (_spec, signal) => new Promise((resolve) => requests.push({ resolve, signal })),
      );
    const clear = vi.spyOn(ipc.history, "clear").mockResolvedValue();
    const { entry } = setup();
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear All History/ }));
    await waitFor(() => expect(show).toHaveBeenCalledOnce());
    expect(show.mock.calls[0]?.[0].message).toContain("Local Postgres");

    act(() => setSidebarOption("historyAllConnections", true));
    expect(requests[0]?.signal?.aborted).toBe(true);
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: /Clear All History/ }));
    await waitFor(() => expect(show).toHaveBeenCalledTimes(2));
    expect(show.mock.calls[1]?.[0].message).toContain("every connection");

    const approved = { buttonId: "clear", values: {} };
    await act(async () => requests[0]!.resolve(approved));
    expect(clear).not.toHaveBeenCalled();
    await act(async () => requests[1]!.resolve(approved));
    expect(clear).toHaveBeenCalledExactlyOnceWith(null);
  });

  it("adds an entry to the saved queries", async () => {
    const { entry } = setup();
    fireEvent.contextMenu(await entry(UPDATE));
    fireEvent.click(screen.getByRole("menuitem", { name: "Add to Queries…" }));
    expect(useSavedQueryDialogStore.getState().request).toMatchObject({
      draft: { id: null, sql: UPDATE },
      connection: { profileId: "p-local-pg", name: "Local Postgres" },
    });
    closeSavedQueryDialog();
  });
});

describe("entryTime", () => {
  const now = new Date(2026, 9, 12, 15, 0, 0);
  const ago = (ms: number) => new Date(now.getTime() - ms).toISOString();
  it("is relative within the last day, else the time of day", () => {
    expect(entryTime(ago(10_000), now)).toBe("just now");
    expect(entryTime(ago(5 * 60_000), now)).toBe("5 min ago");
    expect(entryTime(ago(3 * 3_600_000), now)).toBe("3 h ago");
    expect(entryTime(ago(26 * 3_600_000), now)).toBe("13:00");
    expect(entryTime("not a date", now)).toBe("");
  });
});
