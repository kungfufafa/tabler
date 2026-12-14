import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Toolbar } from "@/app/Toolbar";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CommitTestHost } from "@/features/commit/testHost";
import { openSqlFile } from "@/features/deeplink/openSqlFiles";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import { actions } from "@/features/palette/actions";
import { CommandPalette } from "@/features/palette/CommandPalette";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { cancelTabSurfaceFocus } from "@/features/palette/focus";
import { MRU_STORAGE_KEY, readMru } from "@/features/palette/mru";
import { usePaletteStore } from "@/features/palette/store";
import { openRecent } from "@/features/recent/openRecent";
import { SchemaTree } from "@/features/sidebar/SchemaTree";
import { buildTreeRows, schemaKeys } from "@/features/sidebar/useSchemaTree";
import { pendingCount } from "@/features/staging/model";
import { useStructureStore } from "@/features/structure/store";
import { FILTER_MEMORY_KEY } from "@/features/table-tab/filterMemory";
import { ipc, type TableSummary } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { EMPTY_PINS } from "@/stores/pins";
import { getQueryTab, updateQueryTab } from "@/stores/queryTabs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { TabContent } from "./TabContent";
import { TabStrip } from "./TabStrip";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";
import { WorkspaceGroups } from "./WorkspaceGroups";

describe("the empty workspace", () => {
  let unregister: Array<() => void> = [];
  beforeEach(() => {
    useTabsStore.setState({ tabs: [], activeId: null, splits: {} });
    useConnectionsStore.setState({ byId: {}, order: [], activeId: "c1" });
    useUiStore.setState({ sidebarOpen: true });
  });
  afterEach(() => {
    unregister.forEach((u) => u());
    unregister = [];
  });

  const hint = (container: HTMLElement) =>
    container.querySelector<HTMLElement>('[data-slot="workspace-hint"]');

  it.each([true, false])("is blank, like TablePlus (sidebar open: %s)", (sidebarOpen) => {
    useUiStore.setState({ sidebarOpen });
    const { container } = render(<TabContent />);
    const el = hint(container);
    expect(el).not.toBeNull();
    expect(el!.textContent).toBe("");
    expect(el!.querySelector("button")).toBeNull();
  });

  it("opens a new query on a double-click", () => {
    const newQuery = vi.fn();
    unregister.push(actions.register("tab.new-query", newQuery));
    const { container } = render(<TabContent />);
    fireEvent.doubleClick(hint(container)!);
    expect(newQuery).toHaveBeenCalledTimes(1);
  });
});

function WorkspaceWithCloseShortcut({
  toolbar = false,
  children,
}: {
  toolbar?: boolean;
  children?: ReactNode;
}) {
  useDefaultActions();
  return (
    <KeyboardProvider>
      {toolbar ? <Toolbar launcher={false} /> : <TabStrip />}
      <TabContent />
      {children}
      <UnsavedChangesDialog />
    </KeyboardProvider>
  );
}

it.each([false, true])(
  "keeps keyboard focus across foreign-key jumps (split: %s)",
  async (split) => {
    const connection = await ipc.connections.connect("p-local-pg");
    const previousFilters = localStorage.getItem(FILTER_MEMORY_KEY);
    localStorage.removeItem(FILTER_MEMORY_KEY);
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const tabs = useTabsStore.getState();
    const source = tabs.openTable(connection.connectionId, { schema: "public", name: "post_tags" });
    const tableMeta = ipc.schema.table;
    const schema = split
      ? vi.spyOn(ipc.schema, "table").mockImplementation(async (id, table) => {
          const meta = await tableMeta(id, table);
          if (table.name !== "post_tags") return meta;
          const key = meta.foreignKeys.find((fk) => fk.name === "post_tags_post_id_fkey")!;
          return {
            ...meta,
            foreignKeys: [
              ...meta.foreignKeys,
              { ...key, name: "extra_post_key", refTable: { schema: "public", name: "tags" } },
            ],
          };
        })
      : null;
    if (split) {
      const destination = tabs.openTable(connection.connectionId, {
        schema: "public",
        name: "posts",
      });
      tabs.moveToGroup(destination, 1);
      tabs.activate(source);
    }
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <KeyboardProvider>
            {!split && <TabStrip />}
            <WorkspaceGroups />
          </KeyboardProvider>
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const firstName = split ? "Open a referenced table" : "Open posts";
      const firstLink = (await screen.findAllByRole("button", { name: firstName }))[0]!;
      const sourceCell = firstLink.closest("[data-cell]")!;
      const sourceGrid = sourceCell.closest('[data-scope="grid"]')!;
      fireEvent.pointerDown(sourceCell, { button: 0 });
      fireEvent.pointerUp(sourceCell, { button: 0 });
      expect(sourceGrid).toHaveFocus();
      const jump = () =>
        fireEvent.keyDown(document.activeElement!, {
          key: "j",
          code: "KeyJ",
          ctrlKey: !isMac,
          metaKey: isMac,
        });

      jump();
      if (split) {
        const findReference = () => screen.findByRole("menuitem", { name: "posts (id)" });
        const previousChoice = await findReference();
        await waitFor(() => expect(previousChoice).toHaveFocus());
        fireEvent.keyDown(previousChoice, { key: "Escape" });
        await waitFor(() => expect(sourceGrid).toHaveFocus());
        expect(useTabsStore.getState().activeId).toBe(source);
        jump();
        const referencedTable = await findReference();
        await waitFor(() => expect(referencedTable).toHaveFocus());
        fireEvent.keyDown(referencedTable, { key: "Enter" });
        await screen.findByRole("textbox", { name: "Filter value" });
      }
      const nextLink = (await screen.findAllByRole("button", { name: "Open users" }))[0]!;
      const postsGrid = nextLink.closest('[data-scope="grid"]')!;
      expect(screen.getByRole("tab", { name: "public.posts", selected: true })).toBeVisible();
      await waitFor(() => {
        expect(postsGrid).toHaveFocus();
        expect(postsGrid).toHaveAttribute("data-active-grid", "true");
      });

      // The target has no cell selected yet. Move to the first row's user_id without clicking it.
      fireEvent.keyDown(document.activeElement!, { key: "ArrowRight" });
      jump();
      expect(screen.getByRole("tab", { name: "public.users", selected: true })).toBeVisible();
      await waitFor(() => {
        const usersGrid = container.querySelector('[data-scope="grid"][data-active-grid]');
        expect(usersGrid).not.toBe(postsGrid);
        expect(usersGrid).toHaveFocus();
      });
    } finally {
      unmount();
      cancelTabSurfaceFocus();
      if (previousFilters === null) localStorage.removeItem(FILTER_MEMORY_KEY);
      else localStorage.setItem(FILTER_MEMORY_KEY, previousFilters);
      client.clear();
      schema?.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it("restores the selected cell and inspected row after switching Data → Structure → Data", async () => {
  const connection = await ipc.connections.connect("p-sample-sqlite");
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  // The sample SQLite profile is read-only by default; enable row staging in this local renderer
  // fixture so the test can exercise the same edit → Discard sequence as the native repro.
  useConnectionsStore.getState().add({ ...connection, readOnly: false });
  useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
  useTableTabsStore.setState({ slices: {} });
  useInspectorStore.getState().set(null);
  useUiStore.getState().setView("workspace");
  const tabId = useTabsStore
    .getState()
    .openTable(connection.connectionId, { schema: "main", name: "users" });

  const pointerCapture = (
    ["hasPointerCapture", "setPointerCapture", "releasePointerCapture"] as const
  ).map((name) => [name, Object.getOwnPropertyDescriptor(Element.prototype, name)] as const);
  const rangeRects = (["getClientRects", "getBoundingClientRect"] as const).map(
    (name) => [name, Object.getOwnPropertyDescriptor(Range.prototype, name)] as const,
  );
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Range.prototype.getClientRects ??= (() => ({
    length: 0,
    item: () => null,
    [Symbol.iterator]: [][Symbol.iterator],
  })) as unknown as Range["getClientRects"];
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
    (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
  );
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const user = userEvent.setup();
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkspaceWithCloseShortcut toolbar>
          <InspectorPanel />
        </WorkspaceWithCloseShortcut>
        <CommitTestHost />
      </TooltipProvider>
    </QueryClientProvider>,
  );

  try {
    // Match the native repro's nonzero row and staged-edit discard before inspecting its field.
    const emailCell = (await screen.findByText("putri15@example.com")).closest("[data-cell]")!;
    const row = emailCell.closest("[data-row]")!;
    const nameCell = row.querySelector<HTMLElement>('[data-cell][data-c="2"]')!;
    fireEvent.pointerDown(nameCell, { button: 0 });
    fireEvent.pointerUp(nameCell, { button: 0 });
    const grid = nameCell.closest<HTMLElement>('[data-scope="grid"]')!;
    fireEvent.keyDown(grid, { key: "Enter" });
    const editor = await screen.findByRole("textbox", { name: "Edit name" });
    fireEvent.change(editor, { target: { value: "QA discard probe" } });
    fireEvent.keyDown(editor, { key: "Enter" });
    const discard = screen.getByRole("button", { name: "Discard changes" });
    await waitFor(() => expect(actions.has("grid.discard")).toBe(true));
    await waitFor(() => expect(discard).toBeEnabled());
    await user.click(discard);
    await waitFor(() => expect(discard).toBeDisabled());

    const restoredRow = (await screen.findByText("putri15@example.com")).closest("[data-row]")!;
    const nicknameCell = restoredRow.querySelector<HTMLElement>('[data-cell][data-c="3"]')!;
    fireEvent.pointerDown(nicknameCell, { button: 0 });
    await waitFor(() => {
      expect(useTableTabsStore.getState().slices[tabId]?.viewport.selection?.focus).toMatchObject({
        r: expect.any(Number),
        c: expect.any(Number),
      });
      expect(useInspectorStore.getState().cell?.row?.cells).toBeDefined();
    });
    const inspectorField = screen.getByRole("textbox", { name: "nickname" });
    await user.click(inspectorField);
    expect(document.activeElement).toBe(inspectorField);
    const selected = {
      ...useTableTabsStore.getState().slices[tabId]!.viewport.selection!.focus!,
    };
    const inspected = useInspectorStore.getState().cell!;
    expect(selected.r).toBe(15);
    expect(inspected.row?.cells[0]).toEqual({ t: "int", v: 16 });
    const inspectedBefore = {
      rowIndex: inspected.rowIndex,
      columnName: inspected.column.name,
      value: inspected.value,
    };
    const gridScroller = document.querySelector<HTMLElement>('[data-scope="grid"]')!;
    gridScroller.scrollTop = 120;
    gridScroller.scrollLeft = 80;
    fireEvent.scroll(gridScroller);

    await user.click(screen.getByRole("radio", { name: "Structure" }));
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === tabId)?.kind).toBe("structure");
    await user.click(screen.getByRole("radio", { name: "Data" }));

    await waitFor(() => {
      expect(useTableTabsStore.getState().slices[tabId]?.viewport.selection?.focus).toEqual(
        selected,
      );
      const restoredInspector = useInspectorStore.getState().cell;
      expect(restoredInspector?.rowIndex).toBe(inspectedBefore.rowIndex);
      expect(restoredInspector?.column.name).toBe(inspectedBefore.columnName);
      expect(restoredInspector?.value).toEqual(inspectedBefore.value);
      const grid = document.querySelector<HTMLElement>('[data-scope="grid"]');
      expect(grid?.scrollTop).toBe(120);
      expect(grid?.scrollLeft).toBe(80);
      expect(grid?.querySelector(`[data-row="${selected.r}"]`)).toHaveAttribute("data-selected");
      expect(grid?.querySelector("[data-focus-ring]")).toBeInTheDocument();
    });
  } finally {
    try {
      unmount();
      client.clear();
      size.forEach((mock) => mock.mockRestore());
      useInspectorStore.getState().set(null);
      await ipc.connections.disconnect(connection.connectionId);
    } finally {
      for (const [name, descriptor] of pointerCapture) {
        if (descriptor) Object.defineProperty(Element.prototype, name, descriptor);
        else Reflect.deleteProperty(Element.prototype, name);
      }
      for (const [name, descriptor] of rangeRects) {
        if (descriptor) Object.defineProperty(Range.prototype, name, descriptor);
        else Reflect.deleteProperty(Range.prototype, name);
      }
    }
  }
});

it.each([
  { promptKind: "inline", trigger: "keyboard", field: "email" },
  { promptKind: "native", trigger: "keyboard", field: "email" },
  { promptKind: "inline", trigger: "mouse", field: "email" },
  { promptKind: "native", trigger: "keyboard", field: "is_active" },
] as const)(
  "keeps the active $field editor after cancelling the $promptKind Close Tab prompt opened by $trigger",
  async ({ promptKind, trigger, field }) => {
    const useNative = promptKind === "native";
    const choice = field === "is_active";
    const capability = vi
      .spyOn(nativePrompt, "supportsNativePromptWindows")
      .mockReturnValue(useNative);
    let answerNative!: (result: nativePrompt.NativePromptResult) => void;
    const prompt = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation(() => new Promise((resolve) => (answerNative = resolve)));
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.getState().setView("workspace");
    const tab = useTabsStore.getState().openTable(connection.connectionId, {
      schema: "public",
      name: "users",
    });
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const cellText = choice
        ? (await screen.findAllByText("true"))[0]!
        : await screen.findByText("ayu0@example.com");
      const cell = cellText.closest("[data-cell]")!;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      const grid = cell.closest('[data-scope="grid"]')!;
      if (choice) vi.useFakeTimers();
      try {
        fireEvent.keyDown(grid, { key: "Enter" });
        // Let the editor's mount-time focus recovery finish before opening the close prompt.
        if (choice) act(() => vi.advanceTimersByTime(50));
      } finally {
        if (choice) vi.useRealTimers();
      }
      const editor = screen.getByRole(choice ? "combobox" : "textbox", { name: `Edit ${field}` });
      const draft = choice ? "false" : "work in progress";
      if (choice) fireEvent.keyDown(editor, { key: "ArrowDown" });
      fireEvent.change(editor, { target: { value: draft } });
      expect(editor).toHaveFocus();

      const close = { key: "w", code: "KeyW", ctrlKey: !isMac, metaKey: isMac };
      const user = userEvent.setup();
      const closeTab = async () => {
        if (trigger === "mouse")
          await user.click(screen.getByRole("button", { name: "Close users" }));
        else fireEvent.keyDown(document.activeElement!, close);
      };
      await closeTab();
      if (useNative) {
        expect(prompt).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({
            title: "Discard 1 pending change?",
            message: expect.stringContaining(`“Edit of ${field}” has unsaved changes`),
          }),
          expect.any(AbortSignal),
        );
        const documentFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
        try {
          editor.blur();
        } finally {
          documentFocus.mockRestore();
        }
        expect(document.body).toHaveFocus();
      } else {
        expect(
          screen.getByRole("alertdialog", { name: "Discard 1 pending change?" }),
        ).toBeVisible();
        expect(screen.getByText(/Edit of email.*has unsaved changes/)).toBeVisible();
      }
      expect(useTableTabsStore.getState().slices[tab]?.staging.changes.size).toBe(0);
      if (useNative) await act(async () => answerNative({ buttonId: "cancel", values: {} }));
      else fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(editor).toHaveFocus());
      expect(editor).toHaveValue(draft);
      expect(useTabsStore.getState().activeId).toBe(tab);

      if (choice) {
        await user.click(screen.getByRole("radio", { name: "Structure" }));
        expect(screen.getByRole("radio", { name: "Structure" })).toBeChecked();
        const changed = () => [
          ...useTableTabsStore.getState().slices[tab]!.staging.changes.values(),
        ];
        expect(changed().flatMap(({ patch }) => [...patch.values()])).toEqual([
          { t: "bool", v: false },
        ]);
        await user.click(screen.getByRole("radio", { name: "Data" }));
        expect(screen.getByRole("radio", { name: "Data" })).toBeChecked();
        expect(changed()).toHaveLength(1);
      }

      await closeTab();
      if (useNative) await act(async () => answerNative({ buttonId: "discard", values: {} }));
      else fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
      expect(useTabsStore.getState().tabs).toEqual([]);
      expect(editor).not.toBeInTheDocument();
    } finally {
      unmount();
      client.clear();
      size.forEach((mock) => mock.mockRestore());
      prompt.mockRestore();
      capability.mockRestore();
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each([
  { promptKind: "inline", invalid: false },
  { promptKind: "inline", invalid: true },
  { promptKind: "native", invalid: true },
] as const)(
  "preserves an active cell draft when reviewing another tab from the $promptKind close prompt (invalid: $invalid)",
  async ({ promptKind, invalid }) => {
    const useNative = promptKind === "native";
    const capability = vi
      .spyOn(nativePrompt, "supportsNativePromptWindows")
      .mockReturnValue(useNative);
    let reply!: (result: nativePrompt.NativePromptResult) => void;
    const prompt = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation(() => new Promise((resolve) => (reply = resolve)));
    const preview = vi.fn();
    const unregister = actions.register("grid.preview", preview);
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useStructureStore.setState({ byTab: {} });
    useUiStore.getState().setView("workspace");
    const tabs = useTabsStore.getState();
    const target = tabs.openTable(
      connection.connectionId,
      { schema: "public", name: "posts" },
      "structure",
    );
    useStructureStore.getState().stage(target, () => [{ op: "rawSql", sql: "SELECT 1" }]);
    const source = tabs.openTable(connection.connectionId, { schema: "public", name: "users" });
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const email = (await screen.findByText("ayu0@example.com")).closest("[data-cell]")!;
      const cell = invalid
        ? email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!
        : email;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: invalid ? "Edit id" : "Edit email" });
      const draft = invalid ? "invalid number" : "review-draft@example.com";
      fireEvent.change(editor, { target: { value: draft } });
      expect(editor).toHaveFocus();
      expect(pendingCount(useTableTabsStore.getState().slices[source]!.staging)).toBe(0);

      act(() => expect(tabs.requestWindowClose()).toBe(false));
      if (useNative) {
        expect(prompt).toHaveBeenCalledTimes(1);
        editor.blur();
        await act(async () => reply({ buttonId: "review", values: {} }));
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Review…" }));
      }

      expect(useTabsStore.getState().closeRequest).toBeNull();
      if (invalid) {
        expect(useTabsStore.getState().activeId).toBe(source);
        expect(editor).toHaveValue(draft);
        expect(editor).toHaveAttribute("aria-invalid", "true");
        await waitFor(() => expect(editor).toHaveFocus());
        expect(preview).not.toHaveBeenCalled();
      } else {
        expect(useTabsStore.getState().activeId).toBe(target);
        expect(pendingCount(useTableTabsStore.getState().slices[source]!.staging)).toBe(1);
        await waitFor(() => expect(preview).toHaveBeenCalledTimes(1));
        act(() => tabs.navigate(source));
        expect(await screen.findByText(draft)).toBeInTheDocument();
      }
    } finally {
      unregister();
      unmount();
      client.clear();
      size.forEach((mock) => mock.mockRestore());
      prompt.mockRestore();
      capability.mockRestore();
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each(["Mod+T", "the tab bar button", "the toolbar button"] as const)(
  "validates a focused cell draft before opening a query tab with %s",
  async (trigger) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const source = useTabsStore.getState().openTable(connection.connectionId, {
      schema: "public",
      name: "users",
    });
    const staging = () => useTableTabsStore.getState().slices[source]!.staging;
    const apply = vi.spyOn(ipc.workspace, "apply");
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut toolbar={trigger === "the toolbar button"} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const email = await screen.findByText("ayu0@example.com");
      const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: "Edit id" });
      const user = userEvent.setup();
      const newTab = async () => {
        if (trigger === "Mod+T") {
          fireEvent.keyDown(editor, { key: "t", code: "KeyT", ctrlKey: !isMac, metaKey: isMac });
        } else {
          await user.click(screen.getByRole("button", { name: "New query" }));
        }
      };
      expect(editor).toHaveFocus();

      fireEvent.change(editor, { target: { value: "invalid number" } });
      await newTab();
      expect(useTabsStore.getState().activeId).toBe(source);
      expect(useTabsStore.getState().tabs).toHaveLength(1);
      expect(editor).toHaveValue("invalid number");
      expect(editor).toHaveFocus();
      expect(editor).toHaveAttribute("aria-invalid", "true");
      expect(pendingCount(staging())).toBe(0);

      fireEvent.change(editor, { target: { value: "216" } });
      await newTab();
      const { activeId, tabs } = useTabsStore.getState();
      expect(tabs).toHaveLength(2);
      expect(tabs.find((tab) => tab.id === activeId)).toMatchObject({
        kind: "query",
        connectionId: connection.connectionId,
      });
      expect(pendingCount(staging())).toBe(1);
      expect([...staging().changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
      expect(editor).not.toBeInTheDocument();
      expect(apply).not.toHaveBeenCalled();
    } finally {
      unmount();
      client.clear();
      apply.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each(["toolbar button", "current tab shortcut", "workspace shortcut"] as const)(
  "keeps an invalid cell draft through Refresh from the %s",
  async (trigger) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const table = { schema: "public", name: "users" };
    const tabId = useTabsStore.getState().openTable(connection.connectionId, table);
    const slice = () => useTableTabsStore.getState().slices[tabId]!;
    const invalidate = vi.spyOn(ipc.schema, "invalidate");
    const native = vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut toolbar={trigger === "toolbar button"} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const email = await screen.findByText("ayu0@example.com");
      const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
      const before = slice().refreshToken;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: "Edit id" });
      const user = userEvent.setup();
      const refresh = async () => {
        if (trigger === "toolbar button") {
          await user.click(screen.getByRole("button", { name: "Refresh" }));
          return;
        }
        await act(async () => {
          fireEvent.keyDown(editor, {
            key: "r",
            code: "KeyR",
            ctrlKey: !isMac,
            metaKey: isMac,
            altKey: trigger === "current tab shortcut",
          });
        });
      };

      fireEvent.change(editor, { target: { value: "invalid number" } });
      await refresh();
      expect(invalidate).not.toHaveBeenCalled();
      expect(slice().refreshToken).toBe(before);
      expect(editor).toHaveFocus();
      expect(editor).toHaveValue("invalid number");
      expect(editor).toHaveAttribute("aria-invalid", "true");

      fireEvent.change(editor, { target: { value: "216" } });
      await refresh();
      expect(screen.getByRole("alertdialog", { name: "1 pending change" })).toBeVisible();
      expect([...slice().staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
      expect(invalidate).not.toHaveBeenCalledWith(connection.connectionId, table);
      fireEvent.click(screen.getByRole("button", { name: "Keep Editing" }));
      expect(pendingCount(slice().staging)).toBe(1);
      expect(slice().refreshToken).toBe(before);
    } finally {
      unmount();
      client.clear();
      invalidate.mockRestore();
      native.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each(["sidebar", "palette", "existing tab"] as const)(
  "validates an inline draft before leaving via the %s",
  async (trigger) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const source = useTabsStore
      .getState()
      .openTable(connection.connectionId, { schema: "public", name: "users" }, "table", {
        preview: trigger !== "existing tab",
      });
    const destinationId =
      trigger === "existing tab" ? useTabsStore.getState().newQuery(connection.connectionId) : null;
    const destination = useTabsStore.getState().tabs.find((tab) => tab.id === destinationId);
    if (destination) useTabsStore.getState().navigate(source);
    const targetTitle = destination?.title ?? "posts";
    const schemaTables: TableSummary[] = ["users", "posts"].map((name) => ({
      schema: "public",
      name,
      kind: "table",
      rowEstimate: null,
      sizeBytes: null,
      comment: null,
    }));
    const rows = buildTreeRows(schemaTables, "", EMPTY_PINS, []);
    const staging = () => useTableTabsStore.getState().slices[source]!.staging;
    const apply = vi.spyOn(ipc.workspace, "apply");
    const user = userEvent.setup();
    const previousMru = localStorage.getItem(MRU_STORAGE_KEY);
    const recent = ["cmd:settings"];
    if (trigger !== "sidebar") {
      Element.prototype.scrollIntoView ??= () => {};
      localStorage.setItem(MRU_STORAGE_KEY, JSON.stringify(recent));
      usePaletteStore.setState({ open: false, mode: "all" });
    }
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    useConnectionsStore.getState().setCurrentSchema(connection.connectionId, "public");
    client.setQueryData(schemaKeys.tables(connection.connectionId, "public"), schemaTables);
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut>
            {trigger === "sidebar" ? (
              <SchemaTree
                connectionId={connection.connectionId}
                rows={rows}
                loading={false}
                error={null}
                search=""
              />
            ) : (
              <CommandPalette />
            )}
          </WorkspaceWithCloseShortcut>
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const posts = trigger === "sidebar" ? screen.getByRole("button", { name: "posts" }) : null;
      const email = await screen.findByText("ayu0@example.com");
      const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: "Edit id" });
      const openDestination = async () => {
        if (posts) {
          await user.click(posts);
          return;
        }
        fireEvent.keyDown(editor, { key: "p", code: "KeyP", ctrlKey: !isMac, metaKey: isMac });
        const search = await screen.findByRole("combobox");
        expect(editor).toBeInTheDocument();
        await user.type(search, targetTitle);
        expect(search).toHaveValue(targetTitle);
        await waitFor(() =>
          expect(
            screen
              .queryAllByRole("option")
              .some((option) => option.textContent?.startsWith(targetTitle)),
          ).toBe(true),
        );
        fireEvent.keyDown(search, { key: "Enter", code: "Enter" });
      };
      fireEvent.change(editor, { target: { value: "invalid number" } });
      expect(editor).toHaveFocus();

      await openDestination();
      await waitFor(() => expect(editor).toHaveAttribute("aria-invalid", "true"));
      expect(useTabsStore.getState().activeId).toBe(source);
      expect(useTabsStore.getState().tabs).toHaveLength(destination ? 2 : 1);
      expect(editor).toHaveValue("invalid number");
      expect(editor).toHaveFocus();
      if (posts) expect(posts).not.toHaveAttribute("data-selected");
      else expect(readMru()).toEqual(recent);
      expect(pendingCount(staging())).toBe(0);

      fireEvent.change(editor, { target: { value: "216" } });
      await openDestination();
      await waitFor(() => expect(useTabsStore.getState().activeId).not.toBe(source));
      const { activeId, tabs } = useTabsStore.getState();
      expect(tabs).toHaveLength(2);
      expect(tabs.find((tab) => tab.id === activeId)).toMatchObject(
        destination ? { id: destination.id } : { title: "posts", preview: true },
      );
      if (!posts) {
        const targetMru = destination
          ? `tab:${destination.id}`
          : `table:${connection.profileId}:public:posts`;
        expect(readMru()).toEqual([targetMru, ...recent]);
      }
      if (destination)
        await waitFor(() => expect(document.querySelector(".cm-content")).toHaveFocus());
      expect(tabs.find((tab) => tab.id === source)).not.toHaveProperty("preview");
      expect(pendingCount(staging())).toBe(1);
      expect([...staging().changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
      expect(editor).not.toBeInTheDocument();
      expect(apply).not.toHaveBeenCalled();
    } finally {
      unmount();
      cancelTabSurfaceFocus();
      if (trigger !== "sidebar") {
        if (previousMru === null) localStorage.removeItem(MRU_STORAGE_KEY);
        else localStorage.setItem(MRU_STORAGE_KEY, previousMru);
        usePaletteStore.getState().setOpen(false);
      }
      client.clear();
      apply.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each(["Apply", "Apply All", "Apply All with OR", "Clear"])(
  "validates an active cell before %s can replace the filtered page",
  async (label) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.getState().setView("workspace");
    const id = useTabsStore
      .getState()
      .openTable(connection.connectionId, { schema: "public", name: "users" });
    const slice = () => useTableTabsStore.getState().slices[id]!;
    const initial = newFilterRow("id", "ge", "1");
    useTableTabsStore.getState().update(id, { filters: [initial], filtersVisible: true });
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const apply = vi.spyOn(ipc.workspace, "apply");
    const user = userEvent.setup();
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const email = await screen.findByText("ayu0@example.com");
      const value = screen.getByRole("textbox", { name: "Filter value" });
      fireEvent.change(value, { target: { value: "2" } });
      const applyOr = label === "Apply All with OR";
      const run = async () => {
        await user.click(
          screen.getByRole("button", { name: applyOr ? "Apply All options" : label }),
        );
        if (applyOr) {
          await user.click(
            await screen.findByRole("menuitem", { name: /Apply All Checked Filters with OR/ }),
          );
        }
      };
      const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: "Edit id" });
      fireEvent.change(editor, { target: { value: "invalid number" } });

      await run();
      expect(editor).toHaveAttribute("aria-invalid", "true");
      await waitFor(() => expect(editor).toHaveFocus());
      expect(editor).toHaveValue("invalid number");
      expect(slice().filters).toEqual([initial]);
      expect(value).toHaveValue("2");
      expect(pendingCount(slice().staging)).toBe(0);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

      fireEvent.change(editor, { target: { value: "216" } });
      await run();
      await user.click(await screen.findByRole("button", { name: "Keep Editing" }));
      expect(slice().filters).toEqual([initial]);
      expect(value).toHaveValue("2");
      expect(pendingCount(slice().staging)).toBe(1);
      expect([...slice().staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });

      await run();
      await user.click(await screen.findByRole("button", { name: "Discard and Continue" }));
      expect(slice().filters).toEqual(label === "Clear" ? [] : [{ ...initial, value: "2" }]);
      expect(slice().conjunction).toBe(applyOr ? "or" : "and");
      expect(pendingCount(slice().staging)).toBe(0);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      unmount();
      cancelTabSurfaceFocus();
      client.clear();
      apply.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it("retains an unapplied filter when leaving and returning to its workspace", async () => {
  const source = await ipc.connections.connect("p-local-pg");
  const destination = await ipc.connections.connect("p-shop-mysql");
  const previousFilters = localStorage.getItem(FILTER_MEMORY_KEY);
  localStorage.removeItem(FILTER_MEMORY_KEY);
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  const connections = useConnectionsStore.getState();
  connections.add(source);
  connections.add(destination);
  connections.setActive(source.connectionId);
  useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
  useTableTabsStore.setState({ slices: {} });
  useUiStore.setState({ view: "workspace" });
  const tab = useTabsStore.getState().openTable(source.connectionId, {
    schema: "public",
    name: "users",
  });
  const initial = newFilterRow("id", "ge", "1");
  const slice = () => useTableTabsStore.getState().slices[tab]!;
  useTableTabsStore.getState().update(tab, { filters: [initial], filtersVisible: true });
  const stopSync = installActiveSync();
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <WorkspaceWithCloseShortcut />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const switchWorkspace = (target: Element, forward: boolean) =>
    fireEvent.keyDown(target, {
      key: forward ? "}" : "{",
      code: forward ? "BracketRight" : "BracketLeft",
      ctrlKey: !isMac,
      metaKey: isMac,
      shiftKey: true,
    });

  try {
    const input = await screen.findByRole("textbox", { name: "Filter value" });
    fireEvent.change(input, { target: { value: "2" } });
    expect(input).toHaveValue("2");
    expect(slice().filters).toEqual([initial]);

    switchWorkspace(input, true);
    await waitFor(() =>
      expect(useConnectionsStore.getState().activeId).toBe(destination.connectionId),
    );
    expect(input).not.toBeInTheDocument();
    switchWorkspace(document.body, false);

    const returned = await screen.findByRole("textbox", { name: "Filter value" });
    expect(returned).toHaveValue("2");
    expect(slice().filters).toEqual([initial]);
    fireEvent.keyDown(returned, { key: "Enter" });
    await waitFor(() => expect(slice().filters).toEqual([{ ...initial, value: "2" }]));
    expect(slice().filterDraft).toBeNull();
  } finally {
    stopSync();
    unmount();
    if (previousFilters === null) localStorage.removeItem(FILTER_MEMORY_KEY);
    else localStorage.setItem(FILTER_MEMORY_KEY, previousFilters);
    client.clear();
    await Promise.all([
      ipc.connections.disconnect(source.connectionId),
      ipc.connections.disconnect(destination.connectionId),
    ]);
  }
});

it.each([
  { direction: "next", invalid: false },
  { direction: "previous", invalid: false },
  { direction: "next", invalid: true },
] as const)(
  "handles the $direction workspace shortcut from a cell draft (invalid: $invalid)",
  async ({ direction, invalid }) => {
    const source = await ipc.connections.connect("p-local-pg");
    const destination = await ipc.connections.connect("p-shop-mysql");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    const connections = useConnectionsStore.getState();
    connections.add(source);
    connections.add(destination);
    connections.setActive(source.connectionId);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const tab = useTabsStore.getState().openTable(source.connectionId, {
      schema: "public",
      name: "users",
    });
    const stagingCount = () => pendingCount(useTableTabsStore.getState().slices[tab]!.staging);
    const stopSync = installActiveSync();
    let stagedBeforeDeparture: number | undefined;
    const stopWatching = useConnectionsStore.subscribe((next, previous) => {
      if (previous.activeId === source.connectionId && next.activeId === destination.connectionId)
        stagedBeforeDeparture = stagingCount();
    });
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const switchWorkspace = (target: Element, next: boolean) =>
      fireEvent.keyDown(target, {
        key: next ? "}" : "{",
        code: next ? "BracketRight" : "BracketLeft",
        ctrlKey: !isMac,
        metaKey: isMac,
        shiftKey: true,
      });

    try {
      const emailCell = (await screen.findByText("ayu0@example.com")).closest("[data-cell]")!;
      const cell = invalid
        ? emailCell.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!
        : emailCell;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: invalid ? "Edit id" : "Edit email" });
      const draft = invalid ? "invalid number" : "workspace-draft@example.com";
      fireEvent.change(editor, { target: { value: draft } });
      expect(editor).toHaveFocus();
      expect(stagingCount()).toBe(0);

      switchWorkspace(editor, direction === "next");
      if (invalid) {
        await waitFor(() => expect(editor).toHaveAttribute("aria-invalid", "true"));
        expect(useConnectionsStore.getState().activeId).toBe(source.connectionId);
        expect(editor).toHaveFocus();
        expect(editor).toHaveValue(draft);
        expect(stagingCount()).toBe(0);
        expect(stagedBeforeDeparture).toBeUndefined();
      } else {
        await waitFor(() =>
          expect(useConnectionsStore.getState().activeId).toBe(destination.connectionId),
        );
        expect(stagedBeforeDeparture).toBe(1);
        expect(useConnectionsStore.getState().byId[source.connectionId]?.info.currentDatabase).toBe(
          source.currentDatabase,
        );
        expect(editor).not.toBeInTheDocument();

        switchWorkspace(document.body, direction !== "next");
        expect(await screen.findByText(draft)).toBeInTheDocument();
        expect(useConnectionsStore.getState().activeId).toBe(source.connectionId);
        expect(stagingCount()).toBe(1);
      }
    } finally {
      stopWatching();
      stopSync();
      unmount();
      client.clear();
      size.forEach((mock) => mock.mockRestore());
      await Promise.all([
        ipc.connections.disconnect(source.connectionId),
        ipc.connections.disconnect(destination.connectionId),
      ]);
    }
  },
);

it.each([
  { key: "]", code: "BracketRight", draftKind: "valid" },
  { key: "[", code: "BracketLeft", draftKind: "valid" },
  { key: "2", code: "Digit2", draftKind: "valid" },
  { key: "2", code: "Digit2", draftKind: "invalid" },
  { key: "]", code: "BracketRight", draftKind: "only tab" },
  { key: "Open Recent", draftKind: "valid" },
  { key: "Open Recent", draftKind: "invalid" },
] as const)(
  "handles tab navigation from $key while a focused cell editor has a draft ($draftKind)",
  async (scenario) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const tabs = useTabsStore.getState();
    const source = tabs.openTable(connection.connectionId, { schema: "public", name: "users" });
    const destination =
      scenario.draftKind === "only tab" ? null : tabs.newQuery(connection.connectionId);
    const filePath = String.raw`C:\Users\Developer\query.sql`;
    if (scenario.key === "Open Recent" && destination) updateQueryTab(destination, { filePath });
    tabs.activate(source);
    const stagedCount = () => pendingCount(useTableTabsStore.getState().slices[source]!.staging);
    let stagedBeforeDeparture: number | undefined;
    const stopWatching = useTabsStore.subscribe((next, previous) => {
      if (previous.activeId === source && next.activeId === destination)
        stagedBeforeDeparture = stagedCount();
    });
    const apply = vi.spyOn(ipc.workspace, "apply");
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const mod = { ctrlKey: !isMac, metaKey: isMac };

    try {
      const emailCell = (await screen.findByText("ayu0@example.com")).closest("[data-cell]")!;
      const invalid = scenario.draftKind === "invalid";
      const cell = invalid
        ? emailCell.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!
        : emailCell;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: invalid ? "Edit id" : "Edit email" });
      const draft = invalid ? "invalid number" : "tab-draft@example.com";
      fireEvent.change(editor, { target: { value: draft } });
      expect(editor).toHaveFocus();
      expect(stagedCount()).toBe(0);

      if (scenario.key === "Open Recent") {
        await act(() => openSqlFile(connection.connectionId, filePath));
      } else {
        fireEvent.keyDown(editor, { key: scenario.key, code: scenario.code, ...mod });
      }
      if (invalid || destination === null) {
        if (invalid) await waitFor(() => expect(editor).toHaveAttribute("aria-invalid", "true"));
        expect(useTabsStore.getState().activeId).toBe(source);
        expect(editor).toHaveValue(draft);
        expect(editor).toHaveFocus();
        expect(stagedCount()).toBe(0);
      } else {
        await waitFor(() => expect(useTabsStore.getState().activeId).toBe(destination));
        expect(stagedBeforeDeparture).toBe(1);
        expect(editor).not.toBeInTheDocument();

        fireEvent.keyDown(document.activeElement ?? document.body, {
          key: "1",
          code: "Digit1",
          ...mod,
        });
        expect(await screen.findByText(draft)).toBeInTheDocument();
        expect(useTabsStore.getState().activeId).toBe(source);
        expect(stagedCount()).toBe(1);
      }
      expect(useConnectionsStore.getState().activeId).toBe(connection.connectionId);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      stopWatching();
      unmount();
      client.clear();
      apply.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each([false, true])(
  "preserves a cell draft made while Open Recent reads a new SQL file (invalid: %s)",
  async (invalid) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const tabs = useTabsStore.getState();
    const source = tabs.openTable(connection.connectionId, { schema: "public", name: "users" });
    const staging = () => useTableTabsStore.getState().slices[source]!.staging;
    const filePath = String.raw`C:\Users\Developer\opened-during-edit-${invalid}.sql`;
    await ipc.sqlFiles.write(filePath, "select 42;");
    let releaseRead!: () => void;
    const heldRead = new Promise<void>((resolve) => (releaseRead = resolve));
    const realRead = ipc.sqlFiles.readHead;
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await heldRead;
      return realRead(...args);
    });
    const apply = vi.spyOn(ipc.workspace, "apply");
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const emailCell = (await screen.findByText("ayu0@example.com")).closest("[data-cell]")!;
      openRecent({ kind: "file", path: filePath }, vi.fn());
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      const cell = invalid
        ? emailCell.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!
        : emailCell;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: invalid ? "Edit id" : "Edit email" });
      const draft = invalid ? "invalid number" : "recent-draft@example.com";
      fireEvent.change(editor, { target: { value: draft } });
      expect(editor).toHaveFocus();
      expect(pendingCount(staging())).toBe(0);

      await act(async () => releaseRead());
      const opened = await waitFor(() => {
        const tab = useTabsStore
          .getState()
          .tabs.find(({ id }) => getQueryTab(id).filePath === filePath);
        expect(tab).toBeDefined();
        return tab!;
      });
      if (invalid) {
        expect(useTabsStore.getState().activeId).toBe(source);
        expect(editor).toHaveFocus();
        expect(editor).toHaveValue(draft);
        expect(editor).toHaveAttribute("aria-invalid", "true");
      } else {
        expect(useTabsStore.getState().activeId).toBe(opened.id);
        expect(pendingCount(staging())).toBe(1);
        act(() => tabs.navigate(source));
        expect(await screen.findByText(draft)).toBeInTheDocument();
      }
      expect(apply).not.toHaveBeenCalled();
    } finally {
      await act(async () => releaseRead());
      unmount();
      client.clear();
      read.mockRestore();
      apply.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);

it.each(["column header", "column sort menu", "Next page"] as const)(
  "validates a grid draft before reloading rows from %s",
  async (trigger) => {
    const connection = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    useConnectionsStore.getState().add(connection);
    useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, splits: {} });
    useTableTabsStore.setState({ slices: {} });
    useUiStore.setState({ view: "workspace" });
    const id = useTabsStore.getState().openTable(connection.connectionId, {
      schema: "public",
      name: "users",
    });
    useTableTabsStore.getState().ensure(id, { limit: 10 });
    const slice = () => useTableTabsStore.getState().slices[id]!;
    const apply = vi.spyOn(ipc.workspace, "apply");
    const native = vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const user = userEvent.setup();
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.setPointerCapture ??= () => {};
    Element.prototype.releasePointerCapture ??= () => {};
    const size = (["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const).map(
      (property) => vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const { container, unmount } = render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <WorkspaceWithCloseShortcut />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    try {
      const email = await screen.findByText("ayu0@example.com");
      const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
      fireEvent.pointerDown(cell, { button: 0 });
      fireEvent.pointerUp(cell, { button: 0 });
      const grid = cell.closest('[data-scope="grid"]')!;
      fireEvent.keyDown(grid, { key: "Enter" });
      const editor = screen.getByRole("textbox", { name: "Edit id" });
      const reload = async () => {
        if (trigger === "Next page") {
          await user.click(screen.getByRole("button", { name: "Next page" }));
          return;
        }
        const header = container.querySelector('[data-header="email"]')!;
        if (trigger === "column header") {
          await user.click(header);
          return;
        }
        fireEvent.pointerDown(header, { button: 2 });
        fireEvent.contextMenu(header);
        await user.click(await screen.findByRole("menuitem", { name: "Sort DESC" }));
      };
      const expectOriginalRows = () => {
        expect(slice().sort).toEqual([]);
        expect(slice().offset).toBe(0);
      };
      fireEvent.change(editor, { target: { value: "invalid number" } });
      expect(editor).toHaveFocus();

      await reload();
      expectOriginalRows();
      expect(editor).toHaveValue("invalid number");
      expect(editor).toHaveAttribute("aria-invalid", "true");
      await waitFor(() => expect(editor).toHaveFocus());
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

      fireEvent.change(editor, { target: { value: "216" } });
      await reload();
      expect(await screen.findByRole("alertdialog", { name: "1 pending change" })).toBeVisible();
      expectOriginalRows();
      expect(pendingCount(slice().staging)).toBe(1);
      expect([...slice().staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
      await user.click(screen.getByRole("button", { name: "Keep Editing" }));
      expectOriginalRows();
      expect(pendingCount(slice().staging)).toBe(1);

      await reload();
      await user.click(await screen.findByRole("button", { name: "Discard and Continue" }));
      if (trigger === "Next page") {
        expect(slice().offset).toBe(10);
      } else {
        expect(slice().sort).toEqual([{ column: "email", dir: "desc", nulls: null }]);
      }
      expect(pendingCount(slice().staging)).toBe(0);
      expect(apply).not.toHaveBeenCalled();
    } finally {
      unmount();
      client.clear();
      apply.mockRestore();
      native.mockRestore();
      size.forEach((mock) => mock.mockRestore());
      await ipc.connections.disconnect(connection.connectionId);
    }
  },
);
