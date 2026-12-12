import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { CellDraftTabContext, hasCellDraft } from "@/features/datagrid/useDraftWork";
import { awaitDriverUi } from "@/features/drivers/registry";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import { emptyStaging, pendingCount } from "@/features/staging/model";
import { invalidateConnectionSchema, invalidateSchema } from "@/features/structure/invalidate";
import { IpcError, ipc, type TableRef } from "@/lib/ipc";
import { enableMockDrivers, resetMockBuild } from "@/lib/ipc/mock/drivers";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { loadAppInfo, useAppInfoStore } from "@/stores/appInfo";
import { useConnectionsStore } from "@/stores/connections";
import { useInspectorStore } from "@/stores/inspector";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore, type Tab } from "@/stores/tabs";
import { TableTab } from "./TableTab";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), message: vi.fn() } }));

const TIMEOUT = {
  code: "QUERY_TIMEOUT",
  message: "Query timed out after 300 s",
  hint: "The statement was cancelled. The limit is Settings ▸ Connections ▸ Query time out (0 = no limit).",
} as const;
const users = { schema: "public", name: "users" };

function gridLayout() {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  for (const property of ["clientWidth", "offsetWidth", "clientHeight", "offsetHeight"] as const)
    vi.spyOn(HTMLElement.prototype, property, "get").mockReturnValue(800);
}

async function editId() {
  const email = await screen.findByText("ayu0@example.com");
  const cell = email.closest("[data-row]")!.querySelector('[data-cell][data-c="0"]')!;
  fireEvent.pointerDown(cell, { button: 0 });
  fireEvent.pointerUp(cell, { button: 0 });
  fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter" });
  return screen.getByRole("textbox", { name: "Edit id" });
}

async function open(profile = "p-local-pg", table: TableRef = users) {
  resetPrefsForTests({ ...DEFAULT_PREFS });
  const info = await ipc.connections.connect(profile);
  useConnectionsStore.getState().add(info);
  const id = useTabsStore.getState().openTable(info.connectionId, table, "table");
  const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
    Tab,
    { kind: "table" }
  >;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <KeyboardProvider>
      <QueryClientProvider client={qc}>
        <TooltipProvider>
          <CellDraftTabContext.Provider value={id}>
            <TableTab tab={tab} />
          </CellDraftTabContext.Provider>
        </TooltipProvider>
      </QueryClientProvider>
    </KeyboardProvider>,
  );
  return { id, info, qc, unmount };
}

beforeEach(() => {
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null, splits: {} });
  useTableTabsStore.setState({ slices: {} });
});
afterEach(() => vi.restoreAllMocks());

describe("a table load that the query time out stopped", () => {
  it("says so, with the hint that names the setting", async () => {
    vi.spyOn(ipc.browse, "rows").mockRejectedValue(new IpcError(TIMEOUT));
    await open();
    expect(await screen.findByText("Could not load the rows")).toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByText(/Query timed out after 300 s/)).toHaveTextContent(
        "Settings ▸ Connections ▸ Query time out",
      ),
    );
  });

  it("an ordinary load error stays just its message", async () => {
    vi.spyOn(ipc.browse, "rows").mockRejectedValue(
      new IpcError({ code: "DB_ERROR", message: 'relation "users" does not exist' }),
    );
    await open();
    expect(await screen.findByText('relation "users" does not exist')).toBeInTheDocument();
    expect(screen.queryByText(/Query time out/)).toBeNull();
  });
});

it("clears the selected DynamoDB item when the next cursor page fails to load", async () => {
  gridLayout();
  const previousAppInfo = useAppInfoStore.getState().info;
  const { cell, mode } = useInspectorStore.getState();
  try {
    await enableMockDrivers(["dynamodb"]);
    await loadAppInfo();
    expect((await awaitDriverUi("dynamodb"))?.Inspector).toBeDefined();
    useInspectorStore.setState({ cell: null, mode: "row" });
    const readRows = ipc.browse.rows;
    const browse = vi.spyOn(ipc.browse, "rows").mockImplementation(async (...args) => {
      if (args[1].cursor) throw new IpcError(TIMEOUT);
      return readRows(...args);
    });
    const { info, qc, unmount } = await open("p-mock-dynamodb-ro", {
      schema: "us-east-1",
      name: "Events",
    });
    const panel = render(
      <TooltipProvider>
        <InspectorPanel />
      </TooltipProvider>,
    );
    try {
      const selectFirstItem = async () => {
        const first = (await screen.findAllByText("device#1"))[0]!.closest("[data-cell]")!;
        fireEvent.pointerDown(first, { button: 0 });
        fireEvent.pointerUp(first, { button: 0 });
        return screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Item" });
      };
      const first = await selectFirstItem();
      expect(JSON.parse(first.value)).toMatchObject({
        deviceId: { S: "device#1" },
        at: { N: "1767225600" },
      });
      expect(first).toHaveAttribute("readonly");
      fireEvent.click(screen.getByRole("button", { name: "Next page" }));

      expect(await screen.findByText("Could not load the rows")).toBeInTheDocument();
      expect(browse.mock.calls.at(-1)?.[1].cursor).toEqual(expect.any(String));
      expect(document.querySelector('[data-scope="grid"]')).toBeNull();
      expect(screen.queryByRole("textbox", { name: "Item" })).not.toBeInTheDocument();
      expect(screen.getByText("Select a cell to inspect its row.")).toBeInTheDocument();

      fireEvent.click(screen.getByRole("button", { name: "Previous page" }));
      expect(await selectFirstItem()).toHaveValue(first.value);
    } finally {
      panel.unmount();
      unmount();
      qc.clear();
      await ipc.connections.disconnect(info.connectionId);
    }
  } finally {
    useInspectorStore.setState({ cell, mode });
    useAppInfoStore.setState({ info: previousAppInfo });
    resetMockBuild();
  }
});

it.each(["no matches", "a load error"] as const)(
  "returns keyboard focus to the grid when clearing a filter after %s",
  async (outcome) => {
    gridLayout();
    if (outcome === "a load error") {
      const readRows = ipc.browse.rows;
      vi.spyOn(ipc.browse, "rows").mockImplementation(async (id, request, options) => {
        if (request.filter) throw new IpcError(TIMEOUT);
        return readRows(id, request, options);
      });
    }
    const { id, info, qc, unmount } = await open();
    const user = userEvent.setup();
    try {
      await screen.findByText("ayu0@example.com");
      act(() =>
        useTableTabsStore.getState().update(id, {
          filters: [newFilterRow("email", "eq", "missing@example.com")],
        }),
      );
      const clear = await screen.findByRole("button", { name: "Clear Filters" });
      clear.focus();
      await user.keyboard("{Enter}");

      const email = await screen.findByText("ayu0@example.com");
      const grid = email.closest('[data-scope="grid"]')!;
      expect(clear).not.toBeInTheDocument();
      expect(grid).toHaveFocus();
      await user.keyboard("{ArrowDown}");
      expect(grid.querySelector("[data-focus-ring]")).not.toBeNull();
    } finally {
      unmount();
      qc.clear();
      await ipc.connections.disconnect(info.connectionId);
    }
  },
);

it("leaves the filter bar ready for another condition after Clear", async () => {
  gridLayout();
  const { id, info, qc, unmount } = await open();
  const user = userEvent.setup();
  try {
    await screen.findByText("ayu0@example.com");
    act(() =>
      useTableTabsStore.getState().update(id, {
        filters: [newFilterRow("email", "eq", "missing@example.com")],
        filtersVisible: true,
      }),
    );
    await screen.findByText("No rows match the filter");
    const clear = screen.getByRole("button", { name: "Clear" });
    clear.focus();
    await user.keyboard("{Enter}");

    await screen.findByText("ayu0@example.com");
    const value = screen.getByRole("textbox", { name: "Filter value" });
    expect(value).toHaveFocus();
    expect(value).toHaveValue("");
  } finally {
    unmount();
    qc.clear();
    await ipc.connections.disconnect(info.connectionId);
  }
});

it("preserves a dirty cell through repeated pagination settings and validates it before Go", async () => {
  gridLayout();
  const { id, info, qc, unmount } = await open();
  const user = userEvent.setup();
  const slice = () => useTableTabsStore.getState().slices[id]!;
  const browse = vi.spyOn(ipc.browse, "rows");
  try {
    const editor = await editId();
    fireEvent.change(editor, { target: { value: "partially typed ID" } });
    expect(hasCellDraft(id)).toBe(true);
    browse.mockClear();
    const settings = screen.getByRole("button", { name: "Pagination settings" });

    await user.click(settings);
    let offset = await screen.findByRole("spinbutton", { name: "Offset" });
    await user.clear(offset);
    await user.type(offset, "10");
    await user.click(screen.getByRole("button", { name: "Go" }));
    expect(slice().offset).toBe(0);
    expect(browse).not.toHaveBeenCalled();
    expect(editor).toHaveValue("partially typed ID");
    expect(editor).toHaveAttribute("aria-invalid", "true");
    await waitFor(() => expect(editor).toHaveFocus());

    await user.click(settings);
    offset = await screen.findByRole("spinbutton", { name: "Offset" });
    expect(offset).toHaveValue(0);
    await user.click(offset);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(editor).toHaveFocus());
    expect(editor).toHaveValue("partially typed ID");

    await user.click(settings);
    await user.click(screen.getByRole("combobox", { name: "Default content order" }));
    await user.click(await screen.findByRole("option", { name: "Primary key DESC" }));
    await waitFor(() => expect(editor).toHaveFocus());
    expect(editor).toHaveValue("partially typed ID");
    expect(browse).not.toHaveBeenCalled();

    fireEvent.change(editor, { target: { value: "216" } });
    await user.keyboard("{Enter}");
    expect([...slice().staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
  } finally {
    unmount();
    qc.clear();
    await ipc.connections.disconnect(info.connectionId);
  }
});

describe("background schema changes", () => {
  it.each(["connection", "named table"] as const)(
    "holds a dirty cell editor while invalidating the %s schema",
    async (scope) => {
      gridLayout();
      const { id, info, qc, unmount } = await open();
      const connectionId = info.connectionId;
      const slice = () => useTableTabsStore.getState().slices[id]!;
      const invalidation = vi.spyOn(qc, "invalidateQueries");
      const backgroundRefresh = async () => {
        invalidation.mockClear();
        await act(async () => {
          if (scope === "connection") invalidateConnectionSchema(qc, connectionId);
          else invalidateSchema(qc, connectionId, users);
          await Promise.all(invalidation.mock.results.map((result) => result.value));
        });
      };

      try {
        const editor = await editId();
        fireEvent.change(editor, { target: { value: "partially typed ID" } });
        expect(hasCellDraft(id)).toBe(true);
        expect(pendingCount(slice().staging)).toBe(0);

        const tableMeta = vi
          .spyOn(ipc.schema, "table")
          .mockRejectedValue(new Error("Catalog unavailable"));
        await backgroundRefresh();
        // Let a failing refetch reach the grid if the draft did not hold it.
        if (tableMeta.mock.calls.length > 0) await screen.findByText("Could not load the table");
        expect(editor).toBeInTheDocument();
        expect(editor).toHaveFocus();
        expect(editor).toHaveValue("partially typed ID");
        expect(tableMeta).not.toHaveBeenCalled();
        expect(invalidation).toHaveBeenCalledWith({ queryKey: ["tables", connectionId] });

        fireEvent.change(editor, { target: { value: "216" } });
        fireEvent.keyDown(editor, { key: "Enter" });
        expect(hasCellDraft(id)).toBe(false);
        expect([...slice().staging.changes.values()][0]?.patch.get(0)).toEqual({
          t: "int",
          v: 216,
        });

        act(() => useTableTabsStore.getState().update(id, { staging: emptyStaging() }));
        await backgroundRefresh();
        expect(await screen.findByText("Could not load the table")).toBeVisible();
        expect(tableMeta).toHaveBeenCalledExactlyOnceWith(connectionId, users);
      } finally {
        unmount();
        qc.clear();
        await ipc.connections.disconnect(connectionId);
      }
    },
  );

  it.each(["metadata", "rows"] as const)(
    "keeps a cell draft when a %s refresh fails and coalesces retries across input methods",
    async (request) => {
      gridLayout();
      const { id, info, qc, unmount } = await open();
      const connectionId = info.connectionId;
      const message = "Background table refresh unavailable";
      let reject!: (error: Error) => void;
      const pending = new Promise<never>((_, failed) => (reject = failed));
      let releaseRetry!: () => void;
      const retry = new Promise<void>((resolve) => (releaseRetry = resolve));
      let refreshing: Promise<unknown> | undefined;

      try {
        await screen.findByText("ayu0@example.com");
        const fetchMeta = ipc.schema.table;
        const fetchRows = ipc.browse.rows;
        const load =
          request === "metadata"
            ? vi
                .spyOn(ipc.schema, "table")
                .mockReturnValueOnce(pending)
                .mockImplementationOnce(async (...args) => {
                  await retry;
                  return fetchMeta(...args);
                })
            : vi
                .spyOn(ipc.browse, "rows")
                .mockReturnValueOnce(pending)
                .mockImplementationOnce(async (...args) => {
                  await retry;
                  return fetchRows(...args);
                });
        const invalidation = vi.spyOn(qc, "invalidateQueries");
        act(() => {
          invalidateConnectionSchema(qc, connectionId);
          refreshing = Promise.all(invalidation.mock.results.map((result) => result.value));
        });
        await waitFor(() => expect(load).toHaveBeenCalled());
        const editor = await editId();
        fireEvent.change(editor, { target: { value: "partially typed ID" } });
        expect(hasCellDraft(id)).toBe(true);

        await act(async () => {
          reject(new Error(message));
          await refreshing;
        });
        expect(await screen.findByText(message)).toBeVisible();
        expect(editor).toBeInTheDocument();
        expect(editor).toHaveFocus();
        expect(editor).toHaveValue("partially typed ID");

        fireEvent.change(editor, { target: { value: "216" } });
        const notice = vi.mocked(toast.message);
        notice.mockClear();
        fireEvent.keyDown(editor, { key: "Enter" });
        expect(notice.mock.calls[0]?.[0]).toBe("Could not load the table");
        expect(pendingCount(useTableTabsStore.getState().slices[id]!.staging)).toBe(0);
        const user = userEvent.setup();
        const retryButton = screen.getByRole("button", { name: "Try Again" });
        const reloadCurrentTab = () => {
          fireEvent.keyDown(editor, {
            key: "r",
            code: "KeyR",
            altKey: true,
            [isMac ? "metaKey" : "ctrlKey"]: true,
          });
        };
        if (request === "metadata") reloadCurrentTab();
        else await user.click(retryButton);
        await waitFor(() => expect(load).toHaveBeenCalledTimes(2));

        reloadCurrentTab();
        await user.click(retryButton);
        reloadCurrentTab();
        expect(load).toHaveBeenCalledTimes(2);
        expect(editor).toHaveFocus();
        expect(editor).toHaveValue("216");

        fireEvent.change(editor, { target: { value: "partially typed ID" } });
        act(() => retryButton.focus());
        expect(editor).toHaveValue("partially typed ID");
        expect(editor).toBeInTheDocument();
        act(() => editor.focus());
        fireEvent.change(editor, { target: { value: "216" } });

        await act(async () => releaseRetry());
        await waitFor(() => expect(screen.queryByText(message)).not.toBeInTheDocument());
        expect(editor).toHaveFocus();
        expect(editor).toHaveValue("216");
        fireEvent.keyDown(editor, { key: "Enter" });
        const staging = useTableTabsStore.getState().slices[id]!.staging;
        expect([...staging.changes.values()][0]?.patch.get(0)).toEqual({ t: "int", v: 216 });
      } finally {
        releaseRetry();
        if (refreshing) {
          reject(new Error(message));
          await refreshing;
        }
        unmount();
        qc.clear();
        await ipc.connections.disconnect(connectionId);
      }
    },
  );
});
