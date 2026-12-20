import { readFileSync } from "node:fs";
import path from "node:path";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { actions, type ActionId } from "@/features/palette/actions";
import { useConnectionDialog } from "@/features/connections/store";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { useConnectionEvents } from "@/hooks/useConnectionEvents";
import { useStructureStore } from "@/features/structure/store";
import { resetUpdaterStore, useUpdaterStore } from "@/features/updater/store";
import { ipc, type ConnectionInfo, type ConnectionProfile } from "@/lib/ipc";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useUiStore } from "@/stores/ui";
import { databaseLabel, serverLabel } from "./connectionLabels";
import { pillModel, pillText, tagLabel, transportLabel } from "./statusPillModel";
import { DEFAULT_TOOLBAR_ITEMS } from "./toolbarLayout";
import { Toolbar } from "./Toolbar";
import { WorkspaceRail } from "./WorkspaceRail";

// macOS's overlay title bar unless a test turns it off (Linux keeps its native title bar,
// Windows draws its own: `own`).
const titleBar = vi.hoisted(() => ({ overlay: true, own: false }));
vi.mock("./titleBar", () => ({
  get overlayTitleBar() {
    return titleBar.overlay;
  },
  get ownTitleBar() {
    return titleBar.own;
  },
}));

function info(connectionId: string, patch: Partial<ConnectionInfo> = {}): ConnectionInfo {
  return {
    connectionId,
    profileId: `p-${connectionId}`,
    name: `Conn ${connectionId}`,
    color: "green",
    driver: "postgres",
    serverVersion: "PostgreSQL 17.6 (Homebrew) on aarch64-apple-darwin",
    currentDatabase: "tabler_dev",
    currentUser: "postgres",
    tunnel: null,
    readOnly: false,
    ...patch,
  };
}

const open = (i: ConnectionInfo, patch: Partial<OpenConnection> = {}): OpenConnection => ({
  info: i,
  status: "connected",
  message: null,
  currentSchema: "public",
  ...patch,
});

function wrap(children: ReactNode) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>{children}</TooltipProvider>
    </QueryClientProvider>,
  );
}

const users = { schema: "public", name: "users" };

function stageRows(tabId: string, n: number) {
  let staging = emptyStaging();
  for (let i = 0; i < n; i++) staging = insertRow(staging, `new:${i}`, []);
  useTableTabsStore.getState().update(tabId, { staging });
}

let unregister: Array<() => void> = [];
function spyAction(id: ActionId) {
  const fn = vi.fn();
  unregister.push(actions.register(id, fn));
  return fn;
}

beforeEach(() => {
  titleBar.overlay = true;
  titleBar.own = false;
  resetPrefsForTests();
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    queryCounter: 0,
    closeRequest: null,
    history: [],
    historyIndex: -1,
  });
  useTableTabsStore.setState({ slices: {} });
  useStructureStore.setState({ byTab: {} });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useUiStore.setState({
    view: "workspace",
    sidebarOpen: true,
    consoleOpen: false,
    inspectorOpen: false,
  });
  vi.spyOn(ipc.profiles, "list").mockResolvedValue([]);
});
afterEach(() => {
  unregister.forEach((u) => u());
  unregister = [];
  vi.restoreAllMocks();
});

describe("connection labels", () => {
  it("shortens server versions to product and number", () => {
    expect(serverLabel(info("a"))).toBe("PostgreSQL 17.6");
    expect(serverLabel(info("a", { driver: "mysql", serverVersion: "MySQL 9.6.0" }))).toBe(
      "MySQL 9.6.0",
    );
    expect(serverLabel(info("a", { driver: "mysql", serverVersion: "MariaDB 11.8.2" }))).toBe(
      "MariaDB 11.8.2",
    );
    expect(serverLabel(info("a", { driver: "sqlite", serverVersion: "SQLite 3.54.0" }))).toBe(
      "SQLite 3.54.0",
    );
    expect(serverLabel(info("a", { serverVersion: "17" }))).toBe("PostgreSQL 17");
    expect(serverLabel(info("a", { serverVersion: "" }))).toBe("PostgreSQL");
  });

  it("shows a SQLite database as its file name", () => {
    expect(
      databaseLabel(info("a", { driver: "sqlite", currentDatabase: "/tmp/dev/sample.sqlite" })),
    ).toBe("sample.sqlite");
    expect(databaseLabel(info("a"))).toBe("tabler_dev");
    expect(databaseLabel(info("a", { currentDatabase: null }))).toBe("");
  });
});

describe("pillModel", () => {
  it("describes the connection and the visible table", () => {
    const conn = open(info("a", { tunnel: { localPort: 50000 } }));
    const tab = {
      id: "t",
      kind: "table" as const,
      connectionId: "a",
      table: users,
      title: "users",
    };
    const model = pillModel(conn, tab, "local", false);
    expect(pillText(model)).toBe(
      "LOCAL │ PostgreSQL 17.6 : SSH : Conn a : tabler_dev : public.users",
    );
    expect(pillText(pillModel(conn, { ...tab, kind: "structure" }, null, false))).toBe(
      "PostgreSQL 17.6 : SSH : Conn a : tabler_dev : public.users (Structure)",
    );
  });

  it("shows the schema and SQL Query for a query tab, only the schema without a tab", () => {
    const conn = open(info("a"));
    const q = { id: "q", kind: "query" as const, connectionId: "a", title: "Query 1" };
    expect(pillText(pillModel(conn, q, "development", false))).toBe(
      "DEV │ PostgreSQL 17.6 : Conn a : tabler_dev : public : SQL Query",
    );
    expect(pillText(pillModel(conn, null, null, false))).toBe(
      "PostgreSQL 17.6 : Conn a : tabler_dev : public",
    );
    // Another connection's tab says nothing about this connection.
    expect(pillText(pillModel(conn, { ...q, connectionId: "b" }, null, false))).toBe(
      "PostgreSQL 17.6 : Conn a : tabler_dev : public",
    );
  });

  it("does not call a tool tab (Metrics Board, Item Overview, SQL Viewer) a SQL Query", () => {
    const conn = open(info("a"));
    for (const tool of ["metrics", "item-overview", "sqlviewer"]) {
      const tab = {
        id: `tool-${tool}`,
        kind: "tool" as const,
        connectionId: "a",
        tool,
        title: tool,
      };
      expect(pillText(pillModel(conn, tab, null, false))).toBe(
        "PostgreSQL 17.6 : Conn a : tabler_dev : public",
      );
    }
  });

  it("adds SSH / TLS / SSH/TLS after the server", () => {
    expect(transportLabel(false, false)).toBeNull();
    expect(transportLabel(true, false)).toBe("SSH");
    expect(transportLabel(false, true)).toBe("TLS");
    expect(transportLabel(true, true)).toBe("SSH/TLS");
    const tls = pillModel(open(info("a")), null, null, false, true);
    expect(pillText(tls)).toBe("PostgreSQL 17.6 : TLS : Conn a : tabler_dev : public");
    expect(tls.segments[1]).toEqual({ role: "transport", text: "TLS" });
    const both = pillModel(
      open(info("a", { tunnel: { localPort: 1 } })),
      null,
      "staging",
      false,
      true,
    );
    expect(pillText(both)).toBe(
      "STAGING │ PostgreSQL 17.6 : SSH/TLS : Conn a : tabler_dev : public",
    );
  });

  it("labels custom tags with their name", () => {
    expect(tagLabel("development")).toBe("DEV");
    expect(tagLabel("qa")).toBe("QA");
  });

  it("leads with the connection problem", () => {
    const lost = open(info("a"), { status: "lost" });
    const model = pillModel(lost, null, null, false);
    expect(model.problem).toBe("lost");
    expect(model.segments.slice(0, 3)).toMatchObject([
      { role: "state", text: "Connection lost" },
      { role: "server" },
      { role: "name" },
    ]);
    expect(pillModel(lost, null, null, true).problem).toBe("reconnecting");
    expect(pillModel(open(info("a"), { status: "reconnecting" }), null, null, false).problem).toBe(
      "reconnecting",
    );
  });
});

describe("Toolbar", () => {
  it("keeps Windows caption buttons accessible while a moved tab is being prepared", () => {
    titleBar.overlay = false;
    titleBar.own = true;
    const { container } = wrap(<Toolbar launcher={false} windowOnly />);
    expect(container.querySelector('[data-slot="app-menu"]')).toBeNull();
    expect(container.querySelector('[data-slot="toolbar-items"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();
  });

  it("shows only the title in the launcher", () => {
    wrap(<Toolbar launcher />);
    expect(screen.getByText("Tabler")).toBeInTheDocument();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
  });

  it("leaves room for the traffic lights under the macOS overlay title bar", () => {
    useConnectionsStore.getState().add(info("a"));
    const { container } = wrap(<Toolbar launcher={false} />);
    expect(container.querySelector<HTMLElement>("[data-slot=toolbar]")?.style.paddingLeft).toBe(
      "80px",
    );
  });

  it("centres macOS traffic lights vertically inside the 54px toolbar across windows", () => {
    const root = path.resolve(import.meta.dirname, "../..");
    const indexCss = readFileSync(path.join(root, "src/index.css"), "utf8");
    const toolbarHeight = Number(indexCss.match(/--spacing-toolbar:\s*(\d+)px;/)?.[1]);
    expect(toolbarHeight).toBe(54);
    const macOsButtonHeight = 14;
    const macOsButtonBottomInset = 9;
    const bottomBorder = 1;
    const contentCenter = (toolbarHeight - bottomBorder) / 2;

    for (const file of ["tauri.conf.json", "tauri.macos.conf.json"]) {
      const conf = JSON.parse(readFileSync(path.join(root, "src-tauri", file), "utf8")) as {
        app: {
          windows: Array<{
            label: string;
            titleBarStyle?: string;
            hiddenTitle?: boolean;
            trafficLightPosition?: { x: number; y: number };
          }>;
        };
      };
      const main = conf.app.windows.find((w) => w.label === "main");
      expect(main?.titleBarStyle, file).toBe("Overlay");
      expect(main?.hiddenTitle, file).toBe(true);
      expect(main?.trafficLightPosition?.x, file).toBe(16);
      // Tauri sets the container height to y + button height; AppKit keeps the button's bottom inset.
      expect(
        (main?.trafficLightPosition?.y ?? 0) + macOsButtonHeight / 2 - macOsButtonBottomInset,
        file,
      ).toBe(contentCenter);
    }

    const launcher = wrap(<Toolbar launcher />);
    expect(launcher.container.querySelector("[data-slot=toolbar]")).toHaveClass(
      "h-toolbar",
      "border-b",
    );
    launcher.unmount();

    useConnectionsStore.getState().add(info("a"));
    const workspace = wrap(<Toolbar launcher={false} />);
    expect(workspace.container.querySelector("[data-slot=toolbar]")).toHaveClass(
      "h-toolbar",
      "border-b",
    );
  });

  it("adds no title strip and no inset under a native title bar (Linux)", () => {
    titleBar.overlay = false;
    const launcher = wrap(<Toolbar launcher />);
    expect(launcher.container).toBeEmptyDOMElement();
    launcher.unmount();
    useConnectionsStore.getState().add(info("a"));
    const { container } = wrap(<Toolbar launcher={false} />);
    expect(container.querySelector<HTMLElement>("[data-slot=toolbar]")?.style.paddingLeft).toBe(
      "8px",
    );
  });

  it("is the title bar on Windows: the app menu after the sidebar toggle, the window buttons last", () => {
    titleBar.overlay = false;
    titleBar.own = true;
    const launcher = wrap(<Toolbar launcher />);
    expect(screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual([
      "Minimize",
      "Maximize",
      "Close",
    ]);
    launcher.unmount();
    useConnectionsStore.getState().add(info("a"));
    const { container } = wrap(<Toolbar launcher={false} />);
    expect(container.querySelector<HTMLElement>("[data-slot=toolbar]")?.style.paddingLeft).toBe(
      "8px",
    );
    const labels = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    // The default leads with the sidebar toggle (TablePlus for Windows), the menu after it.
    expect(labels.slice(0, 2)).toEqual(["Toggle sidebar", "Menu"]);
    expect(labels.slice(-3)).toEqual(["Minimize", "Maximize", "Close"]);
    // Without the sidebar toggle in front, the menu leads.
    act(() => setPref("toolbarItems", ["refresh", "sidebar"]));
    const reordered = screen.getAllByRole("button").map((b) => b.getAttribute("aria-label"));
    expect(reordered.slice(0, 4)).toEqual([
      "Menu",
      "Switch connection",
      "Refresh",
      "Toggle sidebar",
    ]);
  });

  it("on Windows: the app menu opens from the keyboard and the window buttons have tooltips", async () => {
    titleBar.overlay = false;
    titleBar.own = true;
    const popup = vi.spyOn(ipc.menu, "popup").mockResolvedValue();
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    // F10 (`ui.app-menu`) pops the same menu as the ⋮ button, under it.
    await act(async () => {
      await actions.run("ui.app-menu");
    });
    expect(popup).toHaveBeenCalledTimes(1);
    // The menu and the connection switcher sit with the sidebar toggle in one capsule, as in
    // TablePlus for Windows.
    const menu = screen.getByRole("button", { name: "Menu" });
    expect(
      within(menu.closest("[data-slot=toolbar-group]") as HTMLElement)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    ).toEqual(["Toggle sidebar", "Menu", "Switch connection"]);
    fireEvent.focus(screen.getByRole("button", { name: "Minimize" }));
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Minimize");
  });

  it("enables the action control while the workspace has pending changes, in any of its tabs", () => {
    useConnectionsStore.getState().add(info("a"));
    const t = useTabsStore.getState().openTable("a", users);
    const commit = spyAction("grid.commit");
    const discard = spyAction("grid.discard");
    const preview = spyAction("grid.preview");
    wrap(<Toolbar launcher={false} />);
    const group = screen.getByRole("group", { name: "Staged changes" });
    for (const b of within(group).getAllByRole("button")) expect(b).toBeDisabled();

    act(() => stageRows(t, 3));
    fireEvent.click(within(group).getByRole("button", { name: "Commit 3 changes" }));
    fireEvent.click(within(group).getByRole("button", { name: "Discard changes" }));
    fireEvent.click(within(group).getByRole("button", { name: "Preview SQL" }));
    expect(commit).toHaveBeenCalledTimes(1);
    expect(discard).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledTimes(1);
    expect(document.querySelector("[data-slot=pending-badge]")).toHaveTextContent("3");

    // One commit covers the tab's other view too: its staged DDL joins the rows.
    act(() => useTabsStore.getState().setView(t, "structure"));
    expect(within(group).getByRole("button", { name: "Commit 3 changes" })).toBeEnabled();
    act(() => useStructureStore.getState().stage(t, () => [{ op: "rawSql", sql: "x" }]));
    expect(within(group).getByRole("button", { name: "Commit 4 changes" })).toBeEnabled();

    // ... and the changes of a tab that is not in front.
    const other = useTabsStore.getState().openTable("a", { schema: "public", name: "posts" });
    act(() => useTabsStore.getState().activate(other));
    expect(within(group).getByRole("button", { name: "Commit 4 changes" })).toBeEnabled();
    act(() => stageRows(other, 2));
    expect(within(group).getByRole("button", { name: "Commit 6 changes" })).toBeEnabled();
  });

  it("highlights the open panels and toggles them", () => {
    useConnectionsStore.getState().add(info("a"));
    const toggleConsole = spyAction("ui.toggle-console");
    wrap(<Toolbar launcher={false} />);
    // The default set has the Toggle Sidebar item up front, so the panel switches skip it…
    expect(
      within(screen.getByRole("group", { name: "Panels" })).queryByRole("button", {
        name: "Left sidebar",
      }),
    ).toBeNull();
    // Pressed while the sidebar shows, with a soft highlight (TablePlus for Windows).
    const toggle = screen.getByRole("button", { name: "Toggle sidebar" });
    expect(toggle).toHaveAttribute("aria-pressed", "true");
    // …and have it once that item is gone.
    act(() => setPref("toolbarItems", ["status", "panels"]));
    const panels = screen.getByRole("group", { name: "Panels" });
    expect(within(panels).getByRole("button", { name: "Left sidebar" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(within(panels).getByRole("button", { name: "Console log" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    fireEvent.click(within(panels).getByRole("button", { name: "Console log" }));
    expect(toggleConsole).toHaveBeenCalledTimes(1);
    act(() => useUiStore.setState({ inspectorOpen: true }));
    expect(within(panels).getByRole("button", { name: "Right sidebar" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("runs the toolbar actions", () => {
    useConnectionsStore.getState().add(info("a"));
    const ids: ActionId[] = [
      "ui.toggle-sidebar",
      "palette.databases",
      "tab.new-query",
      "view.refresh",
      "palette.open",
    ];
    const spies = ids.map(spyAction);
    // Toggle Sidebar and Databases and SQL are palette items now (not in the default set).
    setPref("toolbarItems", ["sidebar", "databases", "refresh", "openAnything"]);
    wrap(<Toolbar launcher={false} />);
    for (const name of ["Toggle sidebar", "Open database", "New query", "Refresh"])
      fireEvent.click(screen.getByRole("button", { name }));
    fireEvent.click(screen.getByRole("button", { name: "Open anything" }));
    for (const spy of spies) expect(spy).toHaveBeenCalledTimes(1);
  });

  it("disables the SQL button only for the workspace that is switching databases", () => {
    const connections = useConnectionsStore.getState();
    connections.add(info("a"));
    connections.add(info("b"));
    connections.setSwitchingDatabase("a", true);
    connections.setActive("a");
    setPref("toolbarItems", ["databases"]);
    const newQuery = spyAction("tab.new-query");
    wrap(<Toolbar launcher={false} />);
    const button = screen.getByRole("button", { name: "New query" });

    expect(button).toBeDisabled();
    fireEvent.click(button);
    expect(newQuery).not.toHaveBeenCalled();

    act(() => connections.setActive("b"));
    expect(button).toBeEnabled();
    fireEvent.click(button);
    expect(newQuery).toHaveBeenCalledTimes(1);

    act(() => {
      connections.setActive("a");
      connections.setSwitchingDatabase("a", false);
    });
    expect(button).toBeEnabled();
  });

  it("shows the safe-mode level; its menu lists the five levels and the read-only note", async () => {
    vi.mocked(ipc.profiles.list).mockResolvedValue([
      { id: "p-a", name: "Conn a", options: { safeMode: "alertNonSelect" } } as ConnectionProfile,
    ]);
    useConnectionsStore.getState().add(info("a", { readOnly: true }));
    wrap(<Toolbar launcher={false} />);
    const lock = await screen.findByRole("button", { name: "Safe mode: Alert Mode 2 (read-only)" });
    expect(lock).toHaveAttribute("data-level", "alertNonSelect");
    expect(lock).toHaveAttribute("aria-expanded", "false");
    fireEvent.keyDown(lock, { key: "Enter" });
    const menu = await screen.findByRole("menu", { name: /^Safe mode: / });
    expect(lock).toHaveAttribute("aria-expanded", "true");
    const radios = within(menu).getAllByRole("menuitemradio");
    expect(radios.map((r) => r.textContent)).toEqual([
      "Silent Mode · No confirmationSend queries to the server without any warnings",
      "Alert Mode 1 · Confirm every queryWarn before sending queries to the server",
      "Alert Mode 2 · Confirm queries that change dataWarn before sending queries to the server, except SELECT/EXPLAIN/SHOW queries",
      "Safe Mode 1 · Verify before every queryRequire verification before sending queries to the server",
      "Safe Mode 2 · Verify before queries that change dataRequire verification before sending queries to the server, except SELECT/EXPLAIN/SHOW queries",
    ]);
    expect(radios.map((r) => r.getAttribute("aria-checked"))).toEqual([
      "false",
      "false",
      "true",
      "false",
      "false",
    ]);
    expect(menu).toHaveTextContent("Read-only connection: edits and DDL are disabled.");
    expect(within(menu).getByRole("menuitem", { name: "Edit Connection…" })).toBeInTheDocument();
  });

  it("treats a profile without a level as Silent Mode (open lock)", async () => {
    vi.mocked(ipc.profiles.list).mockResolvedValue([
      { id: "p-a", name: "Conn a", options: { safeMode: null } } as ConnectionProfile,
    ]);
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    const lock = await screen.findByRole("button", { name: "Safe mode: Silent Mode" });
    expect(lock).toHaveAttribute("data-level", "silent");
    expect(document.querySelector("[data-slot=read-only-dot]")).toBeNull();
  });

  it("updates the Safe Mode lock and menu when another window saves its profile", async () => {
    function WorkspaceToolbar() {
      useConnectionEvents();
      return <Toolbar launcher={false} />;
    }

    const profile = {
      id: "p-a",
      name: "Conn a",
      options: { safeMode: "alertNonSelect" },
    } as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    useConnectionsStore.getState().add(info("a"));
    wrap(<WorkspaceToolbar />);
    expect(await screen.findByRole("button", { name: "Safe mode: Alert Mode 2" })).toBeEnabled();

    vi.mocked(ipc.profiles.list).mockResolvedValue([
      { ...profile, options: { ...profile.options, safeMode: "safe" } },
    ]);
    act(() => mockEmit("profile:changed", profile.id));

    const lock = await screen.findByRole("button", { name: "Safe mode: Safe Mode 1" });
    fireEvent.keyDown(lock, { key: "Enter" });
    expect(await screen.findByRole("menuitemradio", { name: /^Safe Mode 1/ })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(screen.getByRole("menuitemradio", { name: /^Alert Mode 2/ })).toHaveAttribute(
      "aria-checked",
      "false",
    );
  });

  it("choosing a level saves the connection's profile", async () => {
    const profile = {
      id: "p-a",
      name: "Conn a",
      options: { safeMode: "silent" },
    } as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    const save = vi
      .spyOn(ipc.profiles, "setSafeMode")
      .mockImplementation(async (expected, level) => {
        const saved = { ...expected, options: { ...expected.options, safeMode: level } };
        vi.mocked(ipc.profiles.list).mockResolvedValue([saved]);
        return saved;
      });
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    const lock = await screen.findByRole("button", { name: "Safe mode: Silent Mode" });
    fireEvent.keyDown(lock, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Alert Mode 1/ }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith(profile, "alert");
    expect(await screen.findByRole("button", { name: "Safe mode: Alert Mode 1" })).toHaveAttribute(
      "data-level",
      "alert",
    );
  });

  it("asks for the password before lowering a Safe level", async () => {
    const profile = {
      id: "p-a",
      name: "Conn a",
      options: { safeMode: "safe" },
    } as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    vi.spyOn(ipc.profiles, "secretStatus").mockResolvedValue({
      hasPassword: true,
      hasSshPassword: false,
      hasSshPassphrase: false,
    });
    const verify = vi
      .spyOn(ipc.safety, "verifyPassword")
      .mockImplementation(async (_id, password) => password === "pw");
    const save = vi
      .spyOn(ipc.profiles, "setSafeMode")
      .mockImplementation(async (expected, level) => ({
        ...expected,
        options: { ...expected.options, safeMode: level },
      }));
    useConnectionsStore.getState().add(info("a"));
    wrap(
      <>
        <Toolbar launcher={false} />
        <SafetyHost />
      </>,
    );
    const lock = await screen.findByRole("button", { name: "Safe mode: Safe Mode 1" });
    expect(lock).toHaveAttribute("data-level", "safe");
    fireEvent.keyDown(lock, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Silent Mode/ }));
    const dialog = await screen.findByRole("alertdialog", {
      name: /^Enter the password of Conn a( : [^ ]+)? to continue$/,
    });
    const field = within(dialog).getByLabelText("Password");
    fireEvent.change(field, { target: { value: "nope" } });
    fireEvent.submit(field.closest("form")!);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Wrong password");
    expect(save).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "pw" } });
    fireEvent.submit(field.closest("form")!);
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(verify).toHaveBeenLastCalledWith("p-a", "pw");
    expect(save).toHaveBeenCalledWith(profile, "silent");
  });

  it("moves keyboard focus from the menu into name authorization and submits there", async () => {
    const user = userEvent.setup();
    const profile = {
      id: "p-a",
      name: "Conn a",
      driver: "postgres",
      options: { safeMode: "safe", passwordMode: "none" },
    } as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    const save = vi
      .spyOn(ipc.profiles, "setSafeMode")
      .mockImplementation(async (expected, level) => ({
        ...expected,
        options: { ...expected.options, safeMode: level },
      }));
    useConnectionsStore.getState().add(info("a"));
    useConnectionDialog.setState({ open: false, profile: null, prefill: null });
    wrap(
      <>
        <Toolbar launcher={false} />
        <SafetyHost />
      </>,
    );
    const lock = await screen.findByRole("button", { name: "Safe mode: Safe Mode 1" });
    lock.focus();
    await user.keyboard("{Enter}");
    await user.click(await screen.findByRole("menuitemradio", { name: /^Silent Mode/ }));

    const dialog = await screen.findByRole("alertdialog", {
      name: "Type the name of Conn a to continue",
    });
    const field = within(dialog).getByRole("textbox", { name: "Connection name" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(field).toHaveFocus();
    await user.tab({ shift: true });
    expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.tab();
    expect(field).toHaveFocus();
    await user.keyboard("Conn a{Enter}");
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save).toHaveBeenCalledWith(profile, "silent");
    expect(useConnectionDialog.getState().open).toBe(false);
  });

  it("the menu's Edit Connection… opens the connection's form", async () => {
    const profile = {
      id: "p-a",
      name: "Conn a",
      driver: "postgres",
      options: {},
    } as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    useConnectionsStore.getState().add(info("a"));
    useConnectionDialog.setState({ open: false, profile: null, prefill: null });
    wrap(<Toolbar launcher={false} />);
    const lock = screen.getByRole("button", { name: "Safe mode: Silent Mode" });
    fireEvent.keyDown(lock, { key: "Enter" });
    const menu = await screen.findByRole("menu", { name: /^Safe mode: / });
    const edit = within(menu).getByRole("menuitem", { name: "Edit Connection…" });
    await vi.waitFor(() => expect(edit).not.toHaveAttribute("data-disabled"));
    fireEvent.click(edit);
    // The form is mounted app-wide: it opens over the workspace, on the profile.
    expect(useUiStore.getState().view).not.toBe("launcher");
    expect(useConnectionDialog.getState()).toMatchObject({ open: true, profile });
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });

  it("puts the connection tag in the pill; a click shows the details, which switch connection", async () => {
    vi.mocked(ipc.profiles.list).mockResolvedValue([
      {
        id: "p-a",
        driver: "postgres",
        host: "db.example.com",
        port: 5432,
        ssh: null,
        options: { tag: "production" },
      } as unknown as ConnectionProfile,
    ]);
    vi.spyOn(ipc.security, "sessionDetails").mockResolvedValue({
      tls: true,
      tlsVersion: "TLSv1.3",
      tlsCipher: "TLS_AES_256_GCM_SHA384",
      encoding: "UTF8",
    });
    useConnectionsStore.getState().add(info("a"));
    const switcher = spyAction("palette.connections");
    wrap(<Toolbar launcher={false} />);
    const tag = await screen.findByText("PRODUCTION");
    expect(tag).toHaveAttribute("data-slot", "status-pill-tag");
    const pill = await screen.findByRole("button", {
      name: /^PRODUCTION │ PostgreSQL 17\.6 : TLS : Conn a/,
    });
    fireEvent.focus(pill);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "PRODUCTION │ PostgreSQL 17.6 : TLS : Conn a : tabler_dev",
    );
    fireEvent.click(pill);
    const details = await screen.findByRole("dialog");
    expect(details).toHaveTextContent("db.example.com:5432");
    expect(details).toHaveTextContent("TLSv1.3 · TLS_AES_256_GCM_SHA384");
    expect(details).toHaveTextContent("UTF8");
    expect(details).toHaveTextContent("postgres");
    fireEvent.click(within(details).getByRole("button", { name: "Switch Connection…" }));
    expect(switcher).toHaveBeenCalledTimes(1);
  });

  it("recolours the connection from the details", async () => {
    const profile = {
      id: "p-a",
      name: "Conn a",
      color: "green",
      driver: "postgres",
      options: {},
    } as unknown as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    const save = vi.spyOn(ipc.profiles, "save").mockImplementation(async (i) => i.profile);
    vi.spyOn(ipc.security, "sessionDetails").mockResolvedValue({
      tls: false,
      tlsVersion: null,
      tlsCipher: null,
      encoding: null,
    });
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    fireEvent.click(await screen.findByRole("button", { name: /connection details/ }));
    const colours = await screen.findByRole("radiogroup", { name: "Connection color" });
    expect(within(colours).getByRole("radio", { name: "green" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(colours).getByRole("radio", { name: "red" }));
    await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1));
    expect(save.mock.calls[0]![0].profile).toMatchObject({ id: "p-a", color: "red" });
    await vi.waitFor(() => expect(useConnectionsStore.getState().byId.a!.info.color).toBe("red"));
    expect(screen.getByRole("dialog")).toHaveTextContent("Not encrypted");
  });

  it("tints the pill with the warning colour while the connection is lost", () => {
    useConnectionsStore.getState().add(info("a"));
    useConnectionsStore.getState().setStatus("a", "lost");
    wrap(<Toolbar launcher={false} />);
    const pill = document.querySelector("[data-slot=status-pill]") as HTMLElement;
    expect(pill).toHaveAttribute("data-state", "lost");
    expect(pill).toHaveClass("bg-warning/10", "border-warning/40");
    expect(pill).toHaveAccessibleName(/^Connection lost : PostgreSQL 17\.6/);
  });

  it("says No connection without one", () => {
    wrap(<Toolbar launcher={false} />);
    expect(screen.getByRole("button", { name: /No connection/ })).toBeInTheDocument();
  });

  it("fills the connected pill with the connection colour", () => {
    useConnectionsStore.getState().add(info("a", { color: "red" }));
    wrap(<Toolbar launcher={false} />);
    const pill = document.querySelector("[data-slot=status-pill]") as HTMLElement;
    expect(pill).toHaveAttribute("data-state", "connected");
    expect(pill.style.getPropertyValue("--pill-accent")).not.toBe("");
    expect(pill.className).toContain("var(--pill-accent)_85%");
    expect(pill.style.getPropertyValue("--pill-fg")).not.toBe("");
    expect(pill).not.toHaveClass("bg-surface");
  });

  it("writes the pill as TablePlus does: colon separators, the name and database in capitals", () => {
    useConnectionsStore.getState().add(
      info("a", {
        name: "Tabler Sample",
        driver: "sqlite",
        serverVersion: "3.51.1",
        currentDatabase: "/data/sample.sqlite",
      }),
    );
    wrap(<Toolbar launcher={false} />);
    const pill = document.querySelector("[data-slot=status-pill]") as HTMLElement;
    expect(pill).toHaveTextContent("SQLite 3.51.1 : Tabler Sample : sample.sqlite", {
      normalizeWhitespace: false,
    });
    const role = (r: string) => pill.querySelector(`[data-role=${r}] > .truncate`);
    expect(role("name")).toHaveClass("uppercase");
    expect(role("database")).toHaveClass("uppercase");
    expect(role("server")).not.toHaveClass("uppercase");
    // The info button belongs to the app's own title bar (Windows / Linux), not macOS's.
    expect(screen.queryByRole("button", { name: "Check for updates" })).toBeNull();
  });

  it("fills a connection without a colour of its own with TablePlus's green", () => {
    useConnectionsStore.getState().add(info("a", { color: null }));
    wrap(<Toolbar launcher={false} />);
    const pill = document.querySelector("[data-slot=status-pill]") as HTMLElement;
    expect(pill).toHaveAttribute("data-color", "default");
    expect(pill).toHaveClass("bg-status-pill-local");
    expect(pill.style.getPropertyValue("--pill-accent")).toBe("");
    expect(pill.style.getPropertyValue("--pill-fg")).not.toBe("");
  });

  it.each([false, true])(
    "on Windows: shows the green update action only for a known release (downloaded: %s)",
    (downloaded) => {
      titleBar.overlay = false;
      titleBar.own = true;
      const check = spyAction("app.check-updates");
      const download = vi.spyOn(ipc.updater, "download").mockReturnValue(new Promise(() => {}));
      const install = vi.spyOn(ipc.updater, "install");
      useConnectionsStore.getState().add(info("a"));
      wrap(<Toolbar launcher={false} />);
      expect(screen.queryByRole("button", { name: /update/i })).toBeNull();
      expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
      const update = {
        state: "available" as const,
        version: "9.9.9",
        offerId: "qa-update-offer",
        currentVersion: "0.1.0",
        notes: null,
        date: null,
        downloaded,
      };
      act(() => useUpdaterStore.setState({ availableUpdate: update, phase: { kind: "closed" } }));
      const availableButton = screen.getByRole("button", {
        name: downloaded ? "Install update 9.9.9" : "Download update 9.9.9",
      });
      expect(availableButton).toHaveClass("bg-success", "text-success-foreground");
      fireEvent.click(availableButton);
      expect(useUpdaterStore.getState().phase.kind).toBe(downloaded ? "ready" : "downloading");
      expect(download).toHaveBeenCalledTimes(downloaded ? 0 : 1);
      expect(install).not.toHaveBeenCalled();
      expect(check).not.toHaveBeenCalled();
      act(() => resetUpdaterStore());
    },
  );

  it("keeps the update action available when the status pill is removed", () => {
    titleBar.overlay = false;
    titleBar.own = true;
    setPref("toolbarItems", ["sidebar", "refresh"]);
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    expect(screen.queryByRole("button", { name: /update/i })).toBeNull();
    act(() =>
      useUpdaterStore.setState({
        availableUpdate: {
          state: "available",
          version: "9.9.9",
          offerId: "qa-update-offer",
          currentVersion: "0.1.0",
          notes: null,
          date: null,
          downloaded: false,
        },
      }),
    );
    expect(screen.getByRole("button", { name: "Download update 9.9.9" })).toBeVisible();
    act(() => resetUpdaterStore());
    expect(screen.queryByRole("button", { name: /update/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Refresh" })).toBeVisible();
  });

  it("explains a greyed-out button in its tooltip", async () => {
    useConnectionsStore.getState().add(info("a", { driver: "sqlite" }));
    setPref("toolbarItems", ["actions", "users"]);
    wrap(<Toolbar launcher={false} />);
    const commit = screen.getByRole("button", { name: "Commit changes" });
    expect(commit).toBeDisabled();
    // The hover lands on the span around the disabled button (it takes no pointer events).
    fireEvent.focus(commit);
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("Commit changes");
    expect(tip).toHaveTextContent("Nothing to commit");
    expect(commit.parentElement).toHaveAttribute("data-slot", "toolbar-tip");
    fireEvent.blur(commit);
    await vi.waitFor(() => expect(screen.queryByRole("tooltip")).toBeNull());

    const users = screen.getByRole("button", { name: "User management" });
    expect(users).toBeDisabled();
    fireEvent.focus(users);
    expect(await screen.findByRole("tooltip")).toHaveTextContent("Not supported by SQLite");
  });

  it("puts each cluster of buttons in a capsule (TablePlus)", () => {
    useConnectionsStore.getState().add(info("a"));
    // The default set: [sidebar] [actions] [lock Databases SQL] pill [Metrics? Refresh Open] [panels].
    wrap(<Toolbar launcher={false} />);
    const groups = Array.from(document.querySelectorAll("[data-slot=toolbar-group]"));
    const names = groups.map((g) =>
      within(g as HTMLElement)
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label")),
    );
    expect(names).toEqual([
      ["Toggle sidebar"],
      [expect.stringMatching(/^Safe mode/), "Open database", "New query"],
      ["Refresh", "Open anything"],
    ]);
    // The action control and the panel switches stay capsules of their own.
    expect(
      document.querySelector("[data-slot=action-control]")?.closest("[data-slot=toolbar-group]"),
    ).toBeNull();
    expect(screen.getByRole("group", { name: "Panels" })).toBeInTheDocument();
  });

  it("renders optical glass capsules without applying backdrop-filter to the grid or editor", () => {
    useConnectionsStore.getState().add(info("a"));
    const { container } = wrap(<Toolbar launcher={false} />);
    expect(container.querySelector("[data-slot=toolbar]")).toHaveClass("glass-toolbar");
    const groups = Array.from(document.querySelectorAll("[data-slot=toolbar-group]"));
    expect(groups.length).toBeGreaterThan(0);
    for (const group of groups) expect(group).toHaveClass("glass-capsule");
    expect(document.querySelector("[data-slot=action-control]")).toHaveClass("glass-capsule");

    const indexCss = readFileSync(path.resolve(import.meta.dirname, "../index.css"), "utf8");
    const reducedTransparencyMatch = indexCss.match(
      /@media \(prefers-reduced-transparency: no-preference\)\s*\{[\s\S]*?backdrop-filter:\s*blur\([^)]+\)[^;]*;[\s\S]*?\n\}/,
    );
    expect(reducedTransparencyMatch?.[0]).toContain('[data-slot="popover-content"]');
    expect(reducedTransparencyMatch?.[0]).not.toContain('[data-scope="grid"]');
    expect(reducedTransparencyMatch?.[0]).not.toContain(".cm-editor");
    expect(indexCss).toContain("@media (prefers-reduced-transparency: reduce)");
  });

  it("hides a capsule whose items all give way in a narrow window", () => {
    useConnectionsStore.getState().add(info("a"));
    setPref("toolbarItems", ["openAnything", "status", "refresh"]);
    wrap(<Toolbar launcher={false} />);
    const [open, refresh] = Array.from(document.querySelectorAll("[data-slot=toolbar-group]"));
    expect(open).toHaveClass("@max-3xl/toolbar:hidden");
    expect(refresh).not.toHaveClass("@max-3xl/toolbar:hidden");
  });

  it("confirms a new safe-mode level", async () => {
    const success = vi.spyOn(toast, "success");
    const profile = {
      id: "p-a",
      name: "Conn a",
      options: { safeMode: "silent" },
    } as ConnectionProfile;
    vi.mocked(ipc.profiles.list).mockResolvedValue([profile]);
    vi.spyOn(ipc.profiles, "get").mockResolvedValue(profile);
    vi.spyOn(ipc.profiles, "setSafeMode").mockImplementation(async (expected, level) => ({
      ...expected,
      options: { ...expected.options, safeMode: level },
    }));
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    const lock = await screen.findByRole("button", { name: "Safe mode: Silent Mode" });
    fireEvent.keyDown(lock, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: /^Alert Mode 1/ }));
    await vi.waitFor(() =>
      expect(success).toHaveBeenCalledWith("Safe mode: Alert Mode 1", { description: "Conn a" }),
    );
  });
});

describe("customisable toolbar", () => {
  const order = () =>
    Array.from(document.querySelectorAll("[data-slot=toolbar] button[aria-label]")).map((b) =>
      b.getAttribute("aria-label"),
    );

  it("renders the stored layout, spaces included, and follows the preference", () => {
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    expect(order()).toContain("Refresh");
    act(() => setPref("toolbarItems", ["refresh", "flexibleSpace", "openAnything", "space"]));
    expect(order()).toEqual(["Refresh", "Open anything"]);
    expect(document.querySelector("[data-slot=status-pill]")).toBeNull();
    expect(document.querySelector("[data-slot=toolbar-flexible-space]")).not.toBeNull();
    expect(document.querySelector("[data-slot=toolbar-space]")).not.toBeNull();
    // A side holding a Flexible Space grows beside the pill; the others keep their width.
    act(() => setPref("toolbarItems", ["refresh", "flexibleSpace", "status", "openAnything"]));
    const sides = Array.from(document.querySelectorAll("[data-slot=toolbar-side]"));
    expect(sides).toHaveLength(2);
    expect(document.querySelector("[data-slot=toolbar-flexible-space]")?.parentElement).toBe(
      sides[0],
    );
    for (const side of sides)
      expect(side).toHaveClass("flex-none", "has-[[data-slot=toolbar-flexible-space]]:flex-1");
    act(() => setPref("toolbarItems", ["openAnything", "status", "refresh"]));
    expect(order()[0]).toBe("Open anything");
    expect(order().at(-1)).toBe("Refresh");
    expect(document.querySelector("[data-slot=status-pill]")).not.toBeNull();
  });

  it("scrolls an overfilled custom toolbar without putting caption controls in its scroll area", () => {
    titleBar.overlay = false;
    titleBar.own = true;
    useConnectionsStore.getState().add(info("a"));
    setPref("toolbarDisplay", "iconAndText");
    const spaces = Array.from({ length: 20 }, () => "space" as const);
    setPref("toolbarItems", ["sidebar", "status", "actions", ...spaces, "refresh", "panels"]);
    const { container } = wrap(<Toolbar launcher={false} />);
    const strip = container.querySelector<HTMLElement>("[data-slot=toolbar-items]")!;
    let contentWidth = 830;
    Object.defineProperties(strip, {
      clientWidth: { value: 510 },
      scrollWidth: { get: () => contentWidth },
    });

    fireEvent.wheel(strip, { deltaY: 120 });
    expect(strip.scrollLeft).toBe(120);
    fireEvent.wheel(strip, { deltaX: 60, deltaY: 10 });
    expect(strip.scrollLeft).toBe(120);
    contentWidth = 510;
    strip.scrollLeft = 0;
    fireEvent.wheel(strip, { deltaY: 120 });
    expect(strip.scrollLeft).toBe(0);
    expect(strip).toHaveClass("overflow-x-auto");
    expect(strip).toContainElement(screen.getByRole("button", { name: "Refresh" }));
    expect(strip).not.toContainElement(screen.getByRole("button", { name: "Close" }));
  });

  it("shows the Metrics Board only while something handles it", () => {
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    expect(screen.queryByRole("button", { name: "Metrics board" })).toBeNull();
    let metrics = vi.fn();
    act(() => {
      metrics = spyAction("metrics.open");
    });
    const button = screen.getByRole("button", { name: "Metrics board" });
    fireEvent.click(button);
    expect(metrics).toHaveBeenCalledTimes(1);
    act(() => unregister.pop()!());
    expect(screen.queryByRole("button", { name: "Metrics board" })).toBeNull();
  });

  it("right-click offers Icon Only / Icon and Text", { timeout: 15_000 }, async () => {
    useConnectionsStore.getState().add(info("a"));
    wrap(<Toolbar launcher={false} />);
    fireEvent.contextMenu(document.querySelector("[data-slot=toolbar]")!);
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByRole("menuitemradio", { name: "Icon Only" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Icon and Text" }));
    expect(getPrefs().toolbarDisplay).toBe("iconAndText");
    expect(screen.getByRole("button", { name: "Refresh" })).toHaveTextContent("Refresh");
  });

  it(
    "Customize Toolbar… edits the layout: remove, add, repeat spaces, restore",
    { timeout: 15_000 },
    async () => {
      useConnectionsStore.getState().add(info("a"));
      wrap(<Toolbar launcher={false} />);
      fireEvent.contextMenu(document.querySelector("[data-slot=toolbar]")!);
      fireEvent.click(await screen.findByRole("menuitem", { name: "Customize Toolbar…" }));
      const sheet = await screen.findByRole("dialog", { name: "Customize Toolbar" });
      const strip = within(sheet).getByRole("list", { name: "Toolbar items" });
      expect(
        within(strip)
          .getAllByRole("listitem")
          .map((i) => i.getAttribute("data-item")),
      ).toEqual(DEFAULT_TOOLBAR_ITEMS);
      // ⌫ on a strip item removes it; the palette offers it again; double-click adds it back.
      const refresh = within(strip).getByRole("listitem", { name: "Refresh" });
      fireEvent.keyDown(refresh, { key: "Backspace" });
      expect(getPrefs().toolbarItems).not.toContain("refresh");
      fireEvent.doubleClick(within(sheet).getByRole("button", { name: "Add Refresh" }));
      expect(getPrefs().toolbarItems.at(-1)).toBe("refresh");
      // Spaces may repeat.
      fireEvent.doubleClick(within(sheet).getByRole("button", { name: "Add Flexible Space" }));
      fireEvent.doubleClick(within(sheet).getByRole("button", { name: "Add Flexible Space" }));
      expect(getPrefs().toolbarItems.filter((i) => i === "flexibleSpace")).toHaveLength(2);
      fireEvent.click(within(sheet).getByRole("button", { name: "Restore Default Set" }));
      expect(getPrefs().toolbarItems).toEqual(DEFAULT_TOOLBAR_ITEMS);
    },
  );
});

describe("WorkspaceRail", () => {
  it("shows once a second connection is open (TablePlus): one workspace has the whole window", () => {
    const { container } = wrap(<WorkspaceRail />);
    expect(container).toBeEmptyDOMElement();
    act(() => useConnectionsStore.getState().add(info("a")));
    expect(container).toBeEmptyDOMElement();
    act(() => useConnectionsStore.getState().add(info("b", { driver: "mysql" })));
    expect(screen.getByRole("button", { name: "Connection manager" })).toBeInTheDocument();
    const rail = screen.getByRole("navigation", { name: "Open connections" });
    // One icon per workspace: the database's initials (tabler_dev → TD).
    expect(within(rail).getByRole("button", { name: /Conn a/ })).toHaveTextContent("TD");
    expect(within(rail).getByRole("button", { name: /Conn b/ })).toHaveTextContent("TD");
    expect(within(rail).getByRole("button", { name: /Conn b/ })).toHaveAttribute(
      "aria-current",
      "true",
    );
  });

  it("switches the active connection and shows its workspace", () => {
    useConnectionsStore.getState().add(info("a"));
    useConnectionsStore.getState().add(info("b"));
    useUiStore.setState({ view: "launcher" });
    wrap(<WorkspaceRail />);
    fireEvent.click(screen.getByRole("button", { name: /Conn a/ }));
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(useUiStore.getState().view).toBe("workspace");
    expect(screen.getByRole("button", { name: /Conn a/ })).toHaveAttribute("aria-current", "true");
  });

  it("opens the connection manager from +, highlighted while it shows", () => {
    useConnectionsStore.getState().add(info("a"));
    useConnectionsStore.getState().add(info("b"));
    const launcher = spyAction("ui.launcher");
    wrap(<WorkspaceRail />);
    const plus = screen.getByRole("button", { name: "Connection manager" });
    expect(plus).not.toHaveAttribute("aria-current");
    fireEvent.click(plus);
    expect(launcher).toHaveBeenCalledTimes(1);
    act(() => useUiStore.setState({ view: "launcher" }));
    expect(plus).toHaveAttribute("aria-current", "true");
    expect(screen.getByRole("button", { name: /Conn a/ })).not.toHaveAttribute("aria-current");
  });

  it("disconnects from the context menu", async () => {
    const disconnect = vi.spyOn(ipc.connections, "disconnect").mockResolvedValue(undefined);
    useConnectionsStore.getState().add(info("a"));
    useConnectionsStore.getState().add(info("b"));
    useTabsStore.getState().openTable("a", users);
    wrap(<WorkspaceRail />);
    fireEvent.contextMenu(screen.getByRole("button", { name: /Conn a/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    await vi.waitFor(() => expect(disconnect).toHaveBeenCalledWith("a"));
    await vi.waitFor(() => expect(useConnectionsStore.getState().order).toEqual(["b"]));
    expect(useTabsStore.getState().tabs).toHaveLength(0);
  });
});
