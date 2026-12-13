import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { dropEditor, getEditorView } from "@/features/editor/editorStates";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { cancelTabSurfaceFocus } from "@/features/palette/focus";
import { ipc } from "@/lib/ipc";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { TabContent } from "./TabContent";
import { TabStrip } from "./TabStrip";

Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

function Workspace() {
  useDefaultActions();
  return (
    <KeyboardProvider>
      <button type="button">Workspace control</button>
      <TabStrip />
      <div id="content" data-panel>
        <TabContent />
      </div>
    </KeyboardProvider>
  );
}

async function openWorkspace(withSecondTable = false) {
  const connection = await ipc.connections.connect("p-local-pg");
  const { connectionId } = connection;
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(connection);
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closeRequest: null,
    splits: {},
    history: [],
    historyIndex: -1,
  });
  useUiStore.setState({ view: "workspace" });
  const tabs = useTabsStore.getState();
  const queryId = tabs.newQuery(connectionId);
  const tableId = tabs.openTable(connectionId, { schema: "public", name: "users" });
  const secondTableId = withSecondTable
    ? tabs.openTable(connectionId, { schema: "public", name: "posts" })
    : null;
  tabs.activate(queryId);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
    (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
  );
  const { container, unmount } = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <Workspace />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return {
    editor: () => container.querySelector(".cm-content"),
    tableId,
    secondTableId,
    queryId,
    async close() {
      unmount();
      cancelTabSurfaceFocus();
      dropEditor(queryId);
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connectionId);
      client.clear();
    },
  };
}

function press(key: KeyboardEventInit) {
  fireEvent.keyDown(document.activeElement!, key);
}

it("focuses the grid on Ctrl+Tab and restores the SQL draft on Ctrl+Shift+Tab", async () => {
  const workspace = await openWorkspace();
  const { editor, queryId, tableId } = workspace;
  const draft = "select 'keep me' as draft;";
  const caret = 7;
  try {
    await waitFor(() => expect(editor()).toHaveFocus());
    const view = getEditorView(queryId)!;
    act(() => {
      view.dispatch({ changes: { from: 0, insert: draft }, selection: { anchor: caret } });
    });
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === queryId)).toMatchObject({
      kind: "query",
      dirty: true,
    });

    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useTabsStore.getState().activeId).toBe(tableId);
    const cell = await screen.findByText("ayu0@example.com");
    const grid = cell.closest('[data-scope="grid"]');
    await waitFor(() => expect(grid).toHaveFocus());
    expect(grid?.querySelector("[data-focus-ring]")).toBeNull();
    press({ key: "ArrowDown", code: "ArrowDown" });
    expect(grid?.querySelector("[data-focus-ring]")).not.toBeNull();

    press({ key: "Tab", code: "Tab", ctrlKey: true, shiftKey: true });
    expect(useTabsStore.getState().activeId).toBe(queryId);
    await waitFor(() => expect(editor()).toHaveFocus());
    const restored = getEditorView(queryId)?.state;
    expect(restored?.doc.toString()).toBe(draft);
    expect(restored?.selection.main.head).toBe(caret);
  } finally {
    await workspace.close();
  }
});

it("preserves focus moved outside the tab while the destination grid mounts", async () => {
  const workspace = await openWorkspace();
  try {
    await waitFor(() => expect(workspace.editor()).toHaveFocus());
    const control = screen.getByRole("button", { name: "Workspace control" });
    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useTabsStore.getState().activeId).toBe(workspace.tableId);
    act(() => control.focus());

    await screen.findByText("ayu0@example.com");
    expect(control).toHaveFocus();
  } finally {
    await workspace.close();
  }
});

it("focuses the newest table after another Ctrl+Tab while the first is loading", async () => {
  const workspace = await openWorkspace(true);
  let releaseFirstTable!: () => void;
  const firstTableReady = new Promise<void>((resolve) => {
    releaseFirstTable = resolve;
  });
  const readTable = ipc.schema.table;
  const readFirstTable = vi.fn<typeof readTable>(async (id, table) => {
    await firstTableReady;
    return readTable(id, table);
  });
  const metadata = vi
    .spyOn(ipc.schema, "table")
    .mockImplementation((id, table) =>
      table.name === "users" ? readFirstTable(id, table) : readTable(id, table),
    );
  try {
    await waitFor(() => expect(workspace.editor()).toHaveFocus());
    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useTabsStore.getState().activeId).toBe(workspace.tableId);
    await waitFor(() => expect(readFirstTable).toHaveBeenCalledOnce());
    expect(document.activeElement).toBe(document.body);

    press({ key: "Tab", code: "Tab", ctrlKey: true });
    expect(useTabsStore.getState().activeId).toBe(workspace.secondTableId);
    const [postUserLink] = await screen.findAllByRole("button", { name: "Open users" });
    const grid = postUserLink!.closest('[data-scope="grid"]');
    await waitFor(() => expect(grid).toHaveFocus());

    await act(async () => {
      releaseFirstTable();
      await readFirstTable.mock.results[0]?.value;
    });
    expect(grid).toHaveFocus();
  } finally {
    releaseFirstTable();
    metadata.mockRestore();
    await workspace.close();
  }
});
