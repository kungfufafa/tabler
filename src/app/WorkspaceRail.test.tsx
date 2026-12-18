import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { cancelTabSurfaceFocus } from "@/features/palette/focus";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { SEED_PROFILES } from "@/lib/ipc/mock/fixtures";
import { useConnectionsStore } from "@/stores/connections";
import { installActiveSync } from "@/stores/activeSync";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { WorkspaceRail } from "./WorkspaceRail";

const info = (connectionId: string, database: string, profileId = "p1"): ConnectionInfo => ({
  connectionId,
  profileId,
  name: "Local PG",
  color: "green",
  driver: "postgres",
  serverVersion: "PostgreSQL 17.6",
  currentDatabase: database,
  currentUser: "me",
  tunnel: null,
  readOnly: false,
});

function renderRail(surface?: ReactNode) {
  const qc = new QueryClient();
  return render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        {surface}
        <WorkspaceRail />
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

function DraftSurface() {
  useDefaultActions();
  return (
    <div data-scope="grid-edit">
      <input aria-label="Edit quantity" defaultValue="invalid amount" />
    </div>
  );
}

function WorkspaceSurface() {
  const tabId = useTabsStore((s) => s.activeId);
  return tabId ? <div key={tabId} data-scope="grid" tabIndex={0} aria-label={tabId} /> : null;
}

const rail = () => screen.getByRole("navigation", { name: "Open connections" });

describe("WorkspaceRail database icons", () => {
  beforeEach(() => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
    useUiStore.setState({
      view: "workspace",
      railOrder: [],
      railShowDatabase: false,
      railShowConnection: false,
    });
    // The rail shows from the second workspace on: one more, named apart from the ones under test.
    useConnectionsStore.getState().add({ ...info("other", "scratch", "p9"), name: "Other" });
    vi.restoreAllMocks();
  });

  it("focuses the destination tab surface after switching from the rail", async () => {
    const previousTabs = useTabsStore.getState();
    const connections = useConnectionsStore.getState();
    connections.add(info("a", "tabler_dev"));
    connections.add(info("b", "shop"));
    const source = useTabsStore.getState().newQuery("a");
    const destination = useTabsStore.getState().newQuery("b");
    useTabsStore.getState().activate(source);
    connections.setActive("a");
    const stopSync = installActiveSync();
    const { unmount } = renderRail(<WorkspaceSurface />);
    try {
      act(() => screen.getByLabelText(source).focus());
      fireEvent.click(within(rail()).getByRole("button", { name: "shop (Local PG)" }));
      const surface = await screen.findByLabelText(destination);
      await waitFor(() => expect(surface).toHaveFocus());
      expect(useConnectionsStore.getState().activeId).toBe("b");
    } finally {
      cancelTabSurfaceFocus();
      unmount();
      stopSync();
      useTabsStore.setState(previousTabs);
    }
  });

  it("shows one icon per workspace: the database's initials, in the saved order", () => {
    useConnectionsStore.getState().add(info("a", "tabler_dev"));
    useConnectionsStore.getState().add(info("b", "shop"));
    useUiStore.setState({ railOrder: ["p1\u0000shop"] });
    renderRail();
    const buttons = within(rail()).getAllByRole("button", { name: /Local PG/ });
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual([
      "shop (Local PG)",
      "tabler_dev (Local PG)",
    ]);
    expect(buttons[1]).toHaveTextContent("TD");
    expect(buttons[1]).not.toHaveTextContent("tabler_dev");
    expect(buttons[0]).toHaveAttribute("aria-current", "true");
  });

  it("marks a tagged, read-only workspace on its icon", async () => {
    const prod = SEED_PROFILES.find((p) => p.id === "p-prod-pg")!;
    vi.spyOn(ipc.profiles, "list").mockResolvedValue([prod]);
    useConnectionsStore.getState().add({ ...info("a", "tabler_dev", prod.id), readOnly: true });
    renderRail();
    const button = await within(rail()).findByRole("button", {
      name: "tabler_dev (Local PG), Production, read-only",
    });
    const tag = button.querySelector("[data-slot=rail-tag]");
    expect(tag).toHaveTextContent("PROD");
    expect(tag).toHaveClass("bg-[var(--db-badge-bg)]", "dark:bg-[var(--db-badge-dark-bg)]");
    expect(tag?.getAttribute("style")).toContain("--db-badge-bg");
    expect(button.querySelector("[data-slot=rail-read-only]")).not.toBeNull();
  });

  it("shows no badge for a local workspace", () => {
    useConnectionsStore.getState().add(info("a", "tabler_dev"));
    renderRail();
    const button = within(rail()).getByRole("button", { name: "tabler_dev (Local PG)" });
    expect(button.querySelector("[data-slot=rail-tag]")).toBeNull();
    expect(button.querySelector("[data-slot=rail-read-only]")).toBeNull();
  });

  it("identifies SQLite workspaces with the same file name by their paths", async () => {
    const north = String.raw`C:\North fixture\Ops audit.sqlite`;
    const south = String.raw`C:\South fixture\Ops audit.sqlite`;
    for (const [connectionId, file] of [
      ["north", north],
      ["south", south],
    ] as const) {
      useConnectionsStore.getState().add({
        ...info(connectionId, file, connectionId),
        name: "Ops audit.sqlite",
        driver: "sqlite",
        serverVersion: "SQLite 3.51",
      });
    }
    renderRail();

    const northButton = within(rail()).getByRole("button", { name: north });
    const southButton = within(rail()).getByRole("button", { name: south });
    expect(southButton).toHaveAttribute("aria-current", "true");

    fireEvent.focus(northButton);
    expect(await screen.findByRole("tooltip")).toHaveTextContent(north);
    fireEvent.click(northButton);
    expect(northButton).toHaveAttribute("aria-current", "true");
  });

  it.each(["Connection manager", "scratch (Other)"])(
    "keeps the cell editor focused when a click on %s cannot stage its draft",
    async (target) => {
      useConnectionsStore.getState().add(info("a", "tabler_dev"));
      const { tabs, activeId } = useTabsStore.getState();
      const tabId = useTabsStore.getState().openTable("a", { schema: "public", name: "items" });
      const stage = vi.fn(() => false);
      const remove = registerWindowWork(() => [
        { id: "cell", title: "Edit quantity", count: 1, tabId, stage },
      ]);
      const { unmount } = renderRail(<DraftSurface />);
      try {
        const input = screen.getByRole("textbox", { name: "Edit quantity" });
        input.focus();
        await userEvent.setup().click(within(rail()).getByRole("button", { name: target }));
        expect(stage).toHaveBeenCalledOnce();
        expect(useUiStore.getState().view).toBe("workspace");
        expect(useConnectionsStore.getState().activeId).toBe("a");
        expect(input).toHaveFocus();
      } finally {
        unmount();
        remove();
        useTabsStore.setState({ tabs, activeId });
      }
    },
  );

  it("is icons alone (TablePlus); the right-click menu adds the database or connection name", () => {
    useConnectionsStore.getState().add(info("a", "tabler_dev"));
    renderRail();
    const button = within(rail()).getByRole("button", { name: /tabler_dev/ });
    expect(button.querySelector("[data-slot=rail-database]")).toBeNull();
    expect(button.querySelector("[data-slot=rail-connection]")).toBeNull();
    fireEvent.contextMenu(button);
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show Database Name" }));
    expect(useUiStore.getState().railShowDatabase).toBe(true);
    expect(button.querySelector("[data-slot=rail-database]")).not.toBeNull();
    fireEvent.click(screen.getByRole("menuitemcheckbox", { name: "Show Connection Name" }));
    expect(useUiStore.getState().railShowConnection).toBe(true);
    expect(button.querySelector("[data-slot=rail-connection]")).not.toBeNull();
  });

  it("opens a workspace in a new window", async () => {
    const open = vi.spyOn(ipc.windows, "open").mockResolvedValue("w-2");
    useConnectionsStore.getState().add(info("a", "shop"));
    renderRail();
    fireEvent.contextMenu(within(rail()).getByRole("button", { name: /shop/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Open in New Window" }));
    await vi.waitFor(() =>
      expect(open).toHaveBeenCalledWith({
        profileId: "p1",
        database: "shop",
        schema: null,
        tab: null,
      }),
    );
  });

  it("keeps the current workspace if a pending Disconnect fails", async () => {
    const connections = useConnectionsStore.getState();
    connections.add(info("a", "tabler_dev"));
    connections.add(info("b", "warehouse"));
    connections.setActive("a");
    let fail!: (error: Error) => void;
    const disconnect = vi.spyOn(ipc.connections, "disconnect").mockReturnValue(
      new Promise<void>((_resolve, reject) => {
        fail = reject;
      }),
    );
    const user = userEvent.setup();
    renderRail();

    const closing = within(rail()).getByRole("button", { name: "warehouse (Local PG)" });
    fireEvent.contextMenu(closing);
    await user.click(screen.getByRole("menuitem", { name: "Disconnect" }));
    await waitFor(() => expect(disconnect).toHaveBeenCalledExactlyOnceWith("b"));
    try {
      await user.click(closing);
      expect(useConnectionsStore.getState().activeId).toBe("a");
      expect(closing).toHaveAttribute("aria-disabled", "true");
    } finally {
      await act(async () => fail(new Error("Connection shutdown could not be confirmed")));
    }
    await waitFor(() => expect(closing).not.toBeInTheDocument());
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(within(rail()).getByRole("button", { name: "tabler_dev (Local PG)" })).toHaveAttribute(
      "aria-current",
      "true",
    );
    await user.click(within(rail()).getByRole("button", { name: "scratch (Other)" }));
    expect(useConnectionsStore.getState().activeId).toBe("other");
  });

  it("offers Reconnect for a lost workspace only", async () => {
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("connected");
    useConnectionsStore.getState().add(info("a", "shop"));
    renderRail();
    const button = within(rail()).getByRole("button", { name: /shop/ });
    fireEvent.contextMenu(button);
    expect(screen.queryByRole("menuitem", { name: "Reconnect" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    await vi.waitFor(() => expect(screen.queryByRole("menu")).toBeNull());

    act(() => useConnectionsStore.getState().setStatus("a", "lost", "timeout"));
    fireEvent.contextMenu(button);
    fireEvent.click(screen.getByRole("menuitem", { name: "Reconnect" }));
    await vi.waitFor(() => expect(ipc.connections.ping).toHaveBeenCalledWith("a"));
    await vi.waitFor(() =>
      expect(useConnectionsStore.getState().byId["a"]?.status).toBe("connected"),
    );
  });

  it("shows the switch shortcuts in the icon's tooltip", async () => {
    useConnectionsStore.getState().add(info("a", "shop"));
    renderRail();
    fireEvent.focus(within(rail()).getByRole("button", { name: /shop/ }));
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("Switch workspaces");
    expect(tip.querySelectorAll("kbd")).toHaveLength(2);
  });
});
