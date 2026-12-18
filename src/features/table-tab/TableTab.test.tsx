import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import {
  closeWorkspaceSheet,
  holdRestoreEdits,
  releaseRestoreEdits,
  resetCommitStore,
} from "@/features/commit/store";
import { CommitTestHost } from "@/features/commit/testHost";
import { rowContextOf } from "@/features/commit/rowContext";
import { collectWorkspace, commitWorkspace } from "@/features/commit/workspace";
import * as clipboard from "@/features/datagrid/clipboard";
import type { DataGridProps } from "@/features/datagrid/DataGrid";
import * as quickLookWindow from "@/features/datagrid/quicklook/QuickLookWindowHost";
import { quickLookContexts } from "@/features/datagrid/quicklook/windowContext";
import { MISSING } from "@/features/documents/formats";
import { awaitDriverUi } from "@/features/drivers/registry";
import { getEditorState } from "@/features/editor/editorStates";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import { actions } from "@/features/palette/actions";
import { exprOf } from "@/features/staging/expr";
import { emptyStaging, insertRow, pendingCount } from "@/features/staging/model";
import { invalidateConnectionSchema } from "@/features/structure/invalidate";
import { capsOf } from "@/lib/caps";
import {
  ipc,
  type BrowsePage,
  type ForeignKeyMeta,
  type RowCount,
  type TableMeta,
  type TableRef,
  type Value,
  type WorkspaceResult,
} from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import * as events from "@/lib/ipc/events";
import { resetMockDdl } from "@/lib/ipc/mock/ddl";
import { enableMockDrivers, resetMockBuild } from "@/lib/ipc/mock/drivers";
import * as mockFixtures from "@/lib/ipc/mock/fixtures";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { loadAppInfo, useAppInfoStore } from "@/stores/appInfo";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { registerWindowWork, useTabsStore, type Tab } from "@/stores/tabs";
import { useExportStore } from "@/features/export/store";
import { closeImport, useImportStore } from "@/features/import/store";
import { migrateConnection } from "@/hooks/useConnectionEvents";
import {
  filterMemoryKey,
  recallFilters,
  rememberFilters,
  resetFilterMemoryForTests,
} from "./filterMemory";
import { RAW_SQL_COLUMN } from "./filters";
import { TableTab } from "./TableTab";
import {
  recallColumnLayout,
  rememberColumnLayout,
  rememberDefaultOrder,
  resetTableViewMemoryForTests,
} from "./tableViewMemory";
import { rowKeys } from "./useTableRows";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

// The connection's safe-mode check (another package's): allowed unless a test says otherwise.
const guard = vi.hoisted(() => ({ allow: true, calls: [] as unknown[] }));
vi.mock("@/features/safety/guard", () => ({
  guardExecution: async (connectionId: string, request: unknown) => {
    guard.calls.push({ connectionId, request });
    return guard.allow;
  },
}));

// The grid is replaced by a probe: tests drive TableTab through the props it hands the grid. It
// renders the one element TableTab looks for to hand the focus to the grid.
const grid = vi.hoisted(() => ({ props: null as DataGridProps | null }));
vi.mock("@/features/datagrid/DataGrid", () => ({
  DataGrid: (props: DataGridProps) => {
    grid.props = props;
    return <div data-scope="grid" tabIndex={0} />;
  },
}));
const gridProps = () => grid.props!;
const quickLookIsCurrent = () => true;

const group = (over: Partial<WorkspaceResult["groups"][number]> = {}) => ({
  status: "applied" as const,
  sql: ["INSERT 1"],
  executed: ["INSERT 1"],
  failedIndex: null,
  rows: [],
  routine: null,
  error: null,
  ...over,
});

/** What the workspace commit answers when it all went through. */
const ok: WorkspaceResult = {
  success: true,
  atomic: true,
  groups: [group()],
  failedGroup: null,
  error: null,
  durationMs: 3,
};

interface SetupOptions {
  confirmCommit?: boolean;
  profile?: string;
  table?: TableRef;
  /** Stage one new row (so pending > 0). */
  stage?: boolean;
  limit?: number;
  /** Open it as the sidebar's preview tab (single click). */
  preview?: boolean;
  /** Settings ▸ Table Data ▸ "Estimate count when table has more than" (the default: 500,000). */
  estimateAbove?: number;
}

/** Opens a table (default public.users on the mock Postgres connection), optionally with one staged insert. */
async function setup({
  confirmCommit = true,
  profile = "p-local-pg",
  table = { schema: "public", name: "users" },
  stage = true,
  limit,
  preview = false,
  estimateAbove,
}: SetupOptions = {}) {
  resetPrefsForTests({
    ...DEFAULT_PREFS,
    confirmCommit,
    ...(estimateAbove === undefined ? {} : { gridEstimateThreshold: estimateAbove }),
  });
  const info = await ipc.connections.connect(profile);
  useConnectionsStore.getState().add(info);
  const id = useTabsStore.getState().openTable(info.connectionId, table, "table", { preview });
  if (limit) useTableTabsStore.getState().ensure(id, { limit });
  const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
    Tab,
    { kind: "table" }
  >;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = (visible: typeof tab) => (
    <KeyboardProvider>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <TableTab key={visible.id} tab={visible} />
          <CommitTestHost />
        </TooltipProvider>
      </QueryClientProvider>
    </KeyboardProvider>
  );
  const { rerender, unmount } = render(view(tab));
  await waitFor(() => expect(useTableTabsStore.getState().slices[id]?.page).not.toBeNull());
  await waitFor(() => expect(grid.props?.rowCount ?? 0).toBeGreaterThan(0));
  if (stage) {
    act(() =>
      useTableTabsStore.getState().update(id, { staging: insertRow(emptyStaging(), "new:1", []) }),
    );
    await waitFor(() => expect(actions.has("grid.commit")).toBe(true));
  }
  const slice = () => useTableTabsStore.getState().slices[id]!;
  const pending = () => pendingCount(slice().staging);
  const tabOf = () =>
    useTabsStore.getState().tabs.find((t) => t.id === id) as Exclude<Tab, { kind: "query" }>;
  const renderRetargetedTab = (target = id) => {
    const live = useTabsStore.getState().tabs.find((candidate) => candidate.id === target);
    if (live?.kind !== "table") throw new Error("Expected a retargeted table tab");
    rerender(view(live));
  };
  return { id, info, slice, pending, tabOf, qc, renderRetargetedTab, unmount };
}

const mod = { [isMac ? "metaKey" : "ctrlKey"]: true };
const colIndex = (name: string) => gridProps().columns.findIndex((c) => c.id === name);
const column = (name: string) => gridProps().columns[colIndex(name)]!;

function inspectFirstMongoDocument() {
  const index = colIndex("_id");
  const row = gridProps().getRow(0)!;
  act(() =>
    gridProps().onFocusCell?.({
      row,
      pos: { r: 0, c: index },
      sourceIndex: index,
      column: column("_id"),
      value: row.cells[index]!,
    }),
  );
}

beforeEach(() => {
  grid.props = null;
  resetFilterMemoryForTests();
  resetTableViewMemoryForTests();
  guard.allow = true;
  guard.calls = [];
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  resetCommitStore();
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
  resetPrefsForTests();
});

describe("TableTab commit (the workspace commit, with this tab's rows)", () => {
  it("carries a missing MongoDB field through Quick Look, undo, preview and commit", async () => {
    await enableMockDrivers(["mongodb"]);
    await loadAppInfo();
    expect((await awaitDriverUi("mongodb"))?.Inspector).toBeDefined();
    const open = vi.spyOn(quickLookWindow, "openQuickLookWindow").mockResolvedValue("opened");
    try {
      const { info, pending, slice } = await setup({
        profile: "p-mock-mongodb",
        table: { schema: "shop", name: "orders" },
        stage: false,
      });
      const props = gridProps();
      const col = colIndex("status");
      expect(col).toBeGreaterThanOrEqual(0);
      const r = Array.from({ length: props.rowCount }, (_, index) => index).find(
        (index) => JSON.stringify(props.getRow(index)?.cells[col]) === JSON.stringify(MISSING),
      );
      expect(r).toBeDefined();
      const row = props.getRow(r!)!;
      await props.onOpenQuickLookWindow!(
        row,
        props.columns[col]!,
        row.cells[col]!,
        r!,
        col,
        quickLookIsCurrent,
      );
      expect(open).toHaveBeenCalledWith(
        expect.objectContaining({ lacksFields: true, value: MISSING }),
        quickLookIsCurrent,
      );
      const value: Value = { t: "text", v: "ready for QA" };
      act(() => {
        props.onEditCommit!(r!, col, value);
      });
      expect(pending()).toBe(1);
      expect(collectWorkspace(info.connectionId).sources[0]?.group).toMatchObject({
        request: { changes: [{ op: "update", changes: { status: value } }] },
      });
      act(() => gridProps().onAction!({ type: "undo" }));
      expect(pending()).toBe(0);
      await act(() => actions.run("grid.redo"));
      expect(slice().staging.undo).toHaveLength(1);
      await act(() => actions.run("grid.commit"));
      expect(await screen.findByText("Preview Changes")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Commit/ }));
      await waitFor(() => expect(pending()).toBe(0));
      await waitFor(() => expect(gridProps().getRow(r!)?.cells[col]).toEqual(value));
    } finally {
      useAppInfoStore.setState({ info: null });
      resetMockBuild();
    }
  });

  it("stages an unsampled MongoDB document field, retains it through undo, and commits it by name", async () => {
    await enableMockDrivers(["mongodb"]);
    await loadAppInfo();
    expect((await awaitDriverUi("mongodb"))?.Inspector).toBeDefined();
    useInspectorStore.getState().setMode("row");
    try {
      const table = { schema: "shop", name: "orders" };
      const { id, info, pending, slice, renderRetargetedTab } = await setup({
        profile: "p-mock-mongodb",
        table,
        stage: false,
      });
      const inspector = render(
        <TooltipProvider>
          <InspectorPanel />
        </TooltipProvider>,
      );
      inspectFirstMongoDocument();
      const area = await screen.findByRole("textbox", { name: "Document" });
      const original = JSON.parse((area as HTMLTextAreaElement).value);
      expect(colIndex("qaField")).toBe(-1);
      const draft = { ...original, status: "ready for QA", qaField: null };
      fireEvent.change(area, { target: { value: JSON.stringify(draft) } });
      fireEvent.click(screen.getByRole("button", { name: /^Stage/ }));
      expect(pending()).toBe(1);
      expect(slice().staging.undo).toHaveLength(1);
      expect(collectWorkspace(info.connectionId).sources[0]?.group).toMatchObject({
        request: {
          changes: [
            {
              op: "update",
              changes: {
                status: { t: "text", v: "ready for QA" },
                qaField: { t: "null" },
              },
            },
          ],
        },
      });
      await waitFor(() => expect(screen.getByRole("button", { name: /^Stage/ })).toBeDisabled());
      inspector.unmount();
      render(
        <TooltipProvider>
          <InspectorPanel />
        </TooltipProvider>,
      );
      expect(
        JSON.parse(
          (screen.getByRole("textbox", { name: "Document" }) as HTMLTextAreaElement).value,
        ),
      ).toEqual(draft);
      act(() => gridProps().onAction!({ type: "undo" }));
      await waitFor(() =>
        expect(screen.getByRole("textbox", { name: "Document" })).not.toHaveValue(
          expect.stringContaining("qaField"),
        ),
      );
      expect(pending()).toBe(0);
      await act(() => actions.run("grid.redo"));
      await waitFor(() => expect(pending()).toBe(1));
      const apply = vi.spyOn(ipc.mutate, "apply");
      await act(() => actions.run("grid.commit"));
      expect(await screen.findByText("Preview Changes")).toBeInTheDocument();
      expect(await screen.findByRole("region", { name: /orders/ })).toHaveTextContent("qaField");
      expect(apply).not.toHaveBeenCalled();
      fireEvent.click(screen.getByRole("button", { name: /^Commit/ }));
      await waitFor(() => expect(apply).toHaveBeenCalledOnce());
      await waitFor(() => expect(pending()).toBe(0));
      await waitFor(() =>
        expect(gridProps().getRow(0)?.cells[colIndex("qaField")]).toEqual({ t: "null" }),
      );
      const fetchRows = ipc.browse.rows;
      let release = () => {};
      const canLoadReopenedRows = new Promise<void>((resolve) => {
        release = resolve;
      });
      const browse = vi.spyOn(ipc.browse, "rows").mockImplementationOnce(async (...args) => {
        await canLoadReopenedRows;
        return fetchRows(...args);
      });
      try {
        act(() => {
          const tabs = useTabsStore.getState();
          expect(tabs.requestClose([id])).toBe(true);
          const reopened = tabs.openTable(info.connectionId, table);
          expect(reopened).not.toBe(id);
          grid.props = null;
          renderRetargetedTab(reopened);
        });
        // A fresh browse waits for the connection instead of showing the old pre-commit page.
        expect(grid.props?.rowCount ?? 0).toBe(0);
        await waitFor(() => expect(browse).toHaveBeenCalledOnce());
      } finally {
        release();
      }
      await waitFor(() =>
        expect(gridProps().getRow(0)?.cells[colIndex("qaField")]).toEqual({ t: "null" }),
      );
    } finally {
      useInspectorStore.getState().set(null);
      useAppInfoStore.setState({ info: null });
      resetMockBuild();
    }
  });

  it("keeps a named MongoDB edit attached to its document as the sampled columns change", async () => {
    await enableMockDrivers(["mongodb"]);
    await loadAppInfo();
    expect((await awaitDriverUi("mongodb"))?.Inspector).toBeDefined();
    try {
      const { id, info, pending, slice, qc } = await setup({
        profile: "p-mock-mongodb",
        table: { schema: "shop", name: "orders" },
        stage: false,
      });
      inspectFirstMongoDocument();
      const field = "appearedInSample";
      const staged = { t: "text", v: "draft" } as const;
      expect(colIndex(field)).toBe(-1);
      const slot = useInspectorStore.getState().cell?.slot;
      expect(slot?.stage).toBeTypeOf("function");
      act(() => slot?.stage?.({ [field]: staged }));
      expect(pending()).toBe(1);
      const key = rowContextOf(id)?.keys.get(gridProps().getRow(0)!.key);
      const shapeBefore = slice().stagedShape;
      const cache = qc
        .getQueryCache()
        .findAll({ queryKey: ["rows", info.connectionId] })
        .find((query) => query.state.data !== undefined && query.isActive())!;
      act(() =>
        qc.setQueryData<BrowsePage>(cache.queryKey, (page) => {
          const [identity, sample, ...others] = page!.columns;
          return {
            ...page!,
            columns: [identity!, { ...sample!, name: field }, sample!, ...others],
            rows: page!.rows.map(([first, ...rest]) => [first!, MISSING, ...rest]),
            browseRevision: crypto.randomUUID(),
          };
        }),
      );
      await waitFor(() => expect(colIndex(field)).toBe(1));
      expect(rowContextOf(id)?.shape).not.toBe(shapeBefore);
      expect(gridProps().getRow(0)?.cells[1]).toEqual(staged);
      const collected = () => collectWorkspace(info.connectionId);
      expect(collected().problems).toHaveLength(0);
      expect(collected().sources[0]?.group).toMatchObject({
        request: { changes: [{ key, changes: { [field]: staged } }] },
      });
      const newer = { t: "text", v: "edited in the sampled grid" } as const;
      act(() => gridProps().onEditCommit?.(0, 1, newer));
      expect(slice().stagedShape).toBe(rowContextOf(id)?.shape);
      expect(collected().problems).toHaveLength(0);
      expect(collected().sources[0]?.group).toMatchObject({
        request: { changes: [{ key, changes: { [field]: newer } }] },
      });
      act(() => gridProps().onAction?.({ type: "undo" }));
      expect(collected().sources[0]?.group).toMatchObject({
        request: { changes: [{ key, changes: { [field]: staged } }] },
      });
    } finally {
      useInspectorStore.getState().set(null);
      useAppInfoStore.setState({ info: null });
      resetMockBuild();
    }
  });

  it("⌘S opens the Preview SQL sheet while 'Confirm before commit' is on", async () => {
    await setup({ confirmCommit: true });
    const preview = vi.spyOn(ipc.workspace, "preview");
    const apply = vi.spyOn(ipc.workspace, "apply");
    await act(() => actions.run("grid.commit"));
    expect(apply).not.toHaveBeenCalled();
    expect(await screen.findByText("Preview Changes")).toBeInTheDocument();
    // The sheet groups the statements by tab.
    expect(await screen.findByRole("region", { name: /users/ })).toHaveTextContent(/INSERT INTO/);
    expect(preview).toHaveBeenCalled();
  });

  it("⌘S applies straight away when it is off", async () => {
    const { pending, slice } = await setup({ confirmCommit: false });
    // The statements are generated for the connection's safe-mode check, not shown.
    const preview = vi.spyOn(ipc.workspace, "preview");
    const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    const before = slice().refreshToken;
    await act(() => actions.run("grid.commit"));
    expect(apply).toHaveBeenCalledOnce();
    expect(apply.mock.calls[0]![1]).toMatchObject([
      { kind: "rows", request: { table: { name: "users" }, returning: true } },
    ]);
    expect(preview).toHaveBeenCalledOnce();
    expect(pending()).toBe(0);
    // The tab reloads its rows.
    expect(slice().refreshToken).toBe(before + 1);
    expect(toast.success).toHaveBeenCalled();
    expect(screen.queryByText("Preview Changes")).not.toBeInTheDocument();
  });

  it("a successful commit deselects the grid's rows (TablePlus #2979)", async () => {
    await setup({ confirmCommit: false });
    const before = gridProps().deselectKey;
    vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    await act(() => actions.run("grid.commit"));
    await waitFor(() => expect(gridProps().deselectKey).not.toBe(before));
  });

  it("blocks a stale grid edit while committing and accepts edits again afterward", async () => {
    const { info, pending } = await setup({ confirmCommit: false });
    const edit = gridProps().onEditCommit!;
    const editable = gridProps().columns.findIndex((c) => c.name === "email");
    let finish!: (result: WorkspaceResult) => void;
    const apply = vi.spyOn(ipc.workspace, "apply").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let commit!: Promise<boolean>;
    act(() => {
      commit = commitWorkspace(info.connectionId);
    });
    try {
      await waitFor(() => expect(apply).toHaveBeenCalledOnce());
      expect(gridProps().editable).toBe(false);
      act(() => edit(0, editable, { t: "text", v: "second@example.com" }));
      expect(pending()).toBe(1);
      expect(toast.message).toHaveBeenCalledWith(
        "Wait for the commit to finish",
        expect.anything(),
      );
    } finally {
      await act(async () => {
        finish(ok);
        await commit;
      });
    }
    await waitFor(() => expect(gridProps().editable).toBe(true));
    act(() => gridProps().onEditCommit!(0, editable, { t: "text", v: "second@example.com" }));
    expect(pending()).toBe(1);
  });

  it("⌘S on a table without a primary key always previews, with a warning", async () => {
    await setup({ confirmCommit: false, table: { schema: "public", name: "audit_log" } });
    const apply = vi.spyOn(ipc.workspace, "apply");
    await act(() => actions.run("grid.commit"));
    expect(apply).not.toHaveBeenCalled();
    expect(await screen.findByText("Preview Changes")).toBeInTheDocument();
    expect(screen.getByText(/^No primary key: each UPDATE\/DELETE matches/)).toBeInTheDocument();
  });

  it("keeps the edits and shows what failed in the sheet when the commit is reverted", async () => {
    const { pending } = await setup({ confirmCommit: false });
    const error = {
      code: "QUERY_FAILED",
      message: "null value in column email",
      detail: null,
      hint: null,
      sqlstate: "23502",
      vendorCode: null,
      position: null,
      statementIndex: 0,
      data: null,
    };
    vi.spyOn(ipc.workspace, "apply").mockResolvedValue({
      success: false,
      atomic: true,
      groups: [
        group({
          status: "failed",
          sql: ["INSERT INTO users DEFAULT VALUES"],
          executed: [],
          failedIndex: 0,
          rows: [{ rowId: "new:1", op: "insert", affected: 0, returned: null, error }],
          error,
        }),
      ],
      failedGroup: 0,
      error,
      durationMs: 1,
    });
    await act(() => actions.run("grid.commit"));
    expect(await screen.findByText("Preview Changes")).toBeInTheDocument();
    expect(screen.getByText(/INSERT INTO users DEFAULT VALUES/)).toBeInTheDocument();
    expect(screen.getByText("null value in column email")).toBeInTheDocument();
    expect(screen.getByText("All changes were reverted.")).toBeInTheDocument();
    expect(toast.error).toHaveBeenCalledWith("All changes were reverted", expect.anything());
    expect(pending()).toBe(1);
  });

  it("'grid.preview' always opens the sheet (the unsaved dialog's Review…)", async () => {
    await setup({ confirmCommit: false });
    const apply = vi.spyOn(ipc.workspace, "apply");
    await act(() => actions.run("grid.preview"));
    expect(apply).not.toHaveBeenCalled();
    expect(await screen.findByText("Preview Changes")).toBeInTheDocument();
  });

  it("⇧⌘⌫ discards the tab's staged rows with the rest of the workspace", async () => {
    const { pending } = await setup({ confirmCommit: false });
    await act(() => actions.run("grid.discard"));
    expect(pending()).toBe(0);
    expect(toast.message).toHaveBeenCalledWith("Discarded 1 change");
  });

  it.each(["Next Page", "Jump to Row"] as const)(
    "the unsaved-changes dialog's Commit… runs %s after the commit",
    async (route) => {
      const { slice, pending } = await setup({ confirmCommit: false, limit: 10 });
      const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
      if (route === "Next Page") {
        const next = await screen.findByRole("button", { name: "Next page" });
        await waitFor(() => expect(next).toBeEnabled());
        fireEvent.click(next);
      } else {
        await act(() => actions.run("grid.jump-column"));
        const search = screen.getByRole("combobox", { name: "Jump to a column, row, or value" });
        fireEvent.change(search, { target: { value: "15" } });
        fireEvent.click(screen.getByRole("option", { name: "Go to row 15" }));
      }
      expect(await screen.findByText("1 pending change")).toBeInTheDocument();
      expect(slice().offset).toBe(0);
      fireEvent.click(screen.getByRole("button", { name: "Commit…" }));
      const commit = await screen.findByRole("button", { name: /^Commit/ });
      await waitFor(() => expect(commit).toBeEnabled());
      await act(async () => fireEvent.click(commit));
      expect(apply).toHaveBeenCalledOnce();
      await waitFor(() => expect(slice().page?.offset).toBe(10));
      if (route === "Jump to Row") expect(gridProps().revealCell).toEqual({ r: 4, c: 0 });
      expect(pending()).toBe(0);
    },
  );

  it("drops the interrupted change when the preview is dismissed", async () => {
    const { slice } = await setup({ confirmCommit: false, limit: 10 });
    const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    const next = await screen.findByRole("button", { name: "Next page" });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    fireEvent.click(await screen.findByRole("button", { name: "Commit…" }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByText("Preview Changes")).not.toBeInTheDocument());
    // A later ⌘S applies, but the dismissed page change does not come back.
    await act(() => actions.run("grid.commit"));
    expect(apply).toHaveBeenCalledOnce();
    expect(slice().offset).toBe(0);
  });
});

describe("TableTab column guard", () => {
  it.each(["same columns", "reordered columns", "changed column type"] as const)(
    "keeps a staged edit and filter through a verified reconnect with %s",
    async (replacement) => {
      const { id, info, slice, pending, qc, renderRetargetedTab } = await setup({
        stage: false,
        confirmCommit: false,
      });
      const filter = { ...newFilterRow("email", "eq", "saved@example.com"), enabled: false };
      act(() =>
        useTableTabsStore.getState().update(id, { filters: [filter], filtersVisible: true }),
      );
      const email = colIndex("email");
      const staged = { t: "text", v: "kept@example.com" } as const;
      act(() => gridProps().onEditCommit?.(0, email, staged));
      await waitFor(() => expect(slice().stagedOn).not.toBeNull());
      expect(pending()).toBe(1);
      const oldConnection = info.connectionId;
      const fresh = await ipc.connections.connect(info.profileId, undefined, info.currentDatabase);
      const read = ipc.browse.rows;
      const preview = vi.spyOn(ipc.workspace, "preview");
      const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
      let finishOld!: () => void;
      let finishFresh!: () => void;
      const old = new Promise<void>((resolve) => (finishOld = resolve));
      const ready = new Promise<void>((resolve) => (finishFresh = resolve));
      const rows = vi
        .spyOn(ipc.browse, "rows")
        .mockImplementation(async (connectionId, ...args) => {
          const page = await read(connectionId, ...args);
          if (connectionId === oldConnection) {
            await old;
            return { ...page, sql: "Late response from the old session" };
          }
          await ready;
          if (replacement === "changed column type") {
            return {
              ...page,
              columns: page.columns.map((column) =>
                column.name === "email" ? { ...column, dataType: "uuid", kind: "uuid" } : column,
              ),
            };
          }
          if (replacement === "reordered columns") {
            const order = [
              email,
              ...page.columns.map((_, index) => index).filter((i) => i !== email),
            ];
            return {
              ...page,
              columns: order.map((index) => page.columns[index]!),
              rows: page.rows.map((row) => order.map((index) => row[index]!)),
            };
          }
          return page;
        });

      try {
        void qc.invalidateQueries({ queryKey: ["rows", oldConnection] });
        await waitFor(() =>
          expect(rows.mock.calls.some(([conn]) => conn === oldConnection)).toBe(true),
        );
        act(() => expect(migrateConnection(oldConnection, fresh, qc, true)).toBe(true));
        renderRetargetedTab();
        await waitFor(() =>
          expect(rows.mock.calls.some(([conn]) => conn === fresh.connectionId)).toBe(true),
        );
        expect(pending()).toBe(1);
        expect(slice().filters).toEqual([filter]);
        await act(() => actions.run("grid.commit"));
        expect(preview).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(pending()).toBe(1);

        if (replacement === "same columns") {
          await act(() => actions.run("grid.preview"));
          expect(
            await screen.findByText(
              "Load the table on the reconnected session before committing its rows",
            ),
          ).toBeInTheDocument();
          expect(preview).not.toHaveBeenCalled();
        }

        await act(async () => finishFresh());
        await waitFor(() => expect(gridProps().getRow(0)).toBeDefined());
        if (replacement === "changed column type")
          await waitFor(() => expect(column("email").kind).toBe("uuid"));
        else if (replacement === "reordered columns")
          await waitFor(() => expect(colIndex("email")).toBe(0));
        else await waitFor(() => expect(gridProps().editable).toBe(true));
        await act(async () => finishOld());
        expect(slice().page?.sql).not.toBe("Late response from the old session");
        expect(slice().filters).toEqual([filter]);
        expect(pending()).toBe(1);

        if (replacement === "same columns") {
          expect(gridProps().getRow(0)?.cells[colIndex("email")]).toEqual(staged);
          expect(await screen.findByRole("region", { name: /users/ })).toHaveTextContent(
            /UPDATE .*users/,
          );
          expect(preview).toHaveBeenCalledExactlyOnceWith(fresh.connectionId, expect.anything());
          act(closeWorkspaceSheet);
          await act(() => actions.run("grid.commit"));
          expect(apply).toHaveBeenCalledExactlyOnceWith(
            fresh.connectionId,
            preview.mock.calls[1]![1],
            await preview.mock.results[1]!.value,
          );
          expect(pending()).toBe(0);
        } else {
          expect(gridProps().editable).toBe(false);
          expect(gridProps().getRow(0)?.cells[colIndex("email")]).not.toEqual(staged);
          await act(() => actions.run("grid.commit"));
          expect(preview).not.toHaveBeenCalled();
          expect(apply).not.toHaveBeenCalled();
          expect(pending()).toBe(1);
        }
      } finally {
        finishOld();
        finishFresh();
        await ipc.connections.disconnect(fresh.connectionId);
      }
    },
  );

  it.each([
    ["Redo", "same columns"],
    ["Redo", "reordered columns"],
    ["Undo", "same columns"],
    ["Undo", "reordered columns"],
  ] as const)(
    "%s rechecks the shape of a past edit after reconnect with %s",
    async (command, replacement) => {
      const { id, info, pending, qc, renderRetargetedTab } = await setup({ stage: false });
      const email = colIndex("email");
      const original = gridProps().getRow(0)!.cells[email]!;
      const edited = { t: "text", v: "undone@example.com" } as const;
      act(() => gridProps().onEditCommit?.(0, email, edited));
      expect(pending()).toBe(1);
      if (command === "Redo") {
        act(() => gridProps().onAction?.({ type: "undo" }));
        expect(actions.has("grid.redo")).toBe(true);
      } else {
        act(() => gridProps().onEditCommit?.(0, email, original));
      }
      expect(pending()).toBe(0);

      const fresh = await ipc.connections.connect(info.profileId, undefined, info.currentDatabase);
      const read = ipc.browse.rows;
      vi.spyOn(ipc.browse, "rows").mockImplementation(async (connectionId, ...args) => {
        const page = await read(connectionId, ...args);
        if (connectionId !== fresh.connectionId || replacement === "same columns") return page;
        return {
          ...page,
          columns: [...page.columns].reverse(),
          rows: page.rows.map((row) => [...row].reverse()),
        };
      });

      try {
        act(() => expect(migrateConnection(info.connectionId, fresh, qc, true)).toBe(true));
        renderRetargetedTab();
        await waitFor(() => {
          expect(rowContextOf(id)?.connectionId).toBe(fresh.connectionId);
          expect(gridProps().editable).toBe(true);
          expect(colIndex("email")).toBe(
            replacement === "same columns" ? email : gridProps().columns.length - 1 - email,
          );
          if (command === "Redo")
            expect(actions.has("grid.redo")).toBe(replacement === "same columns");
        });
        if (command === "Redo") await act(() => actions.run("grid.redo"));
        else act(() => gridProps().onAction?.({ type: "undo" }));
        if (replacement === "same columns") {
          expect(pending()).toBe(1);
          expect(gridProps().getRow(0)?.cells[colIndex("email")]).toEqual(edited);
        } else {
          expect(pending()).toBe(0);
          const freshEdit = { t: "text", v: "fresh@example.com" } as const;
          act(() => gridProps().onEditCommit?.(0, colIndex("email"), freshEdit));
          expect(pending()).toBe(1);
          expect(gridProps().getRow(0)?.cells[colIndex("email")]).toEqual(freshEdit);
          act(() => {
            gridProps().onAction?.({ type: "undo" });
            gridProps().onAction?.({ type: "undo" });
          });
          expect(pending()).toBe(0);
        }
      } finally {
        await ipc.connections.disconnect(fresh.connectionId);
      }
    },
  );

  it("records the page's columns with the first staged edit and forgets them without edits", async () => {
    const { id, slice } = await setup();
    await waitFor(() => expect(slice().stagedOn?.split("\u0000")).toContain("email"));
    act(() => useTableTabsStore.getState().update(id, { staging: emptyStaging() }));
    await waitFor(() => expect(slice().stagedOn).toBeNull());
  });

  it("refuses to commit edits staged against other columns", async () => {
    const { id, slice, pending } = await setup({ confirmCommit: false });
    await waitFor(() => expect(slice().stagedOn).not.toBeNull());
    // The page was reloaded with another structure since the edit was staged.
    act(() => useTableTabsStore.getState().update(id, { stagedOn: "id\u0000gone" }));
    const apply = vi.spyOn(ipc.workspace, "apply");
    const preview = vi.spyOn(ipc.workspace, "preview");
    await act(() => actions.run("grid.commit"));
    expect(apply).not.toHaveBeenCalled();
    expect(preview).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledWith(
      "users: The table's columns changed since these edits were made",
      expect.anything(),
    );
    expect(pending()).toBe(1);
  });
});

describe("TableTab refresh", () => {
  it("⌘R drops the backend's cached metadata for the table", async () => {
    const { info, slice } = await setup({ stage: false });
    await waitFor(() => expect(actions.has("view.refresh")).toBe(true));
    const invalidate = vi.spyOn(ipc.schema, "invalidate");
    const before = slice().refreshToken;
    await act(() => actions.run("view.refresh"));
    expect(invalidate).toHaveBeenCalledWith(info.connectionId, { schema: "public", name: "users" });
    await waitFor(() => expect(slice().refreshToken).toBe(before + 1));
  });

  it("still reloads when the backend invalidation fails", async () => {
    const { slice } = await setup({ stage: false });
    await waitFor(() => expect(actions.has("view.refresh")).toBe(true));
    vi.spyOn(ipc.schema, "invalidate").mockRejectedValue(new Error("gone"));
    const before = slice().refreshToken;
    await act(() => actions.run("view.refresh"));
    await waitFor(() => expect(slice().refreshToken).toBe(before + 1));
  });

  it("keeps a row edit made while refresh clears cached metadata", async () => {
    const { pending, slice } = await setup({ stage: false });
    const before = slice().refreshToken;
    let finish!: () => void;
    const invalidate = vi.spyOn(ipc.schema, "invalidate").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const email = colIndex("email");
    const value = { t: "text", v: "edited-during-refresh@example.com" } as const;

    await act(() => actions.run("view.refresh"));
    expect(invalidate).toHaveBeenCalledOnce();
    act(() => gridProps().onEditCommit!(0, email, value));
    expect(pending()).toBe(1);

    await act(async () => finish());

    expect(pending()).toBe(1);
    expect(gridProps().getRow(0)?.cells[email]).toEqual(value);
    expect(slice().refreshToken).toBe(before);
    expect(toast.message).toHaveBeenCalledWith(
      "Refresh skipped because this table has unsaved edits",
    );
  });

  it("leaves an inline draft alone when metadata invalidation was already in flight", async () => {
    const { slice } = await setup({ stage: false });
    const tabId = useTabsStore.getState().activeId!;
    const before = slice().refreshToken;
    let finish!: () => void;
    const invalidate = vi.spyOn(ipc.schema, "invalidate").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await act(() => actions.run("view.refresh"));
    expect(invalidate).toHaveBeenCalledOnce();
    const stage = vi.fn(() => false);
    const stop = registerWindowWork(() => [
      { id: "cell", title: "Edit id", count: 1, tabId, stage },
    ]);
    try {
      await act(async () => finish());
      expect(slice().refreshToken).toBe(before);
      expect(stage).not.toHaveBeenCalled();
      expect(toast.message).toHaveBeenCalledWith(
        "Refresh skipped because this table has unsaved edits",
      );
    } finally {
      stop();
    }
  });
});

describe("TableTab grid actions", () => {
  it("stages a paste (setValues) with a single undo step", async () => {
    const { slice, pending } = await setup({ stage: false });
    const name = colIndex("name");
    const nickname = colIndex("nickname");
    act(() =>
      gridProps().onAction!({
        type: "setValues",
        edits: [
          { r: 0, c: name, value: { t: "text", v: "Ann" } },
          { r: 0, c: nickname, value: { t: "null" } },
          { r: 1, c: name, value: { t: "text", v: "Bob" } },
        ],
      }),
    );
    expect(pending()).toBe(2);
    expect(slice().staging.undo).toHaveLength(1);
    const row0 = [...slice().staging.changes.values()][0]!;
    expect(row0.patch.get(name)).toEqual({ t: "text", v: "Ann" });
    act(() => gridProps().onAction!({ type: "undo" }));
    expect(pending()).toBe(0);
  });

  it("stages pasted whole rows as new rows, the columns they leave out at their defaults", async () => {
    const { slice } = await setup({ stage: false });
    const name = colIndex("name");
    const email = colIndex("email");
    const before = gridProps().rowCount;
    act(() =>
      gridProps().onAction!({
        type: "insertRows",
        rows: [
          [
            { c: name, value: { t: "text", v: "Cy" } },
            { c: email, value: { t: "text", v: "cy@x.io" } },
          ],
          [{ c: name, value: { t: "text", v: "Dee" } }],
        ],
      }),
    );
    await waitFor(() => expect(gridProps().rowCount).toBe(before + 2));
    const [first, second] = slice().staging.insertOrder.map((k) => slice().staging.changes.get(k)!);
    expect(first!.status).toBe("inserted");
    expect(first!.patch.get(name)).toEqual({ t: "text", v: "Cy" });
    expect(first!.patch.get(email)).toEqual({ t: "text", v: "cy@x.io" });
    expect(second!.patch.get(name)).toEqual({ t: "text", v: "Dee" });
    // `id` is a serial key: DEFAULT, like a new row's.
    expect(second!.patch.get(colIndex("id"))).toEqual({ t: "default" });
    expect(gridProps().getRow(before + 1)?.status).toBe("inserted");
  });

  it("Discard Changes reverts the selected rows", async () => {
    const { pending } = await setup({ stage: false });
    const name = colIndex("name");
    act(() =>
      gridProps().onAction!({
        type: "setValues",
        edits: [
          { r: 0, c: name, value: { t: "text", v: "Ann" } },
          { r: 1, c: name, value: { t: "text", v: "Bob" } },
        ],
      }),
    );
    expect(pending()).toBe(2);
    act(() => gridProps().onAction!({ type: "revertRows", rows: [0] }));
    expect(pending()).toBe(1);
    expect(gridProps().getRow(0)?.status).toBeUndefined();
  });

  it("multi-cell Set NULL is one undo step", async () => {
    const { slice, pending } = await setup({ stage: false });
    const nickname = colIndex("nickname");
    const bio = colIndex("bio");
    act(() =>
      gridProps().onAction!({
        type: "setNull",
        cells: [
          { r: 0, c: nickname },
          { r: 0, c: bio },
          { r: 1, c: nickname },
        ],
      }),
    );
    expect(slice().staging.undo).toHaveLength(1);
    act(() => gridProps().onAction!({ type: "undo" }));
    expect(pending()).toBe(0);
  });

  it("skips Set DEFAULT on saved SQLite rows with a note, but allows it on new rows", async () => {
    const { slice, pending } = await setup({
      profile: "p-sample-sqlite",
      table: { schema: "main", name: "users" },
      stage: false,
    });
    const role = colIndex("role");
    act(() => gridProps().onAction!({ type: "setDefault", cells: [{ r: 0, c: role }] }));
    expect(toast.message).toHaveBeenCalledWith("SQLite cannot set an existing value to DEFAULT", {
      description: "DEFAULT works on new rows only.",
    });
    expect(pending()).toBe(0);

    toast.message.mockReset();
    act(() => gridProps().onAction!({ type: "newRow" }));
    await waitFor(() => expect(gridProps().rowCount).toBeGreaterThan(0));
    const last = gridProps().rowCount - 1;
    act(() => gridProps().onAction!({ type: "setDefault", cells: [{ r: last, c: role }] }));
    expect(toast.message).not.toHaveBeenCalled();
    const inserted = slice().staging.changes.get(slice().staging.insertOrder[0]!)!;
    expect(inserted.patch.get(role)).toEqual({ t: "default" });
  });

  it("tells the inspector about the whole row and how to fetch the full value", async () => {
    const { info } = await setup({ stage: false });
    const { useInspectorStore } = await import("@/stores/inspector");
    const avatar = colIndex("avatar");
    const row = gridProps().getRow(0)!;
    act(() =>
      gridProps().onFocusCell!({
        pos: { r: 0, c: 0 },
        sourceIndex: avatar,
        column: gridProps().columns[avatar]!,
        value: row.cells[avatar]!,
        row,
      }),
    );
    const cell = useInspectorStore.getState().cell!;
    expect(cell.row?.focused).toBe(avatar);
    expect(cell.row?.columns).toBe(gridProps().columns);
    expect(cell.fetch).toEqual({
      connectionId: info.connectionId,
      table: { schema: "public", name: "users" },
      key: expect.objectContaining({ kind: "pk" }),
      column: "avatar",
      databaseTarget: { database: info.currentDatabase },
    });
  });
});

describe("TableTab views and preview tabs", () => {
  it("shows the structure in the same tab: bottom switch and ⌃⌘]", async () => {
    const { id, tabOf } = await setup({ stage: false });
    const back = () => act(() => useTabsStore.getState().setView(id, "table"));
    const bar = screen.getByRole("toolbar", { name: "Table data" });
    expect(within(bar).getByRole("radio", { name: "Data" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    fireEvent.click(within(bar).getByRole("radio", { name: "Structure" }));
    expect(tabOf().kind).toBe("structure");
    back();
    await waitFor(() => expect(actions.has("view.structure")).toBe(true));
    await act(() => actions.run("view.structure"));
    expect(tabOf().kind).toBe("structure");
    expect(useTabsStore.getState().tabs).toHaveLength(1);
  });

  it("pins its preview tab once it has staged edits", async () => {
    const { tabOf } = await setup({ preview: true, stage: true });
    await waitFor(() => expect(tabOf().preview).toBeUndefined());
  });

  it("pins its preview tab once a filter is applied", async () => {
    const { id, tabOf } = await setup({ preview: true, stage: false });
    expect(tabOf().preview).toBe(true);
    act(() => useTableTabsStore.getState().update(id, { filtersVisible: true }));
    expect(tabOf().preview).toBe(true);
    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Ann")] }),
    );
    await waitFor(() => expect(tabOf().preview).toBeUndefined());
  });
});

describe("TableTab staging keys", () => {
  it.each(["none", "pk"] as const)(
    "keeps indistinguishable binary previews selectable without staging mutations for %s identity",
    async (identity) => {
      const read = ipc.browse.rows;
      const preview: Value = { t: "bytes", v: { base64: "AQ==", len: 70_000, truncated: true } };
      const complete: Value = { t: "bytes", v: { base64: "AQ==", len: 1, truncated: false } };
      vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
        const page = await read(...args);
        const values =
          identity === "none"
            ? [preview, preview, complete, complete]
            : [preview, preview, complete];
        return {
          ...page,
          identity,
          pkColumns: identity === "pk" ? ["avatar"] : [],
          rows: values.map((value) =>
            page.columns.map((column, c) => (column.name === "avatar" ? value : page.rows[0]![c]!)),
          ),
        };
      });
      const fetched = vi.spyOn(ipc.browse, "cell").mockResolvedValue(complete);
      const open = vi.spyOn(quickLookWindow, "openQuickLookWindow").mockResolvedValue("opened");
      const { id, info, pending, slice } = await setup({ stage: false });
      const { cellAtColumn, useInspectorStore } = await import("@/stores/inspector");
      const props = gridProps();
      const avatar = colIndex("avatar");
      const email = colIndex("email");
      const replacement: Value = { t: "text", v: "edited@example.com" };
      const first = props.getRow(0)!;
      const second = props.getRow(1)!;
      const third = props.getRow(2)!;
      expect(first.key).not.toBe(second.key);
      expect(first.readOnlyReason).toMatch(/truncated binary/);
      expect(second.readOnlyReason).toBe(first.readOnlyReason);
      expect(third.readOnlyReason).toBeUndefined();
      expect(rowContextOf(id)?.keys.has(first.key)).toBe(false);
      expect(rowContextOf(id)?.keys.has(second.key)).toBe(false);
      expect(rowContextOf(id)?.keys.get(third.key)).toMatchObject({ value: { avatar: complete } });

      act(() => {
        expect(props.onEditCommit!(0, email, replacement)).toBe(false);
        props.onAction!({ type: "setNull", cells: [{ r: 0, c: avatar }] });
        props.onAction!({ type: "setFile", cells: [{ r: 1, c: avatar }] });
        props.onAction!({ type: "setValues", edits: [{ r: 1, c: email, value: replacement }] });
        props.onAction!({ type: "deleteRows", rows: [0, 2] });
      });
      expect(pending()).toBe(0);

      const focus = (c: number) =>
        act(() =>
          props.onFocusCell!({
            pos: { r: 0, c },
            sourceIndex: c,
            column: props.columns[c]!,
            row: first,
            value: first.cells[c]!,
          }),
        );
      focus(email);
      expect(useInspectorStore.getState().cell).toMatchObject({ fetch: null });
      expect(useInspectorStore.getState().cell?.row?.edit).toBeUndefined();
      const inspectedBlob = cellAtColumn(useInspectorStore.getState().cell!, avatar);
      if (identity === "none") {
        expect(inspectedBlob.fetch).toMatchObject({
          column: "avatar",
          key: { kind: "allColumns", value: { avatar: preview } },
          databaseTarget: { database: info.currentDatabase },
        });
      } else {
        expect(inspectedBlob.fetch).toBeNull();
      }
      expect(props.canLoadFullValue!(first, email)).toBe(false);
      await expect(props.onLoadFullValue!(0, email)).rejects.toThrow(/truncated binary/);
      expect(fetched).not.toHaveBeenCalled();

      await props.onOpenQuickLookWindow!(
        first,
        props.columns[avatar]!,
        preview,
        0,
        avatar,
        quickLookIsCurrent,
      );
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ editable: false, backendKey: null }),
        quickLookIsCurrent,
      );
      const readKey = open.mock.lastCall?.[0].readKey;
      focus(avatar);
      expect(props.canLoadFullValue!(first, avatar)).toBe(identity === "none");
      if (identity === "none") {
        expect(readKey).toMatchObject({ kind: "allColumns", value: { avatar: preview } });
        await expect(props.onLoadFullValue!(0, avatar)).resolves.toBe(complete);
        expect(fetched.mock.lastCall?.[2]).toEqual(readKey);
      } else {
        expect(readKey).toBeNull();
        expect(useInspectorStore.getState().cell?.fetch).toBeNull();
        await expect(props.onLoadFullValue!(0, avatar)).rejects.toThrow(/truncated binary/);
        expect(fetched).not.toHaveBeenCalled();
      }

      act(() => {
        props.onAction!({ type: "duplicateRows", rows: [0, 2] });
        props.onEditCommit!(2, email, replacement);
      });
      expect(slice().staging.insertOrder).toHaveLength(1);
      expect(
        slice().staging.changes.get(slice().staging.insertOrder[0]!)?.patch.get(avatar),
      ).toEqual(complete);
      expect(slice().staging.changes.get(third.key)?.patch.get(email)).toEqual(replacement);
      expect(pending()).toBe(2);
      if (identity === "none") {
        const identical = gridProps().getRow(3)!;
        expect(identical.key).not.toBe(third.key);
        expect(rowContextOf(id)?.keys.get(identical.key)).toEqual(
          rowContextOf(id)?.keys.get(third.key),
        );
        expect(identical.cells[email]).not.toEqual(replacement);
        expect(identical.status).toBeUndefined();
      }
    },
  );

  it("opens an otherwise editable source as a Quick Look that needs revalidation during Restore", async () => {
    const open = vi.spyOn(quickLookWindow, "openQuickLookWindow").mockResolvedValue("opened");
    const { info } = await setup({ stage: false });
    const reservationId = crypto.randomUUID();
    act(() => void holdRestoreEdits(reservationId, [info.connectionId]));
    try {
      const props = gridProps();
      const row = props.getRow(0)!;
      const index = colIndex("email");
      expect(props.editable).toBe(false);
      await props.onOpenQuickLookWindow!(
        row,
        props.columns[index]!,
        row.cells[index]!,
        0,
        index,
        quickLookIsCurrent,
      );
      expect(open).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          editable: true,
          needsRestoreRefresh: true,
          column: expect.objectContaining({ editable: true }),
        }),
        quickLookIsCurrent,
      );
    } finally {
      act(() => releaseRestoreEdits(reservationId));
    }
  });

  it("keeps a portable binary read key separate from the exact key used for staging", async () => {
    const connect = ipc.connections.connect;
    vi.spyOn(ipc.connections, "connect").mockImplementationOnce(async (...args) => {
      const info = await connect(...args);
      return { ...info, capabilities: { ...capsOf(info), dialect: "redshift" } };
    });
    const read = ipc.browse.rows;
    const preview: Value = { t: "bytes", v: { base64: "Ag==", len: 70_000, truncated: true } };
    const complete: Value = { t: "bytes", v: { base64: "Ag==", len: 1, truncated: false } };
    vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
      const page = await read(...args);
      return {
        ...page,
        identity: "none",
        pkColumns: [],
        rows: [preview, complete].map((value, r) =>
          page.columns.map((column, c) => (column.name === "avatar" ? value : page.rows[r]![c]!)),
        ),
      };
    });
    const open = vi.spyOn(quickLookWindow, "openQuickLookWindow").mockResolvedValue("opened");
    const { id } = await setup({ stage: false });
    const props = gridProps();
    const avatar = colIndex("avatar");

    for (const r of [0, 1]) {
      const row = props.getRow(r)!;
      await props.onOpenQuickLookWindow!(
        row,
        props.columns[avatar]!,
        row.cells[avatar]!,
        r,
        avatar,
        quickLookIsCurrent,
      );
      const snapshot = open.mock.lastCall?.[0];
      expect(snapshot?.readKey).toMatchObject({
        kind: "allColumns",
        value: { name: row.cells[colIndex("name")] },
      });
      expect(snapshot?.readKey?.value).not.toHaveProperty("avatar");
      const exactKey = rowContextOf(id)?.keys.get(row.key) ?? null;
      expect(snapshot?.backendKey).toEqual(exactKey);
      if (r === 0) expect(exactKey).toBeNull();
      else expect(exactKey).toMatchObject({ value: { avatar: complete } });
    }
  });

  it("commits edits to the correct rows when composite primary key values contain pipes", async () => {
    const readRows = ipc.browse.rows;
    const readMeta = mockFixtures.tableMetaFor;
    const pkColumns = ["name", "nickname"];
    const first = { name: { t: "text", v: "a" }, nickname: { t: "text", v: "b|c" } } as const;
    const second = { name: { t: "text", v: "a|b" }, nickname: { t: "text", v: "c" } } as const;
    vi.spyOn(mockFixtures, "tableMetaFor").mockImplementation((driver, schema, table) => {
      const meta = readMeta(driver, schema, table);
      if (!meta || driver !== "postgres" || schema !== "public" || table !== "users") return meta;
      return {
        ...meta,
        primaryKey: pkColumns,
        columns: meta.columns.map((column) => {
          const keyIndex = pkColumns.indexOf(column.name);
          return {
            ...column,
            isPk: keyIndex >= 0,
            pkOrdinal: keyIndex >= 0 ? keyIndex + 1 : null,
          };
        }),
      };
    });
    vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
      const page = await readRows(...args);
      return {
        ...page,
        pkColumns,
        rows: [first, second].map((key, index) =>
          page.columns.map((column, col) =>
            column.name === "name" || column.name === "nickname"
              ? key[column.name]
              : page.rows[index]![col]!,
          ),
        ),
      };
    });
    const { pending } = await setup({ confirmCommit: false, stage: false });
    const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    const email = colIndex("email");
    const firstEmail = { t: "text", v: "first@example.com" } as const;
    const secondEmail = { t: "text", v: "second@example.com" } as const;

    act(() => {
      gridProps().onEditCommit!(0, email, firstEmail);
      gridProps().onEditCommit!(1, email, secondEmail);
    });
    expect(pending()).toBe(2);
    expect(gridProps().getRow(0)?.cells[email]).toEqual(firstEmail);
    expect(gridProps().getRow(1)?.cells[email]).toEqual(secondEmail);

    await act(() => actions.run("grid.commit"));
    expect(apply).toHaveBeenCalledOnce();
    expect(apply.mock.calls[0]![1]).toMatchObject([
      {
        kind: "rows",
        request: {
          changes: [
            { op: "update", key: { kind: "pk", value: first }, changes: { email: firstEmail } },
            { op: "update", key: { kind: "pk", value: second }, changes: { email: secondEmail } },
          ],
        },
      },
    ]);
  });

  it("stages separate edits for SQL NULL and the text 'NULL' in rows without a primary key", async () => {
    const readRows = ipc.browse.rows;
    const actors = [{ t: "null" }, { t: "text", v: "NULL" }] as const;
    vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
      const page = await readRows(...args);
      return {
        ...page,
        rows: actors.map((actor) =>
          page.columns.map((column, col) =>
            column.name === "actor" ? actor : page.rows[0]![col]!,
          ),
        ),
      };
    });
    const { pending } = await setup({
      stage: false,
      table: { schema: "public", name: "audit_log" },
    });
    const action = colIndex("action");
    const first = { t: "text", v: "first action" } as const;
    const second = { t: "text", v: "second action" } as const;

    act(() => {
      gridProps().onEditCommit!(0, action, first);
      gridProps().onEditCommit!(1, action, second);
    });
    expect(pending()).toBe(2);
    expect(gridProps().getRow(0)?.cells[action]).toEqual(first);
    expect(gridProps().getRow(1)?.cells[action]).toEqual(second);
  });

  it("redoes an undone edit (⇧⌘Z) only while there is something to redo", async () => {
    const { pending, slice } = await setup({ stage: false });
    const name = colIndex("name");
    act(() =>
      gridProps().onAction!({
        type: "setValues",
        edits: [{ r: 0, c: name, value: { t: "text", v: "Zed" } }],
      }),
    );
    expect(actions.has("grid.redo")).toBe(false);
    act(() => gridProps().onAction!({ type: "undo" }));
    expect(pending()).toBe(0);
    await waitFor(() => expect(actions.has("grid.redo")).toBe(true));
    await act(() => actions.run("grid.redo"));
    expect(pending()).toBe(1);
    expect([...slice().staging.changes.values()][0]!.patch.get(name)).toEqual({
      t: "text",
      v: "Zed",
    });
    await waitFor(() => expect(actions.has("grid.redo")).toBe(false));
  });

  it("previews a redone row with its original key after moving to the next page", async () => {
    const { id, info, pending, slice } = await setup({ stage: false, limit: 10 });
    const firstRow = gridProps().getRow(0)!;
    const firstKey = rowContextOf(id)!.keys.get(firstRow.key);
    const value = { t: "text", v: "Redone from the previous page" } as const;
    act(() =>
      gridProps().onAction!({
        type: "setValues",
        edits: [{ r: 0, c: colIndex("name"), value }],
      }),
    );
    expect(pending()).toBe(1);
    act(() => gridProps().onAction!({ type: "undo" }));
    expect(pending()).toBe(0);

    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(slice().page?.offset).toBe(10));
    expect(gridProps().getRow(0)?.key).not.toBe(firstRow.key);
    expect(actions.has("grid.redo")).toBe(true);

    await act(() => actions.run("grid.redo"));
    expect(pending()).toBe(1);
    const { problems, sources } = collectWorkspace(info.connectionId);
    expect(problems).toEqual([]);
    expect(sources).toMatchObject([
      {
        group: {
          kind: "rows",
          request: {
            changes: [
              { op: "update", rowId: firstRow.key, key: firstKey, changes: { name: value } },
            ],
          },
        },
      },
    ]);
  });

  it("Set Value ▸ EMPTY stages '' in text columns only", async () => {
    const { pending, slice } = await setup({ stage: false });
    act(() =>
      gridProps().onAction!({
        type: "setEmpty",
        cells: [
          { r: 0, c: colIndex("name") },
          { r: 0, c: colIndex("role") },
        ],
      }),
    );
    expect(pending()).toBe(1);
    const change = [...slice().staging.changes.values()][0]!;
    expect(change.patch.get(colIndex("name"))).toEqual({ t: "text", v: "" });
    expect(change.patch.has(colIndex("role"))).toBe(false);
    expect(toast.message).not.toHaveBeenCalled();

    act(() => gridProps().onAction!({ type: "setEmpty", cells: [{ r: 1, c: colIndex("role") }] }));
    expect(pending()).toBe(1);
    expect(toast.message).toHaveBeenCalledWith("EMPTY applies to text columns only");
  });
});

describe("TableTab filters", () => {
  it("a quick filter replaces the filters, shows the bar and applies", async () => {
    const { slice } = await setup({ stage: false });
    act(() =>
      gridProps().onQuickFilter!({
        column: column("name"),
        op: "in",
        values: [
          { t: "text", v: "Ann" },
          { t: "text", v: "Smith, J" },
        ],
      }),
    );
    expect(slice().filters).toEqual([
      expect.objectContaining({ column: "name", op: "in", value: 'Ann, "Smith, J"' }),
    ]);
    expect(slice().filtersVisible).toBe(true);
    expect(await screen.findByDisplayValue('Ann, "Smith, J"')).toBeInTheDocument();

    // An empty string cannot be an = value (blank conditions are skipped): it becomes IN ("").
    act(() =>
      gridProps().onQuickFilter!({
        column: column("nickname"),
        op: "ne",
        values: [{ t: "text", v: "" }],
      }),
    );
    expect(slice().filters).toEqual([
      expect.objectContaining({ column: "nickname", op: "notIn", value: '""' }),
    ]);

    act(() => gridProps().onQuickFilter!({ column: column("nickname"), op: "isNull", values: [] }));
    expect(slice().filters).toEqual([
      expect.objectContaining({ column: "nickname", op: "isNull", value: "" }),
    ]);
  });

  it("a quick filter asks about pending edits first", async () => {
    const { slice } = await setup({ stage: true });
    act(() =>
      gridProps().onQuickFilter!({
        column: column("name"),
        op: "eq",
        values: [{ t: "text", v: "Ann" }],
      }),
    );
    expect(await screen.findByText("1 pending change")).toBeInTheDocument();
    expect(slice().filters).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Discard and Continue" }));
    expect(slice().filters).toEqual([expect.objectContaining({ column: "name", value: "Ann" })]);
  });

  it("keeps draft filters when clearing is canceled in the pending-edit prompt", async () => {
    const { id, pending, slice } = await setup({ stage: false });
    act(() =>
      gridProps().onQuickFilter!({
        column: column("name"),
        op: "eq",
        values: [{ t: "text", v: "Ann" }],
      }),
    );
    const value = await screen.findByDisplayValue("Ann");
    fireEvent.change(value, { target: { value: "New search phrase" } });
    await waitFor(() => expect(gridProps().editable).toBe(true));
    act(() =>
      useTableTabsStore.getState().update(id, { staging: insertRow(emptyStaging(), "new:1", []) }),
    );

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(await screen.findByRole("button", { name: "Keep Editing" }));

    expect(screen.getByRole("textbox", { name: "Filter value" })).toHaveValue("New search phrase");
    expect(slice().filters).toEqual([expect.objectContaining({ column: "name", value: "Ann" })]);
    expect(pending()).toBe(1);

    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(await screen.findByRole("button", { name: "Discard and Continue" }));
    expect(screen.getByRole("textbox", { name: "Filter value" })).toHaveValue("");
    expect(slice().filters).toEqual([]);
    expect(pending()).toBe(0);
  });

  it("Filter with Column focuses a new condition; ⌘I / ⇧⌘I / ⎋ work in the bar", async () => {
    const { slice } = await setup({ stage: false });
    act(() => gridProps().onFilterColumn!(column("email")));
    expect(slice().filtersVisible).toBe(true);
    const value = await screen.findByRole("textbox", { name: "Filter value" });
    expect(value).toHaveFocus();
    expect(screen.getByRole("combobox", { name: "Filter column" })).toHaveTextContent("email");

    fireEvent.change(value, { target: { value: "a@x.io" } });
    fireEvent.keyDown(value, { key: "i", code: "KeyI", ...mod });
    // ⌘I clones the column and the operator; the value is blank, ready to type.
    let values = screen.getAllByRole("textbox", { name: "Filter value" });
    expect(values.map((v) => (v as HTMLInputElement).value)).toEqual(["a@x.io", ""]);
    for (const c of screen.getAllByRole("combobox", { name: "Filter column" }))
      expect(c).toHaveTextContent(/^email/);
    expect(values[1]).toHaveFocus();

    // ⇧⌘I removes the focused condition (the bar's "filter" scope wins over the global key).
    fireEvent.change(values[1]!, { target: { value: "b@x.io" } });
    await waitFor(() => expect(actions.has("filter.remove")).toBe(true));
    fireEvent.keyDown(values[1]!, { key: "I", code: "KeyI", ...mod, shiftKey: true });
    values = screen.getAllByRole("textbox", { name: "Filter value" });
    expect(values.map((v) => (v as HTMLInputElement).value)).toEqual(["a@x.io"]);
    expect(values[0]).toHaveFocus();
    expect(slice().filters).toEqual([]);

    fireEvent.keyDown(values[0]!, { key: "Enter", code: "Enter", ...mod });
    expect(slice().filters).toEqual([
      expect.objectContaining({ column: "email", value: "a@x.io" }),
    ]);

    fireEvent.keyDown(values[0]!, { key: "Escape", code: "Escape" });
    expect(slice().filtersVisible).toBe(false);
  });

  it("returns focus to the next filter value when removing a condition from its button", async () => {
    const user = userEvent.setup();
    const { slice } = await setup({ stage: false });
    await user.click(screen.getByRole("button", { name: "Filters" }));
    const values = () => screen.getAllByRole("textbox", { name: "Filter value" });
    const removes = () => screen.getAllByRole("button", { name: "Remove filter" });
    await user.type(values()[0]!, "1");
    await user.click(screen.getByRole("button", { name: "Add filter" }));
    await user.type(values()[1]!, "2");

    removes()[0]!.focus();
    await user.keyboard("{Enter}");
    expect(values()).toHaveLength(1);
    expect(values()[0]).toHaveValue("2");
    expect(values()[0]).toHaveFocus();
    expect(slice().filters).toEqual([]);

    await user.click(removes()[0]!);
    expect(values()[0]).toHaveValue("");
    expect(values()[0]).toHaveFocus();
  });

  it("⌥⌘F opens and closes the Columns menu", async () => {
    await setup({ stage: false });
    await waitFor(() => expect(actions.has("grid.columns")).toBe(true));
    await act(() => actions.run("grid.columns"));
    expect(await screen.findByText("Columns to Show…")).toBeInTheDocument();
    await act(() => actions.run("grid.columns"));
    await waitFor(() => expect(screen.queryByText("Columns to Show…")).not.toBeInTheDocument());
  });
});

describe("TableTab bottom bar", () => {
  it("shows the page's place, the row count and the query time, with the SELECT as its tooltip", async () => {
    const { slice, info } = await setup({ stage: false, limit: 10 });
    const { count } = await ipc.browse.count(
      info.connectionId,
      { schema: "public", name: "users" },
      null,
      false,
    );
    const summary = await screen.findByTestId("row-summary");
    await waitFor(() =>
      expect(summary).toHaveTextContent(
        new RegExp(`^1–10 of ${count.toLocaleString()} rows\\s*· 4 ms$`),
      ),
    );
    expect(summary).toHaveAttribute("title", slice().page!.sql);
    // No header toolbar above the grid any more.
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
  });

  it("says how many of the table's rows are selected while the grid has a selection", async () => {
    vi.spyOn(ipc.browse, "count").mockResolvedValue({ count: 1204, exact: true });
    await setup({ stage: false, limit: 10 });
    const summary = await screen.findByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of 1,204 rows/));
    act(() => gridProps().onSelectionChange!(3));
    expect(summary).toHaveTextContent(/^3 of 1,204 rows selected\s*· 4 ms$/);
    // Staged new rows count among the rows too.
    act(() => gridProps().onAction!({ type: "newRow" }));
    await waitFor(() => expect(summary).toHaveTextContent(/^3 of 1,205 rows selected/));
    act(() => gridProps().onSelectionChange!(0));
    expect(summary).toHaveTextContent(/^1–10 of /);
  });

  it("keeps the '~' of an estimated count in 'N of ~M rows selected'", async () => {
    vi.spyOn(ipc.browse, "count").mockResolvedValue({ count: 999_985, exact: false });
    await setup({ stage: false, limit: 10 });
    const summary = await screen.findByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of ~999,985 rows/));
    act(() => gridProps().onSelectionChange!(15));
    expect(summary).toHaveTextContent(/^15 of ~999,985 rows selected/);
  });

  it("falls back to the page's rows while the count is pending", async () => {
    vi.spyOn(ipc.browse, "count").mockImplementation(() => new Promise(() => {}));
    const { slice } = await setup({ stage: false, limit: 10 });
    const summary = await screen.findByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of … rows/));
    act(() => gridProps().onSelectionChange!(3));
    expect(summary).toHaveTextContent(/^3 of 10 rows selected\s*· 4 ms$/);
    const next = screen.getByRole("button", { name: "Next page" });
    expect(next).toBeEnabled();
    fireEvent.click(next);
    expect(slice().offset).toBe(10);
  });

  it("turns an unfiltered page with the paging shortcut when counts are unavailable", async () => {
    const connect = ipc.connections.connect;
    vi.spyOn(ipc.connections, "connect").mockImplementationOnce(async (...args) => {
      const info = await connect(...args);
      const caps = capsOf(info);
      return { ...info, capabilities: { ...caps, data: { ...caps.data, count: "none" } } };
    });
    const count = vi.spyOn(ipc.browse, "count");
    const { slice } = await setup({ stage: false, limit: 10 });
    expect(screen.getByTestId("row-summary")).toHaveTextContent(/^1–10 rows/);
    expect(screen.getByRole("button", { name: "Next page" })).toBeEnabled();
    await act(() => actions.run("grid.next-page"));
    expect(slice().offset).toBe(10);
    await waitFor(() => expect(screen.getByTestId("row-summary")).toHaveTextContent(/^11–20 rows/));
    expect(count).not.toHaveBeenCalled();
  });

  it("does not select a row from a pending jump after sorting to the same page offset", async () => {
    const { slice, qc, info } = await setup({ stage: false, limit: 10 });
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(slice().page?.offset).toBe(10));
    qc.removeQueries({
      queryKey: ["rows", info.connectionId],
      predicate: (query) => (query.queryKey[3] as { offset?: number })?.offset === 0,
    });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    const read = ipc.browse.rows;
    const browse = vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
      if (args[1].offset === 0 && args[1].sort.length === 0) await waiting;
      return read(...args);
    });
    const jump = async (row: string, name: string) => {
      await act(() => actions.run("grid.jump-column"));
      const search = screen.getByRole("combobox", { name: "Jump to a column, row, or value" });
      fireEvent.change(search, { target: { value: row } });
      fireEvent.click(screen.getByRole("option", { name }));
    };
    try {
      await jump("5", "Go to row 5 in table");
      await waitFor(() =>
        expect(browse).toHaveBeenCalledExactlyOnceWith(
          info.connectionId,
          expect.objectContaining({ offset: 0, sort: [] }),
          expect.anything(),
        ),
      );

      act(() => gridProps().onSortChange!([{ column: "id", dir: "desc", nulls: null }]));
      await waitFor(() => expect(slice().page?.offset).toBe(0));
      expect(slice().offset).toBe(0);
      expect(gridProps().revealCell).toBeNull();

      await jump("15", "Go to row 15");
      await waitFor(() => expect(slice().page?.offset).toBe(10));
      expect(gridProps().revealCell).toEqual({ r: 4, c: 0 });
    } finally {
      release();
    }
  });

  it("waits for the requested page before jumping to one of its rows", async () => {
    vi.spyOn(ipc.browse, "count").mockResolvedValue({ count: 1204, exact: true });
    const { slice } = await setup({ stage: false, limit: 10 });
    const first = gridProps().getRow(0)!;
    const email = first.cells[colIndex("email")];
    if (email?.t !== "text") throw new Error("The fixture's first row needs an email");
    const readRows = ipc.browse.rows;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const browse = vi.spyOn(ipc.browse, "rows").mockImplementation(async (id, req, options) => {
      if (req.offset === 10) await held;
      return readRows(id, req, options);
    });

    try {
      const next = screen.getByRole("button", { name: "Next page" });
      await waitFor(() => expect(next).toBeEnabled());
      fireEvent.click(next);
      await waitFor(() => expect(browse).toHaveBeenCalled());
      expect(slice().offset).toBe(10);
      expect(gridProps().getRow(0)?.key).toBe(first.key);

      await act(() => actions.run("grid.jump-column"));
      const search = screen.getByRole("combobox", { name: "Jump to a column, row, or value" });
      fireEvent.change(search, { target: { value: email.v } });
      expect.soft(screen.queryByRole("option", { name: /Row 11/ })).toBeNull();
      fireEvent.change(search, { target: { value: "15" } });
      fireEvent.click(screen.getByRole("option", { name: "Go to row 15 in table" }));

      expect.soft(gridProps().revealCell).toBeNull();
      release();
      await waitFor(() => expect(gridProps().getRow(0)?.key).not.toBe(first.key));
      await waitFor(() => expect(gridProps().revealCell).toEqual({ r: 4, c: 0 }));
    } finally {
      release();
    }
  });

  it.each(["button", "shortcut"] as const)(
    "continues past an underestimated count using the Next Page %s",
    async (route) => {
      vi.spyOn(ipc.browse, "count").mockResolvedValue({ count: 10, exact: false });
      const { slice } = await setup({ stage: false, limit: 10 });
      const summary = screen.getByTestId("row-summary");
      await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of ~10 rows/));

      if (route === "button") {
        fireEvent.click(screen.getByRole("button", { name: "Next page" }));
      } else {
        await act(() => actions.run("grid.next-page"));
      }

      await waitFor(() => expect(slice().page?.offset).toBe(10));
      expect(summary).toHaveTextContent(/^11–20/);
    },
  );

  it("jumps to a table row beyond an underestimated count", async () => {
    vi.spyOn(ipc.browse, "count").mockResolvedValue({ count: 10, exact: false });
    const { slice } = await setup({ stage: false, limit: 10 });
    await waitFor(() =>
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^1–10 of ~10 rows/),
    );

    await act(() => actions.run("grid.jump-column"));
    const search = screen.getByRole("combobox", { name: "Jump to a column, row, or value" });
    fireEvent.change(search, { target: { value: "15" } });
    fireEvent.click(screen.getByRole("option", { name: "Go to row 15" }));

    await waitFor(() => expect(slice().page?.offset).toBe(10));
    expect(gridProps().revealCell).toEqual({ r: 4, c: 0 });
    expect(screen.getByTestId("row-summary")).toHaveTextContent(/^11–20/);
  });

  it("stops paging on a short page despite a higher estimated count", async () => {
    vi.spyOn(ipc.browse, "count").mockResolvedValue({ count: 1000, exact: false });
    const readRows = ipc.browse.rows;
    vi.spyOn(ipc.browse, "rows").mockImplementation(async (id, req, options) => {
      const page = await readRows(id, req, options);
      return req.offset === 10 ? { ...page, rows: page.rows.slice(0, 3) } : page;
    });
    const { slice } = await setup({ stage: false, limit: 10 });
    const summary = screen.getByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of ~1,000 rows/));

    const next = screen.getByRole("button", { name: "Next page" });
    fireEvent.click(next);
    await waitFor(() => expect(summary).toHaveTextContent(/^11–13/));
    expect(next).toBeDisabled();
    await act(() => actions.run("grid.next-page"));
    expect(slice().offset).toBe(10);

    fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10/));
    expect(next).toBeEnabled();
  });

  it.each(["Next page button", "paging shortcut"] as const)(
    "ignores the old unfiltered count for the %s while a filtered count is pending",
    async (route) => {
      let answer!: (count: Awaited<ReturnType<typeof ipc.browse.count>>) => void;
      const waiting = new Promise<Awaited<ReturnType<typeof ipc.browse.count>>>((resolve) => {
        answer = resolve;
      });
      const count = vi
        .spyOn(ipc.browse, "count")
        .mockImplementation(async (_c, _t, filter) =>
          filter ? waiting : { count: 1204, exact: true },
        );
      let releaseRows!: () => void;
      const holdRows = new Promise<void>((resolve) => (releaseRows = resolve));
      const browse = ipc.browse.rows;
      const rows = vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
        if (args[1].filter) await holdRows;
        return browse(...args);
      });
      const { slice } = await setup({ stage: false, limit: 10 });
      const summary = screen.getByTestId("row-summary");
      await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of 1,204 rows/));
      const next = screen.getByRole("button", { name: "Next page" });
      expect(next).toBeEnabled();
      const goNext = async () => {
        if (route === "Next page button") fireEvent.click(next);
        else await act(() => actions.run("grid.next-page"));
      };
      const email = colIndex("email");
      const value = gridProps().getRow(0)!.cells[email]!;

      try {
        act(() =>
          gridProps().onQuickFilter!({ column: column("email"), op: "eq", values: [value] }),
        );
        await waitFor(() =>
          expect(rows).toHaveBeenLastCalledWith(
            expect.anything(),
            expect.objectContaining({ filter: expect.anything() }),
            expect.anything(),
          ),
        );
        expect(gridProps().rowCount).toBe(10);
        await goNext();
        expect(slice().offset).toBe(0);
        expect(next).toBeDisabled();

        await act(async () => releaseRows());
        await waitFor(() => expect(gridProps().rowCount).toBe(1));
        expect(count.mock.calls.at(-1)?.[2]?.items).toEqual([
          expect.objectContaining({ values: [value] }),
        ]);
        await goNext();
        expect(slice().offset).toBe(0);
        expect(next).toBeDisabled();
        expect(summary).toHaveTextContent(/^1–1 of … rows/);
        expect(slice().count).toBeNull();

        await act(async () => answer({ count: 1, exact: true }));
        await waitFor(() => expect(summary).toHaveTextContent(/^1–1 of 1 row/));
        expect(next).toBeDisabled();
      } finally {
        await act(async () => {
          releaseRows();
          answer({ count: 1, exact: true });
        });
      }
    },
  );

  it("[+ Row] runs the grid's new-row action; it is disabled on read-only tables", async () => {
    const { pending } = await setup({ stage: false });
    const add = screen.getByRole("button", { name: "Add row" });
    expect(add).toBeEnabled();
    // The grid's own handler (it focuses the new row) when it has one…
    const handler = vi.fn();
    const unregister = actions.register("grid.new-row", handler);
    fireEvent.click(add);
    expect(handler).toHaveBeenCalledOnce();
    expect(pending()).toBe(0);
    unregister();
    // …else the row is inserted directly.
    fireEvent.click(add);
    expect(pending()).toBe(1);
  });

  it("[+ Row] is disabled on a view", async () => {
    await setup({ stage: false, table: { schema: "public", name: "active_users" } });
    expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();
  });

  it("[Filters] toggles the bar and counts the applied conditions", async () => {
    const { id, slice } = await setup({ stage: false });
    const filters = screen.getByRole("button", { name: "Filters" });
    expect(filters).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(filters);
    expect(slice().filtersVisible).toBe(true);
    expect(filters).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("textbox", { name: "Filter value" })).toBeInTheDocument();
    // A blank condition filters nothing, so it is not counted.
    act(() =>
      useTableTabsStore.getState().update(id, {
        filters: [newFilterRow("name", "eq", "Ann"), newFilterRow("email", "eq", "")],
      }),
    );
    expect(filters).toHaveTextContent(/1$/);
    fireEvent.click(filters);
    expect(slice().filtersVisible).toBe(false);
  });

  it("shows the applied conjunction after reapplying the existing AND filters", async () => {
    const { id, slice } = await setup({ stage: false });
    const applied = [newFilterRow("id", "ge", "1"), newFilterRow("id", "le", "2")];
    act(() =>
      useTableTabsStore.getState().update(id, {
        filters: applied,
        conjunction: "and",
        filtersVisible: true,
      }),
    );
    const toggle = screen.getByTitle("Toggle AND / OR for all conditions");
    fireEvent.click(toggle);
    expect(toggle).toHaveTextContent("OR");
    expect(slice().conjunction).toBe("and");

    fireEvent.click(screen.getByRole("button", { name: "Apply All" }));
    expect(toggle).toHaveTextContent("AND");
    expect(slice().filters).toBe(applied);
    expect(slice().conjunction).toBe("and");
    expect(slice().filterDraft).toBeNull();
  });

  it("⌘F opens the bar on the last applied filter's value, and keeps it open", async () => {
    const { id, slice } = await setup({ stage: false });
    // Applied: name = Ann and email = x; the unchecked and the blank rows are not applied.
    const skipped = { ...newFilterRow("role", "eq", "admin"), enabled: false };
    act(() =>
      useTableTabsStore.getState().update(id, {
        filters: [
          newFilterRow("name", "eq", "Ann"),
          newFilterRow("email", "eq", "x"),
          skipped,
          newFilterRow("name", "eq", ""),
        ],
      }),
    );
    await waitFor(() => expect(actions.has("grid.filter")).toBe(true));
    await act(() => actions.run("grid.filter"));
    expect(slice().filtersVisible).toBe(true);
    const values = await screen.findAllByRole("textbox", { name: "Filter value" });
    await waitFor(() => expect(document.activeElement).toBe(values[1]));
    expect(values[1]).toHaveValue("x");
    // Already open: ⌘F does not close it, it goes back to that value.
    act(() => values[0]!.focus());
    await act(() => actions.run("grid.filter"));
    expect(slice().filtersVisible).toBe(true);
    expect(document.activeElement).toBe(values[1]);
    // Nothing applied: the last row.
    act(() => useTableTabsStore.getState().update(id, { filters: [skipped] }));
    await act(() => actions.run("grid.filter"));
    const [only] = screen.getAllByRole("textbox", { name: "Filter value" });
    expect(document.activeElement).toBe(only);
  });

  it("the ⚙ popover goes to an offset and offers the last page after an exact count", async () => {
    // An estimated count (as for a big table), exact on request.
    const count = vi
      .spyOn(ipc.browse, "count")
      .mockImplementation(async (_c, _t, _f, exact) =>
        exact ? { count: 50, exact: true } : { count: 1000, exact: false },
      );
    const { slice, info } = await setup({ stage: false, limit: 10 });
    const users = { schema: "public", name: "users" };
    const summary = screen.getByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of ~1,000 rows/));
    const settings = () => screen.getByRole("button", { name: "Pagination settings" });

    fireEvent.click(settings());
    const offset = await screen.findByRole("spinbutton", { name: "Offset" });
    expect(screen.getByRole("combobox", { name: "Limit" })).toHaveTextContent("10 rows");
    fireEvent.change(offset, { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(slice().offset).toBe(25));
    await waitFor(() => expect(screen.queryByRole("spinbutton")).not.toBeInTheDocument());

    fireEvent.click(settings());
    expect(await screen.findByRole("button", { name: "Last Page" })).toBeDisabled();
    fireEvent.click(await screen.findByRole("button", { name: "Count Rows Exactly" }));
    expect(count).toHaveBeenCalledWith(info.connectionId, users, null, true, null, {
      signal: expect.any(AbortSignal),
    });
    await waitFor(() => expect(summary).toHaveTextContent(/of 50 rows/));
    fireEvent.click(settings());
    expect(await screen.findByRole("button", { name: "Count Rows Exactly" })).toBeDisabled();
    const last = screen.getByRole("button", { name: "Last Page" });
    expect(last).toBeEnabled();
    fireEvent.click(last);
    await waitFor(() => expect(slice().offset).toBe(40));

    fireEvent.click(settings());
    fireEvent.click(await screen.findByRole("button", { name: "First Page" }));
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of 50 rows/));
  });

  it("an estimated count in the summary is exact on a click", async () => {
    const count = vi
      .spyOn(ipc.browse, "count")
      .mockImplementation(async (_c, _t, _f, exact) =>
        exact ? { count: 50, exact: true } : { count: 1000, exact: false },
      );
    await setup({ stage: false, limit: 10 });
    fireEvent.click(await screen.findByRole("button", { name: "~1,000" }));
    expect(count).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), null, true, null, {
      signal: expect.any(AbortSignal),
    });
    await waitFor(() =>
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^1–10 of 50 rows/),
    );
  });

  it("shares one pending exact count between the estimate and pagination controls", async () => {
    let finish!: (count: RowCount) => void;
    const exactCount = new Promise<RowCount>((resolve) => (finish = resolve));
    const count = vi
      .spyOn(ipc.browse, "count")
      .mockImplementation(async (_c, _t, _f, exact) =>
        exact ? exactCount : { count: 1000, exact: false },
      );
    await setup({ stage: false, limit: 10 });
    const estimate = await screen.findByRole("button", { name: "~1,000" });

    fireEvent.click(estimate);
    fireEvent.click(estimate);
    fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
    const recount = await screen.findByRole("button", { name: "Count Rows Exactly" });
    fireEvent.click(recount);
    expect(count.mock.calls.filter(([, , , exact]) => exact)).toHaveLength(1);
    expect(estimate).toBeDisabled();
    expect(recount).toBeDisabled();

    await act(async () => finish({ count: 50, exact: true }));
    await waitFor(() =>
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^1–10 of 50 rows/),
    );
  });

  it("keeps a finished exact count when an earlier automatic estimate answers late", async () => {
    let finish!: (count: RowCount) => void;
    const estimate = new Promise<RowCount>((resolve) => (finish = resolve));
    const count = vi
      .spyOn(ipc.browse, "count")
      .mockImplementation(async (_c, _t, _f, exact) =>
        exact ? { count: 50, exact: true } : estimate,
      );
    const { qc, info } = await setup({ stage: false, limit: 10 });
    const summary = screen.getByTestId("row-summary");
    const automatic = count.mock.calls.find(([, , , exact]) => !exact);
    expect(automatic?.[5]?.signal?.aborted).toBe(false);

    fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Count Rows Exactly" }));
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of 50 rows/));
    await act(async () => finish({ count: 1000, exact: false }));

    expect(qc.getQueriesData({ queryKey: ["count", info.connectionId] })).toEqual([
      [expect.any(Array), { count: 50, exact: true }],
    ]);
    expect(summary).toHaveTextContent(/^1–10 of 50 rows/);
  });

  it("allows a new exact count after filtering and ignores the stopped count's late result", async () => {
    let finish!: (count: RowCount) => void;
    const original = new Promise<RowCount>((resolve) => (finish = resolve));
    const count = vi
      .spyOn(ipc.browse, "count")
      .mockImplementation(async (_c, _t, filter, exact) => {
        if (!exact) return { count: 1000, exact: false };
        return filter ? { count: 50, exact: true } : original;
      });
    const { id, info, qc } = await setup({ stage: false, limit: 10 });
    fireEvent.click(await screen.findByRole("button", { name: "~1,000" }));
    const stopped = count.mock.calls.find(([, , filter, exact]) => !filter && exact)?.[5]?.signal;
    expect(stopped?.aborted).toBe(false);

    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Ayu")] }),
    );
    await waitFor(() => expect(stopped?.aborted).toBe(true));
    const estimate = await screen.findByRole("button", { name: "~1,000" });
    expect(estimate).toBeEnabled();
    fireEvent.click(estimate);
    await waitFor(() => expect(screen.getByTestId("row-summary")).toHaveTextContent(/ of 50 rows/));
    await act(async () => finish({ count: 500, exact: true }));

    const unfiltered = qc
      .getQueriesData<RowCount>({ queryKey: ["count", info.connectionId] })
      .find(([key]) => key[3] === null);
    expect(unfiltered?.[1]).toEqual({ count: 1000, exact: false });
    expect(screen.getByTestId("row-summary")).toHaveTextContent(/ of 50 rows/);
  });

  it("paging asks about pending edits first", async () => {
    const { slice } = await setup({ stage: true, limit: 10 });
    fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
    fireEvent.change(await screen.findByRole("spinbutton", { name: "Offset" }), {
      target: { value: "30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    expect(await screen.findByText("1 pending change")).toBeInTheDocument();
    expect(slice().offset).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Discard and Continue" }));
    expect(slice().offset).toBe(30);
  });

  it("keeps the prior page readable but prevents cell edits until the next page loads", async () => {
    const { slice, pending } = await setup({ stage: false, limit: 10 });
    const first = gridProps().getRow(0)!;
    const email = gridProps().columns.findIndex((column) => column.id === "email");
    const readRows = ipc.browse.rows;
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const rows = vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
      if (args[1].offset === 10) await hold;
      return readRows(...args);
    });
    try {
      const next = screen.getByRole("button", { name: "Next page" });
      await waitFor(() => expect(next).toBeEnabled());
      fireEvent.click(next);
      await waitFor(() => expect(rows).toHaveBeenCalled());
      expect(slice().offset).toBe(10);
      expect(gridProps().getRow(0)?.key).toBe(first.key);
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^1–10/);

      act(() => {
        gridProps().onEditCommit?.(0, email, { t: "text", v: "new-page@example.com" });
        gridProps().onAction?.({ type: "setNull", cells: [{ r: 0, c: email }] });
      });
      expect(pending()).toBe(0);
      expect(gridProps().editable).toBe(false);
      expect(screen.getByRole("button", { name: "Add row" })).toBeDisabled();

      release();
      await waitFor(() => expect(gridProps().getRow(0)?.key).not.toBe(first.key));
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^11–20/);
      expect(gridProps().editable).toBe(true);
      const newFirst = gridProps().getRow(0)!;
      act(() => gridProps().onEditCommit?.(0, email, { t: "text", v: "second@example.com" }));
      expect(pending()).toBe(1);
      expect(slice().staging.changes.has(newFirst.key)).toBe(true);
      expect(slice().staging.changes.has(first.key)).toBe(false);
    } finally {
      release();
    }
  });

  it("waits for a new cursor before advancing again, even through the paging shortcut", async () => {
    const connect = ipc.connections.connect;
    vi.spyOn(ipc.connections, "connect").mockImplementationOnce(async (...args) => {
      const info = await connect(...args);
      const caps = capsOf(info);
      return { ...info, capabilities: { ...caps, data: { ...caps.data, paging: "cursor" } } };
    });
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    const readRows = ipc.browse.rows;
    const rows = vi.spyOn(ipc.browse, "rows").mockImplementation(async (id, req, options) => {
      if (req.cursor === "second") await hold;
      const offset = req.cursor === "third" ? 20 : req.cursor === "second" ? 10 : 0;
      const page = await readRows(id, { ...req, offset }, options);
      return { ...page, nextCursor: offset === 0 ? "second" : offset === 10 ? "third" : null };
    });

    try {
      const { slice } = await setup({ stage: false, limit: 10 });
      const first = gridProps().getRow(0)?.key;
      const next = screen.getByRole("button", { name: "Next page" });
      fireEvent.click(next);
      await waitFor(() =>
        expect(rows).toHaveBeenLastCalledWith(
          expect.any(String),
          expect.objectContaining({ cursor: "second" }),
          expect.anything(),
        ),
      );
      expect(gridProps().getRow(0)?.key).toBe(first);
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^1–10/);
      fireEvent.click(next);
      await act(() => actions.run("grid.next-page"));
      expect(slice().cursorPages?.stack).toEqual([{ cursor: "second", before: 10 }]);
      expect(next).toBeDisabled();
      expect(screen.getByRole("button", { name: "Previous page" })).toBeEnabled();

      release();
      await waitFor(() => expect(next).toBeEnabled());
      expect(screen.getByTestId("row-summary")).toHaveTextContent(/^11–20/);
      fireEvent.click(next);
      expect(slice().cursorPages?.stack).toEqual([
        { cursor: "second", before: 10 },
        { cursor: "third", before: 20 },
      ]);
    } finally {
      release();
    }
  });
});

describe("TableTab cursor resets", () => {
  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => {};
    Element.prototype.scrollIntoView ??= () => {};
  });

  function mockCursorRows(holdCursorPage?: Promise<void>) {
    const connect = ipc.connections.connect;
    vi.spyOn(ipc.connections, "connect").mockImplementationOnce(async (...args) => {
      const info = await connect(...args);
      const caps = capsOf(info);
      return { ...info, capabilities: { ...caps, data: { ...caps.data, paging: "cursor" } } };
    });
    const read = ipc.browse.rows;
    return vi.spyOn(ipc.browse, "rows").mockImplementation(async (id, req, options) => {
      const page = await read(id, { ...req, offset: req.cursor ? req.limit : 0 }, options);
      if (req.cursor) await holdCursorPage;
      return { ...page, nextCursor: req.cursor ? null : "second" };
    });
  }

  async function setupFilter(limit = 10) {
    const table = await setup({ stage: false, limit });
    act(() =>
      useTableTabsStore.getState().update(table.id, {
        filters: [newFilterRow("id", "ge", "1")],
        filtersVisible: true,
      }),
    );
    const input = await screen.findByRole("textbox", { name: "Filter value" });
    const next = screen.getByRole("button", { name: "Next page" });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    return { input, next, info: table.info, slice: table.slice };
  }

  it("starts at the first page when returning to an earlier filter while its old cursor page loads", async () => {
    let finish!: () => void;
    const rows = mockCursorRows(new Promise<void>((resolve) => (finish = resolve)));
    try {
      const { input, next, slice } = await setupFilter();
      await waitFor(() => expect(rows.mock.calls.at(-1)?.[1].cursor).toBe("second"));
      const cursor = slice().cursorPages;
      expect(cursor?.stack).toEqual([{ cursor: "second", before: 10 }]);

      fireEvent.change(input, { target: { value: "21" } });
      expect(slice().cursorPages).toBe(cursor);
      expect(slice().filters[0]?.value).toBe("1");
      fireEvent.keyDown(input, { key: "Enter" });
      await waitFor(() => expect(next).toBeEnabled());
      expect(slice().filters[0]?.value).toBe("21");
      const previous = screen.getByRole("button", { name: "Previous page" });
      expect(previous).toBeDisabled();

      fireEvent.change(input, { target: { value: "1" } });
      fireEvent.keyDown(input, { key: "Enter" });
      expect(previous).toBeDisabled();
      expect(slice().cursorPages).toBeNull();
      await waitFor(() => expect(next).toBeEnabled());

      await act(async () => finish());
      expect(slice().page?.offset).toBe(0);
      expect(rows.mock.calls.filter(([, req]) => req.cursor === "second")).toHaveLength(1);
    } finally {
      finish();
    }
  });

  it.each(["Apply All", "Go"] as const)(
    "returns to the first cursor page with %s",
    async (action) => {
      mockCursorRows();
      const { slice } = await setupFilter();
      await waitFor(() => expect(slice().page?.offset).toBe(10));

      if (action === "Go")
        fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
      fireEvent.click(await screen.findByRole("button", { name: action }));

      expect(slice().cursorPages).toBeNull();
      expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
      await waitFor(() => expect(slice().page?.offset).toBe(0));
    },
  );

  it("does not reuse a cursor after changing the page size and changing it back", async () => {
    mockCursorRows();
    const { next, slice } = await setupFilter(100);
    await waitFor(() => expect(slice().page?.offset).toBeGreaterThan(0));
    const user = userEvent.setup();
    const setLimit = async (limit: number) => {
      await user.click(screen.getByRole("button", { name: "Pagination settings" }));
      const panel = within(await screen.findByRole("dialog", { name: "Pagination" }));
      await user.click(panel.getByRole("combobox", { name: "Limit" }));
      await user.click(await screen.findByRole("option", { name: `${limit} rows` }));
      await user.click(panel.getByRole("button", { name: "Go" }));
      await waitFor(() => expect(next).toBeEnabled());
      expect(slice().limit).toBe(limit);
      expect(slice().page?.offset).toBe(0);
    };

    await setLimit(200);
    await setLimit(100);
    expect(slice().cursorPages).toBeNull();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
  });

  it("forgets the old cursor if a shared default order changes and is restored", async () => {
    mockCursorRows();
    const { info, next, slice } = await setupFilter();
    await waitFor(() => expect(slice().page?.offset).toBe(10));
    const memory = filterMemoryKey(info.profileId, info.currentDatabase, {
      schema: "public",
      name: "users",
    });

    act(() => rememberDefaultOrder(memory, "pkDesc"));
    await waitFor(() => expect(next).toBeEnabled());
    expect(slice().page?.offset).toBe(0);
    act(() => rememberDefaultOrder(memory, "none"));
    await waitFor(() => expect(next).toBeEnabled());
    expect(slice().cursorPages).toBeNull();
    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
  });

  it("starts a fresh cursor after verified reconnect while keeping the applied filter", async () => {
    const rows = mockCursorRows();
    const { id, info, qc, renderRetargetedTab, slice } = await setup({ stage: false, limit: 10 });
    const filter = newFilterRow("id", "ge", "1");
    act(() => useTableTabsStore.getState().update(id, { filters: [filter], filtersVisible: true }));
    const next = screen.getByRole("button", { name: "Next page" });
    await waitFor(() => expect(next).toBeEnabled());
    fireEvent.click(next);
    await waitFor(() => expect(slice().page?.offset).toBe(10));
    expect(slice().cursorPages?.stack).toEqual([{ cursor: "second", before: 10 }]);

    const fresh = await ipc.connections.connect(info.profileId, undefined, info.currentDatabase);
    const replacement = { ...fresh, capabilities: info.capabilities };
    act(() => expect(migrateConnection(info.connectionId, replacement, qc, true)).toBe(true));
    renderRetargetedTab();

    const firstRequest = await waitFor(() => {
      const request = rows.mock.calls.find(([connectionId]) => connectionId === fresh.connectionId);
      expect(request).toBeDefined();
      return request![1];
    });
    expect(firstRequest).toMatchObject({ cursor: null, filter: expect.anything() });
    await waitFor(() => expect(slice().page?.offset).toBe(0));
    expect(slice().cursorPages).toBeNull();
    expect(slice().filters).toEqual([filter]);
    expect(screen.getByRole("button", { name: "Previous page" })).toBeDisabled();
  });
});

describe("TableTab row details", () => {
  async function focus(r: number, column: string) {
    const { useInspectorStore } = await import("@/stores/inspector");
    const c = colIndex(column);
    const row = gridProps().getRow(r)!;
    act(() =>
      gridProps().onFocusCell!({
        pos: { r, c: 0 },
        sourceIndex: c,
        column: gridProps().columns[c]!,
        value: row.cells[c]!,
        row,
      }),
    );
    return () => useInspectorStore.getState().cell!;
  }

  it.each(["loaded", "loading"] as const)(
    "invalidates a %s full blob after refreshing the same preview",
    async (state) => {
      const prefix = "A".repeat(64 * 1024);
      const oldValue = {
        t: "bytes",
        v: { base64: btoa(prefix + "old"), len: prefix.length + 3, truncated: false },
      } as const;
      const newValue = { ...oldValue, v: { ...oldValue.v, base64: btoa(prefix + "new") } };
      const preview: Value = {
        ...oldValue,
        v: { ...oldValue.v, base64: btoa(prefix), truncated: true },
      };
      const browse = ipc.browse.rows;
      let durationMs = 101;
      vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
        const page = await browse(...args);
        const avatar = page.columns.findIndex((column) => column.name === "avatar");
        const first = page.rows[0]!.slice();
        first[avatar] = preview;
        return { ...page, rows: [first, ...page.rows.slice(1)], durationMs };
      });
      let finish!: (value: Value) => void;
      const fetch = vi
        .spyOn(ipc.browse, "cell")
        .mockImplementationOnce(() =>
          state === "loading"
            ? new Promise((resolve) => (finish = resolve))
            : Promise.resolve(oldValue),
        )
        .mockResolvedValueOnce(newValue);
      const copy = vi.spyOn(clipboard, "writeClipboard").mockResolvedValue();
      const { info, qc, slice } = await setup({ stage: false });
      const { useInspectorStore } = await import("@/stores/inspector");
      const inspector = useInspectorStore.getState();
      inspector.setMode("cell");
      render(<InspectorPanel />);
      const cell = await focus(0, "avatar");
      const load = () => screen.getByRole("button", { name: "Load Full Value" });
      const copyButton = () => screen.getByRole("button", { name: "Copy value" });
      try {
        expect(cell().value).toEqual(preview);
        const address = cell().fetch;
        expect(slice().page?.durationMs).toBe(101);
        await act(async () => fireEvent.click(load()));
        if (state === "loaded") expect(copyButton()).toBeEnabled();
        else expect(load()).toBeDisabled();

        if (state === "loaded") {
          durationMs = 102;
          await act(() => actions.run("view.refresh"));
          await waitFor(() => expect(slice().page?.durationMs).toBe(102));
        } else {
          // Reuse the same cache entry and the same page content, as with a window-focus refetch.
          await act(() =>
            qc.refetchQueries({ queryKey: ["rows", info.connectionId], type: "active" }),
          );
        }

        await waitFor(() => expect(load()).toBeEnabled());
        expect(cell()).toMatchObject({ value: preview, fetch: address });
        expect(copyButton()).toBeDisabled();
        if (state === "loading") expect(fetch.mock.calls[0]?.[4]?.signal?.aborted).toBe(true);
        await act(async () => fireEvent.click(load()));
        await act(async () => finish?.(oldValue));
        fireEvent.click(copyButton());
        expect(copy).toHaveBeenCalledExactlyOnceWith(newValue.v.base64);
      } finally {
        await act(async () => {
          finish?.(oldValue);
          inspector.setMode("row");
          inspector.set(null);
        });
      }
    },
  );

  it("stages edits made in the sidebar like the grid's, and shows the staged values", async () => {
    const { pending, slice } = await setup({ stage: false });
    const name = colIndex("name");
    const cell = await focus(0, "email");
    expect(cell().row?.edit).toBeTypeOf("function");
    act(() => cell().row!.edit!(name, { t: "text", v: "Zed" }));
    expect(pending()).toBe(1);
    expect([...slice().staging.changes.values()][0]!.patch.get(name)).toEqual({
      t: "text",
      v: "Zed",
    });
    // The sidebar follows the staging (the grid probe does not report the focus again).
    await waitFor(() => expect(cell().row?.cells[name]).toEqual({ t: "text", v: "Zed" }));
    expect(cell().row?.changed?.has(name)).toBe(true);
    expect(cell().row?.focused).toBe(colIndex("email"));
    // Undo in the grid takes it back there too.
    act(() => gridProps().onAction!({ type: "undo" }));
    await waitFor(() => expect(cell().row?.cells[name]).not.toEqual({ t: "text", v: "Zed" }));
  });

  it("a row staged for deletion is read-only in the sidebar", async () => {
    const { pending } = await setup({ stage: false });
    const cell = await focus(1, "name");
    const edit = cell().row!.edit!;
    act(() => gridProps().onAction!({ type: "deleteRows", rows: [1] }));
    await waitFor(() => expect(cell().row?.status).toBe("deleted"));
    expect(cell().row?.edit).toBeUndefined();
    // A stale callback does nothing either.
    act(() => edit(colIndex("name"), { t: "text", v: "x" }));
    expect(pending()).toBe(1);
  });

  it("applies the grid's Set Value guards", async () => {
    const { pending } = await setup({
      profile: "p-sample-sqlite",
      table: { schema: "main", name: "users" },
      stage: false,
    });
    const cell = await focus(0, "name");
    const edit = cell().row!.edit!;
    const notNull = gridProps().columns.findIndex((c) => c.editable && !c.nullable);
    const role = colIndex("role");
    expect(gridProps().columns[role]!.hasDefault).toBe(true);
    act(() => edit(notNull, { t: "null" }));
    act(() => edit(role, { t: "default" }));
    expect(toast.message).toHaveBeenCalledWith("SQLite cannot set an existing value to DEFAULT", {
      description: "DEFAULT works on new rows only.",
    });
    expect(pending()).toBe(0);
    act(() => edit(role, { t: "text", v: "admin" }));
    expect(pending()).toBe(1);
  });

  it("offers no editing on a read-only table", async () => {
    await setup({ stage: false, table: { schema: "public", name: "active_users" } });
    const cell = await focus(0, "email");
    expect(cell().row).toBeDefined();
    expect(cell().row?.edit).toBeUndefined();
  });
});

describe("TableTab M8 grid features", () => {
  async function focus(r: number, column: string) {
    const { useInspectorStore } = await import("@/stores/inspector");
    const c = colIndex(column);
    const row = gridProps().getRow(r)!;
    act(() =>
      gridProps().onFocusCell!({
        pos: { r, c: 0 },
        sourceIndex: c,
        column: gridProps().columns[c]!,
        value: row.cells[c]!,
        row,
      }),
    );
    return () => useInspectorStore.getState().cell!;
  }

  it("commits only after the connection's safe-mode check, with the generated SQL", async () => {
    const { pending } = await setup({ confirmCommit: false });
    vi.spyOn(ipc.workspace, "preview").mockResolvedValue({
      groups: [
        {
          statements: ["INSERT INTO users DEFAULT VALUES"],
          warnings: [],
          transactional: true,
          error: null,
        },
      ],
      atomic: true,
    });
    const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    guard.allow = false;
    await act(() => actions.run("grid.commit"));
    expect(guard.calls).toEqual([
      {
        connectionId: expect.any(String),
        request: { kind: "commit", statements: ["INSERT INTO users DEFAULT VALUES"] },
      },
    ]);
    expect(apply).not.toHaveBeenCalled();
    expect(pending()).toBe(1);
    guard.allow = true;
    await act(() => actions.run("grid.commit"));
    expect(apply).toHaveBeenCalledOnce();
    expect(pending()).toBe(0);
  });

  it("the Preview SQL sheet's Commit goes through the check too", async () => {
    await setup({ confirmCommit: true });
    const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    guard.allow = false;
    await act(() => actions.run("grid.commit"));
    fireEvent.click(await screen.findByRole("button", { name: /^Commit/ }));
    await waitFor(() => expect(guard.calls).toHaveLength(1));
    expect(apply).not.toHaveBeenCalled();
    expect(screen.getByText("Preview Changes")).toBeInTheDocument();
  });

  it("several selected rows make the sidebar a bulk edit", async () => {
    const { pending, slice } = await setup({ stage: false });
    act(() => gridProps().onSelectedRowsChange!([0, 1]));
    const cell = await focus(0, "name");
    const name = colIndex("name");
    const row = () => cell().row!;
    expect(row().bulk?.count).toBe(2);
    // Different names; the same (NULL) avatar.
    expect(row().bulk?.mixed.has(name)).toBe(true);
    expect(row().bulk?.mixed.has(colIndex("avatar"))).toBe(false);
    act(() => row().edit!(name, { t: "text", v: "Same" }));
    expect(pending()).toBe(2);
    expect(slice().staging.undo).toHaveLength(1);
    for (const change of slice().staging.changes.values())
      expect(change.patch.get(name)).toEqual({ t: "text", v: "Same" });
    await waitFor(() => expect(row().bulk?.mixed.has(name)).toBe(false));
    // Back to one row: a plain Details view.
    act(() => gridProps().onSelectedRowsChange!([1]));
    await waitFor(() => expect(row().bulk).toBeUndefined());
  });

  it("Set Value ▸ NOW() stages the server's NOW(), sent as the whitelisted expression", async () => {
    const { slice } = await setup({ stage: false, confirmCommit: false });
    const created = colIndex("last_login");
    act(() => gridProps().onAction!({ type: "setNow", cells: [{ r: 0, c: created }] }));
    const [change] = [...slice().staging.changes.values()];
    // The expression (shown as NOW() in the staged colour), never this computer's clock.
    expect(exprOf(change!.patch.get(created) ?? { t: "null" })).toBe("now");
    await waitFor(() =>
      expect(gridProps().getRow(0)!.cells[created]).toMatchObject({ v: { text: "NOW()" } }),
    );
    const apply = vi.spyOn(ipc.workspace, "apply").mockResolvedValue(ok);
    await act(() => actions.run("grid.commit"));
    const sent = apply.mock.calls[0]![1][0]!;
    if (sent.kind !== "rows") throw new Error("not a rows group");
    expect(sent.request.changes[0]).toMatchObject({
      op: "update",
      changes: {},
      exprs: { last_login: "now" },
    });
  });

  it("Set Value ▸ Add a File… stages a file's bytes", async () => {
    const { slice } = await setup({ stage: false });
    const avatar = colIndex("avatar");
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/avatar.png");
    act(() => gridProps().onAction!({ type: "setFile", cells: [{ r: 1, c: avatar }] }));
    await waitFor(() => expect(slice().staging.changes.size).toBe(1));
    const blob = [...slice().staging.changes.values()][0]!.patch.get(avatar);
    expect(blob).toMatchObject({ t: "bytes", v: { truncated: false } });
    expect(blob?.t === "bytes" && atob(blob.v.base64).startsWith("\x89PNG")).toBe(true);
  });

  it("discards an unfinished Add a File when the user turns the page", async () => {
    const { slice, pending } = await setup({ stage: false, limit: 10 });
    const avatar = colIndex("avatar");
    const oldKey = gridProps().getRow(1)!.key;
    const path = "/Users/me/avatar.png";
    const bytes = await ipc.files.readBinary(path);
    vi.spyOn(window, "prompt").mockReturnValue(path);
    let finish!: () => void;
    const read = vi
      .spyOn(ipc.files, "readBinary")
      .mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(bytes))));
    try {
      act(() => gridProps().onAction!({ type: "setFile", cells: [{ r: 1, c: avatar }] }));
      await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(path));
      const next = screen.getByRole("button", { name: "Next page" });
      await waitFor(() => expect(next).toBeEnabled());
      fireEvent.click(next);
      await waitFor(() => {
        expect(slice().page?.offset).toBe(10);
        expect(gridProps().getRow(1)?.key).not.toBe(oldKey);
        expect(gridProps().editable).toBe(true);
      });

      await act(async () => finish());
      expect(pending()).toBe(0);
      expect(slice().staging.changes.has(oldKey)).toBe(false);
      expect(toast.message).toHaveBeenCalledWith("The grid changed. Choose Add a File again.");
    } finally {
      await act(async () => finish?.());
    }
  });

  it("keeps a newer file edit when the first read finishes after it", async () => {
    const { slice } = await setup({ stage: false });
    const avatar = colIndex("avatar");
    const key = gridProps().getRow(1)!.key;
    const path = "/Users/me/avatar.png";
    const bytes = await ipc.files.readBinary(path);
    if (bytes.t !== "bytes") throw new Error("Expected a binary fixture");
    const newer = { ...bytes, v: { ...bytes.v, base64: btoa("second file"), len: 11 } };
    vi.spyOn(window, "prompt")
      .mockReturnValueOnce(path)
      .mockReturnValueOnce("/Users/me/second.png");
    let finish!: () => void;
    const read = vi
      .spyOn(ipc.files, "readBinary")
      .mockImplementationOnce(() => new Promise((resolve) => (finish = () => resolve(bytes))))
      .mockResolvedValueOnce(newer);
    const attach = () => gridProps().onAction!({ type: "setFile", cells: [{ r: 1, c: avatar }] });
    const staged = () => slice().staging.changes.get(key)?.patch.get(avatar);
    try {
      act(attach);
      await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(path));
      act(attach);
      await waitFor(() => expect(staged()).toEqual(newer));

      await act(async () => finish());
      expect(staged()).toEqual(newer);
      expect(toast.message).toHaveBeenCalledWith("The grid changed. Choose Add a File again.");
    } finally {
      await act(async () => finish?.());
    }
  });

  it("turns the page with the platform's grid shortcuts", async () => {
    const { slice } = await setup({ stage: false, limit: 10 });
    const target = document.querySelector('[data-scope="grid"]')!;
    const previous = { key: isMac ? "ArrowLeft" : "PageUp", ...mod };
    const next = { key: isMac ? "ArrowRight" : "PageDown", ...mod };
    fireEvent.keyDown(target, previous);
    expect(slice().offset).toBe(0);
    fireEvent.keyDown(target, next);
    expect(slice().offset).toBe(10);
    fireEvent.keyDown(target, previous);
    expect(slice().offset).toBe(0);
  });

  it("counts with the 'Estimate count' preference", async () => {
    const count = vi.spyOn(ipc.browse, "count");
    await setup({ stage: false });
    expect(count).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.anything(),
      null,
      false,
      500_000,
      { signal: expect.any(AbortSignal) },
    );
  });

  it("restores a table's remembered filters, and remembers new ones", async () => {
    const info = await ipc.connections.connect("p-local-pg");
    const key = filterMemoryKey(info.profileId, info.currentDatabase, {
      schema: "public",
      name: "users",
    });
    const remembered = [newFilterRow("name", "contains", "a")];
    rememberFilters(key, { filters: remembered, conjunction: "or", visible: true });
    const { slice } = await setup({ stage: false });
    expect(slice().filters).toEqual(remembered);
    expect(slice().conjunction).toBe("or");
    expect(slice().filtersVisible).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Clear" }));
    fireEvent.click(screen.getByRole("button", { name: "Filters" }));
    expect(recallFilters(key)).toBeNull();
  });

  it("restores an unapplied condition when reopening a table without filtering its first load", async () => {
    const first = await setup({ stage: false });
    act(() => gridProps().onFilterColumn!(column("id")));
    fireEvent.change(screen.getByRole("textbox", { name: "Filter value" }), {
      target: { value: "407" },
    });
    const draft = first.slice().filterDraft;
    expect(screen.getByRole("textbox", { name: "Filter value" })).toHaveValue("407");
    first.unmount();

    const second = await setup({ stage: false });
    expect(screen.getByRole("textbox", { name: "Filter value" })).toHaveValue("407");
    expect(second.slice()).toMatchObject({ filters: [], filterDraft: draft, offset: 0 });
    expect(gridProps().rowCount).toBeGreaterThan(1);
  });

  it("uses remembered filters on the first request when a new tab finds cached table metadata", async () => {
    const table = { schema: "public", name: "users" };
    const info = await ipc.connections.connect("p-local-pg");
    const key = filterMemoryKey(info.profileId, info.currentDatabase, table);
    rememberFilters(key, {
      filters: [newFilterRow("id", "eq", "1")],
      conjunction: "and",
      visible: true,
    });
    useConnectionsStore.getState().add(info);
    const id = useTabsStore
      .getState()
      .openTable(info.connectionId, table, "table", { newTab: true });
    const tab = useTabsStore.getState().tabs.find((tab) => tab.id === id);
    if (tab?.kind !== "table") throw new Error("Expected a table tab");

    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    qc.setQueryData(
      rowKeys.meta(info.connectionId, table),
      await ipc.schema.table(info.connectionId, table),
    );
    const browse = vi.spyOn(ipc.browse, "rows");
    const count = vi.spyOn(ipc.browse, "count");
    render(
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <TableTab tab={tab} />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(useTableTabsStore.getState().slices[id]?.page?.rows).toBe(1));
    const filter = {
      conjunction: "and",
      items: [{ kind: "condition", column: "id", op: "eq", values: [{ t: "int", v: 1 }] }],
    };
    expect(browse.mock.calls.map(([, request]) => request.filter)).toEqual([filter]);
    expect(count.mock.calls.map(([, , requestedFilter]) => requestedFilter)).toEqual([filter]);
  });

  it("⇧⌘↩ in the filter bar applies with OR", async () => {
    const { slice, id } = await setup({ stage: false });
    act(() => useTableTabsStore.getState().update(id, { filtersVisible: true }));
    const value = await screen.findByRole("textbox", { name: "Filter value" });
    fireEvent.change(value, { target: { value: "1" } });
    act(() => value.focus());
    fireEvent.keyDown(value, { key: "Enter", code: "Enter", ...mod, shiftKey: true });
    await waitFor(() => expect(slice().filters).toHaveLength(1));
    expect(slice().conjunction).toBe("or");
  });

  it("keeps a composing filter value unapplied until Enter after composition", async () => {
    const { id, slice } = await setup({ stage: false });
    const applied = newFilterRow("name", "contains", "Ayu");
    act(() =>
      useTableTabsStore.getState().update(id, { filtersVisible: true, filters: [applied] }),
    );
    const input = await screen.findByRole("textbox", { name: "Filter value" });
    act(() => input.focus());
    fireEvent.compositionStart(input);
    fireEvent.change(input, { target: { value: "なまえ" } });
    const allowedDefault = fireEvent.keyDown(input, { key: "Enter", isComposing: true });

    expect(slice().filters).toEqual([applied]);
    expect(input).toHaveValue("なまえ");
    expect(input).toHaveFocus();
    expect(allowedDefault).toBe(true);

    fireEvent.compositionEnd(input, { data: "名前" });
    fireEvent.change(input, { target: { value: "名前" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(slice().filters).toEqual([{ ...applied, value: "名前" }]);
  });

  it.each([
    { field: "Filter value", role: "textbox", column: "name", draft: "なまえ" },
    {
      field: "Raw SQL condition",
      role: "combobox",
      column: RAW_SQL_COLUMN,
      draft: "name = 'なまえ'",
    },
  ])(
    "lets Escape reach the IME in $field before hiding the filter bar",
    async ({ field, role, column, draft }) => {
      const { id, slice } = await setup({ stage: false });
      act(() =>
        useTableTabsStore.getState().update(id, {
          filtersVisible: true,
          filters: [newFilterRow(column, "eq")],
        }),
      );
      const input = await screen.findByRole(role, { name: field });
      act(() => input.focus());
      fireEvent.compositionStart(input);
      fireEvent.change(input, { target: { value: draft } });
      const allowedDefault = fireEvent.keyDown(input, { key: "Escape", isComposing: true });

      expect(slice().filtersVisible).toBe(true);
      expect(input).toHaveValue(draft);
      expect(input).toHaveFocus();
      expect(allowedDefault).toBe(true);

      fireEvent.compositionEnd(input);
      fireEvent.keyDown(input, { key: "Escape" });
      expect(slice().filtersVisible).toBe(false);
      expect(screen.queryByRole("region", { name: "Filters" })).toBeNull();
      expect(document.querySelector('[data-scope="grid"]')).toHaveFocus();
    },
  );

  it("wires the cell menu's Import / Export Current Page… and the FK viewer", async () => {
    const { id } = await setup({ stage: false, table: { schema: "public", name: "posts" } });
    expect(gridProps().importKinds).toEqual(["csv", "json", "sql"]);
    act(() => gridProps().onImport!("csv"));
    expect(useImportStore.getState().request).toMatchObject({
      kind: "csv",
      table: { schema: "public", name: "posts" },
    });
    act(() => gridProps().onImport!("json"));
    expect(useImportStore.getState().request).toMatchObject({ kind: "json" });
    act(() => gridProps().onImport!("sql"));
    expect(useImportStore.getState().request).toMatchObject({ kind: "sql" });
    act(() => gridProps().onExportPage!());
    expect(useExportStore.getState()).toMatchObject({
      open: true,
      target: { source: { kind: "table", tabId: id } },
      draft: { scope: "page" },
    });
    const fk = column("user_id");
    expect(fk.fk).toMatchObject({ table: "users", column: "id" });
    const userId = { t: "int" as const, v: 3 };
    const ref = await gridProps().onLoadReferenced!(fk, userId);
    expect(ref.table).toBe("public.users");
    expect(ref.rows).toHaveLength(1);
    expect(ref.rows[0]![ref.columns.findIndex((c) => c.name === "id")]).toEqual(userId);
    expect(gridProps().quickLookKey).toBe(true);
    expect(gridProps().rowNumbers).toBe(true);
  });

  it("keeps grid imports in sync with the live connection and refuses a stale selection", async () => {
    const { info } = await setup({ stage: false });
    const caps = capsOf(info);
    const setFeatures = (features: typeof caps.features) =>
      act(() =>
        useConnectionsStore.getState().setInfo({ ...info, capabilities: { ...caps, features } }),
      );
    const withoutCsvAndSql = caps.features.filter(
      (feature) => feature !== "importCsv" && feature !== "importSqlDump",
    );

    setFeatures(withoutCsvAndSql);
    expect(gridProps().importKinds).toEqual(["json"]);
    const selectImport = gridProps().onImport!;
    act(() => selectImport("json"));
    expect(useImportStore.getState().request).toMatchObject({
      kind: "json",
      connectionId: info.connectionId,
    });
    act(() => closeImport());

    setFeatures(withoutCsvAndSql.filter((feature) => feature !== "importJson"));
    expect(gridProps().importKinds).toEqual([]);
    expect(gridProps().onImport).toBeUndefined();
    act(() => selectImport("json"));
    expect(useImportStore.getState().request).toBeNull();

    setFeatures(caps.features.filter((feature) => feature !== "insertRows"));
    expect(gridProps().importKinds).toEqual([]);
    expect(gridProps().onImport).toBeUndefined();
  });

  it("rejects inline Quick Look reads from a table left on the previous database", async () => {
    const { info } = await setup({ stage: false, table: { schema: "public", name: "posts" } });
    const grid = gridProps();
    const foreignKey = column("user_id");
    const columnIndex = colIndex("user_id");
    const value = grid.getRow(0)!.cells[columnIndex]!;
    const fullValue = () => grid.onLoadFullValue!(0, columnIndex);
    const referenced = () => grid.onLoadReferenced!(foreignKey, value);
    await expect(fullValue()).resolves.toEqual(value);
    await expect(referenced()).resolves.toMatchObject({ table: "public.users" });

    await ipc.connections.switchDatabase(info.connectionId, "quicklook-other-db");

    await expect(fullValue()).rejects.toMatchObject({ code: "INVALID_INPUT" });
    await expect(referenced()).rejects.toMatchObject({ code: "INVALID_INPUT" });
  });

  it("updates the native Quick Look's record position after sorting and paging", async () => {
    const { id } = await setup({ stage: false });
    const child = `quick-look-position-${id}`;
    const rendererId = "quick-look-position-renderer";
    const listen = vi.spyOn(events, "listenWindowEvent");
    const message = vi.spyOn(ipc.windows, "quickLookMessage").mockResolvedValue(undefined);
    vi.spyOn(ipc.windows, "openQuickLook").mockResolvedValue({ child, reused: false });
    render(<quickLookWindow.QuickLookWindowHost />);
    await listen.mock.results[0]!.value;
    const deliver = (message: unknown) =>
      act(() => events.broadcastEvent("quick-look:message", { child, message }));
    try {
      const row = gridProps().getRow(0)!;
      const source = colIndex("email");
      await expect(
        gridProps().onOpenQuickLookWindow!(
          row,
          column("email"),
          row.cells[source]!,
          0,
          source,
          quickLookIsCurrent,
        ),
      ).resolves.toBe("opened");
      const snapshot = quickLookContexts.get(child)!;
      await deliver({ type: "context-request", rendererId });
      await deliver({ type: "ready", contextId: snapshot.id, rendererId });
      message.mockClear();

      act(() => gridProps().onSortChange!([{ column: "id", dir: "desc", nulls: null }]));
      const position = () =>
        Array.from({ length: gridProps().rowCount }, (_, r) => gridProps().getRow(r)?.key).indexOf(
          row.key,
        );
      await waitFor(() => expect(position()).toBeGreaterThan(0));
      expect(message).toHaveBeenCalledWith(child, {
        type: "row-position",
        rendererId,
        contextId: snapshot.id,
        position: { rowNumber: position() + 1, revision: 1 },
      });

      act(() => useTableTabsStore.getState().update(id, { limit: 2 }));
      await waitFor(() => expect(position()).toBe(-1));
      expect(message).toHaveBeenLastCalledWith(child, {
        type: "row-position",
        rendererId,
        contextId: snapshot.id,
        position: { rowNumber: null, revision: 2 },
      });
      expect(quickLookContexts.get(child)?.context).toBe(snapshot.context);
    } finally {
      await deliver({ type: "destroyed" });
    }
  });
});

describe("TableTab grid3 table view", () => {
  const users = { schema: "public", name: "users" };
  const keyOf = (info: { profileId: string; currentDatabase: string | null }) =>
    filterMemoryKey(info.profileId, info.currentDatabase, users);

  it("remembers the column layout per table, for the next tab of it", async () => {
    const { info } = await setup({ stage: false });
    const layout = { widths: { email: 260 }, order: ["email", "id"], hidden: ["bio"] };
    act(() => gridProps().onColumnStateChange!(layout));
    expect(recallColumnLayout(keyOf(info))).toEqual(layout);
    // Another tab of the same table starts from it.
    grid.props = null;
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
    useTableTabsStore.setState({ slices: {} });
    await setup({ stage: false });
    expect(gridProps().columnState).toEqual(layout);
    // Reset Column Positions and Widths (hidden columns stay hidden).
    act(() => gridProps().onColumnStateChange!({ widths: {}, order: [], hidden: [] }));
    expect(recallColumnLayout(keyOf(info))).toBeNull();
  });

  it("keeps the latest column layout and filter draft when revisiting an older tab of the table", async () => {
    const { id, info, renderRetargetedTab } = await setup({ stage: false });
    act(() => {
      const second = useTabsStore.getState().openTable(info.connectionId, users, "table", {
        newTab: true,
      });
      renderRetargetedTab(second);
    });
    await waitFor(() => expect(gridProps().rowCount).toBeGreaterThan(0));
    const layout = { widths: { email: 260 }, order: ["email", "id"], hidden: ["bio"] };
    act(() => gridProps().onColumnStateChange!(layout));
    act(() => gridProps().onFilterColumn!(column("email")));
    fireEvent.change(await screen.findByRole("textbox", { name: "Filter value" }), {
      target: { value: "@example.com" },
    });

    act(() => {
      useTabsStore.getState().activate(id);
      renderRetargetedTab(id);
    });
    expect(gridProps().columnState).toEqual({ widths: {}, order: [], hidden: [] });
    expect(screen.queryByRole("textbox", { name: "Filter value" })).not.toBeInTheDocument();

    act(() => {
      const fresh = useTabsStore.getState().openTable(info.connectionId, users, "table", {
        newTab: true,
      });
      renderRetargetedTab(fresh);
    });
    await waitFor(() => expect(gridProps().columnState).toEqual(layout));
    expect(screen.getByRole("textbox", { name: "Filter value" })).toHaveValue("@example.com");
  });

  it("sorts by the primary key per the table's Default content order while nothing is sorted", async () => {
    const info = await ipc.connections.connect("p-local-pg");
    rememberDefaultOrder(keyOf(info), "pkDesc");
    const rows = vi.spyOn(ipc.browse, "rows");
    const { id } = await setup({ stage: false });
    await waitFor(() =>
      expect(rows.mock.calls.at(-1)?.[1].sort).toEqual([
        { column: "id", dir: "desc", nulls: null },
      ]),
    );
    // A sort of the user's own wins.
    act(() => gridProps().onSortChange!([{ column: "email", dir: "asc", nulls: null }]));
    await waitFor(() =>
      expect(rows.mock.calls.at(-1)?.[1].sort).toEqual([
        { column: "email", dir: "asc", nulls: null },
      ]),
    );
    expect(useTableTabsStore.getState().slices[id]!.sort).toHaveLength(1);
  });

  it("keeps valid sort columns when a schema refresh removes a sorted column", async () => {
    const table = { schema: "public", name: "users" };
    const { info, qc } = await setup({ stage: false, table });
    const removed = { column: "bio", dir: "desc", nulls: null } as const;
    const retained = { column: "name", dir: "asc", nulls: null } as const;
    const rows = vi.spyOn(ipc.browse, "rows");
    act(() => gridProps().onSortChange!([removed, retained]));
    await waitFor(() => expect(rows.mock.lastCall?.[1].sort).toEqual([removed, retained]));

    try {
      await ipc.ddl.apply(info.connectionId, table, [
        { op: "renameColumn", table, name: "bio", newName: "profile_text" },
      ]);
      act(() => invalidateConnectionSchema(qc, info.connectionId));
      await waitFor(() => expect(rows.mock.lastCall?.[1].sort).toEqual([retained]));
      expect(gridProps().sort).toEqual([retained]);
      await waitFor(() => expect(column("profile_text")).toBeDefined());
    } finally {
      resetMockDdl();
    }
  });

  it("scrolls the grid back up on a page change", async () => {
    const { id } = await setup({ stage: false });
    const before = gridProps().scrollResetKey;
    act(() => useTableTabsStore.getState().update(id, { offset: 300 }));
    await waitFor(() => expect(gridProps().scrollResetKey).not.toBe(before));
  });

  it("resets the grid viewport when Apply All changes only the filter conjunction", async () => {
    const browse = vi.spyOn(ipc.browse, "rows");
    const { id, slice } = await setup({ stage: false });
    const filters = [newFilterRow("id", "gt", "1"), newFilterRow("name", "contains", "Ann")];
    act(() =>
      useTableTabsStore
        .getState()
        .update(id, { filters, conjunction: "and", filtersVisible: true }),
    );
    await waitFor(() => expect(browse.mock.lastCall?.[1].filter?.conjunction).toBe("and"));
    const andScope = JSON.stringify(gridProps().scrollResetKey);

    const value = screen.getAllByRole("textbox", { name: "Filter value" })[0]!;
    act(() => value.focus());
    fireEvent.keyDown(value, { key: "Enter", code: "Enter", ...mod, shiftKey: true });

    await waitFor(() => expect(browse.mock.lastCall?.[1].filter?.conjunction).toBe("or"));
    expect(slice().filters).toBe(filters);
    expect(slice().offset).toBe(0);
    expect(JSON.stringify(gridProps().scrollResetKey)).not.toBe(andScope);
  });

  it("a filter row's Apply applies that filter alone", async () => {
    const { id, slice } = await setup({ stage: false });
    act(() =>
      useTableTabsStore.getState().update(id, {
        filters: [newFilterRow("id", "gt", "1"), newFilterRow("email", "contains", "x")],
        filtersVisible: true,
      }),
    );
    const applies = await screen.findAllByRole("button", { name: /^Appl(y|ied)$/ });
    fireEvent.click(applies[1]!);
    await waitFor(() => expect(slice().filters.map((f) => f.enabled)).toEqual([false, true]));
  });
});

describe("TableTab exact count with a custom estimate threshold", () => {
  const estimated = () =>
    vi
      .spyOn(ipc.browse, "count")
      .mockImplementation(async (_c, _t, _f, exact) =>
        exact ? { count: 50, exact: true } : { count: 1000, exact: false },
      );

  it("asks with the preference's threshold, and the '~N' counter turns exact on a click", async () => {
    const count = estimated();
    await setup({ stage: false, limit: 10, estimateAbove: 1000 });
    const summary = screen.getByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of ~1,000 rows/));
    expect(count).toHaveBeenLastCalledWith(
      expect.any(String),
      expect.anything(),
      null,
      false,
      1000,
      { signal: expect.any(AbortSignal) },
    );
    fireEvent.click(await screen.findByRole("button", { name: "~1,000" }));
    expect(count).toHaveBeenLastCalledWith(expect.anything(), expect.anything(), null, true, null, {
      signal: expect.any(AbortSignal),
    });
    // The exact count lands under the key the shown count was fetched with: the "~" goes.
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of 50 rows/));
    expect(screen.queryByRole("button", { name: /^~/ })).not.toBeInTheDocument();
  });

  it("the ⚙ popover's 'Count rows exactly' works with it too", async () => {
    estimated();
    await setup({ stage: false, limit: 10, estimateAbove: 250 });
    const summary = screen.getByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of ~1,000 rows/));
    fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
    fireEvent.click(await screen.findByRole("button", { name: "Count Rows Exactly" }));
    await waitFor(() => expect(summary).toHaveTextContent(/^1–10 of 50 rows/));
    fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
    expect(await screen.findByRole("button", { name: "Count Rows Exactly" })).toBeDisabled();
  });
});

describe("TableTab foreign keys", () => {
  const posts = { schema: "public", name: "posts" };
  const users = { schema: "public", name: "users" };
  const deadbeef = {
    t: "bytes" as const,
    v: { base64: btoa("\xde\xad\xbe\xef"), len: 4, truncated: false },
  };

  /** Table metadata as the mock has it, with `patch` applied to the tables it names. */
  function patchMeta(patch: Record<string, (m: TableMeta) => TableMeta>) {
    const original = ipc.schema.table;
    vi.spyOn(ipc.schema, "table").mockImplementation(async (c, t) => {
      const meta = await original(c, t);
      return patch[t.name]?.(meta) ?? meta;
    });
  }
  const fkMeta = (over: Partial<ForeignKeyMeta>): ForeignKeyMeta => ({
    name: "fk",
    columns: ["user_id"],
    refTable: users,
    refColumns: ["id"],
    onUpdate: "NO ACTION",
    onDelete: "NO ACTION",
    definition: null,
    ...over,
  });
  /** Renders the table tab `id` too (what an FK jump opened), over its own query client. */
  function mountTab(id: string) {
    const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
      Tab,
      { kind: "table" }
    >;
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    return render(
      <KeyboardProvider>
        <QueryClientProvider client={qc}>
          <TooltipProvider>
            <TableTab tab={tab} />
          </TooltipProvider>
        </QueryClientProvider>
      </KeyboardProvider>,
    );
  }
  const activeSlice = () => useTableTabsStore.getState().slices[useTabsStore.getState().activeId!]!;

  it("keeps the referenced table's layout when a foreign-key jump opens it again", async () => {
    const { info } = await setup({ stage: false, table: posts });
    const sourceGrid = gridProps();
    const sourceColumn = column("user_id");
    const value = sourceGrid.getRow(0)!.cells[colIndex("user_id")]!;
    const key = filterMemoryKey(info.profileId, info.currentDatabase, users);
    const otherDatabase = filterMemoryKey(info.profileId, "another-db", users);
    const otherSchema = filterMemoryKey(info.profileId, info.currentDatabase, {
      ...users,
      schema: "audit",
    });
    const layout = { widths: { email: 260 }, order: ["email", "id"], hidden: ["bio"] };
    const databaseLayout = { ...layout, widths: { email: 320 } };
    const schemaLayout = { ...layout, widths: { email: 380 } };
    rememberColumnLayout(otherDatabase, databaseLayout);
    rememberColumnLayout(otherSchema, schemaLayout);

    const tabs = useTabsStore.getState();
    act(() => void tabs.openTable(info.connectionId, users));
    const originalId = useTabsStore.getState().activeId!;
    const original = mountTab(originalId);
    await waitFor(() => expect(gridProps().columns.some((c) => c.id === "email")).toBe(true));
    act(() => gridProps().onColumnStateChange!(layout));
    expect(recallColumnLayout(key)).toEqual(layout);
    act(() => tabs.close(originalId));
    original.unmount();

    act(() => sourceGrid.onOpenFk!(sourceColumn, value));
    const reopenedId = useTabsStore.getState().activeId!;
    expect(reopenedId).not.toBe(originalId);
    expect(useTabsStore.getState().tabs.find((tab) => tab.id === reopenedId)).toMatchObject({
      connectionId: info.connectionId,
      table: users,
    });
    expect(recallFilters(key)?.filters).toEqual(activeSlice().filters);
    mountTab(reopenedId);
    await waitFor(() => expect(activeSlice().page).not.toBeNull());
    expect(gridProps().columnState).toEqual(layout);
    expect(activeSlice().filters).toMatchObject([{ column: "id", op: "eq", enabled: true }]);
    expect(recallColumnLayout(key)).toEqual(layout);
    expect(recallColumnLayout(otherDatabase)).toEqual(databaseLayout);
    expect(recallColumnLayout(otherSchema)).toEqual(schemaLayout);
  });

  it("a binary key's arrow types its hex in the referenced table's filter, and the request sends bytes", async () => {
    patchMeta({
      users: (m) => ({
        ...m,
        columns: m.columns.map((c) =>
          c.name === "id" ? { ...c, kind: "bytes", dataType: "bytea" } : c,
        ),
      }),
    });
    const rows = vi.spyOn(ipc.browse, "rows");
    await setup({ stage: false, table: posts });
    act(() => gridProps().onOpenFk!(column("user_id"), deadbeef));
    // Not the base64 text: hex, which the filter bar reads for binary columns.
    expect(activeSlice().filters).toEqual([
      expect.objectContaining({ column: "id", op: "eq", value: "deadbeef" }),
    ]);
    expect(activeSlice().filtersVisible).toBe(true);
    mountTab(useTabsStore.getState().activeId!);
    await waitFor(() =>
      expect(
        rows.mock.calls.some(([, req]) => req.table.name === "users" && req.filter !== null),
      ).toBe(true),
    );
    const request = rows.mock.calls.find(([, req]) => req.table.name === "users")![1];
    expect(request.filter).toEqual({
      conjunction: "and",
      items: [{ kind: "condition", column: "id", op: "eq", values: [deadbeef] }],
    });
    // The bar shows and accepts the hex.
    expect(await screen.findByDisplayValue("deadbeef")).toBeInTheDocument();
  });

  it("a blob that is only a preview cannot filter: it says so and opens nothing", async () => {
    await setup({ stage: false, table: posts });
    const tabs = useTabsStore.getState().tabs.length;
    act(() =>
      gridProps().onOpenFk!(column("user_id"), {
        t: "bytes",
        v: { base64: "AAAA", len: 100_000, truncated: true },
      }),
    );
    expect(toast.message).toHaveBeenCalledWith(
      "Only a preview of this value is loaded",
      expect.anything(),
    );
    expect(useTabsStore.getState().tabs).toHaveLength(tabs);
  });

  it("gives a column every foreign key it is part of, composite ones included", async () => {
    const author = fkMeta({
      name: "posts_author_fkey",
      refTable: { schema: "public", name: "accounts" },
    });
    const composite = fkMeta({
      name: "posts_user_title_fkey",
      columns: ["user_id", "title"],
      refColumns: ["id", "name"],
    });
    patchMeta({ posts: (m) => ({ ...m, foreignKeys: [...m.foreignKeys, author, composite] }) });
    await setup({ stage: false, table: posts });
    const userId = column("user_id");
    expect(userId.fks?.map((f) => [f.name, f.table])).toEqual([
      ["posts_user_id_fkey", "users"],
      ["posts_author_fkey", "accounts"],
      ["posts_user_title_fkey", "users"],
    ]);
    // `fk` stays the first single-column key (Quick Look's viewer).
    expect(userId.fk).toMatchObject({ table: "users", column: "id" });
    // A member of a composite key only: an arrow, and no single key.
    const title = column("title");
    expect(title.fk).toBeUndefined();
    expect(title.fks).toEqual([
      expect.objectContaining({
        table: "users",
        column: "name",
        localColumns: ["user_id", "title"],
        refColumns: ["id", "name"],
      }),
    ]);
  });

  it("a composite key's jump filters by every column of the key, from the row's other cells", async () => {
    const composite = fkMeta({
      name: "posts_user_title_fkey",
      columns: ["user_id", "title"],
      refColumns: ["id", "name"],
    });
    patchMeta({ posts: (m) => ({ ...m, foreignKeys: [composite] }) });
    await setup({ stage: false, table: posts });
    const title = column("title");
    const fk = title.fks![0]!;
    const cells = gridProps().getRow(1)!.cells;
    const userId = cells[colIndex("user_id")]!;
    const titleValue = cells[colIndex("title")]!;
    // The grid hands over the clicked row's cells...
    act(() => gridProps().onOpenFk!(title, titleValue, fk, cells));
    expect(activeSlice()).toMatchObject({ conjunction: "and", filtersVisible: true, offset: 0 });
    const text = (v: typeof userId) => (v.t === "text" ? v.v : String((v as { v: unknown }).v));
    expect(activeSlice().filters).toEqual([
      expect.objectContaining({ column: "id", op: "eq", value: text(userId) }),
      expect.objectContaining({ column: "name", op: "eq", value: text(titleValue) }),
    ]);
  });

  it("a composite key's jump reads the grid's focused row when the grid gives no cells", async () => {
    const composite = fkMeta({
      name: "posts_user_title_fkey",
      columns: ["user_id", "title"],
      refColumns: ["id", "name"],
    });
    patchMeta({ posts: (m) => ({ ...m, foreignKeys: [composite] }) });
    await setup({ stage: false, table: posts });
    const title = column("title");
    const row = gridProps().getRow(2)!;
    act(() =>
      gridProps().onFocusCell!({
        pos: { r: 2, c: 0 },
        sourceIndex: colIndex("title"),
        column: title,
        value: row.cells[colIndex("title")]!,
        row,
      }),
    );
    act(() => gridProps().onOpenFk!(title, row.cells[colIndex("title")]!, title.fks![0]));
    expect(activeSlice().filters.map((f) => f.column)).toEqual(["id", "name"]);
    expect(activeSlice().filters[1]!.value).toBe((row.cells[colIndex("title")] as { v: string }).v);
  });

  it("without a chosen key the jump follows the column's own key, not a composite one listed first", async () => {
    // What Quick Look's viewer shows is `column.fk`; its Open button names no key.
    const composite = fkMeta({
      name: "posts_user_title_fkey",
      columns: ["user_id", "title"],
      refTable: { schema: "public", name: "accounts" },
      refColumns: ["owner", "name"],
    });
    patchMeta({ posts: (m) => ({ ...m, foreignKeys: [composite, ...m.foreignKeys] }) });
    await setup({ stage: false, table: posts });
    const userId = column("user_id");
    expect(userId.fks?.[0]).toMatchObject({ table: "accounts" });
    expect(userId.fk).toMatchObject({ table: "users", column: "id" });
    const tabs = useTabsStore.getState().tabs.length;
    act(() => gridProps().onOpenFk!(userId, gridProps().getRow(0)!.cells[colIndex("user_id")]!));
    const opened = useTabsStore.getState().tabs;
    expect(opened).toHaveLength(tabs + 1);
    expect(opened.find((t) => t.id === useTabsStore.getState().activeId)).toMatchObject({
      kind: "table",
      table: { name: "users" },
    });
    expect(activeSlice().filters).toEqual([expect.objectContaining({ column: "id", op: "eq" })]);
  });

  it("a NULL part of a composite key is left out of the jump's filter", async () => {
    const composite = fkMeta({
      name: "posts_user_body_fkey",
      columns: ["user_id", "body"],
      refColumns: ["id", "email"],
    });
    patchMeta({ posts: (m) => ({ ...m, foreignKeys: [composite] }) });
    await setup({ stage: false, table: posts });
    const userId = column("user_id");
    const cells = [...gridProps().getRow(0)!.cells];
    cells[colIndex("body")] = { t: "null" };
    act(() => gridProps().onOpenFk!(userId, cells[colIndex("user_id")]!, userId.fks![0], cells));
    expect(activeSlice().filters.map((f) => f.column)).toEqual(["id"]);
  });

  it("Generate JOIN follows the chosen key; a composite key joins on every column", async () => {
    const composite = fkMeta({
      name: "posts_user_title_fkey",
      columns: ["user_id", "title"],
      refColumns: ["id", "name"],
    });
    patchMeta({ posts: (m) => ({ ...m, foreignKeys: [composite] }) });
    await setup({ stage: false, table: posts });
    const title = column("title");
    act(() => gridProps().onGenerateJoin!(title, title.fks![0]));
    const queryTab = useTabsStore.getState().tabs.find((t) => t.kind === "query");
    expect(queryTab).toBeDefined();
    expect(getEditorState(queryTab!.id)?.doc.toString()).toBe(
      'SELECT *\nFROM "public"."posts"\nJOIN "public"."users" ON "posts"."user_id" = "users"."id" AND "posts"."title" = "users"."name"\n',
    );
  });
});

describe("TableTab ⌘↑ / ⌘↓ between the filters and the data", () => {
  it("hands ⌘↑ to the filter bar only while it is shown, and ⌘↓ on its last row comes back", async () => {
    const { id } = await setup({ stage: false });
    // The bar is hidden: the grid keeps ⌘↑ for itself (the first row).
    expect(gridProps().onFocusFilters).toBeUndefined();
    act(() =>
      useTableTabsStore.getState().update(id, {
        filtersVisible: true,
        filters: [newFilterRow("name", "eq", "a"), newFilterRow("email", "eq", "b")],
      }),
    );
    await waitFor(() => expect(gridProps().onFocusFilters).toBeTypeOf("function"));
    const values = await screen.findAllByRole("textbox", { name: "Filter value" });
    // ⌘↑ on the grid's first row: the last filter row's value.
    act(() => gridProps().onFocusFilters!());
    expect(document.activeElement).toBe(values[1]);
    await waitFor(() => expect(actions.has("filter.next")).toBe(true));
    // ⌘↑ goes up a row, ⌘↓ down, and past the last one down to the data.
    fireEvent.keyDown(values[1]!, { key: "ArrowUp", code: "ArrowUp", ...mod });
    expect(document.activeElement).toBe(values[0]);
    fireEvent.keyDown(values[0]!, { key: "ArrowDown", code: "ArrowDown", ...mod });
    expect(document.activeElement).toBe(values[1]);
    fireEvent.keyDown(values[1]!, { key: "ArrowDown", code: "ArrowDown", ...mod });
    expect(document.activeElement).toBe(document.querySelector('[data-scope="grid"]'));
    // Hiding the bar takes the hand-over away.
    act(() => useTableTabsStore.getState().update(id, { filtersVisible: false }));
    await waitFor(() => expect(gridProps().onFocusFilters).toBeUndefined());
  });

  it("the starter row of an empty bar takes the focus too", async () => {
    const { id } = await setup({ stage: false });
    act(() => useTableTabsStore.getState().update(id, { filtersVisible: true }));
    await waitFor(() => expect(gridProps().onFocusFilters).toBeTypeOf("function"));
    const [value] = await screen.findAllByRole("textbox", { name: "Filter value" });
    act(() => (document.activeElement as HTMLElement | null)?.blur());
    act(() => gridProps().onFocusFilters!());
    expect(document.activeElement).toBe(value);
  });
});

describe("TableTab export buttons", () => {
  it("both Export buttons export this table's filtered rows, not the multi-table dialog", async () => {
    const { id } = await setup({ stage: false });
    fireEvent.click(screen.getByRole("button", { name: "Export…" }));
    expect(useExportStore.getState()).toMatchObject({
      open: true,
      target: { source: { kind: "table", tabId: id } },
    });
    act(() => useExportStore.setState({ open: false }));
    act(() => useTableTabsStore.getState().update(id, { filtersVisible: true }));
    const barExport = await screen.findByRole("button", { name: "Export" });
    fireEvent.click(barExport);
    expect(useExportStore.getState()).toMatchObject({
      open: true,
      target: { source: { kind: "table", tabId: id } },
    });
  });
});

describe("TableTab ways out", () => {
  it("rows that failed to load offer Try Again (and Clear Filters when filtered)", async () => {
    const { id } = await setup({ stage: false });
    const rowsCall = vi.spyOn(ipc.browse, "rows").mockRejectedValue(new Error("timeout"));
    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Ann")] }),
    );
    expect(await screen.findByText("Could not load the rows")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Clear Filters" })).toBeInTheDocument();
    rowsCall.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    await waitFor(() => expect(screen.queryByText("Could not load the rows")).toBeNull());
  });

  it("a slow load can be stopped: it is cancelled, the grid says Load cancelled and Try Again reloads", async () => {
    const { id } = await setup({ stage: false });
    const signals: AbortSignal[] = [];
    const rowsCall = vi.spyOn(ipc.browse, "rows").mockImplementation(
      (_c, _r, opts) =>
        new Promise((_, reject) => {
          signals.push(opts!.signal!);
          opts!.signal!.addEventListener("abort", () =>
            reject({ code: "CANCELLED", message: "Load cancelled" }),
          );
        }),
    );
    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Ann")] }),
    );
    // Not at once (fast loads show nothing), but once it takes a while.
    expect(screen.queryByRole("button", { name: "Stop loading" })).toBeNull();
    const stop = await screen.findByRole("button", { name: "Stop loading" }, { timeout: 4000 });
    fireEvent.click(stop);
    expect(await screen.findByText("Load cancelled")).toBeInTheDocument();
    expect(screen.queryByText("Could not load the rows")).toBeNull();
    expect(signals.every((s) => s.aborted)).toBe(true);
    expect(screen.queryByRole("button", { name: "Stop loading" })).toBeNull();
    rowsCall.mockRestore();
    fireEvent.click(screen.getByRole("button", { name: "Try Again" }));
    await waitFor(() => expect(screen.queryByText("Load cancelled")).toBeNull());
  }, 15_000);

  it("a load abandoned for another filter is cancelled without an error", async () => {
    const { id } = await setup({ stage: false });
    const signals: AbortSignal[] = [];
    vi.spyOn(ipc.browse, "rows").mockImplementation(
      (_c, _r, opts) =>
        new Promise((_, reject) => {
          signals.push(opts!.signal!);
          opts!.signal!.addEventListener("abort", () =>
            reject({ code: "CANCELLED", message: "Load cancelled" }),
          );
        }),
    );
    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Ann")] }),
    );
    await waitFor(() => expect(signals).toHaveLength(1));
    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Bob")] }),
    );
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
    expect(screen.queryByText("Load cancelled")).toBeNull();
    expect(screen.queryByText("Could not load the rows")).toBeNull();
  });

  it("a filter that matches nothing offers Clear Filters inside the grid", async () => {
    const { id, slice } = await setup({ stage: false });
    expect(gridProps().emptyAction).toBeFalsy();
    act(() =>
      useTableTabsStore.getState().update(id, { filters: [newFilterRow("name", "eq", "Ann")] }),
    );
    await waitFor(() => expect(gridProps().rowCount).toBe(0));
    expect(gridProps().emptyText).toBe("No rows match the filter");
    render(<>{gridProps().emptyAction}</>);
    fireEvent.click(screen.getByRole("button", { name: "Clear Filters" }));
    await waitFor(() => expect(slice().filters).toEqual([]));
  });

  it("returns to the first matching row when a filtered offset overruns the results", async () => {
    const { slice } = await setup({ stage: false, limit: 10 });
    const first = gridProps().getRow(0)!;
    const email = first.cells[colIndex("email")]!;
    act(() => gridProps().onQuickFilter!({ column: column("email"), op: "eq", values: [email] }));
    const summary = screen.getByTestId("row-summary");
    await waitFor(() => expect(summary).toHaveTextContent(/^1–1 of 1 row/));
    const appliedFilters = slice().filters;

    fireEvent.click(screen.getByRole("button", { name: "Pagination settings" }));
    const offset = await screen.findByRole("spinbutton", { name: "Offset" });
    fireEvent.change(offset, { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: "Go" }));
    await waitFor(() => expect(summary).toHaveTextContent(/^0 of 1 row/));

    expect(slice().offset).toBe(100);
    expect(gridProps().emptyText).toBe("No rows on this page");
    const empty = render(<>{gridProps().emptyAction}</>);
    expect(within(empty.container).queryByRole("button", { name: "Clear Filters" })).toBeNull();
    fireEvent.click(within(empty.container).getByRole("button", { name: "First Page" }));

    await waitFor(() => expect(summary).toHaveTextContent(/^1–1 of 1 row/));
    expect(slice().offset).toBe(0);
    expect(slice().filters).toEqual(appliedFilters);
    expect(gridProps().getRow(0)?.key).toBe(first.key);
  });

  it("recovers empty cursor slices even when no rows preceded the current slice", async () => {
    const connect = ipc.connections.connect;
    vi.spyOn(ipc.connections, "connect").mockImplementationOnce(async (...args) => {
      const info = await connect(...args);
      const caps = capsOf(info);
      return {
        ...info,
        capabilities: { ...caps, data: { ...caps.data, paging: "cursor", count: "none" } },
      };
    });
    const readRows = ipc.browse.rows;
    vi.spyOn(ipc.browse, "rows").mockImplementation(async (id, req, options) => {
      const page = await readRows(id, req, options);
      if (!req.filter) return page;
      return { ...page, rows: [], nextCursor: req.cursor ? "after-second-gap" : "after-first-gap" };
    });
    const { slice } = await setup({ stage: false, limit: 10 });
    const email = gridProps().getRow(0)!.cells[colIndex("email")]!;
    const sort = [{ column: "email", dir: "desc" as const, nulls: null }];
    act(() => {
      gridProps().onSortChange!(sort);
      gridProps().onQuickFilter!({ column: column("email"), op: "eq", values: [email] });
    });

    const next = screen.getByRole("button", { name: "Next page" });
    const previous = screen.getByRole("button", { name: "Previous page" });
    await waitFor(() => expect(gridProps().rowCount).toBe(0));
    expect(next).toBeEnabled();
    expect(previous).toBeDisabled();
    expect(gridProps().emptyText).toBe("No rows on this page");
    const empty = render(<>{gridProps().emptyAction}</>);
    expect(within(empty.container).queryByRole("button", { name: "First Page" })).toBeNull();
    const appliedFilters = slice().filters;

    fireEvent.click(next);
    await waitFor(() => expect(next).toBeEnabled());
    expect(slice().cursorPages?.stack).toEqual([{ cursor: "after-first-gap", before: 0 }]);
    expect(previous).toBeEnabled();
    expect(gridProps().rowCount).toBe(0);
    expect(gridProps().emptyText).toBe("No rows on this page");
    empty.rerender(<>{gridProps().emptyAction}</>);
    fireEvent.click(within(empty.container).getByRole("button", { name: "First Page" }));

    await waitFor(() => expect(previous).toBeDisabled());
    expect(slice().cursorPages).toBeNull();
    expect(slice().filters).toEqual(appliedFilters);
    expect(slice().sort).toEqual(sort);
    expect(next).toBeEnabled();
  });

  it("says why a view's rows cannot be edited", async () => {
    const table = ipc.schema.table.bind(ipc.schema);
    vi.spyOn(ipc.schema, "table").mockImplementation(async (c, t) => ({
      ...(await table(c, t)),
      kind: "view",
    }));
    await setup({ stage: false });
    expect(gridProps().editable).toBe(false);
    expect(gridProps().readOnlyNotice).toBe(
      "Read-only: this is a view, so its rows cannot be edited here",
    );
    expect(screen.getByRole("note", { name: gridProps().readOnlyNotice! })).toBeInTheDocument();
  });
});
