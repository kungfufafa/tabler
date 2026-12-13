import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useAdminStore } from "@/features/admin/store";
import { dropEditor, getEditorState, seedEditor } from "@/features/editor/editorStates";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { ipc, type ConnectionInfo, type DatabaseInfo, type Driver } from "@/lib/ipc";
import { profile } from "@/lib/ipc/mock/fixtures";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { actions } from "./actions";
import { CommandPalette } from "./CommandPalette";
import { usePaletteStore, type PaletteMode } from "./store";
import { cancelTabSurfaceFocus } from "./focus";

const toast = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
  message: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));
const clipboard = vi.hoisted(() => ({ write: vi.fn(async (_text: string) => {}) }));
vi.mock("@/features/datagrid/clipboard", () => ({ writeClipboard: clipboard.write }));

function info(driver: Driver): ConnectionInfo {
  return {
    connectionId: "c1",
    profileId: "p1",
    name: "Local",
    color: null,
    driver,
    serverVersion: "x",
    currentDatabase: "app",
    currentUser: "me",
    tunnel: null,
    readOnly: false,
  };
}

const databases: DatabaseInfo[] = ["app", "shop"].map((name) => ({
  name,
  owner: null,
  encoding: "UTF8",
  isCurrent: name === "app",
}));

function renderPalette(driver: Driver = "postgres", mode: PaletteMode = "databases") {
  useConnectionsStore.getState().add(info(driver));
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const saved = profile({ id: "p1", name: "Local", driver });
  qc.setQueryData(["profiles"], [saved]);
  vi.spyOn(ipc.profiles, "get").mockResolvedValue(saved);
  qc.setQueryData(["databases", "c1"], databases);
  qc.setQueryData(
    ["schemas", "c1"],
    [
      { name: "public", isDefault: true },
      { name: "inventory", isDefault: false },
    ],
  );
  qc.setQueryData(["tables", "c1", "public"], []);
  render(
    <QueryClientProvider client={qc}>
      <CommandPalette />
    </QueryClientProvider>,
  );
  act(() => usePaletteStore.getState().toggle(mode));
  return screen.getByRole("combobox");
}

const option = (label: string) =>
  screen.getAllByRole("option").find((o) => o.textContent?.startsWith(label)) ??
  (() => {
    throw new Error(`no option ${label}`);
  })();

const menuItems = () => screen.getAllByRole("menuitem").map((m) => m.textContent);

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

const cleanups: Array<() => void> = [];

beforeEach(() => {
  usePaletteStore.setState({ open: false, mode: "all", session: 0 });
  useDatabaseSwitchStore.setState({ pending: {} });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useUiStore.setState({ view: "workspace", themePref: "system" });
  useAdminStore.setState({ request: null });
});

afterEach(() => {
  // The focus poll of a chosen item must not outlive the test (jsdom is gone by then).
  cancelTabSurfaceFocus();
  cleanups.splice(0).forEach((c) => c());
  vi.restoreAllMocks();
  Object.values(toast).forEach((f) => f.mockReset());
  clipboard.write.mockClear();
});

describe("⌘K database list", () => {
  it("selects on click and opens on double-click (in a new workspace)", async () => {
    const spy = vi
      .spyOn(ipc.connections, "connect")
      .mockResolvedValue({ ...info("postgres"), connectionId: "c2", currentDatabase: "shop" });
    renderPalette();
    const shop = option("shop");
    fireEvent.pointerDown(shop);
    fireEvent.click(shop);
    expect(usePaletteStore.getState().open).toBe(true);
    expect(spy).not.toHaveBeenCalled();
    fireEvent.doubleClick(shop);
    await waitFor(() => expect(spy).toHaveBeenCalledWith("p1", null, "shop"));
    await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c2"));
    expect(useConnectionsStore.getState().byId.c1!.info.currentDatabase).toBe("app");
  });

  it("opens an existing workspace from the database menu and keeps both query drafts", async () => {
    const connect = vi.spyOn(ipc.connections, "connect");
    const switchDatabase = vi.spyOn(ipc.connections, "switchDatabase");
    renderPalette();

    const opened = { ...info("postgres"), connectionId: "c2", currentDatabase: "shop" };
    const { newQuery, activate } = useTabsStore.getState();
    let sourceTab = "";
    let destinationTab = "";
    act(() => {
      useConnectionsStore.getState().add(opened, { activate: false });
      sourceTab = newQuery("c1");
      destinationTab = newQuery("c2");
      seedEditor(sourceTab, "select 'app draft';");
      seedEditor(destinationTab, "select 'shop draft';");
      activate(sourceTab);
    });
    cleanups.push(() => {
      dropEditor(sourceTab);
      dropEditor(destinationTab);
    });

    fireEvent.contextMenu(option("shop"));
    expect(menuItems()).toEqual(["Open Existing Workspace", "Copy Name", "Rename…", "Drop…"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Open Existing Workspace" }));

    await waitFor(() => expect(useConnectionsStore.getState().activeId).toBe("c2"));
    expect(useConnectionsStore.getState().byId.c1?.info.currentDatabase).toBe("app");
    expect(useConnectionsStore.getState().byId.c2?.info.currentDatabase).toBe("shop");
    expect(useTabsStore.getState().tabs).toEqual([
      expect.objectContaining({ id: sourceTab, connectionId: "c1" }),
      expect.objectContaining({ id: destinationTab, connectionId: "c2" }),
    ]);
    expect(getEditorState(sourceTab)?.doc.toString()).toBe("select 'app draft';");
    expect(getEditorState(destinationTab)?.doc.toString()).toBe("select 'shop draft';");
    expect(connect).not.toHaveBeenCalled();
    expect(switchDatabase).not.toHaveBeenCalled();
  });

  it.each([true, false])(
    "opens the requested database after its workspace finishes switching (success: %s)",
    async (succeeds) => {
      const shop = { ...info("postgres"), connectionId: "c2", currentDatabase: "shop" };
      const replacement = { ...shop, connectionId: "c3" };
      const reports = { ...shop, currentDatabase: "reports" };
      const available = [...databases, { ...databases[1]!, name: "reports" }];
      vi.spyOn(ipc.schema, "databases").mockResolvedValue(available);
      const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue(replacement);
      let finishSwitch!: (success: boolean) => void;
      const changing = new Promise<ConnectionInfo>((resolve, reject) => {
        finishSwitch = (success) =>
          success ? resolve(reports) : reject(new Error("Database unavailable"));
      });
      const change = vi.spyOn(ipc.connections, "switchDatabase").mockReturnValue(changing);

      renderPalette();
      act(() => useConnectionsStore.getState().add(shop));
      await waitFor(() => expect(option("reports")).toBeVisible());
      fireEvent.contextMenu(option("reports"));
      fireEvent.click(screen.getByRole("menuitem", { name: "Open in Current Workspace" }));
      await waitFor(() => expect(change).toHaveBeenCalledExactlyOnceWith("c2", "reports"));

      try {
        act(() => {
          useConnectionsStore.getState().setActive("c1");
          usePaletteStore.getState().toggle("databases");
        });
        fireEvent.doubleClick(option("shop"));

        await waitFor(() => {
          expect(useConnectionsStore.getState().activeId).toBe("c1");
          expect(useDatabaseSwitchStore.getState().pending.c1).toBe("shop");
        });
        expect(connect).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishSwitch(succeeds));
      }

      await waitFor(() =>
        expect(useConnectionsStore.getState().activeId).toBe(succeeds ? "c3" : "c2"),
      );
      const { byId, activeId } = useConnectionsStore.getState();
      expect(byId[activeId!]?.info.currentDatabase).toBe("shop");
      if (succeeds) expect(connect).toHaveBeenCalledExactlyOnceWith("p1", null, "shop");
      else expect(connect).not.toHaveBeenCalled();
    },
  );

  it("offers Open, Copy Name, Rename… and Drop… on right-click (PostgreSQL)", async () => {
    renderPalette();
    fireEvent.contextMenu(option("shop"));
    expect(menuItems()).toEqual(["Open in Current Workspace", "Copy Name", "Rename…", "Drop…"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Copy Name" }));
    await waitFor(() => expect(clipboard.write).toHaveBeenCalledWith("shop"));
    // Copy Name keeps the list open.
    expect(usePaletteStore.getState().open).toBe(true);

    fireEvent.contextMenu(option("shop"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Drop…" }));
    await waitFor(() =>
      expect(useAdminStore.getState().request).toEqual({
        panel: "dropDatabase",
        connectionId: "c1",
        target: "shop",
      }),
    );
    expect(usePaletteStore.getState().open).toBe(false);
  });

  it("refuses to rename or drop the current database, saying why", async () => {
    renderPalette();
    fireEvent.contextMenu(option("app"));
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename…" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith(
        "Cannot rename the current database",
        expect.objectContaining({ description: expect.stringContaining("app is the database") }),
      ),
    );
    expect(useAdminStore.getState().request).toBeNull();
  });

  it("hides Rename for MySQL", () => {
    renderPalette("mysql");
    fireEvent.contextMenu(option("shop"));
    expect(menuItems()).toEqual(["Open in Current Workspace", "Copy Name", "Drop…"]);
  });

  it("creates databases from the + row and the + button, drops the selection with −", async () => {
    const input = renderPalette();
    fireEvent.change(input, { target: { value: "new data" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() =>
      expect(useAdminStore.getState().request).toEqual({
        panel: "createDatabase",
        connectionId: "c1",
      }),
    );

    useAdminStore.setState({ request: null });
    act(() => usePaletteStore.getState().toggle("databases"));
    // "app" (the current one, first) cannot be dropped.
    expect(screen.getByRole("button", { name: "Drop Database…" })).toBeDisabled();
    const search = screen.getByRole("combobox");
    fireEvent.change(search, { target: { value: "shop" } });
    fireEvent.click(screen.getByRole("button", { name: "Drop Database…" }));
    await waitFor(() =>
      expect(useAdminStore.getState().request).toMatchObject({
        panel: "dropDatabase",
        target: "shop",
      }),
    );
  });

  it.each([
    ["New Database…", { panel: "createDatabase", connectionId: "c1" }],
    ["Drop Database…", { panel: "dropDatabase", connectionId: "c1", target: "shop" }],
  ])("activates the focused %s button with Enter", async (name, request) => {
    const user = userEvent.setup();
    const connect = vi.spyOn(ipc.connections, "connect").mockResolvedValue(info("postgres"));
    const input = renderPalette();
    await user.type(input, "shop");
    await user.tab();
    if (name === "Drop Database…") await user.tab();
    expect(screen.getByRole("button", { name })).toHaveFocus();

    await user.keyboard("{Enter}");

    await waitFor(() => expect(useAdminStore.getState().request).toEqual(request));
    expect(connect).not.toHaveBeenCalled();
  });

  it("has no database admin for SQLite", () => {
    renderPalette("sqlite");
    expect(screen.queryByText("New Database…")).toBeNull();
    expect(screen.queryByRole("button", { name: "New Database…" })).toBeNull();
    fireEvent.contextMenu(option("public"));
    expect(menuItems()).toEqual(["Show in Sidebar", "Copy Name"]);
  });

  it("drops a schema from its right-click menu (PostgreSQL)", async () => {
    renderPalette();
    fireEvent.contextMenu(option("inventory"));
    expect(menuItems()).toEqual(["Show in Sidebar", "Copy Name", "Drop Schema…"]);
    fireEvent.click(screen.getByRole("menuitem", { name: "Drop Schema…" }));
    await waitFor(() =>
      expect(useAdminStore.getState().request).toEqual({
        panel: "dropSchema",
        connectionId: "c1",
        target: "inventory",
      }),
    );
  });
});

describe("admin commands", () => {
  it("lists the registered admin actions after >", async () => {
    const ran: string[] = [];
    cleanups.push(
      actions.register("admin.users", () => void ran.push("users")),
      actions.register("admin.drop-schema", () => void ran.push("drop-schema")),
      actions.register("admin.process-list", () => void ran.push("processes")),
    );
    const input = renderPalette("postgres", "all");
    fireEvent.change(input, { target: { value: "> user man" } });
    expect(screen.getAllByRole("option")[0]?.textContent).toMatch(/^User Management…/);
    fireEvent.change(input, { target: { value: "> process" } });
    expect(screen.getAllByRole("option")[0]?.textContent).toMatch(/^Process List/);
    fireEvent.change(input, { target: { value: "> drop schema" } });
    fireEvent.keyDown(input, { key: "Enter", code: "Enter" });
    await waitFor(() => expect(ran).toEqual(["drop-schema"]));
    // Not registered: not listed.
    act(() => usePaletteStore.getState().toggle("all"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "> new database" } });
    expect(screen.queryByText("New Database…")).toBeNull();
  });
});
