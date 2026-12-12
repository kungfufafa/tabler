import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { cancelTabSurfaceFocus } from "@/features/palette/focus";
import type { ConnectionInfo } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore } from "@/stores/connections";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { TabStrip } from "./TabStrip";

const cleanups: (() => void)[] = [];

afterEach(() => {
  cleanup();
  cancelTabSurfaceFocus();
  for (const dispose of cleanups.splice(0)) dispose();
});

function connectionInfo(id: string): ConnectionInfo {
  return {
    connectionId: id,
    profileId: `p-${id}`,
    name: id,
    color: "green",
    driver: "postgres",
    serverVersion: "17",
    currentDatabase: `${id}_database`,
    currentUser: null,
    tunnel: null,
    readOnly: false,
  };
}

function Workspace() {
  useDefaultActions();
  const connectionId = useConnectionsStore((state) => state.activeId);
  return (
    <KeyboardProvider>
      <TabStrip />
      <div id="content" data-panel>
        <div
          key={connectionId}
          role="grid"
          data-scope="grid"
          tabIndex={0}
          aria-label={`Workspace ${connectionId}`}
        />
      </div>
    </KeyboardProvider>
  );
}

function openHistory(ids: readonly string[]) {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    history: [],
    historyIndex: -1,
    closeRequest: null,
    splits: {},
  });
  useUiStore.setState({ view: "workspace" });
  cleanups.push(installActiveSync());

  const connections = useConnectionsStore.getState();
  const tabs = useTabsStore.getState();
  const history = ids.map((id) => {
    connections.add(connectionInfo(id), { activate: false });
    return tabs.openTable(id, { schema: "public", name: "items" });
  });
  expect(useTabsStore.getState().history).toEqual(history);
  expect(useConnectionsStore.getState().activeId).toBe(ids.at(-1));

  const client = new QueryClient();
  cleanups.push(() => client.clear());
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <Workspace />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return history;
}

function historyKey(direction: "back" | "forward") {
  const back = direction === "back";
  const key = back ? "ArrowLeft" : "ArrowRight";
  fireEvent.keyDown(document.activeElement!, {
    key: isMac ? (back ? "-" : "_") : key,
    code: isMac ? "Minus" : key,
    ctrlKey: isMac,
    shiftKey: isMac && !back,
    altKey: !isMac,
  });
}

it("reopens only this workspace's last closed tab after a fresh shortcut press", () => {
  const [a, b] = openHistory(["a", "b"]);
  const tabs = useTabsStore.getState();
  const connections = useConnectionsStore.getState();
  let lastA!: string;
  act(() => {
    lastA = tabs.openTable("a", { schema: "public", name: "other" });
    tabs.forceClose([a!, lastA]);
    tabs.forceClose([b!]);
    connections.setActive("a");
  });
  const grid = screen.getByRole("grid", { name: "Workspace a" });
  grid.focus();
  const reopen = { key: "T", code: "KeyT", shiftKey: true, ctrlKey: !isMac, metaKey: isMac };

  act(() => connections.setSwitchingDatabase("a", true));
  fireEvent.keyDown(grid, reopen);
  expect(useTabsStore.getState().activeId).toBeNull();
  act(() => connections.setSwitchingDatabase("a", false));

  fireEvent.keyDown(grid, reopen);
  expect(useTabsStore.getState().activeId).toBe(lastA);
  expect(useConnectionsStore.getState().activeId).toBe("a");
  fireEvent.keyDown(grid, { ...reopen, repeat: true });
  expect(useTabsStore.getState().activeId).toBe(lastA);
  expect(useTabsStore.getState().closed.map((tab) => tab.id)).toEqual([a, b]);

  fireEvent.keyDown(grid, reopen);
  expect(useTabsStore.getState().activeId).toBe(a);
  expect(useTabsStore.getState().closed.map((tab) => tab.id)).toEqual([b]);
});

it("keeps the history entry if a cell draft blocks reopening from the tab menu", () => {
  const [a] = openHistory(["a"]);
  const tabs = useTabsStore.getState();
  let closed!: string;
  act(() => {
    closed = tabs.openTable("a", { schema: "public", name: "another" });
    tabs.close(closed);
  });
  const stage = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
  cleanups.push(
    registerWindowWork(() => [
      { id: "cell-draft", tabId: a!, title: "Cell draft", count: 1, stage },
    ]),
  );
  const reopen = () => {
    fireEvent.contextMenu(screen.getByRole("tab", { name: /^public\.items/ }));
    fireEvent.click(screen.getByRole("menuitem", { name: /Reopen Closed Tab/ }));
  };

  reopen();
  expect(stage).toHaveBeenCalledOnce();
  expect(useTabsStore.getState().activeId).toBe(a);
  expect(useTabsStore.getState().closed.map((tab) => tab.id)).toEqual([closed]);
  reopen();
  expect(stage).toHaveBeenCalledTimes(2);
  expect(useTabsStore.getState().activeId).toBe(closed);
  expect(useTabsStore.getState().closed).toEqual([]);
});

it.each(["database switch", "disconnect"] as const)(
  "skips a workspace in both directions during a pending %s and keeps its history entry",
  async (transition) => {
    const history = openHistory(["a", "b", "c"]);
    const [a, b, c] = history;
    screen.getByRole("grid", { name: "Workspace c" }).focus();
    function setPending(pending: boolean) {
      act(() => {
        if (transition === "database switch") {
          useConnectionsStore.getState().setSwitchingDatabase("b", pending);
        } else {
          useConnectionsStore.setState({ disconnecting: pending ? ["b"] : [] });
        }
      });
    }

    setPending(true);
    expect(useTabsStore.getState().navigate(b!)).toBe(false);
    historyKey("back");
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(useTabsStore.getState().activeId).toBe(a);
    await waitFor(() => expect(screen.getByRole("grid", { name: "Workspace a" })).toHaveFocus());

    historyKey("forward");
    expect(useConnectionsStore.getState().activeId).toBe("c");
    expect(useTabsStore.getState().activeId).toBe(c);
    historyKey("back");
    expect(useConnectionsStore.getState().activeId).toBe("a");

    // A failed transition can return the same workspace and its original tabs to the list.
    setPending(false);
    historyKey("forward");
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(useTabsStore.getState()).toMatchObject({ activeId: b, history });
  },
);

it("updates the Back and Forward buttons when their sole destination stops accepting navigation", () => {
  const [b, c] = openHistory(["b", "c"]);
  const back = screen.getByRole("button", { name: "Back" });
  const forward = screen.getByRole("button", { name: "Forward" });
  expect(back).toBeEnabled();
  expect(forward).toBeDisabled();

  const tabsBefore = useTabsStore.getState();
  act(() => useConnectionsStore.getState().setSwitchingDatabase("b", true));
  expect(useTabsStore.getState()).toBe(tabsBefore);
  expect(back).toBeDisabled();
  act(() => useConnectionsStore.getState().setSwitchingDatabase("b", false));
  expect(back).toBeEnabled();
  fireEvent.click(back);
  expect(useConnectionsStore.getState().activeId).toBe("b");
  expect(useTabsStore.getState().activeId).toBe(b);

  expect(forward).toBeEnabled();
  const tabsAfterBack = useTabsStore.getState();
  act(() => useConnectionsStore.setState({ disconnecting: ["c"] }));
  expect(useTabsStore.getState()).toBe(tabsAfterBack);
  expect(forward).toBeDisabled();
  act(() => useConnectionsStore.setState({ disconnecting: [] }));
  expect(forward).toBeEnabled();
  fireEvent.click(forward);
  expect(useConnectionsStore.getState().activeId).toBe("c");
  expect(useTabsStore.getState().activeId).toBe(c);
});
