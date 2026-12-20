import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { resetThemesForTests, useThemes } from "@/features/appearance/themesStore";
import { useConnectionDialog } from "@/features/connections/store";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { useStructureStore } from "@/features/structure/store";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { showMetricsWorkspace } from "@/features/tabs/workspaces";
import { BASE_CAPS } from "@/lib/caps";
import { ipc, type ConnectionInfo, type DatabaseInfo, type TableSummary } from "@/lib/ipc";
import { profile } from "@/lib/ipc/mock/fixtures";
import { isMac } from "@/lib/keys/combo";
import { applyKeymapOverrides } from "@/lib/keys/keymap";
import { EMPTY_OVERRIDES } from "@/lib/keys/overrides";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { resetPrefsForTests, setPref } from "@/stores/prefs";
import { actions } from "./actions";
import { CommandPalette } from "./CommandPalette";
import { useDefaultActions } from "./defaultActions";
import { MRU_STORAGE_KEY } from "./mru";
import { usePaletteStore, type PaletteMode } from "./store";
import { cancelTabSurfaceFocus } from "./focus";

const mod = isMac ? { metaKey: true } : { ctrlKey: true };

const info: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Local PG",
  color: "green",
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};

const tables: TableSummary[] = ["users", "orders", "order_items", "audit_log"].map((name) => ({
  name,
  schema: "public",
  kind: "table",
  rowEstimate: 10,
  sizeBytes: null,
  comment: null,
}));

const databases: DatabaseInfo[] = ["app", "shop"].map((name) => ({
  name,
  owner: null,
  encoding: "UTF8",
  isCurrent: name === "app",
}));

function renderPalette(
  extra?: ReactNode,
  { mode = "all", setup }: { mode?: PaletteMode; setup?: (qc: QueryClient) => void } = {},
) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(
    ["profiles"],
    [
      profile({ id: "p1", name: "Local PG", driver: "postgres" }),
      profile({ id: "p2", name: "Staging MySQL", driver: "mysql" }),
    ],
  );
  qc.setQueryData(["schemas", "c1"], [{ name: "public", isDefault: true }]);
  qc.setQueryData(["tables", "c1", "public"], tables);
  setup?.(qc);
  render(
    <QueryClientProvider client={qc}>
      {extra}
      <CommandPalette />
    </QueryClientProvider>,
  );
  act(() => usePaletteStore.getState().toggle(mode));
  return screen.getByRole("combobox");
}

/** Two databases ("app" is current) and two schemas on the active connection. */
function withDatabases(qc: QueryClient) {
  qc.setQueryData(["databases", "c1"], databases);
  qc.setQueryData(
    ["schemas", "c1"],
    [
      { name: "public", isDefault: true },
      { name: "inventory", isDefault: false },
    ],
  );
}

const press = (el: HTMLElement, key: string, shift = false) =>
  fireEvent.keyDown(el, { key, code: `Key${key.toUpperCase()}`, ...mod, shiftKey: shift });

function groupLabels(): string[] {
  return Array.from(document.querySelectorAll("[cmdk-group-heading]")).map(
    (h) => h.textContent ?? "",
  );
}

const optionTexts = () => screen.getAllByRole("option").map((o) => o.textContent ?? "");

/** The option labelled `label` whose kind (shown last) is `kind`. */
function option(label: string, kind: string): HTMLElement {
  const found = screen
    .getAllByRole("option")
    .find((o) => o.textContent?.startsWith(label) && o.textContent.endsWith(kind));
  if (!found) throw new Error(`No ${kind} option "${label}" in ${JSON.stringify(optionTexts())}`);
  return found;
}

const type = (value: string) =>
  fireEvent.change(screen.getByRole("combobox"), { target: { value } });

/** A real click: the pointer goes down on the row, then the click arrives. */
const click = (el: HTMLElement, init: object = {}) => {
  fireEvent.pointerDown(el, init);
  fireEvent.click(el, init);
};
const doubleClick = (el: HTMLElement) => {
  click(el);
  click(el);
  fireEvent.doubleClick(el);
};
const tabsOf = () =>
  useTabsStore
    .getState()
    .tabs.filter((t) => t.kind === "table")
    .map((t) => t.id);

beforeAll(() => {
  // jsdom has no layout; cmdk scrolls the selected item into view.
  if (!Element.prototype.scrollIntoView) {
    Element.prototype.scrollIntoView = function scrollIntoView() {};
  }
});

const cleanups: Array<() => void> = [];

beforeEach(() => {
  localStorage.removeItem(MRU_STORAGE_KEY);
  usePaletteStore.setState({ open: false, mode: "all", session: 0, connecting: [] });
  useStructureStore.setState({ byTab: {} });
  useDatabaseSwitchStore.setState({ pending: {} });
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    queryCounter: 0,
    closeRequest: null,
  });
  useTableTabsStore.setState({ slices: {} });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  useConnectionsStore.getState().add(info);
  useUiStore.setState({ view: "workspace", themePref: "system" });
});

afterEach(() => {
  // The focus poll of a chosen item must not outlive the test (jsdom is gone by then).
  cancelTabSurfaceFocus();
  cleanups.splice(0).forEach((c) => c());
  vi.restoreAllMocks();
});

/** Stand-in for TabContent: only the active tab's grid is mounted (keyed by tab id). */
function FakeTabContent() {
  const activeId = useTabsStore((s) => s.activeId);
  return activeId ? (
    <div key={activeId} data-scope="grid" tabIndex={0} data-testid={`grid-${activeId}`} />
  ) : null;
}

function DefaultActions() {
  useDefaultActions();
  return null;
}

/**
 * jsdom has no CSS animations. Gives the dialog content and overlay an exit animation while
 * closed, so Radix keeps them mounted until `animationend` like in the browser.
 */
function simulateDialogAnimations() {
  const real = window.getComputedStyle.bind(window);
  vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
    const style = real(el, pseudo);
    const slot = el instanceof HTMLElement ? el.dataset.slot : undefined;
    if (slot !== "dialog-content" && slot !== "dialog-overlay") return style;
    return new Proxy(style, {
      get(target, prop) {
        if (prop === "animationName")
          return (el as HTMLElement).dataset.state === "closed" ? "exit" : "enter";
        const value: unknown = Reflect.get(target, prop);
        return typeof value === "function" ? (value as () => unknown).bind(target) : value;
      },
    });
  });
  if (!globalThis.CSS?.escape) {
    vi.stubGlobal("CSS", { ...globalThis.CSS, escape: (s: string) => s });
  }
  return () => {
    for (const el of document.querySelectorAll<HTMLElement>(
      "[data-slot=dialog-content], [data-slot=dialog-overlay]",
    )) {
      act(() => {
        el.dispatchEvent(Object.assign(new Event("animationend"), { animationName: "exit" }));
      });
    }
  };
}

function stageEdits(tabId: string, n: number) {
  let staging = emptyStaging();
  for (let i = 0; i < n; i++) staging = insertRow(staging, `new:${i}`, []);
  useTableTabsStore.getState().update(tabId, { staging });
}

describe("CommandPalette", () => {
  it("localizes the palette and finds commands in either UI language or English", () => {
    act(() => setPref("uiLanguage", "id"));
    cleanups.push(actions.register("admin.process-list", () => undefined));
    try {
      const input = renderPalette();
      expect(input).toHaveAttribute(
        "placeholder",
        "Cari tabel, view, basis data, koneksi, dan perintah",
      );
      fireEvent.change(input, { target: { value: "> Daftar Proses" } });
      expect(screen.getByRole("option", { name: /Daftar Proses/ })).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "> Process List" } });
      expect(screen.getByRole("option", { name: /Daftar Proses/ })).toBeInTheDocument();
      act(() => setPref("uiLanguage", "en-US"));
      expect(screen.getByRole("option", { name: /Process List/ })).toBeInTheDocument();
    } finally {
      act(() => resetPrefsForTests());
    }
  });

  it("offers export for a readable, ready session with the export capability", () => {
    cleanups.push(actions.register("export.open", () => {}));
    const connections = useConnectionsStore.getState();
    const offered = () =>
      screen.queryAllByRole("option").some((option) => option.textContent?.startsWith("Export…"));
    connections.setInfo({ ...info, driver: "duckdb", capabilities: BASE_CAPS.duckdb });
    renderPalette();
    type(">Export");
    expect(offered()).toBe(false);

    act(() => connections.setInfo({ ...info, readOnly: true }));
    expect(offered()).toBe(true);

    act(() => connections.setSwitchingDatabase(info.connectionId, true));
    expect(offered()).toBe(false);
  });

  it("lists only import commands the active connection offers", () => {
    for (const id of ["import.csv", "import.json", "import.sql"] as const) {
      cleanups.push(actions.register(id, () => {}));
    }
    const connections = useConnectionsStore.getState();
    connections.add({
      ...info,
      connectionId: "duckdb-import-caps",
      profileId: "p-duckdb-import-caps",
      name: "Local DuckDB",
      driver: "duckdb",
      capabilities: BASE_CAPS.duckdb,
    });
    connections.setActive("duckdb-import-caps");
    const csv = "Import from CSV…";
    const json = "Import from JSON…";
    const sql = "Import from SQL Dump…";
    const offeredImports = () =>
      [csv, json, sql].filter((title) =>
        screen.queryAllByRole("option").some((option) => option.textContent?.startsWith(title)),
      );

    renderPalette();
    type(">Import from");
    expect(offeredImports()).toEqual([]);

    act(() => connections.setActive(info.connectionId));
    expect(offeredImports()).toEqual([csv, json, sql]);

    act(() =>
      connections.setInfo({
        ...info,
        capabilities: { ...BASE_CAPS.postgres, features: ["importJson"] },
      }),
    );
    expect(offeredImports()).toEqual([json]);

    act(() => connections.setInfo({ ...info, readOnly: true }));
    expect(offeredImports()).toEqual([]);

    act(() => {
      connections.setInfo(info);
      connections.setSwitchingDatabase(info.connectionId, true);
    });
    expect(offeredImports()).toEqual([]);
    act(() => connections.setSwitchingDatabase(info.connectionId, false));
    expect(offeredImports()).toEqual([csv, json, sql]);
  });

  it("lists only the schema's tables for an empty query: flat, alphabetical, with their kind", () => {
    useTabsStore.getState().newQuery("c1");
    cleanups.push(actions.register("ui.toggle-sidebar", () => {}));
    const input = renderPalette(undefined, { setup: withDatabases });
    expect(input).toHaveAttribute(
      "placeholder",
      "Search tables, views, databases, connections and commands",
    );
    expect(groupLabels()).toEqual([]);
    expect(optionTexts()).toEqual([
      expect.stringMatching(/^audit_log.*table$/),
      expect.stringMatching(/^order_items.*table$/),
      expect.stringMatching(/^orders.*table$/),
      expect.stringMatching(/^users.*table$/),
    ]);
    // The row estimate stays, muted.
    expect(within(option("users", "table")).getByText("10")).toBeInTheDocument();
    expect(screen.getByTestId("palette-command-hint")).toHaveTextContent("Type > for all commands");
    // The header tells whose tables these are.
    expect(screen.getByText("· public")).toBeInTheDocument();
  });

  it("ranks tables, tabs, schemas, databases and connections in one flat list", () => {
    useTabsStore.getState().newQuery("c1");
    cleanups.push(actions.register("ui.toggle-sidebar", () => {}));
    renderPalette(undefined, { setup: withDatabases });
    type("app");
    // The objects come first, without a heading; the commands that match ("appearance" is a
    // keyword of the themes) follow under their own.
    expect(groupLabels()).toEqual(["Commands"]);
    const texts = optionTexts();
    expect(texts[0]).toMatch(/^app.*database$/);
    expect(texts.slice(1).every((t) => t.startsWith("Theme: "))).toBe(true);
    expect(within(option("app", "database")).getByLabelText("Current")).toBeInTheDocument();
    type("inv");
    expect(optionTexts()).toEqual([expect.stringMatching(/^inventory.*schema$/)]);
    type("query");
    expect(optionTexts()).toEqual([expect.stringMatching(/^Query 1.*tab$/)]);
    // Prefix hits first, then contiguous ones; ties alphabetically whatever their kind.
    type("o");
    expect(optionTexts()).toEqual([
      expect.stringMatching(/^order_items.*table$/),
      expect.stringMatching(/^orders.*table$/),
      expect.stringMatching(/^audit_log.*table$/),
      expect.stringMatching(/^inventory.*schema$/),
      expect.stringMatching(/^Local PG.*connection$/),
      expect.stringMatching(/^shop.*database$/),
    ]);
    type("stm");
    expect(optionTexts()).toEqual([expect.stringMatching(/^Staging MySQL.*connection$/)]);
    // Nothing but a command matches "sidebar": it comes under "Commands".
    type("sidebar");
    expect(groupLabels()).toEqual(["Commands"]);
    expect(optionTexts()).toEqual([expect.stringMatching(/^Toggle Sidebar/)]);
  });

  it("lists a few matching commands after the objects, every command after >", () => {
    cleanups.push(
      actions.register("ui.toggle-sidebar", () => {}),
      actions.register("grid.duplicate-row", () => {}),
    );
    renderPalette();
    // One character: objects only (no command).
    type("d");
    expect(groupLabels()).toEqual([]);
    expect(screen.queryByRole("option", { name: /Duplicate Row/ })).toBeNull();
    // Two characters: the matching commands follow the objects, each with its shortcut.
    type("du");
    expect(groupLabels()).toEqual(["Commands"]);
    expect(optionTexts()).toEqual([expect.stringMatching(/^Duplicate Row/)]);
    type("sidebar");
    const hit = screen.getByRole("option", { name: /Toggle Sidebar/ });
    expect(within(hit).getByText(isMac ? "⌘0" : "Ctrl+0")).toBeInTheDocument();
    // An object of that name stays first.
    type("users");
    expect(groupLabels()).toEqual([]);
    type("> du");
    expect(optionTexts()).toEqual([expect.stringMatching(/^Duplicate Row/)]);
    // No kinds, no "Type >" hint among commands.
    expect(screen.queryByTestId("palette-command-hint")).toBeNull();
    type(">");
    const toggle = screen.getByRole("option", { name: /Toggle Sidebar/ });
    expect(within(toggle).getByText(isMac ? "⌘0" : "Ctrl+0")).toBeInTheDocument();
    // …and actions without a handler are hidden.
    expect(screen.queryByRole("option", { name: /Commit Changes/ })).toBeNull();
    expect(screen.queryByRole("option", { name: /Open Anything/ })).toBeNull();
    expect(screen.getByRole("option", { name: /Theme: Dark/ })).toBeInTheDocument();
  });

  it("updates Go Back while its only history destination changes availability", () => {
    const previousConnection = "c2";
    useConnectionsStore
      .getState()
      .add(
        { ...info, connectionId: previousConnection, name: "Previous workspace" },
        { activate: false },
      );
    const tabs = useTabsStore.getState();
    tabs.newQuery(previousConnection);
    tabs.newQuery(info.connectionId);
    renderPalette(<DefaultActions />);

    type(">Go Forward");
    expect(screen.queryByRole("option", { name: /^Go Forward/ })).not.toBeInTheDocument();
    type(">Go Back");
    expect(screen.getByRole("option", { name: /^Go Back/ })).toBeVisible();

    const setSwitching = (switching: boolean) =>
      act(() => useConnectionsStore.getState().setSwitchingDatabase(previousConnection, switching));
    setSwitching(true);
    expect(screen.queryByRole("option", { name: /^Go Back/ })).not.toBeInTheDocument();
    setSwitching(false);
    expect(screen.getByRole("option", { name: /^Go Back/ })).toBeVisible();
  });

  it("can reopen a closed tab from the current workspace through Open Anything", async () => {
    const tabs = useTabsStore.getState();
    const id = tabs.newQuery(info.connectionId);
    renderPalette(<DefaultActions />);
    type(">Reopen Closed Tab");
    const actionName = { name: /^Reopen Closed Tab/ };
    expect(screen.queryByRole("option", actionName)).not.toBeInTheDocument();

    act(() => tabs.close(id));
    fireEvent.click(screen.getByRole("option", actionName));
    await waitFor(() => expect(useTabsStore.getState().activeId).toBe(id));
    expect(useTabsStore.getState().closed.some((tab) => tab.id === id)).toBe(false);
  });

  it("can close Metrics Boards through Open Anything with no database tabs", async () => {
    expect(showMetricsWorkspace()).toBe(true);
    expect(useTabsStore.getState().tabs).toHaveLength(0);
    renderPalette(<DefaultActions />);
    type(">Close Tab");
    fireEvent.click(screen.getByRole("option", { name: /^Close Tab/ }));
    await waitFor(() => expect(useUiStore.getState().view).toBe("workspace"));
  });

  it("matches strictly and highlights matched characters", () => {
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "ord" } });
    expect(groupLabels()).toEqual([]);
    expect(optionTexts()).toEqual([
      expect.stringMatching(/^order_items/),
      expect.stringMatching(/^orders/),
    ]);
    const first = screen.getAllByRole("option")[0]!;
    expect(first).toHaveAttribute("aria-selected", "true");
    expect(first.querySelector("mark")?.textContent).toBe("ord");
    // Scattered characters do not match ("ua" is in "users" and "audit_log" only as a subsequence).
    fireEvent.change(input, { target: { value: "ua" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);

    fireEvent.change(input, { target: { value: "qqqq" } });
    expect(screen.queryAllByRole("option")).toHaveLength(0);
    expect(screen.getByText("No matches")).toBeInTheDocument();
  });

  it("completes the selected name inline and accepts it with Tab or →", async () => {
    const input = renderPalette();
    type("aud");
    expect(screen.getByTestId("palette-completion")).toHaveTextContent("audit_log");
    expect(screen.getByTestId("palette-completion").lastChild).toHaveTextContent(/^it_log$/);
    fireEvent.keyDown(input, { key: "Tab", code: "Tab" });
    expect(input).toHaveValue("audit_log");
    expect(screen.queryByTestId("palette-completion")).toBeNull();

    type("us");
    await waitFor(() =>
      expect(option("User by id", "query")).toHaveAttribute("aria-selected", "true"),
    );
    fireEvent.keyDown(input, { key: "ArrowDown", code: "ArrowDown" });
    expect(option("users", "table")).toHaveAttribute("aria-selected", "true");
    expect(screen.getByTestId("palette-completion")).toHaveTextContent("users");

    (input as HTMLInputElement).setSelectionRange(1, 1);
    fireEvent.keyDown(input, { key: "ArrowRight", code: "ArrowRight" });
    expect(input).toHaveValue("us");
    (input as HTMLInputElement).setSelectionRange(2, 2);
    fireEvent.keyDown(input, { key: "ArrowRight", code: "ArrowRight" });
    expect(input).toHaveValue("users");
    // Only prefixes complete; commands never do.
    type("dit");
    expect(screen.queryByTestId("palette-completion")).toBeNull();
    type(">");
    expect(screen.queryByTestId("palette-completion")).toBeNull();
  });

  it("lists the saved connections when no connection is open", () => {
    useConnectionsStore.getState().remove("c1");
    renderPalette();
    expect(optionTexts()).toEqual([
      expect.stringMatching(/^Local PG.*connection$/),
      expect.stringMatching(/^Staging MySQL.*connection$/),
    ]);
  });

  it("shows the loading placeholder inline while the tables load", () => {
    vi.spyOn(ipc.schema, "tables").mockReturnValue(new Promise(() => {}));
    renderPalette(undefined, {
      setup: (qc) => qc.removeQueries({ queryKey: ["tables", "c1", "public"] }),
    });
    expect(groupLabels()).toEqual([]);
    expect(screen.getByText("Loading tables…")).toBeInTheDocument();
    type("stag");
    expect(optionTexts()).toEqual([expect.stringMatching(/^Staging MySQL/)]);
    expect(screen.getByText("Loading tables…")).toBeInTheDocument();
  });

  describe("a click selects, Return or a double-click opens, ⌘ opens in a new tab", () => {
    const orders = { schema: "public", name: "orders" };

    it("does not open a table on a single click; a double-click and Return do", async () => {
      renderPalette();
      type("orders");
      const row = option("orders", "table");
      click(row);
      // Still open, nothing opened, the row is the selected one.
      expect(usePaletteStore.getState().open).toBe(true);
      expect(useTabsStore.getState().tabs).toHaveLength(0);
      expect(row).toHaveAttribute("aria-selected", "true");
      click(row);
      expect(useTabsStore.getState().tabs).toHaveLength(0);

      doubleClick(row);
      await waitFor(() => expect(useTabsStore.getState().tabs).toHaveLength(1));
      expect(useTabsStore.getState().tabs[0]).toMatchObject({ kind: "table", title: "orders" });
      expect(usePaletteStore.getState().open).toBe(false);

      // Return opens as before.
      act(() => usePaletteStore.getState().setOpen(true));
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: "users" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() =>
        expect(useTabsStore.getState().tabs.some((t) => t.title === "users")).toBe(true),
      );
    });

    it("a click moves the selection to the row it lands on", () => {
      renderPalette();
      type("or");
      const rows = screen.getAllByRole("option");
      expect(rows.length).toBeGreaterThan(1);
      const last = rows[rows.length - 1]!;
      expect(last).toHaveAttribute("aria-selected", "false");
      click(last);
      expect(last).toHaveAttribute("aria-selected", "true");
      expect(useTabsStore.getState().tabs).toHaveLength(0);
    });

    it("⌘-click opens the table in a new tab at once, even when it is open already", async () => {
      useTabsStore.getState().openTable("c1", orders);
      renderPalette();
      type("orders");
      expect(tabsOf()).toHaveLength(1);
      click(option("orders", "table"), mod);
      await waitFor(() => expect(tabsOf()).toHaveLength(2));
      const [first, second] = useTabsStore.getState().tabs;
      expect(second!.id).not.toBe(first!.id);
      expect(second).toMatchObject({ kind: "table", table: orders });
      expect(second).not.toHaveProperty("preview");
      expect(usePaletteStore.getState().open).toBe(false);
    });

    it("⌘↩ opens another tab of an open table; ↩ shows the one that is open", async () => {
      const first = useTabsStore.getState().openTable("c1", orders);
      useTabsStore.getState().newQuery("c1");
      renderPalette();
      const pick = async (alt: boolean) => {
        act(() => usePaletteStore.getState().setOpen(true));
        const input = screen.getByRole("combobox");
        fireEvent.change(input, { target: { value: "orders" } });
        fireEvent.keyDown(input, { key: "Enter", code: "Enter", ...(alt ? mod : {}) });
        await waitFor(() => expect(usePaletteStore.getState().open).toBe(false));
      };
      // Plain ↩: the table's own tab is activated, no second one appears.
      await pick(false);
      await waitFor(() => expect(useTabsStore.getState().activeId).toBe(first));
      expect(tabsOf()).toEqual([first]);
      // ⌘↩: another tab, every time.
      await pick(true);
      await waitFor(() => expect(tabsOf()).toHaveLength(2));
      await pick(true);
      await waitFor(() => expect(tabsOf()).toHaveLength(3));
      expect(new Set(tabsOf()).size).toBe(3);
      expect(useTabsStore.getState().tabs.filter((t) => t.kind === "table")).toEqual(
        Array(3).fill(expect.objectContaining({ table: orders })),
      );
    });

    it("Search in Database… follows the same rules", async () => {
      vi.spyOn(ipc.objects, "databaseItems").mockResolvedValue({
        tables: tables.slice(0, 2),
        routines: [],
      });
      renderPalette(undefined, { mode: "objects" });
      type("orders");
      const row = await waitFor(() => option("orders", "table"));
      click(row);
      expect(usePaletteStore.getState().open).toBe(true);
      expect(useTabsStore.getState().tabs).toHaveLength(0);
      doubleClick(option("orders", "table"));
      await waitFor(() => expect(tabsOf()).toHaveLength(1));
      // ⌘-click: another tab of the same table.
      act(() => usePaletteStore.getState().openPalette("objects", "orders"));
      click(await waitFor(() => option("orders", "table")), mod);
      await waitFor(() => expect(tabsOf()).toHaveLength(2));
    });

    it("Switch Connection: a click only selects, a double-click switches", async () => {
      useConnectionsStore.getState().add({
        ...info,
        connectionId: "c2",
        profileId: "p2",
        name: "Staging MySQL",
        driver: "mysql",
      });
      useConnectionsStore.getState().setActive("c1");
      renderPalette(undefined, { mode: "connections" });
      const row = screen.getByRole("option", { name: /^Staging MySQL/ });
      click(row);
      expect(usePaletteStore.getState().open).toBe(true);
      expect(useConnectionsStore.getState().activeId).toBe("c1");
      expect(row).toHaveAttribute("aria-selected", "true");
      doubleClick(row);
      await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c2"));
      expect(usePaletteStore.getState().open).toBe(false);
    });

    it("Switch Database keeps its click rules", async () => {
      renderPalette(undefined, { mode: "databases", setup: withDatabases });
      const row = screen.getByRole("option", { name: /^inventory/ });
      click(row);
      expect(usePaletteStore.getState().open).toBe(true);
      expect(useConnectionsStore.getState().byId.c1!.currentSchema).not.toBe("inventory");
      doubleClick(row);
      await waitFor(() =>
        expect(useConnectionsStore.getState().byId.c1!.currentSchema).toBe("inventory"),
      );
    });

    it("keeps Switch Connection open while the matching profile is connecting", async () => {
      const staging = profile({ id: "p2", name: "Staging MySQL", driver: "mysql" });
      vi.spyOn(ipc.profiles, "get").mockResolvedValue(staging);
      const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue({
        ...info,
        profileId: staging.id,
        connectionId: "staging",
        name: staging.name,
        driver: "mysql",
      });
      usePaletteStore.getState().beginConnect(staging.id);
      const input = renderPalette(undefined, { mode: "connections" });
      type("Staging MySQL");
      const row = screen.getByRole("option", { name: /^Staging MySQL.*Connecting/ });
      doubleClick(row);
      expect(usePaletteStore.getState().open).toBe(true);
      expect(row).toHaveAttribute("aria-disabled", "true");
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(usePaletteStore.getState().open).toBe(true);
      expect(input).toHaveValue("Staging MySQL");
      expect(connect).not.toHaveBeenCalled();
      expect(localStorage.getItem(MRU_STORAGE_KEY)).toBeNull();

      act(() => usePaletteStore.getState().endConnect(staging.id));
      expect(screen.getByRole("option", { name: /^Staging MySQL/ })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("staging"));
      expect(connect).toHaveBeenCalledOnce();
    });

    it.each(["switching databases", "disconnecting"] as const)(
      "keeps the query and focus when the selected connection starts %s",
      async (transition) => {
        const connections = useConnectionsStore.getState();
        connections.add(
          {
            ...info,
            connectionId: "c2",
            profileId: "p2",
            name: "Staging MySQL",
            driver: "mysql",
          },
          { activate: false },
        );
        const activeChanges: string[] = [];
        cleanups.push(
          useConnectionsStore.subscribe((next, previous) => {
            if (next.activeId && next.activeId !== previous.activeId) {
              activeChanges.push(next.activeId);
            }
          }),
        );
        const connect = vi.spyOn(ipc.connections, "connect");
        const input = renderPalette(undefined, { mode: "connections" });
        type("Staging MySQL");
        const findRow = () => screen.getByRole("option", { name: /^Staging MySQL/ });
        const row = findRow();
        expect(input).toHaveFocus();
        expect(row).toHaveAttribute("aria-selected", "true");

        function setPending(pending: boolean) {
          act(() => {
            if (transition === "switching databases") {
              connections.setSwitchingDatabase("c2", pending);
            } else {
              useConnectionsStore.setState({ disconnecting: pending ? ["c2"] : [] });
            }
          });
        }

        const enter = { key: "Enter", code: "Enter" };
        setPending(true);
        fireEvent.keyDown(input, enter);
        expect(usePaletteStore.getState().open).toBe(true);
        expect(screen.getByRole("combobox")).toBe(input);
        expect(input).toHaveValue("Staging MySQL");
        expect(input).toHaveFocus();
        expect(findRow()).toBe(row);
        expect(row).toHaveAttribute("aria-disabled", "true");
        expect(useConnectionsStore.getState().activeId).toBe("c1");
        expect(activeChanges).toEqual([]);
        expect(localStorage.getItem(MRU_STORAGE_KEY)).toBeNull();

        setPending(false);
        expect(findRow()).toBe(row);
        expect(row).not.toHaveAttribute("aria-disabled", "true");
        expect(input).toHaveFocus();
        fireEvent.keyDown(input, enter);
        await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c2"));
        expect(usePaletteStore.getState().open).toBe(false);
        expect(connect).not.toHaveBeenCalled();
        expect(activeChanges).toEqual(["c2"]);
        expect(localStorage.getItem(MRU_STORAGE_KEY)).toBe(JSON.stringify(["conn:p2"]));
      },
    );

    it("switches to the ready workspace when the selected profile's usual database is switching", async () => {
      const connections = useConnectionsStore.getState();
      const stagingInfo = {
        ...info,
        profileId: "p2",
        name: "Staging MySQL",
        driver: "mysql" as const,
      };
      connections.add(
        { ...stagingInfo, connectionId: "c2", currentDatabase: "staging" },
        { activate: false },
      );
      connections.add(
        { ...stagingInfo, connectionId: "c3", currentDatabase: "reports" },
        { activate: false },
      );
      connections.setSwitchingDatabase("c2", true);
      const connect = vi.spyOn(ipc.connections, "connect");
      const input = renderPalette(undefined, {
        mode: "connections",
        setup: (qc) => {
          qc.setQueryData(
            ["profiles"],
            [profile({ id: "p2", name: "Staging MySQL", driver: "mysql", database: "staging" })],
          );
        },
      });
      type("Staging MySQL");
      expect(screen.getByRole("option", { name: /^Staging MySQL/ })).not.toHaveAttribute(
        "aria-disabled",
        "true",
      );
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c3"));
      expect(usePaletteStore.getState().open).toBe(false);
      expect(connect).not.toHaveBeenCalled();
    });

    it("a command row opens on a double-click only", async () => {
      const run = vi.fn();
      cleanups.push(actions.register("ui.toggle-sidebar", run));
      renderPalette();
      type("> toggle sidebar");
      const row = screen.getByRole("option", { name: /Toggle Sidebar/ });
      click(row);
      expect(run).not.toHaveBeenCalled();
      expect(usePaletteStore.getState().open).toBe(true);
      doubleClick(row);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(1));
    });
  });

  it("opens a table in a new tab on ⌘-click", async () => {
    renderPalette();
    type("orders");
    const row = option("orders", "table");
    fireEvent.pointerDown(row, mod);
    fireEvent.click(row, mod);
    await waitFor(() => expect(useTabsStore.getState().tabs).toHaveLength(1));
    expect(useTabsStore.getState().tabs[0]).toMatchObject({ title: "orders" });
    expect(useTabsStore.getState().tabs[0]).not.toHaveProperty("preview");
  });

  it("opens the data tab on Enter after closing, and records it as recent", async () => {
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "orders" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(useTabsStore.getState().tabs).toHaveLength(1));
    expect(usePaletteStore.getState().open).toBe(false);
    expect(useTabsStore.getState().tabs[0]).toMatchObject({
      kind: "table",
      connectionId: "c1",
      table: { schema: "public", name: "orders" },
    });
    expect(JSON.parse(localStorage.getItem(MRU_STORAGE_KEY)!)).toEqual(["table:p1:public:orders"]);
  });

  it("opens tables in the preview tab on Enter, and in a new tab on ⌘Enter", async () => {
    const pick = async (name: string, alt = false) => {
      act(() => usePaletteStore.getState().setOpen(true));
      const input = screen.getByRole("combobox");
      fireEvent.change(input, { target: { value: name } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter", ...(alt ? mod : {}) });
      await waitFor(() => expect(usePaletteStore.getState().open).toBe(false));
      await waitFor(() =>
        expect(useTabsStore.getState().tabs.some((t) => t.title === name)).toBe(true),
      );
    };
    renderPalette();
    act(() => usePaletteStore.getState().setOpen(false));
    const titles = () =>
      useTabsStore.getState().tabs.map((t) => [t.title, t.kind !== "query" && t.preview === true]);

    await pick("orders");
    expect(titles()).toEqual([["orders", true]]);
    // The next one replaces the preview tab.
    await pick("users");
    expect(titles()).toEqual([["users", true]]);
    await pick("audit_log", true);
    expect(titles()).toEqual([
      ["users", true],
      ["audit_log", false],
    ]);
    expect(useTabsStore.getState().tabs.every((t) => t.kind === "table")).toBe(true);
  });

  it("lists recently opened tables first when the query is empty, and nothing else", () => {
    localStorage.setItem(
      MRU_STORAGE_KEY,
      JSON.stringify([
        "cmd:theme.dark",
        "table:p1:public:users",
        "conn:p2",
        "table:p1:public:orders",
      ]),
    );
    renderPalette();
    expect(groupLabels()).toEqual([]);
    expect(optionTexts()).toEqual([
      expect.stringMatching(/^users/),
      expect.stringMatching(/^orders/),
      expect.stringMatching(/^audit_log/),
      expect.stringMatching(/^order_items/),
    ]);
    // Recently used commands lead the > list.
    type(">");
    expect(optionTexts()[0]).toMatch(/^Theme: Dark/);
  });

  it("runs actions once the dialog has closed", async () => {
    let ran = 0;
    cleanups.push(actions.register("ui.toggle-inspector", () => void ran++));
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "> inspector" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    expect(ran).toBe(0);
    await waitFor(() => expect(ran).toBe(1));
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on ⌘P and on Escape", () => {
    const input = renderPalette();
    press(input, "p");
    expect(usePaletteStore.getState().open).toBe(false);

    act(() => usePaletteStore.getState().setOpen(true));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "ord" } });
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Escape", code: "Escape" });
    expect(usePaletteStore.getState().open).toBe(false);

    // Every opening starts from scratch.
    act(() => usePaletteStore.getState().setOpen(true));
    expect(screen.getByRole("combobox")).toHaveValue("");
  });

  it("keeps the palette and its query focused on composing Escape", () => {
    const input = renderPalette();
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "注文" } });
    fireEvent.keyDown(input, { key: "Escape", code: "Escape", isComposing: true });

    expect(usePaletteStore.getState().open).toBe(true);
    expect(input).toHaveValue("注文");
    expect(input).toHaveFocus();

    fireEvent.compositionEnd(input, { data: "注文" });
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    expect(usePaletteStore.getState().open).toBe(false);
  });

  it("gives focus back to the element focused before opening", async () => {
    const grid = document.createElement("div");
    grid.tabIndex = 0;
    document.body.appendChild(grid);
    cleanups.push(() => grid.remove());
    grid.focus();
    const input = renderPalette();
    await waitFor(() => expect(input).toHaveFocus());
    fireEvent.keyDown(input, { key: "Escape", code: "Escape" });
    await waitFor(() => expect(grid).toHaveFocus());

    // Commands run after focus is restored, so they see the grid as the active element.
    let focusedWhenRun: Element | null = null;
    cleanups.push(
      actions.register("ui.toggle-inspector", () => {
        focusedWhenRun = document.activeElement;
      }),
    );
    act(() => usePaletteStore.getState().setOpen(true));
    const again = screen.getByRole("combobox");
    fireEvent.change(again, { target: { value: "> inspector" } });
    fireEvent.keyDown(again, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(focusedWhenRun).toBe(grid));
  });

  it("returns focus to the original control after reopening between close and focus restoration", async () => {
    const control = document.createElement("button");
    control.textContent = "Workspace control";
    document.body.appendChild(control);
    cleanups.push(() => control.remove());
    control.focus();
    const first = renderPalette(
      <KeyboardProvider>
        <DefaultActions />
      </KeyboardProvider>,
    );
    expect(first).toHaveFocus();
    fireEvent.keyDown(first, { key: "Escape", code: "Escape" });
    expect(first).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();

    press(document.body, "p");
    const reopened = screen.getByRole("combobox");
    expect(reopened).toHaveFocus();
    fireEvent.change(reopened, { target: { value: "orders" } });
    fireEvent.keyDown(reopened, { key: "Escape", code: "Escape", repeat: true });
    expect(usePaletteStore.getState().open).toBe(true);
    expect(reopened).toHaveValue("orders");
    expect(reopened).toHaveFocus();
    fireEvent.keyDown(reopened, { key: "Escape", code: "Escape" });

    await waitFor(() => expect(control).toHaveFocus());
  });

  it("focuses the live workspace surface after reopening with a superseded opener", async () => {
    useConnectionsStore.getState().add({ ...info, connectionId: "c2", profileId: "p2" });
    cleanups.push(installActiveSync());
    const tabs = useTabsStore.getState();
    const destination = tabs.newQuery("c2");
    tabs.newQuery("c1");
    const control = document.createElement("button");
    control.textContent = "Previous workspace control";
    document.body.appendChild(control);
    cleanups.push(() => control.remove());
    control.focus();
    const first = renderPalette(
      <KeyboardProvider>
        <DefaultActions />
        <FakeTabContent />
      </KeyboardProvider>,
    );
    fireEvent.keyDown(first, { key: "Escape", code: "Escape" });
    act(() => tabs.activate(destination));
    expect(useConnectionsStore.getState().activeId).toBe("c2");
    expect(document.body).toHaveFocus();

    press(document.body, "p");
    const reopened = screen.getByRole("combobox");
    expect(reopened).toHaveFocus();
    fireEvent.keyDown(reopened, { key: "Escape", code: "Escape" });

    await waitFor(() => expect(screen.getByTestId(`grid-${destination}`)).toHaveFocus());
    expect(control).not.toHaveFocus();
  });

  it("switches theme from the palette", async () => {
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "> theme dark" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(useUiStore.getState().themePref).toBe("dark"));
  });

  describe("theme commands", () => {
    afterEach(() => resetThemesForTests());
    const themeOptions = () =>
      optionTexts()
        .filter((t) => t.startsWith("Theme:"))
        .map((t) => t.replace(/Apply.*$/, ""));

    it("lists every theme: Auto, Light, Dark, both Solarized and each custom theme", () => {
      useThemes.getState().add({ name: "Midnight", base: "dark", tokens: {} });
      renderPalette();
      type("> theme");
      const listed = themeOptions();
      for (const name of ["Auto", "Light", "Dark", "Solarized Light", "Solarized Dark", "Midnight"])
        expect(listed.some((t) => t.startsWith(`Theme: ${name}`))).toBe(true);
    });

    it("applies Solarized Dark, which a plain 'dark' search does not pick", async () => {
      const input = renderPalette();
      fireEvent.change(input, { target: { value: "> theme solarized dark" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(useUiStore.getState().themePref).toBe("solarized-dark"));
    });

    it("applies a custom theme by its name, and follows the themes being added", async () => {
      const input = renderPalette();
      fireEvent.change(input, { target: { value: "> midnight" } });
      expect(
        screen.queryAllByRole("option").some((o) => /Midnight/.test(o.textContent ?? "")),
      ).toBe(false);
      let id = "";
      act(() => {
        id = useThemes.getState().add({ name: "Midnight", base: "dark", tokens: {} })!.id;
      });
      fireEvent.change(input, { target: { value: "> theme midnight" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(useUiStore.getState().themePref).toBe(`custom:${id}`));
    });

    it("marks the theme in use, a custom one included", () => {
      const theme = useThemes.getState().add({ name: "Midnight", base: "dark", tokens: {} })!;
      useUiStore.setState({ themePref: `custom:${theme.id}` });
      renderPalette();
      type("> theme");
      const current = screen
        .getAllByRole("option")
        .filter(
          (o) => /^Theme:/.test(o.textContent ?? "") && within(o).queryByLabelText("Current"),
        );
      expect(current.map((o) => o.textContent)).toEqual([expect.stringMatching(/Midnight/)]);
    });
  });

  it("scrolls back to the top when the query changes, where the selected best match is", () => {
    const input = renderPalette();
    const list = document.querySelector<HTMLElement>("[cmdk-list]")!;
    let scrollTop = 0;
    Object.defineProperty(list, "scrollTop", {
      configurable: true,
      get: () => scrollTop,
      set: (v: number) => void (scrollTop = v),
    });
    scrollTop = 1000;
    fireEvent.change(input, { target: { value: "e" } });
    expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    expect(scrollTop).toBe(0);
  });

  it("marks query tabs with unsaved SQL as dirty", () => {
    const id = useTabsStore.getState().newQuery("c1");
    useTabsStore.getState().setDirty(id, true);
    renderPalette();
    type("query");
    const row = option("Query 1", "tab");
    expect(within(row).getByLabelText("Unsaved changes")).toBeInTheDocument();
  });

  it("marks table tabs dirty for staged rows and for staged structure changes alike", () => {
    const tabs = useTabsStore.getState();
    const orders = tabs.openTable("c1", { schema: "public", name: "orders" });
    const users = tabs.openTable("c1", { schema: "public", name: "users" }, "structure");
    tabs.openTable("c1", { schema: "public", name: "audit_log" });
    // The table tab shows its rows, but holds staged DDL from its structure view.
    useStructureStore
      .getState()
      .stage(orders, () => [
        { op: "dropColumn", table: { schema: "public", name: "orders" }, name: "note" },
      ]);
    stageEdits(users, 1);
    renderPalette();
    const dirty = (name: string) => {
      type(name);
      return within(option(name, "tab")).queryByLabelText("Unsaved changes") !== null;
    };
    expect(dirty("orders")).toBe(true);
    expect(dirty("audit_log")).toBe(false);
    expect(dirty("users")).toBe(true);
    // The table rows themselves carry no dirty marker.
    expect(within(option("users", "table")).queryByLabelText("Unsaved changes")).toBeNull();
  });

  it("highlights matches with a colour that stays legible on every accent and theme", () => {
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "ord" } });
    const mark = screen.getAllByRole("option")[0]!.querySelector("mark")!;
    expect(mark.className.split(/\s+/)).not.toContain(["text", "brand"].join("-"));
    expect(mark.className).toContain("color-mix(in_oklab,var(--brand)_50%,var(--foreground))");
  });

  it("asks before Disconnect drops staged edits, and never makes it a Recent default", async () => {
    const tab = useTabsStore.getState().openTable("c1", { schema: "public", name: "orders" });
    stageEdits(tab, 2);
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "> disconnect" } });
    expect(screen.getAllByRole("option")[0]).toHaveTextContent(/^Disconnect/);
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(useTabsStore.getState().closeRequest).not.toBeNull());
    // Nothing is dropped until the user confirms.
    expect(useConnectionsStore.getState().byId.c1).toBeDefined();
    expect(useTabsStore.getState().tabs.map((t) => t.id)).toEqual([tab]);
    expect(useTableTabsStore.getState().slices[tab]?.staging.changes.size).toBe(2);
    expect(localStorage.getItem(MRU_STORAGE_KEY)).toBeNull();

    act(() => useTabsStore.getState().cancelClose());
    act(() => usePaletteStore.getState().setOpen(true));
    type(">");
    expect(screen.getAllByRole("option")[0]).not.toHaveTextContent(/^Disconnect/);
  });

  it("disconnects straight away when nothing is unsaved", async () => {
    useTabsStore.getState().openTable("c1", { schema: "public", name: "orders" });
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "> disconnect" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(useConnectionsStore.getState().byId.c1).toBeUndefined());
    expect(useTabsStore.getState().tabs).toEqual([]);
    expect(useTabsStore.getState().closeRequest).toBeNull();
  });

  it("moves focus into the grid of the tab a command switched to", async () => {
    const tabs = useTabsStore.getState();
    const users = tabs.openTable("c1", { schema: "public", name: "users" });
    const orders = tabs.openTable("c1", { schema: "public", name: "orders" });
    const input = renderPalette(<FakeTabContent />);
    act(() => usePaletteStore.getState().setOpen(false));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    screen.getByTestId(`grid-${orders}`).focus();

    act(() => usePaletteStore.getState().setOpen(true));
    const again = screen.getByRole("combobox");
    expect(again).not.toBe(input);
    fireEvent.change(again, { target: { value: "users" } });
    fireEvent.keyDown(again, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(useTabsStore.getState().activeId).toBe(users));
    await waitFor(() => expect(screen.getByTestId(`grid-${users}`)).toHaveFocus());
  });

  describe("modes", () => {
    it("⌘K lists only the databases and schemas of the active connection", () => {
      useTabsStore.getState().newQuery("c1");
      const input = renderPalette(undefined, { mode: "databases", setup: withDatabases });
      expect(input).toHaveAttribute("placeholder", "Search for database…");
      expect(groupLabels()).toEqual(["Databases", "Schemas"]);
      expect(optionTexts()).toEqual([
        expect.stringMatching(/^app/),
        expect.stringMatching(/^shop/),
        expect.stringMatching(/^New Database…/),
        expect.stringMatching(/^public.*default/),
        expect.stringMatching(/^inventory/),
        expect.stringMatching(/^New Schema…/),
      ]);
      expect(screen.getByText("Open")).toBeInTheDocument();
      fireEvent.change(input, { target: { value: "inv" } });
      expect(optionTexts()).toEqual([expect.stringMatching(/^inventory/)]);
    });

    it("opens another database in a new workspace (TablePlus)", async () => {
      const tab = useTabsStore.getState().openTable("c1", { schema: "public", name: "orders" });
      vi.spyOn(ipc.profiles, "get").mockResolvedValue(
        profile({ id: "p1", name: "Local PG", driver: "postgres" }),
      );
      const spy = vi
        .spyOn(ipc.connections, "connect")
        .mockResolvedValue({ ...info, connectionId: "c9", currentDatabase: "shop" });
      const input = renderPalette(undefined, { mode: "databases", setup: withDatabases });
      fireEvent.change(input, { target: { value: "shop" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c9"));
      expect(spy).toHaveBeenCalledWith("p1", null, "shop");
      // The first workspace keeps its database and its tabs.
      expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe("app");
      expect(useTabsStore.getState().tabs.some((t) => t.id === tab)).toBe(true);
      // Opening a database never becomes a Recent default.
      expect(localStorage.getItem(MRU_STORAGE_KEY)).toBeNull();
    });

    it("shows another schema in the sidebar", async () => {
      const input = renderPalette(undefined, { mode: "databases", setup: withDatabases });
      fireEvent.change(input, { target: { value: "inventory" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      await waitFor(() =>
        expect(useConnectionsStore.getState().byId.c1!.currentSchema).toBe("inventory"),
      );
    });

    it("⇧⌘K lists only the connections", () => {
      useTabsStore.getState().newQuery("c1");
      const input = renderPalette(undefined, { mode: "connections", setup: withDatabases });
      expect(input).toHaveAttribute("placeholder", "Switch connection…");
      expect(groupLabels()).toEqual(["Connections"]);
      expect(optionTexts()).toEqual([
        expect.stringMatching(/^Local PG/),
        expect.stringMatching(/^Staging MySQL/),
      ]);
    });

    it("offers New Connection… when Switch Connection finds nothing", async () => {
      useConnectionDialog.setState({ open: false, profile: null, prefill: null });
      renderPalette(undefined, { mode: "connections", setup: withDatabases });
      type("zzzz");
      expect(screen.getByText("No matches")).toBeInTheDocument();
      expect(optionTexts()).toEqual(["New Connection…"]);
      fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter", code: "Enter" });
      await waitFor(() => expect(useConnectionDialog.getState().open).toBe(true));
      expect(useUiStore.getState().view).toBe("launcher");
    });

    it("leaves Recent out of the narrowed lists", () => {
      localStorage.setItem(MRU_STORAGE_KEY, JSON.stringify(["conn:p2", "schema:p1:app:inventory"]));
      renderPalette(undefined, { mode: "connections", setup: withDatabases });
      expect(groupLabels()).toEqual(["Connections"]);
      act(() => usePaletteStore.getState().toggle("databases"));
      expect(groupLabels()).toEqual(["Databases", "Schemas"]);
    });

    it("switches modes with ⌘P / ⌘K / ⇧⌘K inside the palette and closes on the same combo", () => {
      const input = renderPalette(undefined, { setup: withDatabases });
      press(input, "k");
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "databases" });
      expect(screen.getByRole("combobox")).toHaveAttribute("placeholder", "Search for database…");
      press(screen.getByRole("combobox"), "k", true);
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "connections" });
      expect(groupLabels()).toEqual(["Connections"]);
      press(screen.getByRole("combobox"), "p");
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "all" });
      expect(groupLabels()).toEqual([]);
      expect(optionTexts()[0]).toMatch(/^audit_log.*table$/);
      press(screen.getByRole("combobox"), "p");
      expect(usePaletteStore.getState().open).toBe(false);
    });

    it("uses remapped shortcuts inside an already-open palette", () => {
      const input = renderPalette(undefined, { setup: withDatabases });
      cleanups.push(() => applyKeymapOverrides(EMPTY_OVERRIDES));
      act(() =>
        applyKeymapOverrides({
          "palette.open": ["Mod+Alt+P"],
          "palette.databases": ["Mod+Alt+K"],
        }),
      );

      press(input, "k");
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "all" });
      fireEvent.keyDown(input, { key: "k", code: "KeyK", ...mod, altKey: true });
      expect(screen.getByRole("combobox")).toHaveAttribute("placeholder", "Search for database…");
      fireEvent.keyDown(screen.getByRole("combobox"), {
        key: "p",
        code: "KeyP",
        ...mod,
        altKey: true,
      });
      expect(screen.getByRole("combobox")).toHaveAttribute(
        "placeholder",
        "Search tables, views, databases, connections and commands",
      );
      fireEvent.keyDown(screen.getByRole("combobox"), {
        key: "p",
        code: "KeyP",
        ...mod,
        altKey: true,
      });
      expect(usePaletteStore.getState().open).toBe(false);
    });

    it("lists the connections on ⌘K without a connection", () => {
      const input = renderPalette();
      act(() => useConnectionsStore.getState().remove("c1"));
      press(input, "k");
      expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "connections" });
    });

    it("shows a placeholder while the databases load", () => {
      vi.spyOn(ipc.schema, "databases").mockReturnValue(new Promise(() => {}));
      renderPalette(undefined, { mode: "databases" });
      // The schemas are in already: only their "+" row (one schema is no choice to list).
      expect(groupLabels()).toEqual(["Databases", "Schemas"]);
      expect(screen.getByText("Loading databases…")).toBeInTheDocument();
      expect(screen.queryByText("New Database…")).toBeNull();
    });
  });

  describe("reopened during the close animation", () => {
    it("does not run the new workspace's statement when a queued SQL action loses its tab", async () => {
      const conns = useConnectionsStore.getState();
      conns.add({ ...info, connectionId: "c2", profileId: "p2", name: "Staging PG" });
      cleanups.push(installActiveSync());
      const tabs = useTabsStore.getState();
      const other = tabs.newQuery("c2");
      const original = tabs.newQuery("c1");
      const runOriginal = vi.fn();
      const runOther = vi.fn();
      cleanups.push(actions.register("query.run-current", runOriginal));

      const endAnimations = simulateDialogAnimations();
      try {
        const input = renderPalette(<FakeTabContent />);
        fireEvent.change(input, { target: { value: "> run current statement" } });
        fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
        expect(usePaletteStore.getState().open).toBe(false);
        expect(useTabsStore.getState().activeId).toBe(original);
        expect(runOriginal).not.toHaveBeenCalled();

        act(() => {
          tabs.activate(other);
          cleanups.push(actions.register("query.run-current", runOther));
        });
        expect(useConnectionsStore.getState().activeId).toBe("c2");
        press(input, "p");
        expect(usePaletteStore.getState().open).toBe(true);
        expect(runOther).not.toHaveBeenCalled();
        expect(runOriginal).not.toHaveBeenCalled();

        const next = screen.getByRole("combobox");
        fireEvent.change(next, { target: { value: "> run current statement" } });
        fireEvent.keyDown(next, { key: "Enter", code: "Enter" });
        endAnimations();
        await waitFor(() => expect(runOther).toHaveBeenCalledTimes(1));
        expect(useTabsStore.getState().activeId).toBe(other);
      } finally {
        endAnimations();
      }
    });

    it("leaves the palette closed during exit if its opener is held", () => {
      const endAnimations = simulateDialogAnimations();
      try {
        const input = renderPalette(
          <KeyboardProvider>
            <DefaultActions />
          </KeyboardProvider>,
        );
        const heldOpener = { key: "p", code: "KeyP", ...mod, repeat: true };
        fireEvent.keyDown(input, heldOpener);
        expect(usePaletteStore.getState().open).toBe(true);

        press(input, "p");
        expect(usePaletteStore.getState().open).toBe(false);

        fireEvent.keyDown(input, heldOpener);
        expect(usePaletteStore.getState().open).toBe(false);

        press(input, "p");
        expect(usePaletteStore.getState().open).toBe(true);
      } finally {
        endAnimations();
      }
    });

    it.each([
      ["Enter", {}],
      ["Mod+Enter", mod],
    ])("requires a fresh %s press in a reopened palette", async (_shortcut, modifiers) => {
      const firstChoice = vi.fn();
      const nextChoice = vi.fn();
      cleanups.push(actions.register("ui.toggle-inspector", firstChoice));
      cleanups.push(actions.register("ui.toggle-sidebar", nextChoice));
      const endAnimations = simulateDialogAnimations();
      const enter = { key: "Enter", code: "Enter", ...modifiers };
      try {
        const input = renderPalette();
        type("> inspector");
        fireEvent.keyDown(input, enter);
        expect(usePaletteStore.getState().open).toBe(false);

        press(input, "p");
        expect(firstChoice).toHaveBeenCalledTimes(1);
        const reopened = screen.getByRole("combobox");
        type("> sidebar");
        fireEvent.keyDown(reopened, { ...enter, repeat: true });
        expect(usePaletteStore.getState().open).toBe(true);
        expect(reopened).toHaveValue("> sidebar");
        expect(reopened).toHaveFocus();
        expect(nextChoice).not.toHaveBeenCalled();

        fireEvent.keyDown(reopened, enter);
        endAnimations();
        await waitFor(() => expect(nextChoice).toHaveBeenCalledTimes(1));
        expect(usePaletteStore.getState().open).toBe(false);
      } finally {
        endAnimations();
      }
    });

    it("keeps the current workspace if a queued Switch Connection target closed", () => {
      const conns = useConnectionsStore.getState();
      conns.add({
        ...info,
        connectionId: "c2",
        profileId: "p2",
        name: "Staging MySQL",
        driver: "mysql",
      });
      cleanups.push(installActiveSync());
      const original = useTabsStore.getState().newQuery("c1");

      const endAnimations = simulateDialogAnimations();
      const input = renderPalette(<FakeTabContent />, { mode: "connections" });
      fireEvent.change(input, { target: { value: "Staging MySQL" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(usePaletteStore.getState().open).toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe("c1");

      act(() => conns.remove("c2"));
      // Reopening while the dialog fades flushes the queued command synchronously.
      press(input, "p");
      expect(usePaletteStore.getState().open).toBe(true);
      expect(useConnectionsStore.getState().activeId).toBe("c1");
      expect(useTabsStore.getState().activeId).toBe(original);
      expect(screen.getByTestId(`grid-${original}`)).toBeInTheDocument();
      expect(localStorage.getItem(MRU_STORAGE_KEY)).toBeNull();
      endAnimations();
    });

    it("restores the query when a queued connection now points to another database", async () => {
      const target = {
        ...info,
        connectionId: "c2",
        profileId: "p2",
        name: "Staging MySQL",
        driver: "mysql" as const,
        currentDatabase: "warehouse",
      };
      const connections = useConnectionsStore.getState();
      connections.add(target, { activate: false });
      const endAnimations = simulateDialogAnimations();
      try {
        const input = renderPalette(undefined, { mode: "connections" });
        type("Staging MySQL");
        fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
        expect(usePaletteStore.getState().open).toBe(false);

        act(() => connections.setInfo({ ...target, currentDatabase: "archive" }));
        endAnimations();

        await waitFor(() => {
          const reopened = screen.getByRole("combobox");
          expect(reopened).toHaveValue("Staging MySQL");
          expect(reopened).toHaveFocus();
        });
        expect(usePaletteStore.getState()).toMatchObject({ open: true, mode: "connections" });
        expect(useConnectionsStore.getState().activeId).toBe("c1");
        expect(localStorage.getItem(MRU_STORAGE_KEY)).toBeNull();
      } finally {
        endAnimations();
      }
    });

    it("runs the earlier choice at once instead of behind the reopened palette", async () => {
      const endAnimations = simulateDialogAnimations();
      const grid = document.createElement("div");
      grid.tabIndex = 0;
      document.body.appendChild(grid);
      cleanups.push(() => grid.remove());
      grid.focus();
      const ran: Array<Element | null> = [];
      cleanups.push(
        actions.register("ui.toggle-inspector", () => void ran.push(document.activeElement)),
      );
      const input = renderPalette();
      fireEvent.change(input, { target: { value: "> inspector" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      expect(usePaletteStore.getState().open).toBe(false);
      // Still animating out: the content is mounted and keeps focus.
      expect(document.querySelector("[data-slot=dialog-content]")).toHaveAttribute(
        "data-state",
        "closed",
      );
      press(input, "p");
      expect(usePaletteStore.getState().open).toBe(true);
      // Ran right away, from where focus was before the palette opened.
      expect(ran).toEqual([grid]);

      await new Promise((r) => setTimeout(r, 600));
      expect(ran).toHaveLength(1);
      endAnimations();
    });

    it("runs both choices when a second one is picked right away", async () => {
      const endAnimations = simulateDialogAnimations();
      const ran: string[] = [];
      cleanups.push(
        actions.register("ui.toggle-inspector", () => void ran.push("inspector")),
        actions.register("ui.toggle-sidebar", () => void ran.push("sidebar")),
      );
      const input = renderPalette();
      fireEvent.change(input, { target: { value: "> inspector" } });
      fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
      press(input, "p");
      const again = screen.getByRole("combobox");
      fireEvent.change(again, { target: { value: "> sidebar" } });
      fireEvent.keyDown(again, { key: "Enter", code: "Enter" });
      endAnimations();
      await waitFor(() => expect(ran).toEqual(["inspector", "sidebar"]));
      await new Promise((r) => setTimeout(r, 600));
      expect(ran).toEqual(["inspector", "sidebar"]);
    });
  });
});
