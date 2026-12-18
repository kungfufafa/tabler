import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as clipboard from "@/features/datagrid/clipboard";
import { DataGrid } from "@/features/datagrid/DataGrid";
import type { GridColumn } from "@/features/datagrid/types";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { awaitDriverUi } from "@/features/drivers/registry";
import { actions } from "@/features/palette/actions";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { ipc, type Value } from "@/lib/ipc";
import { enableMockDrivers, resetMockBuild } from "@/lib/ipc/mock/drivers";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { loadAppInfo, useAppInfoStore } from "@/stores/appInfo";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore, type InspectedCell, type InspectedRow } from "@/stores/inspector";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import {
  registerWindowWork,
  useTabsStore,
  windowTableDraftTargets,
  windowWork,
} from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { cmDoc, cmType, cmView, polyfillLayout } from "./cmTestUtils";
import { InspectorPanel } from "./InspectorPanel";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const TYPES: Partial<Record<GridColumn["kind"], string>> = {
  int: "int8",
  text: "text",
  bytes: "bytea",
  json: "jsonb",
  bool: "bool",
};

const col = (
  id: string,
  kind: GridColumn["kind"],
  extra: Partial<GridColumn> = {},
): GridColumn => ({
  id,
  name: id,
  kind,
  dataType: TYPES[kind] ?? kind,
  nullable: true,
  isPk: id === "id",
  hasDefault: false,
  isAutoInc: false,
  editable: true,
  align: "left",
  ...extra,
});
const columns = [col("id", "int"), col("bio", "text"), col("avatar", "bytes"), col("note", "text")];
const preview: Value = { t: "bytes", v: { base64: btoa("Hel"), len: 70_000, truncated: true } };
const binaryText = (text: string) => ({
  t: "bytes" as const,
  v: { base64: btoa(text), len: text.length, truncated: false },
});
const cells: Value[] = [
  { t: "int", v: 1 },
  { t: "text", v: "line 1\nline 2" },
  preview,
  { t: "null" },
];

function show(cell: Partial<InspectedCell> & { focused: number }) {
  const { focused, ...rest } = cell;
  act(() =>
    useInspectorStore.setState({
      cell: {
        column: columns[focused]!,
        value: cells[focused]!,
        rowIndex: 0,
        source: "users",
        row: { columns, cells, focused, hidden: ["note"] },
        fetch: {
          connectionId: "c1",
          table: { schema: "public", name: "users" },
          key: { kind: "pk", value: { id: { t: "int", v: 1 } } },
          column: columns[focused]!.name,
        },
        ...rest,
      },
    }),
  );
}

const cellMode = () => act(() => useInspectorStore.setState({ mode: "cell" }));

beforeAll(polyfillLayout);

beforeEach(() => {
  useInspectorStore.setState({ cell: null, mode: "row" });
});

afterEach(() => {
  vi.restoreAllMocks();
  useInspectorStore.setState({ cell: null, mode: "row" });
});

describe("InspectorPanel", () => {
  it("localizes the sidebar controls and field search", () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" });
    try {
      render(<InspectorPanel />);
      const modes = screen.getByRole("radiogroup", { name: "Tampilan panel samping" });
      expect(within(modes).getByRole("radio", { name: "Rincian" })).toBeVisible();
      expect(screen.getByRole("searchbox", { name: "Cari bidang" })).toHaveAttribute(
        "placeholder",
        "Cari bidang",
      );
      expect(screen.getByRole("button", { name: "Opsi rincian" })).toBeVisible();
    } finally {
      act(() => resetPrefsForTests());
    }
  });
  it("associates a MongoDB document draft with its tab and protects it when hiding Details", async () => {
    const previousTabs = useTabsStore.getState();
    const previousConnections = useConnectionsStore.getState();
    const previousUi = useUiStore.getState();
    const previousAppInfo = useAppInfoStore.getState();
    await enableMockDrivers(["mongodb"]);
    await loadAppInfo();
    await awaitDriverUi("mongodb");
    const info = await ipc.connections.connect("p-mock-mongodb");
    const connectionId = info.connectionId;
    const table = { schema: "shop", name: "orders" };
    const stage = vi.fn();
    try {
      act(() => useConnectionsStore.getState().add(info));
      const tabId = useTabsStore.getState().openTable(connectionId, table);
      const owner = { kind: "table" as const, tabId, connectionId, database: info.currentDatabase };
      const slot = {
        connectionId,
        table,
        identity: "mongo-id-1",
        columns: [],
        cells: { n: { t: "int" as const, v: 1 } },
        stage,
      };
      useUiStore.setState({ inspectorOpen: true });
      render(
        <KeyboardProvider>
          <InspectorPanel />
        </KeyboardProvider>,
      );
      show({ focused: 0, owner, slot });
      const editor = await screen.findByRole("textbox", { name: "Document" });
      fireEvent.change(editor, { target: { value: '{"n": ' } });
      expect(windowWork()).toContainEqual(
        expect.objectContaining({ tabId, title: "Edit of document" }),
      );
      expect(windowTableDraftTargets()).toContainEqual({
        connectionId,
        table,
        database: info.currentDatabase,
      });
      act(() => expect(useUiStore.getState().toggleInspector()).toBe(false));
      expect(editor).toHaveValue('{"n": ');
      expect(editor).toHaveFocus();
      expect(useUiStore.getState().inspectorOpen).toBe(true);

      fireEvent.change(editor, { target: { value: '{"n": 2}' } });
      act(() => expect(useUiStore.getState().toggleInspector()).toBe(true));
      expect(stage).toHaveBeenCalledExactlyOnceWith({ n: { t: "int", v: 2 } });
      expect(useUiStore.getState().inspectorOpen).toBe(false);
    } finally {
      act(() => {
        useTabsStore.setState(previousTabs);
        useConnectionsStore.setState(previousConnections);
        useUiStore.setState(previousUi);
        useAppInfoStore.setState(previousAppInfo);
      });
      resetMockBuild();
      await ipc.connections.disconnect(connectionId);
    }
  });

  it("shows how to inspect a row before a cell has focus", () => {
    render(<InspectorPanel />);
    expect(screen.getByText("Select a cell to inspect its row.")).toBeInTheDocument();
  });

  it("releases the old row when its tab closes and accepts selections from a new tab", async () => {
    const previousTabs = useTabsStore.getState();
    const previousConnections = useConnectionsStore.getState();
    const info = await ipc.connections.connect("p-local-pg");
    const connectionId = info.connectionId;
    const table = { schema: "public", name: "users" };
    const owner = (tabId: string) => ({
      owner: { tabId, kind: "table" as const, connectionId, database: info.currentDatabase },
    });
    try {
      act(() => useConnectionsStore.getState().add(info));
      const tabId = useTabsStore.getState().openTable(connectionId, table);
      render(<InspectorPanel />);
      show({ focused: 1, ...owner(tabId) });
      expect(screen.getByRole("list", { name: "Row fields" })).toBeInTheDocument();

      act(() => useTabsStore.getState().close(tabId));
      expect(screen.getByText("Select a cell to inspect its row.")).toBeInTheDocument();
      expect(useInspectorStore.getState().mode).toBe("row");

      const nextTab = useTabsStore.getState().openTable(connectionId, table);
      show({ focused: 0, ...owner(nextTab) });
      expect(screen.getByRole("list", { name: "Row fields" })).toBeInTheDocument();
    } finally {
      act(() => {
        useTabsStore.setState(previousTabs);
        useConnectionsStore.setState(previousConnections);
      });
      await ipc.connections.disconnect(connectionId);
    }
  });

  it("shows the field search with no row selected, and keeps its query when a row arrives", () => {
    render(<InspectorPanel />);
    const search = screen.getByRole("searchbox", { name: "Search for field" });
    expect(search).toHaveAttribute("placeholder", "Search for field");
    fireEvent.change(search, { target: { value: "bi" } });
    show({ focused: 1 });
    expect(screen.getByRole("searchbox", { name: "Search for field" })).toHaveValue("bi");
    const list = screen.getByRole("list", { name: "Row fields" });
    expect(within(list).getAllByRole("listitem")).toHaveLength(1);
  });

  it("opens on Details, switches to Cell through the options menu and closes", async () => {
    act(() => useUiStore.setState({ inspectorOpen: true }));
    render(<InspectorPanel />);
    show({ focused: 1 });
    const details = screen.getByRole("radio", { name: "Details" });
    expect(details).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("list", { name: "Row fields" })).toBeInTheDocument();
    // Only Details (and Assistant when enabled) show as pills; Cell is in the options menu.
    expect(screen.queryByRole("radio", { name: "Cell" })).not.toBeInTheDocument();

    const openMenu = async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "Details options" }), { key: "Enter" });
      return screen.findByRole("menu");
    };
    let menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitemradio", { name: "Cell View" }));
    expect(useInspectorStore.getState().mode).toBe("cell");
    expect(screen.queryByRole("list", { name: "Row fields" })).not.toBeInTheDocument();
    const cellPill = screen.getByRole("radio", { name: "Cell" });
    expect(cellPill).toHaveAttribute("aria-checked", "true");
    fireEvent.keyDown(cellPill, { key: "ArrowLeft" });
    expect(useInspectorStore.getState().mode).toBe("row");
    expect(screen.queryByRole("radio", { name: "Cell" })).not.toBeInTheDocument();

    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    menu = await openMenu();
    fireEvent.click(within(menu).getByRole("menuitem", { name: /Close Row Details/ }));
    expect(useUiStore.getState().inspectorOpen).toBe(false);
  });

  it.each(["shortcut from the search field", "shortcut from a field menu", "options menu"])(
    "returns focus to the selected grid and resumes row navigation after closing through the %s",
    async (route) => {
      const user = userEvent.setup();
      const previousUi = useUiStore.getState();
      const focusCell = vi.fn();
      const rows = [
        { key: "details-101", cells },
        { key: "details-202", cells },
      ];
      const props = { columns, rowCount: rows.length, getRow: (index: number) => rows[index] };
      function WorkspaceInspector() {
        useDefaultActions();
        const open = useUiStore((s) => s.inspectorOpen);
        return (
          <>
            <div data-slot="tab-group" data-focused="true">
              <DataGrid {...props} />
              <div data-testid="selected-grid">
                <DataGrid {...props} active onFocusCell={focusCell} />
              </div>
            </div>
            {open && <InspectorPanel />}
          </>
        );
      }

      useUiStore.setState({ view: "workspace", inspectorOpen: true });
      try {
        render(
          <KeyboardProvider>
            <WorkspaceInspector />
          </KeyboardProvider>,
        );
        const grid = screen
          .getByTestId("selected-grid")
          .querySelector<HTMLElement>('[data-scope="grid"]')!;
        act(() => grid.focus());
        await user.keyboard("{ArrowUp}");
        expect(focusCell).toHaveBeenLastCalledWith(expect.objectContaining({ row: rows[0] }));
        show({ focused: 1, row: { columns, cells, focused: 1, edit: vi.fn() } });

        if (route === "options menu") {
          await user.click(screen.getByRole("button", { name: "Details options" }));
          await user.click(await screen.findByRole("menuitem", { name: /Close Row Details/ }));
        } else {
          if (route === "shortcut from a field menu") {
            await user.click(screen.getByRole("button", { name: "bio options" }));
            const menu = await screen.findByRole("menu");
            await user.keyboard("{ArrowDown}");
            expect(menu).toContainElement(document.activeElement as HTMLElement);
          } else {
            await user.click(screen.getByRole("searchbox", { name: "Search for field" }));
          }
          await user.keyboard("{Control>}{Shift>}I{/Shift}{/Control}");
        }

        expect(screen.queryByRole("complementary", { name: "Row details" })).toBeNull();
        await waitFor(() => expect(grid).toHaveFocus());
        await user.keyboard("{ArrowDown}");
        expect(focusCell).toHaveBeenLastCalledWith(expect.objectContaining({ row: rows[1] }));
      } finally {
        act(() => useUiStore.setState(previousUi));
      }
    },
  );

  it("shows text stats in the Cell view", () => {
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 1 });
    expect(screen.getByText("· 13 chars · 2 lines")).toBeInTheDocument();
  });

  it("loads the full blob on demand", async () => {
    const full = new Uint8Array(70_000).fill(65);
    let binary = "";
    for (const b of full) binary += String.fromCharCode(b);
    const cell = vi.spyOn(ipc.browse, "cell").mockResolvedValue({
      t: "bytes",
      v: { base64: btoa(binary), len: 70_000, truncated: false },
    });
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 2 });
    expect(screen.getByText(/\(preview\)/)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })));
    expect(cell).toHaveBeenCalledWith(
      "c1",
      { schema: "public", name: "users" },
      {
        kind: "pk",
        value: { id: { t: "int", v: 1 } },
      },
      "avatar",
      { signal: expect.any(AbortSignal) },
    );
    expect(screen.queryByRole("button", { name: /Load Full Value/ })).not.toBeInTheDocument();
    expect(screen.queryByText(/\(preview\)/)).not.toBeInTheDocument();
    expect(screen.getByText(/Showing the first 4\.0 KB of 68\.4 KB/)).toBeInTheDocument();
  });

  it("shows and copies the updated bytes after the inspected cell changes", async () => {
    const initial = binaryText("Hello from the full load");
    const updated = binaryText("New staged value");
    vi.spyOn(ipc.browse, "cell").mockResolvedValue(initial);
    const copy = vi.spyOn(clipboard, "writeClipboard").mockResolvedValue();
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 2 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })));
    expect(screen.getByTestId("cell-view-text")).toHaveTextContent("Hello from the full load");

    show({ focused: 2, value: updated });
    fireEvent.click(screen.getByRole("button", { name: "Copy value" }));
    expect(copy).toHaveBeenCalledExactlyOnceWith(updated.v.base64);
    expect(screen.getByTestId("cell-view-text")).toHaveTextContent("New staged value");
  });

  it("does not reuse a pending full blob read for the same row key in another database", async () => {
    let finish!: (value: Value) => void;
    const read = vi
      .spyOn(ipc.browse, "cell")
      .mockImplementationOnce(() => new Promise((resolve) => (finish = resolve)))
      .mockResolvedValueOnce(binaryText("The new database value"));
    const fetch = {
      connectionId: "c1",
      table: { schema: "public", name: "users" },
      key: { kind: "rowid", value: 1 } as const,
      column: "avatar",
    };
    const from = (database: string) => ({ ...fetch, databaseTarget: { database } });
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 2, fetch: from("original") });
    try {
      fireEvent.click(screen.getByRole("button", { name: "Load Full Value" }));
      const options = read.mock.lastCall?.[4];
      show({ focused: 2, fetch: from("replacement") });
      expect(options?.signal?.aborted).toBe(true);
      expect(options?.databaseTarget).toEqual({ database: "original" });
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: "Load Full Value" })),
      );
      expect(read.mock.lastCall?.[4]?.databaseTarget).toEqual({ database: "replacement" });
      await act(async () => finish(binaryText("The old database value")));
      expect(screen.getByTestId("cell-view-text")).toHaveTextContent("The new database value");
    } finally {
      await act(async () => finish?.(binaryText("The old database value")));
    }
  });

  it("lets Cancel retry a full load immediately and ignores the old response", async () => {
    let finish!: () => void;
    const read = vi
      .spyOn(ipc.browse, "cell")
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = () => resolve(binaryText("Hello from the canceled read"));
          }),
      )
      .mockResolvedValueOnce(binaryText("Hello from the second read"));
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 2 });
    try {
      await act(async () =>
        fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })),
      );
      const signal = read.mock.calls[0]?.[4]?.signal;
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(signal?.aborted).toBe(true);
      const retry = screen.getByRole("button", { name: /Load Full Value/ });
      expect(retry).toBeEnabled();
      await act(async () => fireEvent.click(retry));
      expect(screen.getByTestId("cell-view-text")).toHaveTextContent("Hello from the second read");

      await act(async () => finish());
      expect(screen.getByTestId("cell-view-text")).toHaveTextContent("Hello from the second read");
    } finally {
      await act(async () => finish?.());
    }
  });

  it("cancels a full-value load that is abandoned, and shows no error for it", async () => {
    const signals: AbortSignal[] = [];
    vi.spyOn(ipc.browse, "cell").mockImplementation(
      (_c, _t, _k, _col, opts) =>
        new Promise<Value>((_, reject) => {
          signals.push(opts!.signal!);
          opts!.signal!.addEventListener("abort", () =>
            reject(Object.assign(new Error("Load cancelled"), { code: "CANCELLED" })),
          );
        }),
    );
    cellMode();
    const { unmount } = render(<InspectorPanel />);
    show({ focused: 2 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })));
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    // Another cell selected: the load is stopped, nothing is reported, the button is back.
    await act(async () => show({ focused: 1 }));
    expect(signals[0]!.aborted).toBe(true);
    await act(async () => show({ focused: 2 }));
    expect(screen.queryByText(/Load cancelled/)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Load Full Value/ })).toBeEnabled();
    // The Cancel button stops it too; the inspector closing stops the next one.
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })));
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Cancel" })));
    expect(signals[1]!.aborted).toBe(true);
    expect(screen.queryByText(/Load cancelled/)).not.toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })));
    unmount();
    expect(signals[2]!.aborted).toBe(true);
  });

  it("never presents a still-truncated result as the full value", async () => {
    vi.spyOn(ipc.browse, "cell").mockResolvedValue(preview);
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 2 });
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ })));
    expect(screen.getByText(/Only a preview of this value could be loaded/)).toBeInTheDocument();
    expect(screen.getByText(/\(preview\)/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Load Full Value/ })).toBeInTheDocument();
  });

  it("shows and copies JSON exactly as stored (no JSON.parse round trip)", async () => {
    const writeText = vi.fn<(text: string) => Promise<void>>().mockResolvedValue();
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: { writeText, readText: vi.fn() },
    });
    const raw = '{"id": 9007199254740993, "p": 1.10, "a": 1, "a": 2, "u": "\\u00e9"}';
    const json: Value = { t: "json", v: raw };
    const doc = col("doc", "json");
    const pretty =
      '{\n  "id": 9007199254740993,\n  "p": 1.10,\n  "a": 1,\n  "a": 2,\n  "u": "\\u00e9"\n}';
    const isPretty = (_: string, el: Element | null) =>
      el?.tagName === "PRE" && el.textContent === pretty;

    cellMode();
    render(<InspectorPanel />);
    show({
      focused: 0,
      column: doc,
      value: json,
      row: { columns: [doc], cells: [json], focused: 0 },
    });
    expect(screen.getByText(isPretty)).toBeInTheDocument();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy value" })));
    expect(writeText).toHaveBeenLastCalledWith(raw);

    fireEvent.click(screen.getByRole("radio", { name: "Details" }));
    // JSON lives in a CodeMirror (multiple carets, search); read-only here.
    const box = screen.getByRole("textbox", { name: "doc" });
    expect(cmView("doc").state.doc.toString()).toBe(pretty);
    expect(box).toHaveAttribute("aria-readonly", "true");
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy doc" })));
    expect(writeText).toHaveBeenLastCalledWith(raw);
  });

  it("offers no full load without a fetch target", () => {
    cellMode();
    render(<InspectorPanel />);
    show({ focused: 2, fetch: null });
    expect(screen.queryByRole("button", { name: /Load Full Value/ })).not.toBeInTheDocument();
  });

  it("lists the whole row in Details: names, types, placeholders, hidden, focus, search", () => {
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(<InspectorPanel />);
    show({ focused: 1 });
    const list = screen.getByRole("list", { name: "Row fields" });
    const items = within(list).getAllByRole("listitem");
    expect(items).toHaveLength(4);
    expect(items[1]).toHaveClass("bg-brand-soft");
    expect(scrolled.mock.contexts[0]).toBe(items[1]);
    expect(within(items[0]!).getByText("int8")).toBeInTheDocument();
    expect(within(items[0]!).getByRole("img", { name: "Primary key" })).toBeInTheDocument();
    expect(within(items[1]!).queryByRole("img", { name: "Primary key" })).not.toBeInTheDocument();
    expect(within(items[3]!).getByText("hidden")).toBeInTheDocument();
    // Text is a CodeMirror field, a NULL one shows its placeholder.
    expect(
      within(items[3]!).getByRole("textbox", { name: "note" }).closest(".cm-editor"),
    ).not.toBeNull();
    expect(items[3]!.querySelector(".cm-placeholder")).toHaveTextContent("NULL");
    expect(within(items[1]!).getByRole("textbox", { name: "bio" }).closest(".cm-editor")).not.toBe(
      null,
    );
    expect(cmDoc("bio")).toBe("line 1\nline 2");
    // A blob is summarised; its bytes are in the Cell view.
    expect(within(items[2]!).getByText(/68\.4 KB binary \(preview\)/)).toBeInTheDocument();

    fireEvent.change(screen.getByRole("searchbox", { name: "Search for field" }), {
      target: { value: "BI" },
    });
    const filtered = within(list).getAllByRole("listitem");
    expect(filtered).toHaveLength(1);
    expect(within(filtered[0]!).getByRole("textbox", { name: "bio" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("searchbox", { name: "Search for field" }), {
      target: { value: "zzz" },
    });
    expect(screen.getByText("No matches")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("searchbox", { name: "Search for field" }), {
      key: "Escape",
    });
    expect(within(list).getAllByRole("listitem")).toHaveLength(4);
  });

  it("shows a blob of another field in the Cell view", () => {
    vi.spyOn(ipc.browse, "cell").mockResolvedValue(preview);
    render(<InspectorPanel />);
    show({ focused: 1 });
    fireEvent.click(screen.getByRole("button", { name: "Show avatar in the Cell view" }));
    expect(useInspectorStore.getState().mode).toBe("cell");
    expect(screen.getByText("bytea")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ }));
    expect(ipc.browse.cell).toHaveBeenCalledWith(
      "c1",
      expect.anything(),
      expect.anything(),
      "avatar",
      { signal: expect.any(AbortSignal) },
    );
    // Back on Details, the grid's focused field is still the highlighted one.
    fireEvent.click(screen.getByRole("radio", { name: "Details" }));
    const items = within(screen.getByRole("list", { name: "Row fields" })).getAllByRole("listitem");
    expect(items[1]).toHaveClass("bg-brand-soft");
  });
});

describe("InspectorPanel editing (Details)", () => {
  const ecols = [
    col("id", "int", { nullable: false, hasDefault: true, isAutoInc: true }),
    col("name", "text", { nullable: false }),
    col("age", "int"),
    col("active", "bool", { nullable: false }),
    col("bio", "text", { hasDefault: true }),
    col("doc", "json"),
    col("avatar", "bytes"),
    col("slug", "text", { editable: false }),
  ];
  const ecells: Value[] = [
    { t: "int", v: 1 },
    { t: "text", v: "Eko" },
    { t: "null" },
    { t: "bool", v: true },
    { t: "text", v: "line 1\nline 2" },
    { t: "json", v: '{"a":1}' },
    preview,
    { t: "text", v: "" },
  ];
  const idx = (name: string) => ecols.findIndex((c) => c.name === name);

  function showRow(
    opts: Partial<InspectedRow> & { rowIndex?: number; owner?: InspectedCell["owner"] } = {},
  ) {
    const { rowIndex = 0, owner, ...row } = opts;
    const focused = row.focused ?? 1;
    const rowCells = row.cells ?? ecells;
    act(() =>
      useInspectorStore.setState({
        cell: {
          column: ecols[focused]!,
          value: rowCells[focused]!,
          rowIndex,
          source: "users",
          owner,
          row: { columns: ecols, cells: rowCells, focused, ...row },
          fetch: null,
        },
      }),
    );
  }
  const box = (name: string) => screen.getByRole("textbox", { name });
  /** The placeholder of a CodeMirror field. */
  const placeholderOf = (name: string) =>
    box(name).closest(".cm-editor")?.querySelector(".cm-placeholder")?.textContent ?? null;

  it("bulk edit: N rows selected, Multiple values, and an edit for all of them", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({
      edit,
      bulk: { count: 3, mixed: new Set([idx("name"), idx("active")]), id: "a|b|c" },
    });
    expect(screen.getByRole("status")).toHaveTextContent("3 rows selected");
    expect(cmDoc("name")).toBe("");
    expect(placeholderOf("name")).toBe("Multiple values");
    // A field the rows agree on shows its value.
    expect(cmDoc("bio")).toBe("line 1\nline 2");
    expect(screen.getByRole("combobox", { name: "active" })).toHaveDisplayValue("Multiple values");
    cmType("name", "Same");
    fireEvent.keyDown(box("name"), { key: "Enter", code: "Enter" });
    expect(edit).toHaveBeenCalledWith(idx("name"), { t: "text", v: "Same" });
  });

  it("each field's menu offers NULL / EMPTY / DEFAULT, and NOW() for dates", async () => {
    const edit = vi.fn();
    const cols = [...ecols, col("born", "date")];
    const cells = [...ecells, { t: "null" } as Value];
    render(<InspectorPanel />);
    act(() =>
      useInspectorStore.setState({
        cell: {
          column: cols[1]!,
          value: cells[1]!,
          rowIndex: 0,
          source: "users",
          row: {
            columns: cols,
            cells,
            focused: 1,
            edit,
            bulk: { count: 2, mixed: new Set([cols.length - 1]), id: "x" },
          },
          fetch: null,
        },
      }),
    );
    fireEvent.pointerDown(screen.getByRole("button", { name: "born options" }), {
      button: 0,
      ctrlKey: false,
    });
    const menu = await screen.findByRole("menu");
    // Mixed values: Set NULL applies even though the first row is NULL.
    expect(within(menu).getByRole("menuitem", { name: "Set NULL" })).not.toHaveAttribute(
      "data-disabled",
    );
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Set NOW()" }));
    expect(edit).toHaveBeenCalledWith(cols.length - 1, {
      t: "other",
      v: { ty: "\u0000expr", text: "NOW()" },
    });
  });

  it("stages a single-line field on Enter, as a value of the column's kind", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    cmType("name", "Budi");
    expect(screen.getByText(/to stage/)).toBeInTheDocument();
    fireEvent.keyDown(box("name"), { key: "Enter", code: "Enter" });
    expect(edit).toHaveBeenCalledWith(idx("name"), { t: "text", v: "Budi" });

    fireEvent.change(box("id"), { target: { value: "9007199254740993" } });
    fireEvent.keyDown(box("id"), { key: "Enter", code: "Enter" });
    expect(edit).toHaveBeenLastCalledWith(idx("id"), { t: "bigInt", v: "9007199254740993" });
  });

  it("rejects invalid text with an inline error; Escape reverts", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    expect(box("age")).toHaveAttribute("placeholder", "NULL");
    fireEvent.change(box("age"), { target: { value: "abc" } });
    fireEvent.keyDown(box("age"), { key: "Enter", code: "Enter" });
    expect(edit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a whole number");
    expect(box("age")).toHaveAttribute("aria-invalid", "true");
    // Blur keeps the draft and its error instead of staging it.
    fireEvent.blur(box("age"));
    expect(edit).not.toHaveBeenCalled();
    expect(box("age")).toHaveValue("abc");

    fireEvent.keyDown(box("age"), { key: "Escape", code: "Escape" });
    expect(box("age")).toHaveValue("");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    fireEvent.change(box("age"), { target: { value: " 42 " } });
    fireEvent.blur(box("age"));
    expect(edit).toHaveBeenCalledWith(idx("age"), { t: "int", v: 42 });
  });

  it("a cleared nullable number means NULL; a cleared non-null one is an error", () => {
    const edit = vi.fn();
    const rowCells = [...ecells];
    rowCells[idx("age")] = { t: "int", v: 30 };
    render(<InspectorPanel />);
    showRow({ edit, cells: rowCells });
    fireEvent.change(box("age"), { target: { value: "" } });
    expect(box("age")).toHaveAttribute("placeholder", "NULL");
    fireEvent.keyDown(box("age"), { key: "Enter", code: "Enter" });
    expect(edit).toHaveBeenCalledWith(idx("age"), { t: "null" });

    fireEvent.change(box("id"), { target: { value: "" } });
    fireEvent.keyDown(box("id"), { key: "Enter", code: "Enter" });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a whole number");
  });

  it("multi-line and JSON fields: ↩ adds a line, ⌘↩ stages; invalid JSON is not staged", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    cmType("bio", "line 1\nline 2\nline 3");
    // ↩ is a line break in the CodeMirror box: nothing staged, the key is the editor's.
    fireEvent.keyDown(box("bio"), { key: "Enter", code: "Enter" });
    expect(edit).not.toHaveBeenCalled();
    expect(cmView("bio").state.doc.lines).toBe(4);
    cmType("bio", "line 1\nline 2\nline 3");
    fireEvent.keyDown(box("bio"), { key: "Enter", code: "Enter", ctrlKey: true });
    expect(edit).toHaveBeenCalledWith(idx("bio"), { t: "text", v: "line 1\nline 2\nline 3" });

    expect(cmView("doc").state.doc.toString()).toBe('{\n  "a": 1\n}');
    cmType("doc", '{"a": ');
    fireEvent.keyDown(box("doc"), { key: "Enter", code: "Enter", ctrlKey: true });
    expect(edit).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("alert")).toHaveTextContent(/Invalid JSON/);
    cmType("doc", '{"a": 2}');
    fireEvent.keyDown(box("doc"), { key: "Enter", code: "Enter", ctrlKey: true });
    expect(edit).toHaveBeenLastCalledWith(idx("doc"), { t: "json", v: '{"a": 2}' });
  });

  it("stages a long text draft when focus leaves its Find controls", async () => {
    const user = userEvent.setup();
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    const field = box("bio");
    const draft = "An edited first line\n" + "A wrapped last line ".repeat(24);
    act(() => field.focus());
    cmType("bio", draft);

    fireEvent.keyDown(field, { key: "f", code: "KeyF", ctrlKey: true });
    const find = screen.getByRole("textbox", { name: "Find" });
    act(() => find.focus());
    expect(edit).not.toHaveBeenCalled();

    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "bio options" })).toHaveFocus();
    expect(edit).toHaveBeenCalledExactlyOnceWith(idx("bio"), { t: "text", v: draft });
  });

  it("⌥↩ adds a line break to a one-line text field, which then needs ⌘↩", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    const name = box("name");
    act(() => cmView("name").dispatch({ selection: { anchor: 3 } }));
    fireEvent.keyDown(name, { key: "Enter", code: "Enter", altKey: true });
    expect(cmDoc("name")).toBe("Eko\n");
    // Now it spans lines: a plain ↩ is one more line break, ⌘↩ stages.
    fireEvent.keyDown(name, { key: "Enter", code: "Enter" });
    expect(edit).not.toHaveBeenCalled();
    expect(cmDoc("name")).toBe("Eko\n\n");
    fireEvent.keyDown(name, { key: "Enter", code: "Enter", ctrlKey: true });
    expect(edit).toHaveBeenCalledWith(idx("name"), { t: "text", v: "Eko\n\n" });
  });

  it("does not stage an unchanged field", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    cmType("name", "Ek");
    cmType("name", "Eko");
    fireEvent.keyDown(box("name"), { key: "Enter", code: "Enter" });
    cmType("doc", '{"a": 1}');
    cmType("doc", '{\n  "a": 1\n}');
    fireEvent.blur(box("doc"));
    expect(edit).not.toHaveBeenCalled();
  });

  it("picks bool values from a list", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    const active = screen.getByRole("combobox", { name: "active" });
    expect(
      within(active)
        .getAllByRole("option")
        .map((o) => o.textContent),
    ).toEqual(["true", "false"]);
    fireEvent.change(active, { target: { value: "false" } });
    expect(edit).toHaveBeenCalledWith(idx("active"), { t: "bool", v: false });
  });

  it("offers Set NULL / EMPTY / DEFAULT by column in the field menu", async () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    const open = async (name: string) => {
      fireEvent.keyDown(screen.getByRole("button", { name: `${name} options` }), {
        key: "Enter",
      });
      return screen.findByRole("menu");
    };
    let menu = await open("bio");
    expect(within(menu).getByRole("menuitem", { name: "Set NULL" })).toBeInTheDocument();
    expect(within(menu).getByRole("menuitem", { name: "Set DEFAULT" })).toBeInTheDocument();
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Set EMPTY" }));
    expect(edit).toHaveBeenLastCalledWith(idx("bio"), { t: "text", v: "" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    menu = await open("name");
    expect(within(menu).queryByRole("menuitem", { name: "Set NULL" })).not.toBeInTheDocument();
    expect(within(menu).queryByRole("menuitem", { name: "Set DEFAULT" })).not.toBeInTheDocument();
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    menu = await open("age");
    expect(within(menu).queryByRole("menuitem", { name: "Set EMPTY" })).not.toBeInTheDocument();
    // Already NULL.
    expect(within(menu).getByRole("menuitem", { name: "Set NULL" })).toHaveAttribute(
      "data-disabled",
    );
    fireEvent.keyDown(menu, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    menu = await open("id");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Set DEFAULT" }));
    expect(edit).toHaveBeenLastCalledWith(idx("id"), { t: "default" });
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());

    // A blob cannot be typed, but can be set to NULL.
    menu = await open("avatar");
    fireEvent.click(within(menu).getByRole("menuitem", { name: "Set NULL" }));
    expect(edit).toHaveBeenLastCalledWith(idx("avatar"), { t: "null" });
  });

  it("is read-only for generated columns, deleted rows and rows without `edit`", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    expect(box("slug")).toHaveAttribute("aria-readonly", "true");
    expect(placeholderOf("slug")).toBe("EMPTY");
    expect(screen.getByRole("button", { name: "Copy slug" })).toBeInTheDocument();
    expect(box("name")).not.toHaveAttribute("aria-readonly");

    showRow({ edit, status: "deleted" });
    expect(box("name")).toHaveAttribute("aria-readonly", "true");
    expect(screen.queryByRole("combobox", { name: "active" })).not.toBeInTheDocument();
    expect(box("active")).toHaveValue("true");

    showRow({});
    expect(box("name")).toHaveAttribute("aria-readonly", "true");
    expect(screen.queryByRole("button", { name: "name options" })).not.toBeInTheDocument();
    // Whatever reaches the read-only box is not a draft: nothing shows as pending or is staged.
    cmType("name", "x");
    fireEvent.blur(box("name"));
    expect(edit).not.toHaveBeenCalled();
    expect(screen.queryByText(/to stage/)).not.toBeInTheDocument();
  });

  it("highlights staged values and shows the re-published value", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    cmType("name", "Budi");
    fireEvent.keyDown(box("name"), { key: "Enter", code: "Enter" });
    const staged = [...ecells];
    staged[idx("name")] = { t: "text", v: "Budi" };
    showRow({ edit, cells: staged, changed: new Set([idx("name")]) });
    expect(cmDoc("name")).toBe("Budi");
    const wrapper = (name: string) =>
      box(name).closest<HTMLElement>('[data-testid="quick-look-code"]');
    expect(wrapper("name")).toHaveClass("bg-changed");
    expect(wrapper("bio")).not.toHaveClass("bg-changed");
  });

  it("keeps an explicitly viewed field when the same selected row is republished", () => {
    const edit = vi.fn();
    const identity = '["table-tab","pk:1"]';
    render(<InspectorPanel />);
    showRow({ edit, identity });
    fireEvent.click(screen.getByRole("button", { name: "Show avatar in the Cell view" }));
    expect(screen.getByText("bytea")).toBeInTheDocument();

    const updated = [...ecells];
    updated[idx("avatar")] = binaryText("Updated avatar");
    showRow({ edit, identity, cells: updated });
    expect(screen.getByTestId("cell-view-text")).toHaveTextContent("Updated avatar");

    // Another row can replace the one at the same visible position after filtering or paging.
    showRow({ edit, identity: '["table-tab","pk:2"]' });
    expect(screen.queryByTestId("cell-view-text")).not.toBeInTheDocument();
    expect(screen.getByText("Eko")).toBeInTheDocument();

    showRow({ edit, identity, cells: updated });
    expect(screen.queryByTestId("cell-view-text")).not.toBeInTheDocument();
  });

  it("stages a draft before a click elsewhere selects another row", () => {
    const edit = vi.fn();
    render(
      <>
        <InspectorPanel />
        <div data-testid="grid" />
      </>,
    );
    showRow({ edit });
    cmType("name", "Budi");
    const grid = screen.getByTestId("grid");
    grid.addEventListener("pointerdown", () => {
      // The grid re-targets the panel on pointerdown: the draft must already be staged.
      expect(edit).toHaveBeenCalledWith(idx("name"), { t: "text", v: "Budi" });
      const other = [...ecells];
      other[idx("name")] = { t: "text", v: "Eko" };
      useInspectorStore.setState({
        cell: {
          ...useInspectorStore.getState().cell!,
          rowIndex: 1,
          row: { columns: ecols, cells: other, focused: 1, edit },
        },
      });
    });
    act(() => {
      fireEvent.pointerDown(grid);
    });
    expect(edit).toHaveBeenCalledTimes(1);
    // The other row shows its own value; leaving the field stages nothing into it.
    expect(cmDoc("name")).toBe("Eko");
    fireEvent.blur(box("name"));
    expect(edit).toHaveBeenCalledTimes(1);
  });

  it("drops a draft when another row is published without a click", () => {
    const edit = vi.fn();
    render(<InspectorPanel />);
    showRow({ edit });
    fireEvent.change(box("age"), { target: { value: "7" } });
    showRow({ edit, rowIndex: 1 });
    expect(box("age")).toHaveValue("");
    fireEvent.blur(box("age"));
    expect(edit).not.toHaveBeenCalled();
  });

  it("preserves a focused Details draft when the same field is refreshed", () => {
    const edit = vi.fn();
    const identity = '["table-tab","pk:1"]';
    const original = [...ecells];
    original[idx("age")] = { t: "int", v: 30 };
    render(<InspectorPanel />);
    showRow({ edit, identity, cells: original });
    const field = box("age");
    field.focus();
    fireEvent.change(field, { target: { value: "42" } });

    const refreshed = [...original];
    refreshed[idx("age")] = { t: "int", v: 35 };
    showRow({ edit, identity, cells: refreshed });

    expect(field).toHaveFocus();
    expect(field).toHaveValue("42");
    fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
    expect(edit).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "This value changed while you were editing",
    );

    fireEvent.keyDown(field, { key: "Escape", code: "Escape" });
    expect(field).toHaveValue("35");
    expect(field).toHaveFocus();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.change(field, { target: { value: "43" } });
    fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
    expect(edit).toHaveBeenCalledExactlyOnceWith(idx("age"), { t: "int", v: 43 });
  });

  it("keeps an invalid Details draft in its workspace and stages a corrected draft before keyboard navigation", async () => {
    const previousTabs = useTabsStore.getState();
    const previousConnections = useConnectionsStore.getState();
    const previousUi = useUiStore.getState();
    const source = await ipc.connections.connect("p-local-pg");
    const other = await ipc.connections.connect("p-shop-mysql");
    const table = { schema: "public", name: "users" };
    const edit = vi.fn();
    const WorkspaceInspector = () => {
      useDefaultActions();
      return <InspectorPanel />;
    };

    try {
      useConnectionsStore.getState().add(source);
      useConnectionsStore.getState().add(other);
      useTabsStore.getState().openTable(other.connectionId, table);
      const sourceTab = useTabsStore.getState().openTable(source.connectionId, table);
      useConnectionsStore.getState().setActive(source.connectionId);
      useTabsStore.getState().activate(sourceTab);
      useUiStore.setState({ view: "workspace" });
      render(
        <KeyboardProvider>
          <WorkspaceInspector />
        </KeyboardProvider>,
      );
      const owner = {
        tabId: sourceTab,
        kind: "table" as const,
        connectionId: source.connectionId,
        database: source.currentDatabase,
      };
      showRow({ edit, owner });
      const age = box("age");
      age.focus();
      const nextWorkspace = (target: HTMLElement) =>
        fireEvent.keyDown(target, {
          key: "}",
          code: "BracketRight",
          ctrlKey: true,
          shiftKey: true,
        });

      fireEvent.change(age, { target: { value: "invalid age" } });
      expect(nextWorkspace(age)).toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe(source.connectionId);
      expect(age).toHaveValue("invalid age");
      expect(age).toHaveFocus();
      expect(age).toHaveAttribute("aria-invalid", "true");
      expect(edit).not.toHaveBeenCalled();

      fireEvent.change(age, { target: { value: "42" } });
      act(() => {
        expect(nextWorkspace(age)).toBe(false);
        fireEvent.blur(age);
      });
      expect(useConnectionsStore.getState().activeId).toBe(other.connectionId);
      expect(edit).toHaveBeenCalledExactlyOnceWith(idx("age"), { t: "int", v: 42 });
      expect(screen.getByText("Select a cell to inspect its row.")).toBeInTheDocument();

      expect(nextWorkspace(document.body)).toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe(source.connectionId);
      const staged = [...ecells];
      staged[idx("age")] = { t: "int", v: 42 };
      showRow({ edit, owner, cells: staged, changed: new Set([idx("age")]) });
      expect(box("age")).toHaveValue("42");
      expect(edit).toHaveBeenCalledTimes(1);
    } finally {
      act(() => {
        useTabsStore.setState(previousTabs);
        useConnectionsStore.setState(previousConnections);
        useUiStore.setState(previousUi);
      });
      await ipc.connections.disconnect(source.connectionId);
      await ipc.connections.disconnect(other.connectionId);
    }
  });

  it("validates a Details draft before hiding and reopening the panel without staging an unrelated grid draft", async () => {
    const user = userEvent.setup();
    const previousTabs = useTabsStore.getState();
    const previousConnections = useConnectionsStore.getState();
    const previousUi = useUiStore.getState();
    const source = await ipc.connections.connect("p-local-pg");
    const edit = vi.fn();
    const gridStage = vi.fn(() => false);
    let unregisterGridDraft: (() => void) | undefined;
    const WorkspaceInspector = () => {
      useDefaultActions();
      const open = useUiStore((s) => s.inspectorOpen);
      return open ? <InspectorPanel /> : null;
    };

    try {
      useConnectionsStore.getState().add(source);
      const tabId = useTabsStore
        .getState()
        .openTable(source.connectionId, { schema: "public", name: "users" });
      unregisterGridDraft = registerWindowWork(() => [
        { id: "grid-draft", title: "Grid edit", count: 1, tabId, stage: gridStage },
      ]);
      useUiStore.setState({ view: "workspace", inspectorOpen: true });
      render(
        <KeyboardProvider>
          <WorkspaceInspector />
        </KeyboardProvider>,
      );
      const owner = {
        tabId,
        kind: "table" as const,
        connectionId: source.connectionId,
        database: source.currentDatabase,
      };
      showRow({ edit, owner });
      const age = box("age");
      age.focus();
      fireEvent.change(age, { target: { value: "invalid age" } });
      const toggle = (target: HTMLElement) =>
        fireEvent.keyDown(target, { key: "I", code: "KeyI", ctrlKey: true, shiftKey: true });

      expect(toggle(age)).toBe(false);
      expect(useUiStore.getState().inspectorOpen).toBe(true);
      expect(age).toHaveValue("invalid age");
      expect(age).toHaveFocus();
      expect(age).toHaveAttribute("aria-invalid", "true");
      expect(edit).not.toHaveBeenCalled();
      expect(gridStage).not.toHaveBeenCalled();

      for (const [role, name] of [
        ["menuitem", /Close Row Details/],
        ["menuitemradio", "Cell View"],
      ] as const) {
        const options = screen.getByRole("button", { name: "Details options" });
        await user.click(options);
        await user.click(await screen.findByRole(role, { name }));
        await waitFor(() => expect(options).toHaveAttribute("aria-expanded", "false"));
        expect(useUiStore.getState().inspectorOpen).toBe(true);
        expect(age).toHaveValue("invalid age");
        await waitFor(() => expect(age).toHaveFocus());
      }

      fireEvent.change(age, { target: { value: "42" } });
      expect(toggle(age)).toBe(false);
      expect(useUiStore.getState().inspectorOpen).toBe(false);
      expect(screen.queryByRole("textbox", { name: "age" })).not.toBeInTheDocument();
      expect(edit).toHaveBeenCalledExactlyOnceWith(idx("age"), { t: "int", v: 42 });
      expect(gridStage).not.toHaveBeenCalled();

      expect(toggle(document.body)).toBe(false);
      expect(useUiStore.getState().inspectorOpen).toBe(true);
      const staged = [...ecells];
      staged[idx("age")] = { t: "int", v: 42 };
      showRow({ edit, owner, cells: staged });
      expect(box("age")).toHaveValue("42");
    } finally {
      unregisterGridDraft?.();
      act(() => {
        useTabsStore.setState(previousTabs);
        useConnectionsStore.setState(previousConnections);
        useUiStore.setState(previousUi);
      });
      await ipc.connections.disconnect(source.connectionId);
    }
  });

  it("aborts a JSON editor when a different editable row replaces the same visible position", async () => {
    const firstEdit = vi.fn();
    const replacementEdit = vi.fn();
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    let closeSignal: AbortSignal | undefined;
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation((_spec, signal) => {
      closeSignal = signal;
      return new Promise((resolve) => {
        finish = resolve;
      });
    });
    render(<InspectorPanel />);
    showRow({ edit: firstEdit, identity: '["tab-1","pk:1"]' });
    fireEvent.pointerDown(screen.getByRole("button", { name: "doc options" }), { button: 0 });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit JSON…" }));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());

    // The row index, source, and JSON cell value are identical after a page or tab change.
    showRow({ edit: replacementEdit, identity: '["tab-1","pk:2"]' });
    await act(async () => finish({ buttonId: "save", values: { json: '{"onlyForRowOne":true}' } }));

    expect(firstEdit).not.toHaveBeenCalled();
    expect(replacementEdit).not.toHaveBeenCalled();
    expect(closeSignal?.aborted).toBe(true);
  });

  it("⌘S in a field stages it first, then commits the tab once", async () => {
    const order: string[] = [];
    const edit = vi.fn(() => {
      order.push("edit");
    });
    const commit = vi.fn(() => {
      order.push("commit");
    });
    const off = actions.register("grid.commit", commit);
    try {
      render(
        <KeyboardProvider>
          <InspectorPanel />
        </KeyboardProvider>,
      );
      showRow({ edit });
      cmType("name", "Budi");
      const notPrevented = fireEvent.keyDown(box("name"), {
        key: "s",
        code: "KeyS",
        ctrlKey: true,
      });
      expect(notPrevented).toBe(false);
      await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
      expect(order).toEqual(["edit", "commit"]);
      expect(edit).toHaveBeenCalledWith(idx("name"), { t: "text", v: "Budi" });

      // An invalid draft blocks the commit.
      fireEvent.change(box("age"), { target: { value: "x" } });
      fireEvent.keyDown(box("age"), { key: "s", code: "KeyS", ctrlKey: true });
      await new Promise((r) => setTimeout(r, 5));
      expect(commit).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  it.each([
    { name: "name", draft: "Budi", value: { t: "text", v: "Budi" }, change: "workspace" },
    { name: "age", draft: "42", value: { t: "int", v: 42 }, change: "workspace" },
    { name: "age", draft: "42", value: { t: "int", v: 42 }, change: "database" },
    { name: "name", draft: "Budi", value: { t: "text", v: "Budi" }, change: "tab view" },
    { name: "name", draft: "Budi", value: { t: "text", v: "Budi" }, change: "focus round trip" },
  ] as const)(
    "⌘S in $name stages the origin edit and skips the commit after a $change transition",
    async ({ name, draft, value, change }) => {
      const previousTabs = useTabsStore.getState();
      const previousConnections = useConnectionsStore.getState();
      const source = await ipc.connections.connect("p-local-pg");
      const other = await ipc.connections.connect("p-shop-mysql");
      const table = { schema: "public", name: "users" };
      const edit = vi.fn();
      const committedConnections: Array<string | null> = [];
      const commit = vi.fn(() => {
        committedConnections.push(useConnectionsStore.getState().activeId);
      });
      const unregisterCommit = actions.register("grid.commit", commit);
      const connect = (id: string, connectionId: string) => {
        useTabsStore.getState().activate(id);
        useConnectionsStore.getState().setActive(connectionId);
      };
      const pressSave = () =>
        fireEvent.keyDown(box(name), { key: "s", code: "KeyS", ctrlKey: true });
      const typeDraft = () =>
        name === "name"
          ? cmType(name, draft)
          : fireEvent.change(box(name), { target: { value: draft } });
      const flushCommit = () => act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));

      try {
        useConnectionsStore.getState().add(source);
        useConnectionsStore.getState().add(other);
        const otherTab = useTabsStore.getState().openTable(other.connectionId, table);
        const sourceTab = useTabsStore.getState().openTable(source.connectionId, table);
        connect(sourceTab, source.connectionId);
        render(
          <KeyboardProvider>
            <InspectorPanel />
          </KeyboardProvider>,
        );
        showRow({
          edit,
          owner: {
            tabId: sourceTab,
            kind: "table",
            connectionId: source.connectionId,
            database: source.currentDatabase,
          },
        });

        typeDraft();
        expect(pressSave()).toBe(false);
        expect(edit).toHaveBeenCalledExactlyOnceWith(idx(name), value);
        await flushCommit();
        expect(commit).toHaveBeenCalledTimes(1);
        expect(committedConnections).toEqual([source.connectionId]);

        edit.mockClear();
        commit.mockClear();
        typeDraft();
        expect(pressSave()).toBe(false);
        expect(edit).toHaveBeenCalledExactlyOnceWith(idx(name), value);
        act(() => {
          if (change === "database")
            useConnectionsStore.getState().setInfo({ ...source, currentDatabase: "replacement" });
          else if (change === "tab view") useTabsStore.getState().setView(sourceTab, "structure");
          else connect(otherTab, other.connectionId);
        });
        expect(screen.getByText("Select a cell to inspect its row.")).toBeInTheDocument();
        if (change === "focus round trip") {
          act(() => connect(sourceTab, source.connectionId));
          expect(box(name)).toBeInTheDocument();
        }
        await flushCommit();
        expect(commit).not.toHaveBeenCalled();
      } finally {
        unregisterCommit();
        act(() => {
          useTabsStore.setState(previousTabs);
          useConnectionsStore.setState(previousConnections);
        });
        await ipc.connections.disconnect(source.connectionId);
        await ipc.connections.disconnect(other.connectionId);
      }
    },
  );

  it("⌘S in a JSON (CodeMirror) field stages it first, then commits the tab once", async () => {
    const order: string[] = [];
    const edit = vi.fn(() => {
      order.push("edit");
    });
    const commit = vi.fn(() => {
      order.push("commit");
    });
    const querySave = vi.fn();
    const off = [
      actions.register("grid.commit", commit),
      actions.register("query.save", querySave),
    ];
    try {
      render(
        <KeyboardProvider>
          <InspectorPanel />
        </KeyboardProvider>,
      );
      showRow({ edit });
      cmType("doc", '{"a": 7}');
      const notPrevented = fireEvent.keyDown(box("doc"), {
        key: "s",
        code: "KeyS",
        ctrlKey: true,
      });
      expect(notPrevented).toBe(false);
      await waitFor(() => expect(commit).toHaveBeenCalledTimes(1));
      expect(order).toEqual(["edit", "commit"]);
      expect(edit).toHaveBeenCalledWith(idx("doc"), { t: "json", v: '{"a": 7}' });
      // The field is not the SQL editor: ⌘S does not save a query file from it.
      expect(querySave).not.toHaveBeenCalled();

      // A broken draft stages nothing and blocks the commit.
      cmType("doc", "{oops");
      fireEvent.keyDown(box("doc"), { key: "s", code: "KeyS", ctrlKey: true });
      await new Promise((r) => setTimeout(r, 5));
      expect(commit).toHaveBeenCalledTimes(1);
      expect(edit).toHaveBeenCalledTimes(1);
    } finally {
      off.forEach((f) => f());
    }
  });

  it("Escape in a JSON field reverts the draft, and then goes back to the grid", () => {
    render(
      <>
        <InspectorPanel />
        <div data-scope="grid" tabIndex={0} data-testid="grid" />
      </>,
    );
    showRow({ edit: vi.fn() });
    cmType("doc", '{"a": 9}');
    fireEvent.keyDown(box("doc"), { key: "Escape", code: "Escape" });
    expect(cmView("doc").state.doc.toString()).toBe('{\n  "a": 1\n}');
    expect(screen.getByTestId("grid")).not.toHaveFocus();
    fireEvent.keyDown(box("doc"), { key: "Escape", code: "Escape" });
    expect(screen.getByTestId("grid")).toHaveFocus();
  });

  it("Escape in an unchanged field goes back to the grid", () => {
    render(
      <>
        <InspectorPanel />
        <div data-scope="grid" tabIndex={0} data-testid="grid" />
      </>,
    );
    showRow({ edit: vi.fn() });
    box("name").focus();
    fireEvent.keyDown(box("name"), { key: "Escape", code: "Escape" });
    expect(screen.getByTestId("grid")).toHaveFocus();
  });

  it.each(["a split workspace", "appended results"])(
    "Escape returns to the active grid in %s",
    (layout) => {
      const props = { columns: ecols, rowCount: 0, getRow: () => undefined };
      const firstGrid = (
        <div data-testid="first-grid">
          <DataGrid {...props} />
        </div>
      );
      const activeGrid = (
        <div data-testid="active-grid">
          <DataGrid {...props} active />
        </div>
      );
      render(
        <>
          {layout === "a split workspace" ? (
            <>
              <div data-slot="tab-group">{firstGrid}</div>
              <div data-slot="tab-group" data-focused="true">
                {activeGrid}
              </div>
            </>
          ) : (
            <div data-slot="appended-results">
              {firstGrid}
              {activeGrid}
            </div>
          )}
          <InspectorPanel />
        </>,
      );
      showRow({ edit: vi.fn() });
      const field = box("name");
      field.focus();
      fireEvent.keyDown(field, { key: "Escape", code: "Escape" });

      expect(screen.getByTestId("active-grid").querySelector('[data-scope="grid"]')).toHaveFocus();
    },
  );
});
