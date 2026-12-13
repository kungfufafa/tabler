import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useDefinitionStore } from "@/features/commit/definitions";
import type { GridColumn } from "@/features/datagrid/types";
import { dropEditor, getEditorState } from "@/features/editor/editorStates";
import { polyfillLayout } from "@/features/inspector/cmTestUtils";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import { ipc } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { useTabsStore, windowWork } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { SidebarFooter } from "./SidebarFooter";

it("returns focus to an invalid Details draft before opening a New View template", async () => {
  polyfillLayout();
  const user = userEvent.setup();
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const previousTabs = useTabsStore.getState();
  const previousDefinitions = useDefinitionStore.getState();
  const previousConnections = useConnectionsStore.getState();
  const previousInspector = useInspectorStore.getState();
  const previousUi = useUiStore.getState();
  const info = await ipc.connections.connect("p-local-pg");
  const { connectionId, currentDatabase } = info;
  const column: GridColumn = {
    id: "age",
    name: "age",
    kind: "int",
    dataType: "int8",
    nullable: true,
    isPk: false,
    hasDefault: false,
    isAutoInc: false,
    editable: true,
    align: "left",
  };
  const value = { t: "int", v: 41 } as const;
  const stage = vi.fn();
  const openNewView = async () => {
    await user.click(screen.getByRole("button", { name: "New item" }));
    return screen.findByRole("menuitem", { name: "New View…" });
  };

  try {
    useConnectionsStore.getState().add(info);
    const tableId = useTabsStore
      .getState()
      .openTable(connectionId, { schema: "public", name: "users" });
    useInspectorStore.getState().set({
      column,
      value,
      rowIndex: 0,
      source: "users",
      owner: { kind: "table", tabId: tableId, connectionId, database: currentDatabase },
      row: { columns: [column], cells: [value], focused: 0, edit: stage },
    });
    useUiStore.setState({ view: "workspace", inspectorOpen: true });
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <SidebarFooter connection={useConnectionsStore.getState().byId[connectionId]!} />
          <InspectorPanel />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    const age = screen.getByRole("textbox", { name: "age" });
    await user.click(age);
    fireEvent.change(age, { target: { value: "invalid age" } });
    const item = await openNewView();
    expect(age).toHaveAttribute("aria-invalid", "true");
    expect(windowWork()).toContainEqual(
      expect.objectContaining({ tabId: tableId, title: "Edit of age" }),
    );
    await user.click(item);

    expect(useTabsStore.getState().activeId).toBe(tableId);
    expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([tableId]);
    expect(age).toHaveValue("invalid age");
    expect(stage).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(screen.queryByRole("menuitem", { name: "New View…" })).not.toBeInTheDocument();
      expect(age).toHaveFocus();
    });

    fireEvent.change(age, { target: { value: "42" } });
    await user.click(await openNewView());
    await waitFor(() => expect(useTabsStore.getState().tabs).toHaveLength(2));
    expect(stage).toHaveBeenCalledExactlyOnceWith(0, { t: "int", v: 42 });
    const query = useTabsStore.getState().tabs.find((tab) => tab.kind === "query")!;
    expect(query).toMatchObject({ title: "New View", connectionId });
    expect(useTabsStore.getState().activeId).toBe(query.id);
    const editor = getEditorState(query.id)!;
    expect(editor.doc.toString()).toMatch(/^CREATE VIEW "public"\.new_view AS/);
    const { from, to } = editor.selection.main;
    expect(editor.sliceDoc(from, to)).toBe("new_view");
  } finally {
    await act(async () => {
      for (const tab of useTabsStore.getState().tabs)
        if (tab.kind === "query" && tab.connectionId === connectionId) dropEditor(tab.id);
      useTabsStore.setState(previousTabs);
      useDefinitionStore.setState(previousDefinitions);
      useConnectionsStore.setState(previousConnections);
      useInspectorStore.setState(previousInspector);
      useUiStore.setState(previousUi);
      await ipc.connections.disconnect(connectionId);
    });
  }
});
