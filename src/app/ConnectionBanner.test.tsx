import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEncoding } from "@/features/connections/encoding";
import { CellEditor } from "@/features/datagrid/CellEditor";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import { actions } from "@/features/palette/actions";
import { useConnectionEvents } from "@/hooks/useConnectionEvents";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { ConnectionBanner } from "./ConnectionBanner";

vi.mock("sonner", () => ({
  toast: Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), message: vi.fn() }),
}));

function info(connectionId: string, profileId: string, name = "Local PG"): ConnectionInfo {
  return {
    connectionId,
    profileId,
    name,
    color: null,
    driver: "postgres",
    serverVersion: "17",
    currentDatabase: "postgres",
    currentUser: "postgres",
    tunnel: null,
    readOnly: false,
  };
}

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

function renderBanner(surface?: ReactNode) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <ConnectionBanner />
        {surface}
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

/** What `Providers` mounts once: the connection events hook (and with it ⇧⌘R). */
function Events() {
  useConnectionEvents();
  return null;
}

function renderApp(withBanner: boolean) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <TooltipProvider>
        <Events />
        {withBanner && <ConnectionBanner />}
      </TooltipProvider>
    </QueryClientProvider>,
  );
}

// "Reconnect", or "Reconnecting…" while its attempt runs.
const reconnectButton = () => screen.getByRole("button", { name: /^Reconnect/ });

function GridEdit({ tabId }: { tabId: string }) {
  const [editing, setEditing] = useState(true);
  if (!editing) return null;
  return (
    <CellDraftTabContext.Provider value={tabId}>
      <CellEditor
        col={{
          id: "quantity",
          name: "quantity",
          kind: "int",
          dataType: "integer",
          nullable: false,
          isPk: false,
          hasDefault: false,
          isAutoInc: false,
          editable: true,
          align: "right",
        }}
        previous={{ t: "int", v: 5 }}
        initialText="5"
        left={0}
        top={0}
        width={120}
        height={28}
        onCommit={() => setEditing(false)}
        onCancel={() => setEditing(false)}
      />
    </CellDraftTabContext.Provider>
  );
}

describe("ConnectionBanner", () => {
  beforeEach(() => {
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  });
  afterEach(() => vi.restoreAllMocks());

  it("lets a long title truncate instead of pushing Reconnect out of view", () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("a", "pa", "Production EU-West replica (read-only)"));
    conns.setStatus("a", "lost", "server closed the connection unexpectedly");
    renderBanner();
    const title = document.querySelector("[data-slot=connection-banner-title]")!;
    const message = document.querySelector("[data-slot=connection-banner-message]")!;
    // jsdom has no layout, so pin the flex contract: the title may shrink (and truncates), the
    // message only takes what is left, and the button never shrinks.
    expect(title).toHaveClass("min-w-0", "truncate");
    expect(title).not.toHaveClass("shrink-0");
    expect(title).toHaveAttribute(
      "title",
      "Connection to Production EU-West replica (read-only) lost: server closed the connection unexpectedly",
    );
    expect(message).toHaveClass("min-w-0", "flex-1", "truncate");
    expect(reconnectButton()).toHaveClass("shrink-0");
  });

  it("shows Reconnect's shortcut in its tooltip", async () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("a", "pa"));
    conns.setStatus("a", "lost");
    renderBanner();
    fireEvent.focus(reconnectButton());
    const tip = await screen.findByRole("tooltip");
    expect(tip).toHaveTextContent("Reconnect");
    expect(tip.querySelector("kbd")).not.toBeNull();
  });

  it("keeps each connection's Reconnect disabled until its own attempt finishes", async () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("a", "pa"));
    conns.add(info("b", "pb"));
    conns.setStatus("a", "lost");
    conns.setStatus("b", "lost");
    conns.setActive("a");
    vi.spyOn(ipc.connections, "ping").mockResolvedValue("lost");
    const opened = { pa: deferred<ConnectionInfo>(), pb: deferred<ConnectionInfo>() };
    const connect = vi
      .spyOn(ipc.connections, "connect")
      .mockImplementation((profileId) => opened[profileId as "pa" | "pb"].promise);
    vi.spyOn(ipc.connections, "sameSource").mockResolvedValue(true);
    vi.spyOn(ipc.connections, "disconnect").mockResolvedValue(undefined);
    renderBanner();

    fireEvent.click(reconnectButton());
    expect(reconnectButton()).toBeDisabled();
    expect(reconnectButton()).toHaveTextContent("Reconnecting…");
    act(() => useConnectionsStore.getState().setActive("b"));
    expect(reconnectButton()).toHaveTextContent(/^Reconnect$/);
    expect(reconnectButton()).toBeEnabled();
    fireEvent.click(reconnectButton());
    expect(reconnectButton()).toBeDisabled();
    await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(2));

    // A finishing must not re-enable B's button while B is still connecting.
    await act(async () => opened.pa.resolve(info("a2", "pa")));
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(reconnectButton()).toBeDisabled();
    fireEvent.click(reconnectButton());
    expect(connect).toHaveBeenCalledTimes(2);

    await act(async () => opened.pb.resolve(info("b2", "pb")));
    expect(useConnectionsStore.getState().order).toEqual(["a2", "b2"]);
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
  });

  it.each(["the same session", "a verified replacement"] as const)(
    "returns keyboard focus to the grid after a failed reconnect retries on %s",
    async (destination) => {
      const replacement = destination === "a verified replacement";
      const conns = useConnectionsStore.getState();
      conns.add(info("a", "pa"));
      conns.setStatus("a", "lost", "network timeout");
      const ping = vi
        .spyOn(ipc.connections, "ping")
        .mockResolvedValueOnce("lost")
        .mockResolvedValueOnce(replacement ? "lost" : "connected");
      const connect = vi
        .spyOn(ipc.connections, "connect")
        .mockRejectedValueOnce(new Error("connection refused"))
        .mockResolvedValueOnce(info("a2", "pa"));
      vi.spyOn(ipc.connections, "sameSource").mockResolvedValue(true);
      vi.spyOn(ipc.connections, "disconnect").mockResolvedValue(undefined);
      renderBanner(<div aria-label="Data grid" data-scope="grid" role="grid" tabIndex={0} />);
      const user = userEvent.setup();
      reconnectButton().focus();

      await user.keyboard("{Enter}");
      await vi.waitFor(() => expect(reconnectButton()).toBeEnabled());
      expect(connect).toHaveBeenCalledOnce();
      expect(screen.getByRole("status")).toHaveTextContent("connection refused");
      expect(reconnectButton()).toHaveFocus();

      await user.keyboard("{Enter}");
      await vi.waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
      expect(useConnectionsStore.getState().activeId).toBe(replacement ? "a2" : "a");
      expect(ping).toHaveBeenCalledTimes(2);
      expect(connect).toHaveBeenCalledTimes(replacement ? 2 : 1);
      await vi.waitFor(() => expect(screen.getByRole("grid", { name: "Data grid" })).toHaveFocus());
    },
  );

  it("keeps a raw cell draft focused when a click on Reconnect recovers the same session", async () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("a", "pa"));
    conns.setStatus("a", "lost", "network timeout");
    const tabId = useTabsStore.getState().openTable("a", { schema: "public", name: "items" });
    const ping = vi.spyOn(ipc.connections, "ping").mockResolvedValue("connected");
    const connect = vi.spyOn(ipc.connections, "connect");
    renderBanner(<GridEdit tabId={tabId} />);
    const input = screen.getByRole("textbox", { name: "Edit quantity" });
    fireEvent.change(input, { target: { value: "invalid amount" } });
    expect(input).toHaveFocus();

    await userEvent.setup().click(reconnectButton());
    await vi.waitFor(() => expect(screen.queryByRole("status")).not.toBeInTheDocument());
    expect(ping).toHaveBeenCalledExactlyOnceWith("a");
    expect(connect).not.toHaveBeenCalled();
    expect(input).toHaveFocus();
    expect(input).toHaveValue("invalid amount");
  });

  it("leaves focus with another control selected while reconnecting", async () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("a", "pa"));
    conns.setStatus("a", "lost", "network timeout");
    const ping = deferred<"connected">();
    vi.spyOn(ipc.connections, "ping").mockReturnValue(ping.promise);
    renderBanner(
      <>
        <div aria-label="Data grid" data-scope="grid" role="grid" tabIndex={0} />
        <button type="button">Another control</button>
      </>,
    );
    const user = userEvent.setup();
    reconnectButton().focus();
    await user.keyboard("{Enter}");
    const other = screen.getByRole("button", { name: "Another control" });
    try {
      expect(reconnectButton()).toBeDisabled();
      other.focus();
    } finally {
      await act(async () => ping.resolve("connected"));
    }
    expect(screen.queryByRole("status")).not.toBeInTheDocument();
    expect(other).toHaveFocus();
  });

  it("does not move focus to another workspace's grid when a background retry finishes", async () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("a", "pa"));
    conns.add(info("b", "pb"), { activate: false });
    conns.setStatus("a", "lost", "network timeout");
    const ping = deferred<"connected">();
    vi.spyOn(ipc.connections, "ping").mockReturnValue(ping.promise);
    renderBanner(<div aria-label="Data grid" data-scope="grid" role="grid" tabIndex={0} />);
    reconnectButton().focus();
    await userEvent.setup().keyboard("{Enter}");
    try {
      expect(reconnectButton()).toBeDisabled();
      act(() => conns.setActive("b"));
      expect(screen.queryByRole("status")).not.toBeInTheDocument();
    } finally {
      await act(async () => ping.resolve("connected"));
    }
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(screen.getByRole("grid", { name: "Data grid" })).not.toHaveFocus();
  });

  describe("⇧⌘R (connection.reconnect)", () => {
    it("is a forced reconnect: a new session although the ping answers", async () => {
      const live = await ipc.connections.connect("p-local-pg");
      useConnectionsStore.getState().add(live);
      const ping = vi.spyOn(ipc.connections, "ping");
      const connect = vi.spyOn(ipc.connections, "connect");
      renderApp(false);

      await act(async () => {
        await actions.run("connection.reconnect");
      });
      await vi.waitFor(() => expect(connect).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(useConnectionsStore.getState().order[0]).not.toBe(live.connectionId),
      );
      expect(ping).not.toHaveBeenCalled();
      expect(useConnectionsStore.getState().order).toHaveLength(1);
    });

    it("blocks Reconnect for the encoding change's connection until the apply settles", async () => {
      const current = await ipc.connections.connect("p-local-pg");
      const other = await ipc.connections.connect("p-shop-mysql");
      const conns = useConnectionsStore.getState();
      conns.add(other);
      conns.add(current);
      const held = deferred<ConnectionInfo>();
      const apply = vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(held.promise);
      const connect = vi.spyOn(ipc.connections, "connect");
      renderApp(false);

      const changing = applyEncoding(new QueryClient(), current.connectionId, "LATIN1");
      try {
        expect(apply).toHaveBeenCalledExactlyOnceWith(current.connectionId, "LATIN1");
        await act(() => actions.run("connection.reconnect"));
        expect(connect).not.toHaveBeenCalled();
        expect(useConnectionsStore.getState().byId[current.connectionId]).toBeDefined();

        act(() => conns.setActive(other.connectionId));
        await act(() => actions.run("connection.reconnect"));
        await vi.waitFor(() =>
          expect(useConnectionsStore.getState().byId[other.connectionId]).toBeUndefined(),
        );
        expect(connect).toHaveBeenCalledExactlyOnceWith(
          other.profileId,
          undefined,
          other.currentDatabase,
          other.connectionId,
        );
      } finally {
        await act(async () => {
          held.resolve({ ...current, readOnly: true });
          await changing;
        });
      }

      expect(useConnectionsStore.getState().byId[current.connectionId]?.info.readOnly).toBe(true);
      act(() => conns.setActive(current.connectionId));
      await act(() => actions.run("connection.reconnect"));
      await vi.waitFor(() =>
        expect(useConnectionsStore.getState().byId[current.connectionId]).toBeUndefined(),
      );
      expect(connect).toHaveBeenLastCalledWith(
        current.profileId,
        undefined,
        current.currentDatabase,
        current.connectionId,
      );
    });

    it("works where no banner is mounted (the connection manager) and without a connection", async () => {
      renderApp(false);
      // No open connection: nothing handles it.
      expect(actions.has("connection.reconnect")).toBe(false);
      act(() => useConnectionsStore.getState().add(info("a", "pa")));
      expect(actions.has("connection.reconnect")).toBe(true);
      expect(document.querySelector("[data-slot=connection-banner]")).toBeNull();
    });

    it("the banner's Reconnect button keeps the ping-first path", async () => {
      const live = await ipc.connections.connect("p-local-pg");
      useConnectionsStore.getState().add(live);
      useConnectionsStore.getState().setStatus(live.connectionId, "lost", "timeout");
      const ping = vi.spyOn(ipc.connections, "ping");
      const connect = vi.spyOn(ipc.connections, "connect");
      renderApp(true);
      fireEvent.click(reconnectButton());
      await vi.waitFor(() => expect(ping).toHaveBeenCalledTimes(1));
      await vi.waitFor(() =>
        expect(useConnectionsStore.getState().byId[live.connectionId]?.status).toBe("connected"),
      );
      // The old session answered: no new one.
      expect(connect).not.toHaveBeenCalled();
    });
  });
});
