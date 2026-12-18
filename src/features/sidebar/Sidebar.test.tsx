import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { actions } from "@/features/palette/actions";
import { closeObjectDialog, useObjectsStore } from "@/features/objects/store";
import { usePaletteStore } from "@/features/palette/store";
import { showSidebarPane } from "@/features/queries/sidebarPane";
import { ipc, type ConnectionInfo, type Driver, type TableSummary } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { pinScope } from "@/stores/pins";
import { recordRecent, useRecentStore } from "@/stores/recent";
import { useTabsStore } from "@/stores/tabs";
import { Sidebar } from "./Sidebar";
import { LAZY_STORAGE_KEY, resetLazyLoad, setLazyLoad } from "./lazyLoad";
import {
  COLLAPSED_STORAGE_KEY,
  LEGACY_OPTIONS_STORAGE_KEY,
  MATCH_STORAGE_KEY,
  OPTIONS_STORAGE_KEY,
  PANE_STORAGE_KEY,
  reloadSidebarPrefs,
  setSidebarOption,
  setSidebarPane,
  useSidebarPrefs,
} from "./sidebarPrefs";

function table(name: string, kind: TableSummary["kind"] = "table"): TableSummary {
  return { schema: "public", name, kind, rowEstimate: 10, sizeBytes: null, comment: null };
}

const TABLES = [table("users"), table("posts"), table("tags"), table("user_stats", "view")];

function connect(driver: Driver = "postgres") {
  const info: ConnectionInfo = {
    connectionId: "c1",
    profileId: "p1",
    name: "Local",
    color: null,
    driver,
    serverVersion: "17.6",
    currentDatabase: "tabler_dev",
    currentUser: "tabler",
    tunnel: null,
    readOnly: false,
  };
  useConnectionsStore.setState({
    byId: { c1: { info, status: "connected", message: null, currentSchema: null } },
    order: ["c1"],
    activeId: "c1",
  });
}

function renderSidebar() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <Sidebar />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

const radio = (name: string) => screen.getByRole("radio", { name });
const itemsSearch = () => screen.getByRole("textbox", { name: "Search for item" });
/** A table row of the tree (its accessible name ends with the row estimate). */
const tableRow = (name: string) =>
  screen.getAllByRole("button", { name: new RegExp(`^${name}\\d*$`) }).at(-1)!;
const openMenu = (label: string) =>
  fireEvent.keyDown(screen.getByRole("button", { name: label }), { key: "Enter" });

describe("Sidebar", () => {
  it("localizes pane names without changing keyboard navigation", () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" });
    try {
      renderSidebar();
      const panes = screen.getByRole("radiogroup", { name: "Panel samping" });
      expect(within(panes).getByRole("radio", { name: "Item" })).toBeVisible();
      fireEvent.keyDown(within(panes).getByRole("radio", { name: "Item" }), { key: "ArrowRight" });
      expect(within(panes).getByRole("radio", { name: "Kueri" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
    } finally {
      act(() => {
        showSidebarPane("items");
        resetPrefsForTests();
      });
    }
  });
  beforeEach(() => {
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(400);
    vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(240);
    vi.spyOn(ipc.schema, "schemas").mockResolvedValue([
      { name: "public", isDefault: true },
      { name: "inventory", isDefault: false },
    ]);
    vi.spyOn(ipc.schema, "tables").mockResolvedValue(TABLES);
    for (const key of [
      PANE_STORAGE_KEY,
      COLLAPSED_STORAGE_KEY,
      OPTIONS_STORAGE_KEY,
      LEGACY_OPTIONS_STORAGE_KEY,
      MATCH_STORAGE_KEY,
      LAZY_STORAGE_KEY,
    ])
      localStorage.removeItem(key);
    reloadSidebarPrefs();
    // These tests read the tree by its Tables / Views headers (off by default: TablePlus lists
    // everything in one list; the test below covers that).
    setSidebarOption("groupByKind", true);
    resetLazyLoad();
    useRecentStore.setState({ recent: {} });
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
    connect();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("asks for a connection when none is open", () => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    renderSidebar();
    expect(screen.getByText("No connection")).toBeInTheDocument();
    expect(screen.queryByRole("radiogroup")).toBeNull();
  });

  it("says no database is selected after a server-only login, without loading tables or opening the list", () => {
    connect("mysql");
    const connection = useConnectionsStore.getState().byId.c1!;
    useConnectionsStore.getState().setInfo({ ...connection.info, currentDatabase: null });
    renderSidebar();
    // TablePlus's line; the list opens from the shortcut or the toolbar only.
    expect(
      screen.getByText(
        (_, el) =>
          el?.tagName === "P" &&
          /^No database selected, press (Ctrl\+K|⌘K) to select a database$/.test(
            el.textContent ?? "",
          ),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /database/i })).toBeNull();
    expect(ipc.schema.tables).not.toHaveBeenCalled();
    expect(usePaletteStore.getState().open).toBe(false);
  });

  it("keeps MySQL objects in the active database even when the schema list includes others", async () => {
    connect("mysql");
    vi.mocked(ipc.schema.schemas).mockResolvedValue([
      { name: "other_database", isDefault: true },
      { name: "tabler_dev", isDefault: false },
    ]);
    useConnectionsStore.getState().setCurrentSchema("c1", "other_database");
    renderSidebar();
    await waitFor(() => expect(ipc.schema.tables).toHaveBeenCalledWith("c1", "tabler_dev"));
    expect(ipc.schema.tables).not.toHaveBeenCalledWith("c1", "other_database");
  });

  it("shows a quiet empty pane, not an empty schema, while the schemas load", () => {
    vi.spyOn(ipc.schema, "schemas").mockReturnValue(new Promise(() => {}));
    const { container } = renderSidebar();
    expect(container.querySelector('[data-slot="tree-loading"]')).not.toBeNull();
    expect(screen.queryByText("No tables")).toBeNull();
  });

  it("shows why the tree is empty when the schemas cannot be loaded", async () => {
    vi.spyOn(ipc.schema, "schemas").mockRejectedValue(new Error("permission denied"));
    renderSidebar();
    expect(await screen.findByText("Could not load the tables")).toBeInTheDocument();
    expect(screen.getByText("permission denied")).toBeInTheDocument();
    expect(screen.queryByText("No tables")).toBeNull();
  });

  it("lists tables and views in one list by name until Group Items by Type is on", async () => {
    setSidebarOption("groupByKind", false);
    renderSidebar();
    expect(await screen.findByRole("button", { name: /^users/ })).toBeInTheDocument();
    // The only section: no Tables header (TablePlus for Windows).
    expect(screen.queryByRole("button", { name: /^Tables/ })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Views/ })).toBeNull();
    // One list by name: the view sits between the tables.
    const names = screen
      .getAllByRole("button", { name: /^(users|posts|user_stats)/ })
      .map((b) => b.textContent);
    expect(names.findIndex((n) => n?.startsWith("user_stats"))).toBeLessThan(
      names.findIndex((n) => n?.startsWith("users")),
    );
  });

  it("leaves out a lone Tables header (SQLite) and offers its menu on the list's empty area", async () => {
    connect("sqlite");
    vi.mocked(ipc.schema.schemas).mockResolvedValue([{ name: "main", isDefault: true }]);
    setSidebarOption("groupByKind", false);
    const { container } = renderSidebar();
    expect(await screen.findByRole("button", { name: /^users/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Tables/ })).toBeNull();
    // A row keeps its own menu.
    fireEvent.contextMenu(tableRow("users"));
    expect(screen.getByRole("menuitem", { name: /Open in new tab/ })).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    // The list's empty area: the hidden header's menu.
    fireEvent.contextMenu(container.querySelector('[data-slot="tree-list"]')!);
    expect(await screen.findByRole("menuitem", { name: "Item Overview" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Generate Diagram/ })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: /Open in new tab/ })).toBeNull();
  });

  it("offers the hidden Tables header's menu from the Sidebar options button too", async () => {
    connect("sqlite");
    vi.mocked(ipc.schema.schemas).mockResolvedValue([{ name: "main", isDefault: true }]);
    setSidebarOption("groupByKind", false);
    renderSidebar();
    expect(await screen.findByRole("button", { name: /^users/ })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Tables/ })).toBeNull();
    openMenu("Sidebar options");
    expect(screen.getByRole("menuitem", { name: "Item Overview" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Generate Diagram/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "New" })).toBeInTheDocument();
    // The view options stay below them.
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Show Recently Section" }),
    ).toBeInTheDocument();
  });

  it("keeps the Sidebar options menu to the view options while the Tables header shows", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    openMenu("Sidebar options");
    expect(
      screen.getByRole("menuitemcheckbox", { name: "Show Recently Section" }),
    ).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Item Overview" })).toBeNull();
  });

  it("switches between Items and History and remembers the pane", async () => {
    const { unmount } = renderSidebar();
    expect(radio("Items")).toHaveAttribute("aria-checked", "true");
    expect(await screen.findByRole("button", { name: /^Tables/ })).toBeInTheDocument();
    fireEvent.click(radio("History"));
    expect(radio("History")).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("textbox", { name: "Search history" })).toBeInTheDocument();
    // The tree stays mounted (scroll position, search) but hidden.
    expect(screen.queryByRole("textbox", { name: "Search for item" })).toBeNull();
    expect(JSON.parse(localStorage.getItem(PANE_STORAGE_KEY)!)).toBe("history");

    unmount();
    reloadSidebarPrefs();
    renderSidebar();
    expect(radio("History")).toHaveAttribute("aria-checked", "true");
  });

  it("switches panes with arrow keys and restores the item search", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    fireEvent.change(itemsSearch(), { target: { value: "users" } });

    await user.tab();
    expect(radio("Items")).toHaveFocus();
    for (const pane of ["Queries", "History", "Items"]) {
      await user.keyboard("{ArrowRight>}");
      await waitFor(() => {
        expect(radio(pane)).toHaveFocus();
        expect(radio(pane)).toHaveAttribute("aria-checked", "true");
      });
      await user.keyboard("{/ArrowRight}");
    }
    expect(itemsSearch()).toHaveValue("users");
    await user.tab();
    expect(screen.getByRole("button", { name: "Search options" })).toHaveFocus();
  });

  it("selects the focused pane even when the arrow key is released immediately", async () => {
    renderSidebar();
    const items = radio("Items");
    act(() => {
      items.focus();
      fireEvent.keyDown(items, { key: "ArrowRight" });
      fireEvent.keyUp(document.activeElement ?? items, { key: "ArrowRight" });
    });
    await waitFor(() => expect(radio("Queries")).toHaveFocus());
    expect(radio("Queries")).toHaveAttribute("aria-checked", "true");
  });

  it("⇧⌘F focuses the Items search, from the History pane too", async () => {
    setSidebarPane("history");
    renderSidebar();
    await act(() => actions.run("sidebar.focus-search"));
    expect(radio("Items")).toHaveAttribute("aria-checked", "true");
    expect(itemsSearch()).toHaveFocus();
  });

  it("filters the tree, ↓ from the search focuses the first table, Esc clears", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    fireEvent.change(itemsSearch(), { target: { value: "user" } });
    expect(screen.queryByRole("button", { name: /^posts/ })).toBeNull();
    fireEvent.keyDown(itemsSearch(), { key: "ArrowDown" });
    expect(tableRow("users")).toHaveFocus();
    // Only focus moves: nothing opens until the user picks a table.
    expect(useTabsStore.getState().tabs).toEqual([]);

    itemsSearch().focus();
    fireEvent.keyDown(itemsSearch(), { key: "Escape" });
    expect(itemsSearch()).toHaveValue("");
    expect(tableRow("posts")).toBeInTheDocument();
    // The first Esc only clears, so the next search can be typed; Esc on an empty field leaves.
    expect(itemsSearch()).toHaveFocus();
    fireEvent.keyDown(itemsSearch(), { key: "Escape" });
    expect(itemsSearch()).not.toHaveFocus();
  });

  it("clears the old item search when the workspace changes database in place", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    fireEvent.change(itemsSearch(), { target: { value: "^users$" } });
    expect(screen.queryByRole("button", { name: /^posts/ })).toBeNull();

    act(() => {
      const connections = useConnectionsStore.getState();
      connections.setInfo({ ...connections.byId.c1!.info, currentDatabase: "destination" });
    });

    expect(itemsSearch()).toHaveValue("");
    expect(tableRow("posts")).toBeInTheDocument();
  });

  it("returns focus to the search field when the clear button is used", async () => {
    const user = userEvent.setup();
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    await user.type(itemsSearch(), "users");
    await user.click(screen.getByRole("button", { name: "Clear search" }));
    expect(itemsSearch()).toHaveValue("");
    expect(itemsSearch()).toHaveFocus();
    await user.keyboard("posts");
    expect(itemsSearch()).toHaveValue("posts");
    expect(tableRow("posts")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^users/ })).toBeNull();
  });

  it("Enter in the search opens the first match in a tab of its own", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    fireEvent.change(itemsSearch(), { target: { value: "user" } });
    fireEvent.keyDown(itemsSearch(), { key: "Enter" });
    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({ kind: "table", table: { schema: "public", name: "users" } }),
    ]);
    expect(useTabsStore.getState().tabs[0]).not.toMatchObject({ preview: true });
  });

  it("offers Search in Database… when the search matches nothing", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    fireEvent.change(itemsSearch(), { target: { value: "zzz" } });
    expect(screen.getByText("No matches")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Search in Database…" }));
    expect(usePaletteStore.getState()).toMatchObject({
      open: true,
      mode: "objects",
      initialQuery: "zzz",
    });
    act(() => usePaletteStore.getState().setOpen(false));
  });

  it("offers New Table… in an empty schema", async () => {
    vi.spyOn(ipc.schema, "tables").mockResolvedValue([]);
    renderSidebar();
    expect(await screen.findByText("No tables")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "New Table…" }));
    expect(useObjectsStore.getState().dialog?.dialog).toMatchObject({ kind: "createTable" });
    act(() => closeObjectDialog());
  });

  it("Retry loads the tree again after an error", async () => {
    vi.spyOn(ipc.schema, "schemas")
      .mockRejectedValueOnce(new Error("connection reset"))
      .mockResolvedValue([{ name: "public", isDefault: true }]);
    renderSidebar();
    expect(await screen.findByText("connection reset")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /^Tables/ })).toBeInTheDocument();
  });

  it("hides Recent and the row counts by default; ⚙ turns them on", async () => {
    recordRecent(pinScope("p1", "tabler_dev"), { schema: "public", name: "tags" });
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    expect(screen.queryByRole("button", { name: /^Recent/ })).toBeNull();
    expect(tableRow("users")).toHaveTextContent(/^users$/);

    openMenu("Sidebar options");
    const showRecent = screen.getByRole("menuitemcheckbox", { name: "Show Recently Section" });
    expect(showRecent).toHaveAttribute("aria-checked", "false");
    fireEvent.click(showRecent);
    expect(screen.getByRole("button", { name: /^Recent/ })).toBeInTheDocument();
    expect(useSidebarPrefs.getState().options.showRecent).toBe(true);

    openMenu("Sidebar options");
    const rowCounts = screen.getByRole("menuitemcheckbox", { name: "Show Row Counts" });
    expect(rowCounts).toHaveAttribute("aria-checked", "false");
    fireEvent.click(rowCounts);
    expect(tableRow("users")).toHaveTextContent("users10");
    expect(JSON.parse(localStorage.getItem(OPTIONS_STORAGE_KEY)!)).toMatchObject({
      showRecent: true,
      showRowCounts: true,
    });
  });

  it("+ offers New Table… and New Query", async () => {
    const newQuery = vi.fn();
    const unregister = actions.register("tab.new-query", newQuery);
    try {
      renderSidebar();
      await screen.findByRole("button", { name: /^Tables/ });
      openMenu("New item");
      fireEvent.click(screen.getByRole("menuitem", { name: /New Query/ }));
      expect(newQuery).toHaveBeenCalledOnce();

      openMenu("New item");
      fireEvent.click(screen.getByRole("menuitem", { name: "New Table…" }));
      expect(await screen.findByRole("dialog", { name: "New Table" })).toBeInTheDocument();
    } finally {
      unregister();
    }
  });

  it("switches schemas from the picker, whose menu shows the system schemas too", async () => {
    vi.spyOn(ipc.objects, "systemSchemas").mockResolvedValue([
      { name: "information_schema", isDefault: false },
      { name: "pg_catalog", isDefault: false },
    ]);
    const { unmount } = renderSidebar();
    const picker = await screen.findByRole("button", { name: "Schema" });
    await waitFor(() => expect(picker).toHaveTextContent("public"));
    openMenu("Schema");
    expect(screen.getByRole("menuitemradio", { name: "public" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(screen.getByRole("menuitemradio", { name: "inventory" }));
    expect(useConnectionsStore.getState().byId.c1!.currentSchema).toBe("inventory");

    openMenu("Schema");
    const system = screen.getByRole("menuitemcheckbox", { name: "Show System Schemas" });
    expect(system).toHaveAttribute("aria-checked", "false");
    fireEvent.click(system);
    expect(useSidebarPrefs.getState().options.showSystemSchemas).toBe(true);
    openMenu("Schema");
    expect(await screen.findByRole("menuitemradio", { name: "pg_catalog" })).toBeInTheDocument();
    unmount();

    vi.spyOn(ipc.schema, "schemas").mockResolvedValue([{ name: "tabler_dev", isDefault: true }]);
    connect("mysql");
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    expect(screen.queryByRole("button", { name: "Schema" })).toBeNull();
  });

  it("lazy load lists the schemas; a node loads its items once expanded", async () => {
    const tables = vi.mocked(ipc.schema.tables);
    tables.mockImplementation(async (_c, schema) =>
      schema === "inventory" ? [{ ...table("items"), schema: "inventory" }] : TABLES,
    );
    setLazyLoad("p1", true, null);
    renderSidebar();
    const pub = await screen.findByRole("button", { name: /^public/ });
    // The current (default) schema starts expanded; the others are not loaded.
    expect(pub).toHaveAttribute("aria-expanded", "true");
    expect(await screen.findByRole("button", { name: /^users/ })).toBeInTheDocument();
    const inventory = () => screen.getByRole("button", { name: /^inventory/ });
    expect(inventory()).toHaveAttribute("aria-expanded", "false");
    expect(tables).not.toHaveBeenCalledWith("c1", "inventory");
    // The tree lists the schemas: no switcher at the bottom.
    expect(screen.queryByRole("button", { name: "Schema" })).toBeNull();

    fireEvent.click(inventory());
    expect(await screen.findByRole("button", { name: /^items/ })).toBeInTheDocument();
    expect(tables).toHaveBeenCalledWith("c1", "inventory");
    expect(inventory()).toHaveAttribute("aria-expanded", "true");
    expect(useConnectionsStore.getState().byId.c1!.currentSchema).toBe("inventory");

    // ← collapses a node; its count stays.
    inventory().focus();
    fireEvent.keyDown(inventory(), { key: "ArrowLeft" });
    expect(inventory()).toHaveAttribute("aria-expanded", "false");
    expect(inventory()).toHaveTextContent("inventory1");
    expect(screen.queryByRole("button", { name: /^items/ })).toBeNull();

    // A search hides the loaded nodes without a match.
    fireEvent.change(itemsSearch(), { target: { value: "item" } });
    expect(screen.queryByRole("button", { name: /^public/ })).toBeNull();
    expect(inventory()).toBeInTheDocument();
  });

  it("toggles Lazy Load Schema Items from ⚙ (per saved connection)", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    openMenu("Sidebar options");
    const lazy = screen.getByRole("menuitemcheckbox", { name: "Lazy Load Schema Items" });
    expect(lazy).toHaveAttribute("aria-checked", "false");
    fireEvent.click(lazy);
    expect(await screen.findByRole("button", { name: /^inventory/ })).toBeInTheDocument();
    expect(JSON.parse(localStorage.getItem(LAZY_STORAGE_KEY)!)).toEqual({
      p1: { value: true, base: null },
    });
  });

  it("the search menu sets the Matching Strategy and opens Search in Database…", async () => {
    renderSidebar();
    await screen.findByRole("button", { name: /^Tables/ });
    fireEvent.change(itemsSearch(), { target: { value: "pst" } });
    // Fuzzy by default: "pst" finds posts.
    expect(tableRow("posts")).toBeInTheDocument();
    openMenu("Search options");
    fireEvent.click(screen.getByRole("menuitem", { name: "Matching Strategy" }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Contains" }));
    expect(useSidebarPrefs.getState().matchStrategy).toBe("contains");
    expect(screen.queryByRole("button", { name: /^posts/ })).toBeNull();
    expect(JSON.parse(localStorage.getItem(MATCH_STORAGE_KEY)!)).toBe("contains");

    openMenu("Search options");
    fireEvent.click(screen.getByRole("menuitem", { name: "Search in Database…" }));
    expect(usePaletteStore.getState()).toMatchObject({
      open: true,
      mode: "objects",
      initialQuery: "pst",
    });
    act(() => usePaletteStore.getState().setOpen(false));
  });
});
