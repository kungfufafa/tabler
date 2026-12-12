import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Gauge } from "lucide-react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { getEditorView } from "@/features/editor/editorStates";
import { actions, useAction } from "@/features/palette/actions";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { mockWindowConnections } from "@/lib/ipc/mock/windows";
import { useConnectionsStore } from "@/stores/connections";
import {
  groupTabs,
  registerUnsavedSource,
  registerWindowWork,
  useTabsStore,
  type Tab,
} from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { shapedWindows } from "@/stores/windowShape";
import { dropTab, groupDropId } from "./tabDrag";
import { TabStrip } from "./TabStrip";
import { registerToolTab, type ToolTabProps } from "./toolTabs";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";
import { installConnectionClaims } from "./windowHandoff";
import { WindowHost } from "./WindowHost";
import { WorkspaceGroups } from "./WorkspaceGroups";
import { useActiveSplit, useWorkspaceHasTabs } from "./workspaces";

const info: ConnectionInfo = {
  connectionId: "c1",
  profileId: "p1",
  name: "Local PG",
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
};

const refreshed: string[] = [];

/** A light tab body: its title, and a ⌘R handler that says which tab answered. */
function Note({ tab }: ToolTabProps) {
  useAction("view.refresh", () => void refreshed.push(tab.title));
  return <p data-testid="note">{tab.title}</p>;
}

const note = (id: string, title = id): Tab => ({
  id,
  kind: "tool",
  connectionId: "c1",
  tool: "note",
  title,
  params: { id },
});

const state = () => useTabsStore.getState();
const group = (g: 0 | 1) => groupTabs(state(), "c1", g).map((t) => t.id);

function WorkspaceWithTabStrip() {
  const split = useActiveSplit();
  const hasTabs = useWorkspaceHasTabs();
  return (
    <>
      {!split && hasTabs && <TabStrip />}
      <WorkspaceGroups />
    </>
  );
}

function renderWorkspace() {
  return render(
    <TooltipProvider>
      <button type="button">Outside tab bar</button>
      <WorkspaceWithTabStrip />
      <WindowHost />
      <UnsavedChangesDialog />
    </TooltipProvider>,
  );
}

let unregister: () => void = () => {};
beforeAll(() => {
  // CodeMirror measures layout, which jsdom does not implement for ranges.
  Range.prototype.getClientRects ??= () =>
    Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
});
beforeEach(() => {
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    queryCounter: 0,
    closeRequest: null,
    history: [],
    historyIndex: -1,
    splits: {},
  });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(info);
  useUiStore.setState({ view: "workspace" });
  refreshed.splice(0);
  unregister = registerToolTab("note", { component: Note, icon: Gauge, title: () => "Note" });
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});
afterEach(() => {
  unregister();
  vi.restoreAllMocks();
});

describe("split workspace", () => {
  it("keeps the focused split and its inspector when the draft blocks the other pane", () => {
    state().open(note("left", "Left pane"));
    state().open(note("right", "Right pane"));
    state().moveToGroup("right", 1);
    const stage = vi.fn(() => false);
    const stop = registerWindowWork(() => [
      {
        id: "draft",
        title: "Edit of document",
        tabId: "right",
        count: 1,
        surface: "inspector",
        stage,
      },
    ]);
    const openQuery = vi.fn();
    const off = actions.register("tab.new-query", openQuery);
    try {
      renderWorkspace();
      const leftPane = screen.getByText("Left pane", { selector: "[data-testid=note]" });
      expect(fireEvent.pointerDown(leftPane)).toBe(false);
      fireEvent.focus(leftPane);
      fireEvent.click(
        within(leftPane.closest<HTMLElement>("[data-slot=tab-group]")!).getByRole("button", {
          name: "New query",
        }),
      );
      expect(state().activeId).toBe("right");
      expect(openQuery).not.toHaveBeenCalled();
      expect(stage).toHaveBeenCalledTimes(3);

      stage.mockReturnValue(true);
      fireEvent.pointerDown(leftPane);
      expect(state().activeId).toBe("left");
      expect(stage).toHaveBeenCalledTimes(4);
    } finally {
      off();
      stop();
    }
  });

  it("Split Right (⇧⌘D) shows two groups; only the focused one answers shortcuts", async () => {
    state().open(note("a", "Alpha"));
    renderWorkspace();
    expect(screen.getAllByTestId("note").map((n) => n.textContent)).toEqual(["Alpha"]);
    await act(() => actions.run("workspace.split-right"));
    const groups = document.querySelectorAll("[data-slot=tab-group]");
    expect(groups).toHaveLength(2);
    expect(within(groups[1] as HTMLElement).getByTestId("note")).toHaveTextContent("Alpha");
    expect(screen.getByRole("tablist", { name: "Left tab group" })).toBeInTheDocument();
    expect(screen.getByRole("tablist", { name: "Right tab group" })).toBeInTheDocument();
    // The copy (right, focused) answers ⌘R; clicking into the left group moves the focus there.
    await act(() => actions.run("view.refresh"));
    fireEvent.pointerDown(within(groups[0] as HTMLElement).getByTestId("note"));
    expect(state().activeId).toBe("a");
    await act(() => actions.run("view.refresh"));
    expect(refreshed).toEqual(["Alpha", "Alpha"]);
    expect(groups[0]).toHaveAttribute("data-focused", "true");
    expect(groups[1]).not.toHaveAttribute("data-focused");
  });

  it("closes the split when a group's last tab closes", () => {
    state().open(note("a"));
    state().open(note("b"));
    state().moveToGroup("b", 1);
    renderWorkspace();
    expect(document.querySelectorAll("[data-slot=tab-group]")).toHaveLength(2);
    act(() => state().close("b"));
    expect(document.querySelectorAll("[data-slot=tab-group]")).toHaveLength(0);
    expect(screen.getByTestId("note")).toHaveTextContent("a");
  });

  it("keeps focus on the remaining tab when Delete closes the split", async () => {
    state().open(note("a"));
    state().open(note("b"));
    state().moveToGroup("b", 1);
    renderWorkspace();

    const tab = screen.getByRole("tab", { name: "b" });
    act(() => tab.focus());
    fireEvent.keyDown(tab, { key: "Delete" });

    const remaining = within(screen.getByRole("tablist", { name: "Open tabs" })).getByRole("tab", {
      name: "a",
    });
    await waitFor(() => expect(remaining).toHaveFocus());
  });

  it.each([false, true])(
    "keeps focus on the tab bar when Delete opens another SQL editor (split collapse: %s)",
    async (split) => {
      state().newQuery("c1");
      const middle = state().newQuery("c1");
      state().newQuery("c1");
      if (split) state().moveToGroup(middle, 1);
      state().activate(middle);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { unmount } = render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <WorkspaceWithTabStrip />
          </TooltipProvider>
        </QueryClientProvider>,
      );
      try {
        const middleTab = screen.getByRole("tab", { name: "Query 2" });
        act(() => middleTab.focus());
        fireEvent.keyDown(middleTab, { key: "Delete" });

        expect(middleTab).not.toBeInTheDocument();
        const replacement = within(screen.getByRole("tablist", { name: "Open tabs" })).getByRole(
          "tab",
          { selected: true },
        );
        expect(screen.getByTestId("sql-editor")).toBeInTheDocument();
        await waitFor(() => expect(replacement).toHaveFocus());
        fireEvent.keyDown(replacement, { key: "Delete", repeat: true });
        expect(state().tabs).toHaveLength(2);
      } finally {
        unmount();
        client.clear();
      }
    },
  );

  it.each([false, true])(
    "focuses the next tab after confirming Delete on a dirty split editor (split collapse: %s)",
    async (collapse) => {
      state().newQuery("c1");
      const middle = state().newQuery("c1");
      const last = state().newQuery("c1");
      state().moveToGroup(middle, 1);
      if (!collapse) state().moveToGroup(last, 1);
      state().activate(middle);
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      const { unmount } = render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <WorkspaceWithTabStrip />
            <UnsavedChangesDialog />
          </TooltipProvider>
        </QueryClientProvider>,
      );
      try {
        const editor = getEditorView(middle)!;
        act(() => editor.dispatch({ changes: { from: 0, insert: "select 42" } }));
        const source = screen.getByRole("tab", { name: /^Query 2/ });
        act(() => source.focus());
        fireEvent.keyDown(source, { key: "Delete" });
        const dialog = screen.getByRole("alertdialog", { name: "Discard 1 pending change?" });
        fireEvent.click(within(dialog).getByRole("button", { name: /^Discard/ }));

        expect(source).not.toBeInTheDocument();
        const list = screen.getByRole("tablist", {
          name: collapse ? "Open tabs" : "Right tab group",
        });
        const successor = within(list).getByRole("tab", { name: "Query 3", selected: true });
        expect(getEditorView(last)).toBeDefined();
        await waitFor(() => expect(successor).toHaveFocus());
      } finally {
        unmount();
        client.clear();
      }
    },
  );

  it("leaves focus where it moved after Delete closed the split", async () => {
    state().open(note("a"));
    state().open(note("b"));
    state().moveToGroup("b", 1);
    renderWorkspace();

    const tab = screen.getByRole("tab", { name: "b" });
    const other = screen.getByRole("button", { name: "Outside tab bar" });
    act(() => tab.focus());
    fireEvent.keyDown(tab, { key: "Delete" });
    act(() => other.focus());

    expect(screen.getByRole("tablist", { name: "Open tabs" })).toBeInTheDocument();
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(other).toHaveFocus();
  });

  it("goes back across groups without first activating the group that holds the button", () => {
    state().open(note("a"));
    state().open(note("b"));
    state().moveToGroup("b", 1);
    renderWorkspace();

    const back = screen.getByRole("button", { name: "Back" });
    expect(state().activeId).toBe("b");
    fireEvent.pointerDown(back, { button: 0 });
    act(() => back.focus());
    fireEvent.click(back);

    expect(state().activeId).toBe("a");
    expect(state().history).toEqual(["a", "b"]);
  });

  it("preserves forward history when the other group's navigation button takes focus", () => {
    state().open(note("a"));
    state().open(note("b"));
    state().moveToGroup("b", 1);
    state().activate("a");
    state().back();
    renderWorkspace();

    const forward = screen.getByRole("button", { name: "Forward" });
    expect(state().activeId).toBe("b");
    expect(forward).toBeEnabled();
    act(() => forward.focus());
    expect(forward).toBeEnabled();
    fireEvent.click(forward);

    expect(state().activeId).toBe("a");
    expect(state().history).toEqual(["a", "b", "a"]);
  });

  it("returns to the previously active group after choosing a different tab across the split", () => {
    for (const id of ["a", "b", "c"]) state().open(note(id));
    state().moveToGroup("c", 1);
    state().activate("a");
    state().activate("c");
    renderWorkspace();

    const tab = screen.getByRole("tab", { name: "b" });
    fireEvent.pointerDown(tab, { button: 0 });
    act(() => tab.focus());
    expect(state().activeId).toBe("b");
    act(() => state().back());

    expect(state().activeId).toBe("c");
  });

  it("drops a tab on the other group (on a tab, or on its bar) to move it there", () => {
    for (const id of ["a", "b", "c"]) state().open(note(id));
    state().moveToGroup("c", 1);
    dropTab("a", "c");
    expect(group(1)).toEqual(["a", "c"]);
    dropTab("b", groupDropId(1));
    // The left group emptied: one group again, in strip order.
    expect(state().splits.c1).toBeUndefined();
    state().moveToGroup("a", 1);
    // Within a group a drop reorders.
    expect(group(0)).toEqual(["c", "b"]);
    dropTab("c", "b");
    expect(group(0)).toEqual(["b", "c"]);
    dropTab("c", "c");
    dropTab("c", null);
    expect(group(0)).toEqual(["b", "c"]);
  });
});

describe("window actions", () => {
  it("opens a window and finishes a tab move through the backend", async () => {
    const open = vi.spyOn(ipc.windows, "open");
    const finish = vi.spyOn(ipc.windows, "finishTabMove");
    state().open(note("a", "Alpha"));
    renderWorkspace();
    await act(() => actions.run("window.new"));
    // macOS: the one Welcome window is asked for instead of another plain window.
    expect(open).toHaveBeenLastCalledWith(null, shapedWindows);
    await act(() => actions.run("window.move-tab"));
    expect(state()).toMatchObject({ tabs: [], transferring: null });
    const moveId = open.mock.lastCall?.[2];
    expect(open).toHaveBeenLastCalledWith(
      {
        profileId: "p1",
        database: "app",
        schema: null,
        tab: { kind: "tool", tool: "note", title: "Alpha", params: { id: "a" } },
      },
      false,
      expect.any(String),
      "c1",
    );
    expect(finish).toHaveBeenCalledExactlyOnceWith(expect.stringMatching(/^w-/), moveId, true);
  });

  it("tells the backend which connections the window owns", async () => {
    const report = vi.fn(async () => {});
    const uninstall = installConnectionClaims(report);
    expect(report).toHaveBeenLastCalledWith(["c1"]);
    useConnectionsStore.getState().add({ ...info, connectionId: "c0" });
    expect(report).toHaveBeenLastCalledWith(["c0", "c1"]);
    useConnectionsStore.getState().setActive("c1");
    expect(report).toHaveBeenCalledTimes(2);
    uninstall();
    // The mock backend records them per window.
    const undo = installConnectionClaims();
    await vi.waitFor(() => expect(mockWindowConnections.get("main")).toEqual(["c0", "c1"]));
    undo();
  });

  it("keeps the work of a window close without cancelling an unrelated app quit", async () => {
    const cancelQuit = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue();
    const remove = registerUnsavedSource((t) => (t.kind === "tool" ? 1 : 0));
    state().open(note("a"));
    renderWorkspace();
    act(() => void state().requestWindowClose());
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(cancelQuit).not.toHaveBeenCalled();
    expect(state().closeRequest).toBeNull();
    remove();
  });
});
