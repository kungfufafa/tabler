import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetCommitStore } from "@/features/commit/store";
import { CommitTestHost } from "@/features/commit/testHost";
import { commitWorkspace } from "@/features/commit/workspace";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import {
  filterMemoryKey,
  recallFilters,
  rememberFilters,
  resetFilterMemoryForTests,
} from "@/features/table-tab/filterMemory";
import { TabContent } from "@/features/tabs/TabContent";
import { capsOf } from "@/lib/caps";
import { ipc, type DdlOp, type TableRef } from "@/lib/ipc";
import { resetMockDdl } from "@/lib/ipc/mock/ddl";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { getEditorState } from "@/features/editor/editorStates";
import { EditorView } from "@codemirror/view";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore, type Tab } from "@/stores/tabs";
import { getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { useColumnSelectionStore } from "./columnSelection";
import { ddlKey } from "./invalidate";
import { useStructureStore } from "./store";
import { StructureTab } from "./StructureTab";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));

// CodeMirror measures text ranges, which jsdom does not lay out.
if (!Range.prototype.getClientRects) {
  const empty = () => ({ length: 0, item: () => null, [Symbol.iterator]: [][Symbol.iterator] });
  Range.prototype.getClientRects = empty as unknown as Range["getClientRects"];
  Range.prototype.getBoundingClientRect = () => new DOMRect();
}
vi.mock("sonner", () => ({ toast }));

async function setup(
  profileId = "p-local-pg",
  table: TableRef = { schema: "public", name: "users" },
  {
    keyboard = false,
    preview = false,
    followActive = false,
  }: { keyboard?: boolean; preview?: boolean; followActive?: boolean } = {},
) {
  const info = await ipc.connections.connect(profileId);
  useConnectionsStore.getState().add(info);
  const id = useTabsStore.getState().openTable(info.connectionId, table, "structure", { preview });
  const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
    Tab,
    { kind: "structure" }
  >;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = (
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        {/* Where focus sits while the metadata loads (e.g. the sidebar row that opened it). */}
        <button type="button" data-scope="sidebar">
          sidebar row
        </button>
        {followActive ? <TabContent /> : <StructureTab tab={tab} />}
        <CommitTestHost />
        <InspectorPanel />
      </TooltipProvider>
    </QueryClientProvider>
  );
  render(keyboard ? <KeyboardProvider>{tree}</KeyboardProvider> : tree);
  screen.getByRole("button", { name: "sidebar row" }).focus();
  await screen.findByRole("region", { name: "Columns" });
  const ops = () => useStructureStore.getState().byTab[id]?.ops ?? [];
  const current = () => useTabsStore.getState().tabs.find((t) => t.id === id)!;
  return { id, ops, current, connectionId: info.connectionId, qc };
}

const cell = (key: string) => {
  const el = document.querySelector<HTMLInputElement>(`[data-cell-key="${key}"]`);
  if (!el) throw new Error(`no cell ${key}`);
  return el;
};

function type(input: HTMLInputElement, value: string) {
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value } });
  fireEvent.keyDown(input, { key: "Enter" });
}

/**
 * The workspace's Preview SQL sheet (⌘S / ⇧⌘P with staged structure): the structure section of
 * the table `title`, once its statements are listed.
 */
async function structureSection(title = "users") {
  const sheet = await screen.findByRole("dialog", { name: "Preview Changes" });
  const section = await within(sheet).findByRole("region", { name: `Structure ${title}` });
  await waitFor(() => expect(section).toHaveTextContent(/[A-Z]{3,}/));
  return { sheet, section };
}

/** Presses the sheet's Commit. */
const commitSheet = (sheet: HTMLElement) =>
  fireEvent.click(within(sheet).getByRole("button", { name: /^Commit/ }));

beforeEach(() => {
  resetFilterMemoryForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  useStructureStore.setState({ byTab: {} });
  useColumnSelectionStore.setState({ selection: null });
  resetPrefsForTests();
  resetCommitStore();
});

afterEach(() => {
  resetMockDdl();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

describe("StructureTab", () => {
  it("updates structure controls and review actions with the UI language", async () => {
    await setup("p-local-pg", { schema: "public", name: "posts" });
    act(() => resetPrefsForTests({ ...getPrefs(), uiLanguage: "id" }));
    const bar = screen.getByRole("toolbar", { name: "Struktur tabel" });
    expect(within(bar).getByRole("textbox", { name: "Cari kolom" })).toBeVisible();
    expect(within(bar).getByRole("button", { name: "Indeks" })).toBeVisible();
    expect(screen.getByRole("group", { name: "Tabel" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Kolom" })).toBeVisible();
    expect(screen.getByRole("region", { name: "Indeks" })).toBeVisible();
    const views = within(bar).getByRole("radiogroup", { name: "Tampilan tabel" });
    expect(within(views).getByRole("radio", { name: "Struktur" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    expect(bar).toHaveTextContent("9 kolom · 1 indeks · 1 kunci asing");
    type(cell("c:title:name"), "headline");
    expect(bar).toHaveTextContent("1 perubahan");
    expect(within(bar).getByRole("button", { name: "Tinjau dan terapkan" })).toBeVisible();
    expect(within(bar).getByRole("button", { name: "Urungkan perubahan terakhir" })).toBeEnabled();
    act(() => resetPrefsForTests({ ...getPrefs(), uiLanguage: "en-US" }));
    expect(screen.getByRole("toolbar", { name: "Table structure" })).toBeVisible();
  });

  it("refreshes read-only metadata only after clearing the server cache", async () => {
    const connect = ipc.connections.connect;
    const capability = vi
      .spyOn(ipc.connections, "connect")
      .mockImplementationOnce(async (...args) => {
        const info = await connect(...args);
        return { ...info, capabilities: { ...capsOf(info), dialect: "redshift" } };
      });
    let release!: () => void;
    let cacheCleared = false;
    const cacheInvalidation = new Promise<void>((resolve) => (release = resolve));
    const invalidate = vi.spyOn(ipc.schema, "invalidate").mockImplementation(async () => {
      await cacheInvalidation;
      cacheCleared = true;
    });
    const table = ipc.schema.table;
    const read = vi.spyOn(ipc.schema, "table").mockImplementation(async (...args) => ({
      ...(await table(...args)),
      comment: cacheCleared ? "Current remote description" : "Previously cached description",
    }));
    try {
      await setup();
      expect(screen.getByText(/Previously cached description/)).toBeInTheDocument();
      const refresh = screen.getByRole("button", { name: "Refresh" });
      refresh.focus();
      await act(async () => fireEvent.click(refresh));
      expect(invalidate).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledTimes(1);
      expect(refresh).toHaveAttribute("aria-disabled", "true");
      expect(refresh).toHaveFocus();

      fireEvent.click(refresh);
      expect(invalidate).toHaveBeenCalledTimes(1);
      await act(async () => release());
      expect(await screen.findByText(/Current remote description/)).toBeInTheDocument();
      expect(read).toHaveBeenCalledTimes(2);
      expect(refresh).toHaveFocus();

      invalidate.mockRejectedValueOnce(new Error("Connection closed before refresh"));
      fireEvent.click(refresh);
      await waitFor(() =>
        expect(toast.error).toHaveBeenCalledWith("Could not refresh the table", {
          description: "Connection closed before refresh",
        }),
      );
      expect(read).toHaveBeenCalledTimes(2);
      expect(refresh).not.toHaveAttribute("aria-disabled", "true");

      fireEvent.click(refresh);
      await waitFor(() => expect(read).toHaveBeenCalledTimes(3));
      expect(invalidate).toHaveBeenCalledTimes(3);
    } finally {
      release();
      read.mockRestore();
      invalidate.mockRestore();
      capability.mockRestore();
    }
  });

  it("lists columns, indexes, foreign keys and (Triggers button) triggers", async () => {
    await setup("p-local-pg", { schema: "public", name: "posts" });
    expect(cell("c:user_id:name").value).toBe("user_id");
    expect(cell("i:posts_pkey:name").value).toBe("posts_pkey");
    expect(screen.getByText("posts_user_id_fkey")).toBeInTheDocument();
    // The foreign_key cell names the referenced table.
    expect(cell("c:user_id:foreignKey")).toHaveTextContent("users(id)");
    // TablePlus's PostgreSQL grid columns.
    const heads = within(screen.getByRole("region", { name: "Columns" }))
      .getAllByRole("columnheader")
      .map((h) => h.textContent);
    expect(heads.slice(1, -1)).toEqual([
      "column_name",
      "data_type",
      "is_nullable",
      "check",
      "column_default",
      "foreign_key",
      "comment",
    ]);
    expect(screen.queryByRole("region", { name: "Triggers" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Triggers" }));
    const triggers = screen.getByRole("region", { name: "Triggers" });
    expect(within(triggers).getByText("posts_set_updated_at")).toBeInTheDocument();
    expect(within(triggers).getByText(/EXECUTE FUNCTION set_updated_at\(\)/)).toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Columns" })).toBeNull();
  });

  it("stages a rename, reviews it (⇧⌘P) and applies it", async () => {
    const { connectionId, id, ops } = await setup();
    const info = useConnectionsStore.getState().byId[connectionId]!.info;
    const key = filterMemoryKey(info.profileId, info.currentDatabase, {
      schema: "public",
      name: "users",
    });
    const draft = {
      rows: [newFilterRow("nickname", "contains", "qa")],
      conjunction: "and" as const,
    };
    useTableTabsStore.getState().ensure(id, { filterDraft: draft, filtersVisible: true });
    rememberFilters(key, { draft, filters: [], conjunction: "and", visible: true });
    type(cell("c:nickname:name"), "nick");
    expect(ops()).toEqual([
      {
        op: "renameColumn",
        table: { schema: "public", name: "users" },
        name: "nickname",
        newName: "nick",
      },
    ]);
    expect(cell("c:nickname:name").value).toBe("nick");
    expect(cell("c:nickname:name").closest("td")).toHaveClass("bg-changed");
    expect(screen.getByText("1 change")).toBeInTheDocument();

    await act(() => actions.run("grid.preview"));
    const { sheet, section } = await structureSection();
    expect(section).toHaveTextContent(
      'ALTER TABLE "public"."users" RENAME COLUMN "nickname" TO "nick"',
    );
    expect(screen.getByText(/run in a single transaction/)).toBeInTheDocument();

    commitSheet(sheet);
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(ops()).toEqual([]);
    await waitFor(() => expect(cell("c:nick:name").value).toBe("nick"));
    expect(cell("c:nick:name").closest("td")).not.toHaveClass("bg-changed");
    await waitFor(() => expect(screen.queryByText("Preview Changes")).not.toBeInTheDocument());
    expect(useTableTabsStore.getState().slices[id]?.filterDraft?.rows[0]).toMatchObject({
      column: "nick",
      value: "qa",
    });
    expect(recallFilters(key)?.draft).toEqual(useTableTabsStore.getState().slices[id]?.filterDraft);
  });

  it("shows the failed statement and keeps the staged ops when apply fails", async () => {
    const { ops } = await setup();
    type(cell("c:bio:dataType"), "nosuchtype");
    await act(() => actions.run("grid.preview"));
    const { sheet } = await structureSection();
    commitSheet(sheet);
    const failed = await screen.findByText('type "nosuchtype" does not exist');
    // The failing part of the sheet carries the error, with the statement and "reverted".
    const alert = failed.closest('[role="alert"]')!;
    expect(alert).toHaveTextContent(/Statement 1: ALTER TABLE/);
    expect(alert).toHaveTextContent("All changes were reverted.");
    expect(ops()).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("pauses structure editing and undo during apply, then restores editing after failure", async () => {
    const { connectionId, ops } = await setup();
    resetPrefsForTests({ ...getPrefs(), confirmCommit: false });
    type(cell("c:nickname:name"), "nick");
    let reject!: (error: Error) => void;
    const apply = vi.spyOn(ipc.workspace, "apply").mockImplementationOnce(
      () =>
        new Promise((_resolve, fail) => {
          reject = fail;
        }),
    );
    let commit!: Promise<boolean>;
    act(() => {
      commit = commitWorkspace(connectionId);
    });
    try {
      await waitFor(() => expect(apply).toHaveBeenCalledOnce());
      expect(screen.getByText("Wait for the commit to finish")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Undo last change" })).toBeDisabled();
      expect(actions.has("grid.undo")).toBe(false);
      expect(ops()).toMatchObject([{ op: "renameColumn", newName: "nick" }]);
    } finally {
      await act(async () => {
        reject(new Error("offline"));
        await commit;
      });
      apply.mockRestore();
    }
    const review = await screen.findByRole("dialog", { name: "Preview Changes" });
    const notice = within(review).getByRole("alert");
    expect(notice).toHaveTextContent("Check the database before retrying");
    expect(notice).toHaveTextContent("offline");
    fireEvent.click(within(review).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(review).not.toBeInTheDocument());

    expect(screen.getByRole("button", { name: "Undo last change" })).toBeEnabled();
    expect(cell("c:nickname:name")).not.toHaveAttribute("readonly");
    expect(cell("c:nickname:name").value).toBe("nick");
    await act(() => actions.run("grid.undo"));
    expect(ops()).toEqual([]);
  });

  it("⌘S inside a cell commits the cell's edit first, then the workspace", async () => {
    // The commit plans the workspace (it applies right away, or opens the review first with
    // "Confirm before commit"): the edit is in the plan whichever it does.
    const planned = vi.spyOn(ipc.workspace, "preview");
    await setup();
    const input = cell("c:balance:defaultExpr");
    fireEvent.focus(input);
    fireEvent.change(input, { target: { value: "" } });
    await act(async () => {
      fireEvent.keyDown(input, { key: "s", metaKey: true });
    });
    await waitFor(() => expect(planned).toHaveBeenCalled(), { timeout: 10_000 });
    expect(planned.mock.calls[0]![1]).toEqual([
      {
        kind: "ddl",
        table: { schema: "public", name: "users" },
        ops: [
          {
            op: "alterColumnDefault",
            table: { schema: "public", name: "users" },
            name: "balance",
            defaultExpr: null,
          },
        ],
      },
    ]);
  });

  it("reads back a committed SQLite column without manual Refresh", async () => {
    const table = { schema: "main", name: "tags" };
    const { connectionId, ops } = await setup("p-sample-sqlite", table);
    const read = vi.spyOn(ipc.schema, "table");
    vi.spyOn(ipc.schema, "invalidate").mockRejectedValueOnce(new Error("Invalidate failed"));
    await act(() => actions.run("grid.new-row"));
    expect(cell("n:0:name").value).toBe("column_1");

    await act(() => actions.run("grid.preview"));
    const { sheet, section } = await structureSection("tags");
    expect(section).toHaveTextContent("ADD COLUMN");
    commitSheet(sheet);

    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(read).toHaveBeenCalledWith(connectionId, table, true);
    expect(ops()).toEqual([]);
    expect(cell("c:column_1:name").closest("tr")).not.toHaveClass("bg-inserted");
  });

  it("adds a column (⌘N), drops another, undoes and discards", async () => {
    const { ops } = await setup();
    await act(() => actions.run("grid.new-row"));
    const name = cell("n:0:name");
    expect(name.value).toBe("column_1");
    expect(name.closest("tr")).toHaveClass("bg-inserted");
    await waitFor(() => expect(document.activeElement).toBe(name));

    const row = cell("c:bio:name").closest("tr")!;
    fireEvent.click(within(row).getByRole("button", { name: "Drop column" }));
    expect(row).toHaveAttribute("data-status", "dropped");
    expect(row).toHaveClass("bg-deleted");
    expect(ops().map((o) => o.op)).toEqual(["addColumn", "dropColumn"]);

    await act(() => actions.run("grid.undo"));
    expect(ops().map((o) => o.op)).toEqual(["addColumn"]);
    await act(() => actions.run("grid.discard"));
    expect(ops()).toEqual([]);
    expect(document.querySelector('[data-cell-key="n:0:name"]')).toBeNull();
  });

  it("SQLite: warns about the table rebuild and hides comments", async () => {
    const { ops } = await setup("p-sample-sqlite", { schema: "main", name: "tags" });
    expect(screen.queryByRole("columnheader", { name: "comment" })).not.toBeInTheDocument();
    // is_nullable is keyboard-first: Y / N set it.
    const nullable = screen.getByRole("button", { name: "name nullable" });
    expect(nullable).toHaveTextContent("NO");
    fireEvent.keyDown(nullable, { key: "y" });
    expect(ops()).toEqual([
      {
        op: "alterColumnNullable",
        table: { schema: "main", name: "tags" },
        name: "name",
        nullable: true,
      },
    ]);
    await act(() => actions.run("grid.preview"));
    await structureSection("tags");
    expect(await screen.findByText(/rebuilt from introspected metadata/)).toBeInTheDocument();
    expect(screen.getByText(/run one by one/)).toBeInTheDocument();
  });

  it("takes keyboard focus once uncached metadata loads, so ⌘I reaches the grid", async () => {
    const { ops } = await setup(
      "p-local-pg",
      { schema: "public", name: "users" },
      { keyboard: true },
    );
    const root = document.querySelector<HTMLElement>("[data-scope='grid']");
    await waitFor(() => expect(document.activeElement).toBe(root));
    // ⌘I twice (⌘N is "New connection", as in TablePlus).
    for (const key of ["i", "i"]) {
      // The added column's name input takes focus (grid-edit scope: no new column from there).
      root!.focus();
      await act(async () => {
        fireEvent.keyDown(document.activeElement!, {
          key,
          code: `Key${key.toUpperCase()}`,
          [isMac ? "metaKey" : "ctrlKey"]: true,
        });
      });
    }
    expect(ops().map((o) => o.op)).toEqual(["addColumn", "addColumn"]);
  });

  it("switches the tab to its data view (bottom switch, ⌃⌘[)", async () => {
    const { current } = await setup();
    const bar = screen.getByRole("toolbar", { name: "Table structure" });
    const switcher = within(bar).getByRole("radiogroup", { name: "Table view" });
    expect(within(switcher).getByRole("radio", { name: "Structure" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(switcher).getByRole("radio", { name: "Data" }));
    expect(current().kind).toBe("table");

    act(() => useTabsStore.getState().setView(current().id, "structure"));
    await act(() => actions.run("view.data"));
    expect(current().kind).toBe("table");
  });

  it("the bottom bar holds + Column, + Index, the search, the summary and the staged changes", async () => {
    const { ops } = await setup("p-local-pg", { schema: "public", name: "posts" });
    const bar = screen.getByRole("toolbar", { name: "Table structure" });
    expect(bar).toHaveTextContent("9 columns · 1 index · 1 foreign key");
    for (const name of ["Column", "Index", "Open in SQL", "Refresh"])
      expect(within(bar).getByRole("button", { name })).toBeInTheDocument();
    expect(within(bar).getByRole("textbox", { name: "Search columns" })).toBeInTheDocument();
    expect(within(bar).queryByRole("button", { name: "Review and apply" })).toBeNull();

    type(cell("c:title:name"), "headline");
    expect(within(bar).getByText("1 change")).toBeInTheDocument();
    expect(within(bar).getByRole("button", { name: "Undo last change" })).toBeEnabled();
    fireEvent.click(within(bar).getByRole("button", { name: "Review and apply" }));
    const { section } = await structureSection("posts");
    expect(section).toHaveTextContent(/RENAME COLUMN/);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Preview Changes")).toBeNull());
    fireEvent.click(within(bar).getByRole("button", { name: "Discard all changes" }));
    expect(ops()).toEqual([]);
    expect(within(bar).queryByText("1 change")).toBeNull();
  });

  it("pins a preview tab once a change is staged", async () => {
    const { current } = await setup(
      "p-local-pg",
      { schema: "public", name: "users" },
      {
        preview: true,
      },
    );
    expect(current()).toMatchObject({ preview: true });
    type(cell("c:nickname:name"), "nick");
    await waitFor(() => expect(current()).not.toHaveProperty("preview"));
  });

  it("a refused name keeps what was typed, marked, until it is fixed or reverted", async () => {
    const { ops } = await setup();
    const input = cell("c:nickname:name");
    input.focus();
    fireEvent.change(input, { target: { value: "email" } });
    // ↑/↓ commits once (one toast) and stays on the refused cell instead of moving on
    fireEvent.keyDown(input, { key: "ArrowDown" });
    expect(document.activeElement).toBe(input);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith("A column named “email” already exists");
    expect(ops()).toEqual([]);
    expect(input).toHaveValue("email");
    expect(input).toHaveAttribute("aria-invalid", "true");
    // Enter refuses it again, still without throwing the text away
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toHaveValue("email");
    // the next keystroke clears the mark; Escape goes back to the stored name
    fireEvent.change(input, { target: { value: "emails" } });
    expect(input).not.toHaveAttribute("aria-invalid");
    fireEvent.keyDown(input, { key: "Escape" });
    expect(input).toHaveValue("nickname");
  });

  it.each(["Escape", "ArrowDown"] as const)(
    "leaves %s to the IME while a column name is being composed",
    async (key) => {
      const { ops } = await setup(
        "p-local-pg",
        { schema: "public", name: "users" },
        { keyboard: true },
      );
      const input = cell("c:nickname:name");
      act(() => input.focus());
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: "なまえ" } });

      const allowedDefault = fireEvent.keyDown(input, { key, isComposing: true });
      expect(ops()).toEqual([]);
      expect(input).toHaveFocus();
      expect(input).toHaveValue("なまえ");
      expect(allowedDefault).toBe(true);

      fireEvent.compositionEnd(input, { data: "名前" });
      fireEvent.change(input, { target: { value: "名前" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(ops()).toEqual([
        expect.objectContaining({ op: "renameColumn", name: "nickname", newName: "名前" }),
      ]);
    },
  );

  it("MySQL: a new column offers no auto increment box (ADD COLUMN cannot key it)", async () => {
    await setup("p-shop-mysql", { schema: "tabler_dev", name: "users" });
    await act(() => actions.run("grid.new-row"));
    expect(cell("n:0:name").value).toBe("column_1");
    expect(screen.queryByRole("checkbox", { name: "column_1 auto increment" })).toBeNull();
  });

  it("PostgreSQL: the Sequence default of a new column needs an integer type", async () => {
    const { ops } = await setup();
    await act(() => actions.run("grid.new-row"));
    const column = () => (ops()[0] as Extract<DdlOp, { op: "addColumn" }>).column;
    const sequence = async () => {
      fireEvent.keyDown(screen.getByRole("button", { name: "column_1 default presets" }), {
        key: "Enter",
      });
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Sequence/ }));
    };
    await sequence();
    expect(toast.error).toHaveBeenCalledWith(expect.stringMatching(/integer type/));
    expect(column().autoIncrement).toBe(false);
    type(cell("n:0:dataType"), "bigint");
    await sequence();
    expect(column()).toMatchObject({ dataType: "bigint", autoIncrement: true });
    expect(cell("n:0:defaultExpr")).toHaveAttribute("placeholder", "identity");
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("MySQL: a partly applied plan stays flagged after the sheet closes", async () => {
    const { ops } = await setup("p-shop-mysql", { schema: "tabler_dev", name: "users" });
    type(cell("c:nickname:name"), "nick");
    type(cell("c:bio:dataType"), "nosuchtype");
    await act(() => actions.run("grid.preview"));
    const { sheet } = await structureSection();
    commitSheet(sheet);
    await screen.findByText("Applied changes stay committed. Remaining changes stay pending.");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Preview Changes")).not.toBeInTheDocument());

    const banner = screen.getByText(/The last apply stopped partway/).closest("[role='alert']")!;
    expect(banner).toHaveTextContent("1 statement already ran");
    expect(ops()).toHaveLength(2);
    fireEvent.click(within(banner as HTMLElement).getByRole("button", { name: /Discard/ }));
    await waitFor(() => expect(ops()).toEqual([]));
    await waitFor(() => expect(cell("c:nick:name").value).toBe("nick"));
    expect(screen.queryByText(/stopped partway/)).not.toBeInTheDocument();
  });

  it("keeps the staged ops of recently closed tabs (⌘⇧T restores them)", async () => {
    const closed = {
      id: "closed-1",
      kind: "structure" as const,
      connectionId: "c",
      table: { schema: "public", name: "tags" },
      title: "tags",
    };
    useTabsStore.setState({ closed: [closed] });
    useStructureStore.getState().stage("closed-1", () => [{ op: "rawSql", sql: "a" }]);
    useStructureStore.getState().stage("gone", () => [{ op: "rawSql", sql: "b" }]);
    await setup();
    expect(useStructureStore.getState().byTab["closed-1"]?.ops).toHaveLength(1);
    expect(useStructureStore.getState().byTab.gone).toBeUndefined();
  });

  it("opens the CREATE statement in a new SQL editor tab", async () => {
    const { connectionId } = await setup();
    const users = { schema: "public", name: "users" };
    const ddl = await ipc.ddl.tableDdl(connectionId, users);
    const activeTab = () => {
      const { tabs, activeId } = useTabsStore.getState();
      return tabs.find((t) => t.id === activeId);
    };

    fireEvent.click(screen.getByRole("button", { name: "Open in SQL" }));
    await waitFor(() => expect(activeTab()?.kind).toBe("query"));
    const first = activeTab()!;
    expect(first).toMatchObject({ kind: "query", connectionId, title: "users.sql" });
    expect(getEditorState(first.id)?.doc.toString()).toBe(ddl);

    // The same from the Info dialog (the CREATE statement), which closes on the way.
    fireEvent.click(screen.getByRole("button", { name: "Info" }));
    const dialog = await screen.findByRole("dialog");
    const open = within(dialog).getByRole("button", { name: "Open in SQL Editor" });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const second = activeTab()!;
    expect(second.id).not.toBe(first.id);
    expect(second).toMatchObject({ kind: "query", title: "users.sql" });
    expect(getEditorState(second.id)?.doc.toString()).toBe(ddl);
  });

  it("waits for the latest CREATE statement and can retry a failed Info refresh", async () => {
    const { connectionId, qc, id } = await setup();
    const table = { schema: "public", name: "users" };
    const fresh = "CREATE TABLE users (id bigint NOT NULL);";
    let reject!: (error: Error) => void;
    const refresh = new Promise<string>((_, fail) => (reject = fail));
    const read = vi
      .spyOn(ipc.ddl, "tableDdl")
      .mockReturnValueOnce(refresh)
      .mockResolvedValue(fresh);
    qc.setQueryData(ddlKey(connectionId, table), "CREATE TABLE users (id smallint);");

    fireEvent.click(screen.getByRole("button", { name: "Info" }));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(read).toHaveBeenCalledOnce());
    const open = within(dialog).getByRole("button", { name: "Open in SQL Editor" });
    const copy = within(dialog).getByRole("button", { name: "Copy" });
    try {
      expect(open).toBeDisabled();
      expect(copy).toBeDisabled();
    } finally {
      await act(async () => reject(new Error("Could not read the table definition")));
    }

    await within(dialog).findByText("Could not read the table definition");
    expect(open).toBeDisabled();
    expect(copy).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(open).toBeEnabled());
    expect(copy).toBeEnabled();
    fireEvent.click(open);

    const active = useTabsStore.getState().activeId!;
    expect(active).not.toBe(id);
    expect(getEditorState(active)?.doc.toString()).toBe(fresh);
  });

  it.each(["done", "escape", "another control", "another tab"] as const)(
    "returns focus from native Info only to the current Structure view on %s",
    async (outcome) => {
      const { connectionId } = await setup();
      const grid = screen.getByRole("region", { name: "Columns" }).closest('[data-scope="grid"]');
      const info = screen.getByRole("button", { name: "Info" });
      const other = screen.getByRole("button", { name: "sidebar row" });
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const supported = vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      const prompt = vi
        .spyOn(nativePrompt, "openNativePrompt")
        .mockImplementation(() => new Promise((resolve) => (finish = resolve)));

      try {
        info.focus();
        fireEvent.click(info);
        await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
        if (outcome === "escape") info.blur();
        if (outcome === "another control") other.focus();
        if (outcome === "another tab") {
          act(() => {
            useTabsStore.getState().newQuery(connectionId);
          });
        }
        await act(async () =>
          finish(outcome === "escape" ? null : { buttonId: "done", values: {} }),
        );

        expect(
          outcome === "another control" ? other : outcome === "another tab" ? info : grid,
        ).toHaveFocus();
      } finally {
        prompt.mockRestore();
        supported.mockRestore();
      }
    },
  );

  it("keeps the native Info prompt available when a stale Open in SQL action arrives", async () => {
    const { connectionId, qc, id } = await setup(undefined, undefined, { followActive: true });
    const table = { schema: "public", name: "users" };
    const fresh = "CREATE TABLE users (id bigint NOT NULL);";
    let finish!: (sql: string) => void;
    const reloading = new Promise<string>((resolve) => (finish = resolve));
    const supported = vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
    const prompt = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation(async (_spec, signal, handlers) => {
        handlers?.onSession?.({ update });
        return new Promise((resolve) => {
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        });
      });
    const read = vi
      .spyOn(ipc.ddl, "tableDdl")
      .mockRejectedValueOnce(new Error("Could not read the table definition"))
      .mockReturnValueOnce(reloading);
    qc.setQueryData(ddlKey(connectionId, table), "CREATE TABLE users (id smallint);");

    try {
      fireEvent.click(screen.getByRole("button", { name: "Info" }));
      await waitFor(() =>
        expect(update).toHaveBeenLastCalledWith(
          expect.objectContaining({ message: "Could not read the table definition" }),
        ),
      );
      const action = prompt.mock.calls[0]![2]!.onAction!;
      act(() => action("open-sql", {}));
      expect(useTabsStore.getState().activeId).toBe(id);
      act(() => action("retry", {}));
      await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
      act(() => action("open-sql", {}));
      expect(useTabsStore.getState().activeId).toBe(id);

      await act(async () => finish(fresh));
      await waitFor(() =>
        expect(update).toHaveBeenLastCalledWith(
          expect.objectContaining({
            details: [expect.objectContaining({ text: fresh })],
          }),
        ),
      );
      expect(prompt).toHaveBeenCalledOnce();
      act(() => action("open-sql", {}));
      const active = useTabsStore.getState().activeId!;
      expect(active).not.toBe(id);
      expect(getEditorState(active)?.doc.toString()).toBe(fresh);
      await waitFor(() => expect(document.querySelector(".cm-content")).toHaveFocus());
    } finally {
      await act(async () => finish(fresh));
      read.mockRestore();
      prompt.mockRestore();
      supported.mockRestore();
    }
  });

  it("opens one SQL editor when Open in SQL is pressed twice during the same load", async () => {
    const { id } = await setup();
    let finish!: (ddl: string) => void;
    const loading = new Promise<string>((resolve) => (finish = resolve));
    const read = vi.spyOn(ipc.ddl, "tableDdl").mockReturnValueOnce(loading);
    const button = screen.getByRole("button", { name: "Open in SQL" });
    const ddl = "CREATE TABLE users (id bigint NOT NULL);";
    try {
      fireEvent.click(button);
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      fireEvent.click(button);
      await act(async () => finish(ddl));

      const { tabs, activeId } = useTabsStore.getState();
      expect(tabs.map((tab) => tab.kind)).toEqual(["structure", "query"]);
      expect(activeId).not.toBe(id);
      expect(getEditorState(activeId!)?.doc.toString()).toBe(ddl);
      expect(read).toHaveBeenCalledOnce();
    } finally {
      await act(async () => finish(ddl));
      read.mockRestore();
    }
  });

  it("leaves the current tab focused when Open in SQL finishes after leaving its source", async () => {
    const { connectionId, id } = await setup(undefined, undefined, { followActive: true });
    let finish!: (ddl: string) => void;
    const loading = new Promise<string>((resolve) => (finish = resolve));
    const read = vi.spyOn(ipc.ddl, "tableDdl").mockReturnValueOnce(loading);
    const ddl = "CREATE TABLE users (id bigint NOT NULL);";
    try {
      fireEvent.click(screen.getByRole("button", { name: "Open in SQL" }));
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      let next!: string;
      act(() => {
        next = useTabsStore.getState().newQuery(connectionId);
      });
      await act(async () => finish(ddl));

      const { tabs, activeId } = useTabsStore.getState();
      expect(tabs.map((tab) => tab.id)).toEqual([id, next]);
      expect(activeId).toBe(next);
    } finally {
      await act(async () => finish(ddl));
      read.mockRestore();
    }
  });

  it("reports a CREATE statement load error and lets Open in SQL retry", async () => {
    await setup();
    vi.spyOn(ipc.ddl, "tableDdl").mockRejectedValueOnce({
      code: "DB_ERROR",
      message: "permission denied for table users",
    });
    fireEvent.click(screen.getByRole("button", { name: "Open in SQL" }));
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not load the CREATE statement", {
        description: "permission denied for table users",
      }),
    );
    expect(useTabsStore.getState().tabs.some((t) => t.kind === "query")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Open in SQL" }));
    await waitFor(() =>
      expect(useTabsStore.getState().tabs.some((t) => t.kind === "query")).toBe(true),
    );
    vi.restoreAllMocks();
  });

  it("changes the primary key in the Primary token field, reviews and applies it", async () => {
    const { ops } = await setup();
    const users = { schema: "public", name: "users" };
    const keyField = () => screen.getByRole("list", { name: "Primary key" });
    const tokens = () =>
      within(keyField())
        .getAllByRole("listitem")
        .map((t) => t.textContent);
    expect(tokens()).toEqual(["id"]);

    fireEvent.keyDown(screen.getByRole("button", { name: "Add a column to the primary key" }), {
      key: "Enter",
    });
    fireEvent.click(await screen.findByRole("menuitem", { name: "email" }));
    expect(ops()).toEqual([
      { op: "dropPrimaryKey", table: users },
      { op: "addPrimaryKey", table: users, columns: ["id", "email"] },
    ]);
    expect(tokens()).toEqual(["id", "email"]);
    // Key columns are NOT NULL: their is_nullable cell says NO and is locked.
    const nullable = screen.getByRole("button", { name: "email nullable" });
    expect(nullable).toHaveTextContent("NO");
    expect(nullable).toBeDisabled();

    // ⌘Z takes the change back like any other staged edit; ⇧⌘Z redoes it.
    await act(() => actions.run("grid.undo"));
    expect(ops()).toEqual([]);
    await act(() => actions.run("grid.redo"));
    expect(ops()).toHaveLength(2);

    await act(() => actions.run("grid.preview"));
    const { sheet, section } = await structureSection();
    // the key swap is one statement
    expect(section).toHaveTextContent(
      'ALTER TABLE "public"."users" DROP CONSTRAINT "users_pkey", ADD PRIMARY KEY ("id", "email")',
    );
    commitSheet(sheet);
    await waitFor(() => expect(toast.success).toHaveBeenCalled());
    expect(ops()).toEqual([]);
    await waitFor(() => expect(tokens()).toEqual(["id", "email"]));

    // Removing a token drops it from the key.
    fireEvent.click(screen.getByRole("button", { name: "Remove email from the primary key" }));
    expect(ops()).toEqual([
      { op: "dropPrimaryKey", table: users },
      { op: "addPrimaryKey", table: users, columns: ["id"] },
    ]);
  });

  it("views: the Structure view edits the definition (CREATE OR REPLACE VIEW)", async () => {
    const { ops } = await setup("p-local-pg", { schema: "public", name: "active_users" });
    const host = await screen.findByTestId("structure-sql-editor");
    await waitFor(() => expect(host.textContent).toMatch(/CREATE OR REPLACE VIEW/));
    // The columns are listed read-only below.
    expect(cell("c:email:name")).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Column" })).not.toBeInTheDocument();
    const view = EditorView.findFromDOM(host.querySelector(".cm-editor") as HTMLElement)!;
    const text = view.state.doc.toString();
    act(() =>
      view.dispatch({
        changes: {
          from: 0,
          to: text.length,
          insert: text.replace("WHERE is_active", "WHERE true"),
        },
      }),
    );
    expect(ops()).toEqual([{ op: "rawSql", sql: expect.stringMatching(/WHERE true;$/) }]);
    await act(() => actions.run("grid.preview"));
    const { section } = await structureSection("active_users");
    expect(section).toHaveTextContent(
      /CREATE OR REPLACE VIEW "public"\."active_users" AS SELECT .* WHERE true;/,
    );
  });

  it("shows the pending view definition again after switching tabs", async () => {
    const { id, ops, connectionId } = await setup(
      "p-local-pg",
      { schema: "public", name: "active_users" },
      { followActive: true },
    );
    const editor = async () => {
      const host = await screen.findByTestId("structure-sql-editor");
      return EditorView.findFromDOM(host.querySelector<HTMLElement>(".cm-editor")!)!;
    };
    const view = await editor();
    const original = view.state.doc.toString();
    const draft = original.replace("WHERE is_active", "WHERE true");
    act(() => view.dispatch({ changes: { from: 0, to: original.length, insert: draft } }));
    expect(ops()).toEqual([{ op: "rawSql", sql: draft }]);

    act(() =>
      useTabsStore
        .getState()
        .openTable(connectionId, { schema: "public", name: "users" }, "structure"),
    );
    expect(screen.queryByTestId("structure-sql-editor")).toBeNull();
    act(() => useTabsStore.getState().activate(id));
    const restored = await editor();
    expect(restored.state.doc.toString()).toBe(draft);
    expect(ops()).toEqual([{ op: "rawSql", sql: draft }]);

    await act(() => actions.run("grid.discard"));
    expect(ops()).toEqual([]);
    expect(restored.state.doc.toString()).toBe(original);
  });
});

describe("StructureTab: order columns by, and bulk edit in the right sidebar", () => {
  const POSTS = { schema: "public", name: "posts" };
  const rowKeys = () =>
    [...document.querySelectorAll<HTMLElement>('tr[data-row-kind="column"]')].map(
      (tr) => tr.dataset.rowKey,
    );
  const numberOf = (name: string) =>
    within(cell(`c:${name}:name`).closest("tr")!).getByRole("button", {
      name: `Select column ${name}`,
    });

  it("orders the columns by name or by ordinal position, remembering the choice", async () => {
    await setup("p-local-pg", POSTS);
    const ordinal = rowKeys();
    expect(ordinal.slice(0, 3)).toEqual(["c:id", "c:user_id", "c:title"]);
    const bar = screen.getByRole("toolbar", { name: "Table structure" });
    const toggle = within(bar).getByRole("button", { name: "Order columns by" });
    expect(toggle).toHaveTextContent("Ordinal position");

    fireEvent.keyDown(toggle, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Order Columns by Name" }));
    expect(getPrefs().structureColumnOrder).toBe("name");
    expect(rowKeys()).toEqual([...ordinal].sort((a, b) => a!.localeCompare(b!)));
    expect(toggle).toHaveTextContent("Name");
    // The `#` column keeps the position in the table, whatever order is shown.
    expect(numberOf("title")).toHaveTextContent("3");
    expect(numberOf("body")).toHaveTextContent("4");

    fireEvent.keyDown(toggle, { key: "Enter" });
    fireEvent.click(
      await screen.findByRole("menuitemradio", { name: "Order Columns by Ordinal Position" }),
    );
    expect(getPrefs().structureColumnOrder).toBe("ordinal");
    expect(rowKeys()).toEqual(ordinal);
  });

  it("selecting several columns shows their common attributes, 'Multiple values' where they differ", async () => {
    await setup("p-local-pg", POSTS);
    fireEvent.click(numberOf("title"));
    // One column: its own attributes.
    expect(await screen.findByText("title")).toBeInTheDocument();
    expect((screen.getByLabelText("Type") as HTMLInputElement).value).toBe("text");
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("title");

    fireEvent.click(numberOf("body"), { metaKey: true });
    expect(await screen.findByText("2 columns selected")).toBeInTheDocument();
    // Both are text; one is NOT NULL and the other nullable.
    expect((screen.getByLabelText("Type") as HTMLInputElement).value).toBe("text");
    expect(screen.queryByLabelText("Name")).toBeNull();
    const nullable = screen.getByLabelText("Nullable") as HTMLSelectElement;
    expect(nullable.value).toBe("");
    expect(within(nullable).getByRole("option", { name: "Multiple values" })).toBeInTheDocument();
    expect(numberOf("title")).toHaveAttribute("aria-pressed", "true");
    expect(cell("c:title:name").closest("tr")).toHaveAttribute("data-selected", "true");
    // A plain click selects one again.
    fireEvent.click(numberOf("body"));
    expect(screen.queryByText("2 columns selected")).toBeNull();
  });

  it("an edit in the sidebar stages on every selected column, as one undo step", async () => {
    const { ops } = await setup("p-local-pg", POSTS);
    fireEvent.click(numberOf("title"));
    fireEvent.click(numberOf("status"), { metaKey: true });
    fireEvent.click(numberOf("views"), { shiftKey: true });
    // title … views (⇧ extends from the last plain / ⌘ click).
    expect(await screen.findByText(/columns selected/)).toBeInTheDocument();

    const comment = screen.getByLabelText("Comment") as HTMLInputElement;
    fireEvent.change(comment, { target: { value: "reviewed" } });
    fireEvent.keyDown(comment, { key: "Enter" });
    const comments = ops().filter((o) => o.op === "setColumnComment");
    expect(comments.map((o) => o.op === "setColumnComment" && o.name)).toEqual([
      "status",
      "published_at",
      "views",
    ]);
    expect(comments.every((o) => o.op === "setColumnComment" && o.comment === "reviewed")).toBe(
      true,
    );
    // Their comment cells show it.
    expect(cell("c:status:comment").value).toBe("reviewed");
    expect(cell("c:views:comment").value).toBe("reviewed");

    // One ⌘Z takes the whole bulk edit back.
    await act(() => actions.run("grid.undo"));
    expect(ops()).toEqual([]);
  });

  it("keeps a refused inspector draft from staging against another column with the same type", async () => {
    const { ops } = await setup("p-local-pg", POSTS);
    await act(() => actions.run("grid.new-row"));
    const original = ops();
    expect(original).toMatchObject([{ op: "addColumn", column: { dataType: "text" } }]);

    fireEvent.click(numberOf("title"));
    const type = await screen.findByRole("textbox", { name: "Type" });
    act(() => type.focus());
    fireEvent.change(type, { target: { value: "serial" } });
    fireEvent.keyDown(type, { key: "Enter" });
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringContaining("serial only exists for new columns"),
    );
    expect(ops()).toEqual(original);

    const newColumn = screen.getByRole("button", { name: "Select column column_1" });
    fireEvent.mouseDown(newColumn, { button: 0 });
    fireEvent.click(newColumn);
    const current = await screen.findByRole("textbox", { name: "Type" });
    act(() => current.focus());
    act(() => current.blur());
    expect(ops()).toEqual(original);
    expect(current).toHaveValue("text");

    fireEvent.change(current, { target: { value: "varchar(35)" } });
    fireEvent.keyDown(current, { key: "Enter" });
    expect(ops()).toMatchObject([{ op: "addColumn", column: { dataType: "varchar(35)" } }]);
  });

  it("an invalid bulk edit is refused as a whole, with one message", async () => {
    const { ops } = await setup("p-local-pg", POSTS);
    fireEvent.click(numberOf("body"));
    fireEvent.click(numberOf("status"), { metaKey: true });
    // serial only exists for new columns: nothing stages for either of them.
    const type = (await screen.findByLabelText("Type")) as HTMLInputElement;
    fireEvent.change(type, { target: { value: "serial" } });
    fireEvent.keyDown(type, { key: "Enter" });
    expect(ops()).toEqual([]);
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(
      expect.stringMatching(/^body: serial only exists for new columns/),
    );
    // A valid type goes to both, as one change each.
    fireEvent.change(type, { target: { value: "varchar(40)" } });
    fireEvent.keyDown(type, { key: "Enter" });
    expect(ops().map((o) => o.op)).toEqual(["alterColumnType", "alterColumnType"]);
  });
});
