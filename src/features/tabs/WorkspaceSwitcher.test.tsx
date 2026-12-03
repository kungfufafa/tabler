import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import type { ConnectionInfo } from "@/lib/ipc";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { WorkspaceSwitcherHost } from "./WorkspaceSwitcher";
import { useWorkspaceSwitcher } from "./workspaces";

const profilesData = vi.hoisted(() => ({
  list: [] as { id: string; options: { tag?: string } }[],
}));
vi.mock("@/features/connections/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/connections/useConnections")>()),
  useProfiles: () => ({ data: profilesData.list }),
}));

const info = (id: string, name: string, db: string): ConnectionInfo => ({
  connectionId: id,
  profileId: `p-${id}`,
  name,
  color: "green",
  driver: "postgres",
  serverVersion: "17",
  currentDatabase: db,
  currentUser: null,
  tunnel: null,
  readOnly: false,
});

describe("Show Workspaces", () => {
  let unregister: (() => void)[] = [];
  beforeEach(() => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], history: [], historyIndex: -1 });
    const s = useConnectionsStore.getState();
    s.add(info("a", "Local Postgres", "tabler_dev"));
    s.add(info("b", "Analytics", "warehouse"));
    s.setActive("a");
    useTabsStore.getState().newQuery("b");
    useTabsStore.getState().newQuery("b");
    useUiStore.setState({ view: "workspace" });
    useWorkspaceSwitcher.setState({ open: false });
  });
  afterEach(() => {
    unregister.forEach((u) => u());
    unregister = [];
  });

  const renderHost = () =>
    render(
      <KeyboardProvider>
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );

  it("opens with ⇧⌘\\ and lists workspaces with database and tab count", () => {
    renderHost();
    fireEvent.keyDown(document.body, {
      key: "\\",
      code: "Backslash",
      ctrlKey: true,
      shiftKey: true,
    });
    const list = screen.getByRole("listbox", { name: "Open workspaces" });
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("Local Postgrestabler_dev0 tabs"),
      expect.stringContaining("Analyticswarehouse2 tabs"),
      "Open Connection…",
    ]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
  });

  it("shows the environment tag and the read-only lock of a workspace", () => {
    profilesData.list = [{ id: "p-b", options: { tag: "production" } }];
    useConnectionsStore.setState((s) => ({
      byId: { ...s.byId, b: { ...s.byId.b!, info: { ...s.byId.b!.info, readOnly: true } } },
    }));
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const [local, analytics] = screen.getAllByRole("option");
    expect(within(analytics!).getByText("production")).toBeInTheDocument();
    expect(within(analytics!).getByLabelText("Read-only")).toBeInTheDocument();
    expect(within(local!).queryByText("production")).toBeNull();
    expect(within(local!).queryByLabelText("Read-only")).toBeNull();
    profilesData.list = [];
  });

  it("switches with the arrow keys and Return", () => {
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search workspaces" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search workspaces" }), { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
  });

  it("restores focus after closing without switching workspaces", async () => {
    render(
      <KeyboardProvider>
        <button type="button">Previous focus</button>
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );
    const previous = screen.getByRole("button", { name: "Previous focus" });
    previous.focus();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(previous).toHaveFocus());
  });

  it("focuses the active tab surface after switching workspaces", async () => {
    render(
      <KeyboardProvider>
        <button type="button">Previous focus</button>
        <div data-scope="grid" tabIndex={-1} aria-label="Active grid" />
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );
    const previous = screen.getByRole("button", { name: "Previous focus" });
    previous.focus();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByLabelText("Active grid")).toHaveFocus());
  });

  it("focuses the active right pane rather than the first grid in a split workspace", async () => {
    render(
      <KeyboardProvider>
        <div data-slot="tab-group" data-tab-group="0">
          <div data-scope="grid" tabIndex={-1} aria-label="Left grid" />
        </div>
        <div data-slot="tab-group" data-tab-group="1" data-focused="true">
          <div data-scope="grid" tabIndex={-1} aria-label="Right grid" />
        </div>
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
    await waitFor(() => expect(screen.getByLabelText("Right grid")).toHaveFocus());
  });

  it("filters, and its last row opens the connection manager", () => {
    const launcher = vi.fn();
    unregister.push(actions.register("ui.launcher", launcher));
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.change(search, { target: { value: "ware" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      expect.stringContaining("Analytics"),
      "Open Connection…",
    ]);
    fireEvent.click(screen.getByRole("option", { name: /Open Connection/ }));
    expect(launcher).toHaveBeenCalledTimes(1);
  });
});
