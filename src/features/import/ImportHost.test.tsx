import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render,
  renderHook,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as backupOpen from "@/features/backup/open";
import { useDisconnect } from "@/features/connections/useConnections";
import * as nativeFeature from "@/features/dialogs/nativeFeatureWindow";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { NativePromptWindow } from "@/features/dialogs/NativePromptWindow";
import { actions } from "@/features/palette/actions";
import { disconnectGuarded } from "@/features/palette/commands";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { switchDatabase, useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { emptyStaging, insertRow } from "@/features/staging/model";
import { ipc, tableKey, type ConnectionInfo, type CsvImportReport } from "@/lib/ipc";
import * as ipcEvents from "@/lib/ipc/events";
import { mockHandler, registerMock } from "@/lib/ipc/mock/transport";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { CsvImportWizard } from "./CsvImportWizard";
import { ImportHost } from "./ImportHost";
import * as filePicker from "./pickFile";
import { closeImport, openImport, useImportStore } from "./store";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  warning: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));
vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => undefined,
    setTitle: async () => undefined,
    destroy: async () => undefined,
  }),
}));
const guard = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/features/safety/guard", () => ({ guardExecution: guard }));

let info: ConnectionInfo;

async function setup() {
  info = await ipc.connections.connect("p-local-pg");
  const store = useConnectionsStore.getState();
  store.add(info);
  store.setActive(info.connectionId);
  store.setCurrentSchema(info.connectionId, "public");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ImportHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(actions.has("import.csv")).toBe(true));
  return qc;
}

const users = { schema: "public", name: "users" };

function holdWorkspaceDisconnect(qc: QueryClient, connectionId: string) {
  const { result } = renderHook(() => useDisconnect(), {
    wrapper: ({ children }) => <QueryClientProvider client={qc}>{children}</QueryClientProvider>,
  });
  let finish!: () => void;
  const waiting = new Promise<void>((resolve) => (finish = resolve));
  const disconnect = ipc.connections.disconnect;
  const ipcCall = vi.spyOn(ipc.connections, "disconnect").mockImplementationOnce(async (id) => {
    await waiting;
    return disconnect(id);
  });
  return {
    async begin() {
      await act(async () =>
        expect(await disconnectGuarded(connectionId, result.current.mutate)).toBe(true),
      );
      await waitFor(() => expect(ipcCall).toHaveBeenCalledExactlyOnceWith(connectionId));
      expect(useConnectionsStore.getState().disconnecting).toContain(connectionId);
      expect(useConnectionsStore.getState().byId[connectionId]?.status).toBe("connected");
    },
    async end() {
      await act(async () => finish());
      await waitFor(() =>
        expect(useConnectionsStore.getState().disconnecting).not.toContain(connectionId),
      );
    },
  };
}

async function expectCancelRetry(importId: string, user: ReturnType<typeof userEvent.setup>) {
  const cancel = vi
    .spyOn(ipc.imports, "cancel")
    .mockRejectedValueOnce(new Error("Cancellation request timed out"))
    .mockResolvedValueOnce(undefined);
  await user.click(await screen.findByRole("button", { name: "Cancel Import" }));
  await waitFor(() =>
    expect(toast.error).toHaveBeenCalledWith("Could not cancel the import", {
      description: "Cancellation request timed out",
    }),
  );
  const retry = screen.getByRole("button", { name: "Cancel Import" });
  expect(retry).toBeEnabled();
  await user.click(retry);
  expect(cancel.mock.calls).toEqual([
    [importId, true],
    [importId, true],
  ]);
}

beforeAll(() => {
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  localStorage.clear();
  useImportStore.setState({ request: null, path: null, session: 0 });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTableTabsStore.setState({ slices: {} });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useDatabaseSwitchStore.setState({ pending: {} });
  guard.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

const insertFailure = {
  message: "Could not insert a row",
  detail: null,
  firstRow: 1,
  lastRow: 1,
  line: 2,
};

it.each([
  {
    outcome: "CSV cancellation with committed rows",
    kind: "csv",
    report: { rowsImported: 1, createdTable: false, cancelled: true, failure: null },
  },
  {
    outcome: "JSON failure after creating a table",
    kind: "json",
    report: { rowsImported: 0, createdTable: true, cancelled: false, failure: insertFailure },
  },
  {
    outcome: "CSV failure before writing",
    kind: "csv",
    report: { rowsImported: 0, createdTable: false, cancelled: false, failure: insertFailure },
  },
] as const)("reconciles the owner cache after native $outcome", async ({ report, kind }) => {
  const ownerClient = await setup();
  const user = userEvent.setup();
  const childClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tableList = schemaKeys.tables(info.connectionId, "public");
  const target = report.createdTable ? { ...users, name: "imported_users" } : users;
  const rows = ["rows", info.connectionId, tableKey(target), "page"];
  ownerClient.setQueryData(tableList, []);
  ownerClient.setQueryData(rows, []);
  vi.spyOn(ipc.imports, kind).mockResolvedValue({
    ...report,
    rowsRead: 1,
    rowsSkipped: 0,
    skipped: [],
    notes: [],
    singleTransaction: false,
    durationMs: 1,
  });
  const closedWithInvalidatedCache = vi.fn();
  render(
    <QueryClientProvider client={childClient}>
      <CsvImportWizard
        windowed
        request={{ connectionId: info.connectionId, kind, table: users }}
        path={`/Users/me/Downloads/users.${kind}`}
        onClose={() =>
          closedWithInvalidatedCache(ownerClient.getQueryState(tableList)?.isInvalidated)
        }
      />
    </QueryClientProvider>,
  );

  const dialog = within(await screen.findByRole("dialog"));
  if (report.createdTable) {
    await user.click(dialog.getByRole("checkbox", { name: "Create new table" }));
    const name = dialog.getByRole("textbox", { name: "New table name" });
    await user.clear(name);
    await user.type(name, target.name);
  }
  const start = dialog.getByRole("button", { name: /^Import/ });
  await waitFor(() => expect(start).toBeEnabled());
  await user.click(start);

  if (report.cancelled) {
    expect(await dialog.findByRole("status")).toHaveTextContent(/Import canceled.*1 row/);
    expect(closedWithInvalidatedCache).not.toHaveBeenCalled();
    await user.click(dialog.getByRole("button", { name: "Cancel" }));
    expect(closedWithInvalidatedCache).toHaveBeenCalledExactlyOnceWith(true);
  } else {
    expect(await dialog.findByText(/Could not insert a row/)).toBeInTheDocument();
    expect(closedWithInvalidatedCache).not.toHaveBeenCalled();
  }
  const committed = report.rowsImported > 0 || report.createdTable;
  expect(ownerClient.getQueryState(tableList)?.isInvalidated).toBe(committed);
  expect(ownerClient.getQueryState(rows)?.isInvalidated).toBe(committed);
});

it("ignores a delayed cancellation error while refreshing a finished native import", async () => {
  const qc = await setup();
  let finishImport!: (report: CsvImportReport) => void;
  let rejectCancel!: (error: Error) => void;
  let finishRefresh!: () => void;
  const run = vi
    .spyOn(ipc.imports, "csv")
    .mockReturnValueOnce(new Promise<CsvImportReport>((resolve) => (finishImport = resolve)));
  const cancel = vi
    .spyOn(ipc.imports, "cancel")
    .mockReturnValueOnce(new Promise<void>((_, reject) => (rejectCancel = reject)));
  const refresh = vi
    .spyOn(ipcEvents, "broadcastEvent")
    .mockReturnValueOnce(new Promise<void>((resolve) => (finishRefresh = resolve)));
  const close = vi.fn();
  render(
    <QueryClientProvider client={qc}>
      <CsvImportWizard
        windowed
        request={{ connectionId: info.connectionId, kind: "csv", table: users }}
        path="/Users/me/Downloads/users.csv"
        onClose={close}
      />
    </QueryClientProvider>,
  );
  const start = await screen.findByRole("button", { name: /^Import/ });
  await waitFor(() => expect(start).toBeEnabled());
  fireEvent.click(start);
  fireEvent.click(await screen.findByRole("button", { name: "Cancel Import" }));
  expect(cancel).toHaveBeenCalledExactlyOnceWith(run.mock.calls[0]?.[1].importId, true);

  await act(async () =>
    finishImport({
      rowsImported: 1,
      rowsRead: 1,
      singleTransaction: false,
      createdTable: false,
      cancelled: true,
      failure: null,
      rowsSkipped: 0,
      skipped: [],
      notes: [],
      durationMs: 1,
    }),
  );
  expect(refresh).toHaveBeenCalledExactlyOnceWith("import:committed", {
    connectionId: info.connectionId,
    database: info.currentDatabase,
    table: users,
  });
  expect(close).not.toHaveBeenCalled();
  await act(async () => rejectCancel(new Error("The cancellation reply arrived late")));
  expect(toast.error).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  await act(async () => finishRefresh());
  expect(await screen.findByRole("status")).toHaveTextContent(/Import canceled.*1 row/);
  expect(close).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledOnce();
});

it("ignores an import from a different database and keeps staged rows on a same-database refresh", async () => {
  const qc = await setup();
  const connectionId = info.connectionId;
  const rows = ["rows", connectionId, tableKey(users), "page"];
  const tables = schemaKeys.tables(connectionId, "public");
  qc.setQueryData(rows, []);
  qc.setQueryData(tables, []);
  const tab = useTabsStore.getState().openTable(connectionId, users);
  useTableTabsStore.getState().update(tab, { staging: insertRow(emptyStaging(), "new:0", []) });

  await act(async () =>
    ipcEvents.broadcastEvent("import:committed", { connectionId, database: "other", table: users }),
  );
  expect(qc.getQueryState(tables)?.isInvalidated).toBe(false);

  await act(async () =>
    ipcEvents.broadcastEvent("import:committed", {
      connectionId,
      database: info.currentDatabase,
      table: users,
    }),
  );
  expect(qc.getQueryState(tables)?.isInvalidated).toBe(true);
  expect(qc.getQueryState(rows)?.isInvalidated).toBe(false);
});

it("rejects a stale approved database carried through the import facade for every format", async () => {
  const connection = await ipc.connections.connect("p-local-pg");
  const connectionId = connection.connectionId;
  try {
    const switched = await ipc.connections.switchDatabase(connectionId, "postgres");
    const approved = { database: connection.currentDatabase };
    expect(switched.currentDatabase).not.toBe(approved.database);
    const progress = vi.fn();
    const target = { kind: "existing" as const, table: users };
    const error = {
      code: "INVALID_INPUT",
      message: expect.stringContaining("The import target changed"),
    };
    const sql = () => ({
      importId: crypto.randomUUID(),
      path: "/Users/me/Downloads/dump.sql",
      stopOnError: true,
    });
    await expect(
      ipc.imports.sql(connectionId, sql(), null, progress, approved),
    ).rejects.toMatchObject(error);
    await expect(
      ipc.imports.csv(
        connectionId,
        {
          importId: crypto.randomUUID(),
          path: "/Users/me/Downloads/users.csv",
          format: { delimiter: ",", quote: '"', encoding: null, header: true },
          target,
          mapping: ["id"],
          mode: "stopOnError",
          emptyAsNull: true,
        },
        progress,
        approved,
      ),
    ).rejects.toMatchObject(error);
    await expect(
      ipc.imports.json(
        connectionId,
        {
          importId: crypto.randomUUID(),
          path: "/Users/me/Downloads/users.json",
          encoding: null,
          keys: ["id"],
          target,
          mapping: ["id"],
          mode: "stopOnError",
        },
        progress,
        approved,
      ),
    ).rejects.toMatchObject(error);
    await expect(
      ipc.imports.sql(connectionId, sql(), null, progress, { database: null }),
    ).rejects.toMatchObject(error);
    expect(progress).not.toHaveBeenCalled();
    await expect(ipc.imports.sql(connectionId, sql(), null, progress)).resolves.toMatchObject({
      cancelled: false,
    });
  } finally {
    await ipc.connections.disconnect(connectionId);
  }
});

it.each(["csv", "json"] as const)(
  "ignores a delayed cancellation error from an earlier %s import after restart",
  async (kind) => {
    await setup();
    let finishFirst!: (report: CsvImportReport) => void;
    let finishSecond!: (report: CsvImportReport) => void;
    let rejectFirstCancel!: (error: Error) => void;
    const run = vi
      .spyOn(ipc.imports, kind)
      .mockReturnValueOnce(new Promise<CsvImportReport>((resolve) => (finishFirst = resolve)))
      .mockReturnValueOnce(new Promise<CsvImportReport>((resolve) => (finishSecond = resolve)));
    const cancel = vi
      .spyOn(ipc.imports, "cancel")
      .mockReturnValueOnce(new Promise<void>((_, reject) => (rejectFirstCancel = reject)))
      .mockResolvedValueOnce(undefined);
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind, table: users },
        `/Users/me/Downloads/users.${kind}`,
      ),
    );
    const start = await screen.findByRole("button", { name: /^Import/ });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Import" }));
    expect(cancel).toHaveBeenCalledExactlyOnceWith(run.mock.calls[0]?.[1].importId, true);

    const partial: CsvImportReport = {
      rowsImported: 2,
      rowsRead: 3,
      singleTransaction: false,
      createdTable: false,
      cancelled: false,
      failure: insertFailure,
      rowsSkipped: 0,
      skipped: [],
      notes: [],
      durationMs: 1,
    };
    await act(async () => finishFirst(partial));
    const restart = await screen.findByRole("button", { name: /^Restart Import/ });
    await waitFor(() => expect(restart).toBeEnabled());
    fireEvent.click(restart);
    const confirmation = await screen.findByRole("alertdialog", { name: "Restart import?" });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Restart Import" }));
    const cancelSecond = await screen.findByRole("button", { name: "Cancel Import" });
    fireEvent.click(cancelSecond);
    expect(cancel.mock.calls).toEqual(
      run.mock.calls.map(([, request]) => [request.importId, true]),
    );
    expect(cancelSecond).toBeDisabled();

    await act(async () => rejectFirstCancel(new Error("The previous cancellation expired")));
    expect(toast.error).not.toHaveBeenCalled();
    expect(cancelSecond).toBeDisabled();
    await act(async () =>
      finishSecond({ ...partial, rowsImported: 0, cancelled: true, failure: null }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  },
);

describe("early import cancellation", { timeout: 20_000 }, () => {
  it.each([
    { kind: "csv", command: "import_csv", path: "users.csv", message: "Nothing was imported." },
    { kind: "sql", command: "import_sql_dump", path: "dump.sql", message: "No statements ran." },
  ] as const)(
    "cancels $kind before its mock command registers",
    async ({ kind, command, path, message }) => {
      const user = userEvent.setup();
      const qc = await setup();
      const invalidate = vi.spyOn(qc, "invalidateQueries");
      const original = mockHandler(command)!;
      let release!: () => void;
      const pending = new Promise<void>((resolve) => (release = resolve));
      const gated = vi.fn(async (...args: Parameters<typeof original>) => {
        await pending;
        return original(...args);
      });
      registerMock(command, gated);
      const cancel = vi.spyOn(ipc.imports, "cancel");
      try {
        act(() =>
          openImport(
            { connectionId: info.connectionId, kind, table: kind === "csv" ? users : null },
            `/Users/me/Downloads/${path}`,
          ),
        );
        const start = within(await screen.findByRole("dialog")).getByRole("button", {
          name: /^Import/,
        });
        await waitFor(() => expect(start).toBeEnabled());
        await user.click(start);
        await waitFor(() => expect(gated).toHaveBeenCalledOnce());
        const req = gated.mock.calls[0]![0].req as { importId: string };
        await user.click(await screen.findByRole("button", { name: "Cancel Import" }));
        expect(cancel).toHaveBeenCalledExactlyOnceWith(req.importId, true);
        await act(async () => release());

        await waitFor(() =>
          expect(toast.message).toHaveBeenCalledWith("Import canceled", { description: message }),
        );
        expect(useImportStore.getState().request).toBeNull();
        expect(toast.error).not.toHaveBeenCalled();
        expect(toast.success).not.toHaveBeenCalled();
        expect(invalidate).not.toHaveBeenCalled();
      } finally {
        registerMock(command, original);
        await act(async () => release());
      }
    },
  );
});

describe("CSV import wizard", { timeout: 20_000 }, () => {
  it("matches the CSV's columns by name and imports into the table", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "csv", table: users },
        "/Users/me/Downloads/users.csv",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("users.csv")).toBeInTheDocument();
    const target = dialog.querySelector('[data-slot="import-target"]');
    expect(target).toHaveTextContent(`Into${info.name}`);
    expect(target).toHaveTextContent("public.users");
    const status = await within(dialog).findByTestId("csv-status");
    await waitFor(() =>
      expect(status).toHaveTextContent("CSV 7 columns, table 16 columns, matched 7 columns"),
    );
    // The preview shows the first 100 rows.
    expect(within(dialog).getByText("user0@example.com")).toBeInTheDocument();
    expect(within(dialog).getByText(/first 100 rows shown/)).toBeInTheDocument();
    const run = vi.spyOn(ipc.imports, "csv");
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(guard).toHaveBeenCalledWith(info.connectionId, {
      kind: "operation",
      label: "Import CSV into users",
      write: true,
    });
    const req = run.mock.calls[0]![1];
    expect(req.target).toEqual({ kind: "existing", table: users });
    expect(req.mapping).toEqual([
      "id",
      "email",
      "name",
      "role",
      "is_active",
      "balance",
      "created_at",
    ]);
    expect(req.format).toEqual({ delimiter: ",", quote: '"', encoding: "utf8", header: true });
    expect(req).toMatchObject({ emptyAsNull: true, mode: "stopOnError" });
    expect(toast.success.mock.calls[0]![0]).toBe("Imported 240 rows");
    expect(toast.success.mock.calls[0]![1].description).toContain(`Into ${info.name}`);
    await waitFor(() => expect(useImportStore.getState().request).toBeNull());
  });

  it("creates a new table from the CSV with the detected types", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "csv", table: null },
        "/Users/me/Downloads/Product List.csv",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("checkbox", { name: "Create new table" }));
    expect(within(dialog).getByRole("textbox", { name: "New table name" })).toHaveValue(
      "product_list",
    );
    const status = within(dialog).getByTestId("csv-status");
    await waitFor(() =>
      expect(status).toHaveTextContent("CSV 5 columns, table 5 columns, matched 5 columns"),
    );
    // Leave the second column out and rename the first.
    await user.click(within(dialog).getByRole("checkbox", { name: "Import column 2" }));
    const name = within(dialog).getByRole("textbox", { name: "Name of column 1" });
    await user.clear(name);
    await user.type(name, "code");
    const run = vi.spyOn(ipc.imports, "csv");
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const req = run.mock.calls[0]![1];
    expect(req.mapping).toEqual(["code", null, "price", "in_stock", "added"]);
    expect(req.target).toEqual({
      kind: "create",
      table: { schema: "public", name: "product_list" },
      columns: [
        { name: "code", ty: "text", precision: null, scale: null },
        { name: "price", ty: "numeric", precision: 8, scale: 2 },
        { name: "in_stock", ty: "integer", precision: null, scale: null },
        { name: "added", ty: "date", precision: null, scale: null },
      ],
    });
  });

  it("keeps the wizard open on a failure, with the rows it concerns", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "csv", table: users },
        "/Users/me/Downloads/users_bad.csv",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(dialog).getByTestId("csv-status")).toHaveTextContent("matched 7 columns"),
    );
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    // The mock reads and writes in steps that re-render the 100-row preview: slow under load.
    const alert = await within(dialog).findByRole("alert", {}, { timeout: 5000 });
    expect(alert).toHaveTextContent("violates not-null constraint");
    expect(alert).toHaveTextContent("rows 1–240, starting on line 2");
    expect(alert).toHaveTextContent("Nothing was imported.");
    expect(toast.success).not.toHaveBeenCalled();
    expect(useImportStore.getState().request).not.toBeNull();
  });

  it("starts once while the safety guard is still asking", async () => {
    const user = userEvent.setup();
    await setup();
    let answer: (ok: boolean) => void = () => {};
    guard.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "csv", table: users },
        "/Users/me/Downloads/users.csv",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(dialog).getByTestId("csv-status")).toHaveTextContent("matched 7 columns"),
    );
    const run = vi.spyOn(ipc.imports, "csv");
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(guard).toHaveBeenCalledOnce();
    act(() => answer(true));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledOnce();
  });

  it("keeps skipped CSV rows in a report until Done", async () => {
    const user = userEvent.setup();
    await setup();
    vi.spyOn(ipc.imports, "csv").mockResolvedValue({
      rowsImported: 238,
      rowsRead: 240,
      singleTransaction: true,
      createdTable: false,
      cancelled: false,
      failure: null,
      rowsSkipped: 2,
      skipped: [
        { row: 7, line: 8, reason: "the row has 3 fields, the header has 7" },
        { row: 9, line: 10, reason: "the row has 8 fields, the header has 7" },
      ],
      notes: [],
      durationMs: 5,
    });
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "csv", table: users },
        "/Users/me/Downloads/users.csv",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(dialog).getByTestId("csv-status")).toHaveTextContent("matched 7 columns"),
    );
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    const report = await screen.findByRole("dialog", { name: "CSV Import Report" });
    expect(report).toHaveTextContent("Imported 238 rows, skipped 2 rows.");
    expect(report).toHaveTextContent("Row 7 (line 8): the row has 3 fields, the header has 7");
    expect(report).toHaveTextContent("Row 9 (line 10): the row has 8 fields, the header has 7");
    expect(toast.warning).not.toHaveBeenCalled();
    expect(toast.success).not.toHaveBeenCalled();
    await user.click(within(report).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("asks nothing when the guard declines", async () => {
    const user = userEvent.setup();
    await setup();
    guard.mockResolvedValueOnce(false);
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "csv", table: users },
        "/Users/me/Downloads/users.csv",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await waitFor(() =>
      expect(within(dialog).getByTestId("csv-status")).toHaveTextContent("matched 7 columns"),
    );
    const run = vi.spyOn(ipc.imports, "csv");
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await waitFor(() => expect(guard).toHaveBeenCalled());
    expect(run).not.toHaveBeenCalled();
  });
});

describe("File ▸ Import", () => {
  it("From CSV… asks for a file, preselecting the active table tab's table", async () => {
    await setup();
    act(() => {
      useTabsStore.getState().openTable(info.connectionId, users);
    });
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/users.csv");
    await act(() => actions.run("import.csv"));
    expect(prompt).toHaveBeenCalledWith("Import from CSV", expect.any(String));
    const dialog = await screen.findByRole("dialog");
    expect(useImportStore.getState().request).toMatchObject({ kind: "csv", table: users });
    await waitFor(() =>
      expect(within(dialog).getByRole("combobox", { name: "Table" })).toHaveTextContent("users"),
    );
  });

  it("closes when the file panel is dismissed", async () => {
    await setup();
    vi.spyOn(window, "prompt").mockReturnValue(null);
    await act(() => actions.run("import.sql"));
    await waitFor(() => expect(useImportStore.getState().request).toBeNull());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it.each(["cancel", "error"] as const)(
    "restores the import opener when the file panel loses focus and returns %s",
    async (outcome) => {
      await setup();
      const user = userEvent.setup();
      render(<button onClick={() => void actions.run("import.csv")}>Open CSV picker</button>);
      const opener = screen.getByRole("button", { name: "Open CSV picker" });
      let finish!: (path: string | null) => void;
      let fail!: (error: Error) => void;
      const pending = new Promise<string | null>((resolve, reject) => {
        finish = resolve;
        fail = reject;
      });
      const picker = vi
        .spyOn(filePicker, "pickImportFile")
        .mockImplementationOnce(() => {
          opener.blur();
          return pending;
        })
        .mockResolvedValueOnce(null);

      try {
        await user.click(opener);
        await waitFor(() => expect(picker).toHaveBeenCalledExactlyOnceWith("csv"));
        expect(document.body).toHaveFocus();
        await act(async () => {
          if (outcome === "cancel") finish(null);
          else fail(new Error("File panel could not open"));
        });

        expect(useImportStore.getState().request).toBeNull();
        expect(opener).toHaveFocus();
        if (outcome === "error") {
          expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not open the file panel", {
            description: "File panel could not open",
          });
        } else expect(toast.error).not.toHaveBeenCalled();

        await user.keyboard("{Enter}");
        await waitFor(() => expect(picker.mock.calls).toEqual([["csv"], ["csv"]]));
      } finally {
        await act(async () => finish(null));
      }
    },
  );

  it("returns to the SQL import opener after choosing a file and canceling the inline review", async () => {
    await setup();
    const user = userEvent.setup();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    render(<button onClick={() => void actions.run("import.sql")}>Open SQL import</button>);
    const opener = screen.getByRole("button", { name: "Open SQL import" });
    const picker = vi
      .spyOn(filePicker, "pickImportFile")
      .mockImplementationOnce(async () => {
        opener.blur();
        return "/Users/me/Downloads/dump.sql";
      })
      .mockResolvedValueOnce(null);

    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "Import SQL Dump" });
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await waitFor(() => expect(opener).toHaveFocus());

    await user.keyboard("{Enter}");
    await waitFor(() => expect(picker.mock.calls).toEqual([["sql"], ["sql"]]));
  });

  it.each([
    { kind: "csv", native: false, moveFocus: false },
    { kind: "json", native: true, moveFocus: false },
    { kind: "json", native: true, moveFocus: true },
  ] as const)(
    "preserves the workspace focus after canceling the $kind wizard (native $native, moved $moveFocus)",
    async ({ kind, native, moveFocus }) => {
      await setup();
      const user = userEvent.setup();
      vi.spyOn(nativeFeature, "supportsNativeFeatureWindows").mockReturnValue(native);
      let finish!: (result: unknown) => void;
      const openNative = vi
        .spyOn(nativeFeature, "openNativeFeatureWindow")
        .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
      render(
        <>
          <button onClick={() => void actions.run(`import.${kind}`)}>Choose import file</button>
          <button>Another workspace control</button>
        </>,
      );
      const opener = screen.getByRole("button", { name: "Choose import file" });
      const other = screen.getByRole("button", { name: "Another workspace control" });
      const path = `/Users/me/Downloads/users.${kind}`;
      const picker = vi
        .spyOn(filePicker, "pickImportFile")
        .mockImplementationOnce(async () => {
          opener.blur();
          return path;
        })
        .mockResolvedValueOnce(null);

      await user.click(opener);
      if (native) {
        await waitFor(() => expect(openNative).toHaveBeenCalledOnce());
        expect(useImportStore.getState().path).toBe(path);
        if (moveFocus) other.focus();
        await act(async () => finish(null));
      } else {
        const wizard = await screen.findByRole("dialog", { name: "Import CSV" });
        expect(wizard).toHaveTextContent("users.csv");
        await user.click(within(wizard).getByRole("button", { name: "Cancel" }));
        expect(wizard).not.toBeInTheDocument();
      }
      expect(useImportStore.getState().request).toBeNull();
      await waitFor(() =>
        expect(document.activeElement?.textContent).toBe((moveFocus ? other : opener).textContent),
      );

      if (!moveFocus) {
        await user.keyboard("{Enter}");
        await waitFor(() => expect(picker.mock.calls).toEqual([[kind], [kind]]));
      }
    },
  );

  it("keeps the newer import's focus after a stale cancellation", async () => {
    await setup();
    const user = userEvent.setup();
    render(
      <>
        <button onClick={() => void actions.run("import.csv")}>Open CSV picker</button>
        <button onClick={() => void actions.run("import.json")}>Open JSON picker</button>
        <button>Another control</button>
      </>,
    );
    const csv = screen.getByRole("button", { name: "Open CSV picker" });
    const json = screen.getByRole("button", { name: "Open JSON picker" });
    const other = screen.getByRole("button", { name: "Another control" });
    let finishFirst!: (path: string | null) => void;
    let finishLatest!: (path: string | null) => void;
    const first = new Promise<string | null>((resolve) => (finishFirst = resolve));
    const latest = new Promise<string | null>((resolve) => (finishLatest = resolve));
    const picker = vi
      .spyOn(filePicker, "pickImportFile")
      .mockImplementationOnce(() => {
        csv.blur();
        return first;
      })
      .mockReturnValueOnce(latest);

    try {
      await user.click(csv);
      await user.click(json);
      json.blur();
      expect(picker.mock.calls).toEqual([["csv"]]);
      await act(async () => finishFirst(null));
      expect(picker.mock.calls).toEqual([["csv"], ["json"]]);
      expect(document.body).toHaveFocus();
      other.focus();
      await act(async () => finishLatest(null));

      expect(other).toHaveFocus();
      expect(useImportStore.getState().request).toBeNull();
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        finishFirst(null);
        finishLatest(null);
      });
    }
  });

  it("returns focus for a keyboard retry when the file picker outlives its connection", async () => {
    await setup();
    const user = userEvent.setup();
    render(<button onClick={() => void actions.run("import.csv")}>Open CSV picker</button>);
    const opener = screen.getByRole("button", { name: "Open CSV picker" });
    let chooseFile!: (path: string | null) => void;
    const pending = new Promise<string | null>((resolve) => (chooseFile = resolve));
    const picker = vi
      .spyOn(filePicker, "pickImportFile")
      .mockImplementationOnce(() => {
        opener.blur();
        return pending;
      })
      .mockResolvedValueOnce(null);

    try {
      await user.click(opener);
      await waitFor(() => expect(picker).toHaveBeenCalledExactlyOnceWith("csv"));
      expect(document.body).toHaveFocus();
      act(() => useConnectionsStore.getState().setStatus(info.connectionId, "lost"));
      await act(async () => chooseFile("/Users/me/Downloads/users.csv"));

      expect(useImportStore.getState()).toMatchObject({ request: null, path: null });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledWith("The import target changed", {
        description: "Open Import again in the database you want to use.",
      });
      expect(opener).toHaveFocus();

      act(() => useConnectionsStore.getState().setStatus(info.connectionId, "connected"));
      await user.keyboard("{Enter}");
      await waitFor(() => expect(picker.mock.calls).toEqual([["csv"], ["csv"]]));
    } finally {
      await act(async () => chooseFile(null));
    }
  });

  it("rejects a late file selection while Disconnect is pending", async () => {
    const qc = await setup();
    let choose!: (path: string | null) => void;
    const picker = vi
      .spyOn(filePicker, "pickImportFile")
      .mockReturnValueOnce(new Promise<string | null>((resolve) => (choose = resolve)));
    const disconnect = holdWorkspaceDisconnect(qc, info.connectionId);
    try {
      await act(() => actions.run("import.csv"));
      expect(picker).toHaveBeenCalledExactlyOnceWith("csv");
      await disconnect.begin();
      await act(async () => choose("/Users/me/Downloads/users.csv"));
      expect(useImportStore.getState()).toMatchObject({ request: null, path: null });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledWith("The import target changed", {
        description: "Open Import again in the database you want to use.",
      });
    } finally {
      choose(null);
      await disconnect.end();
    }
  });

  it.each([
    { kind: "csv", change: "completed" },
    { kind: "json", change: "pending" },
    { kind: "sql", change: "completed" },
  ] as const)(
    "does not carry an old $kind file selection across a $change database switch",
    async ({ kind, change }) => {
      await setup();
      act(() => useTabsStore.getState().openTable(info.connectionId, users));
      let chooseFile!: (path: string | null) => void;
      const pending = new Promise<string | null>((resolve) => (chooseFile = resolve));
      const path = `/Users/me/Downloads/${kind === "sql" ? "dump" : "users"}.${kind}`;
      const picker = vi
        .spyOn(filePicker, "pickImportFile")
        .mockReturnValueOnce(pending)
        .mockResolvedValueOnce(path);

      await act(() => actions.run(`import.${kind}`));
      expect(picker).toHaveBeenCalledExactlyOnceWith(kind);
      expect(useImportStore.getState()).toMatchObject({
        request: { connectionId: info.connectionId, table: kind === "sql" ? null : users },
        path: null,
      });
      const switched = { ...info, currentDatabase: "postgres" };
      act(() => {
        if (change === "pending")
          useDatabaseSwitchStore.setState({ pending: { [info.connectionId]: "postgres" } });
        else useConnectionsStore.getState().setInfo(switched);
      });

      await act(async () => chooseFile(path));

      expect(useImportStore.getState()).toMatchObject({ request: null, path: null });
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(toast.error).toHaveBeenCalledWith("The import target changed", {
        description: "Open Import again in the database you want to use.",
      });

      act(() => {
        useDatabaseSwitchStore.setState({ pending: {} });
        useConnectionsStore.getState().setInfo(switched);
      });
      await act(() => actions.run(`import.${kind}`));
      expect(await screen.findByRole("dialog")).toHaveTextContent(": postgres");
      expect(useImportStore.getState().path).toBe(path);
      expect(picker).toHaveBeenCalledTimes(2);
    },
  );

  it("skips a queued file panel when its original database changes before it opens", async () => {
    await setup();
    let closeFirst!: (path: string | null) => void;
    const first = new Promise<string | null>((resolve) => (closeFirst = resolve));
    const picker = vi
      .spyOn(filePicker, "pickImportFile")
      .mockReturnValueOnce(first)
      .mockResolvedValue(null);

    await act(() => actions.run("import.csv"));
    await act(() => actions.run("import.json"));
    expect(picker).toHaveBeenCalledExactlyOnceWith("csv");
    expect(useImportStore.getState().request?.kind).toBe("json");

    await act(async () => {
      useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "postgres" });
      closeFirst(null);
    });

    expect(picker).toHaveBeenCalledExactlyOnceWith("csv");
    expect(useImportStore.getState().request).toBeNull();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("The import target changed", {
      description: "Open Import again in the database you want to use.",
    });
  });

  it("waits for the existing file panel and opens only the latest import request", async () => {
    await setup();
    let finishFirst!: (path: string | null) => void;
    let finishLatest!: (path: string | null) => void;
    const first = new Promise<string | null>((resolve) => (finishFirst = resolve));
    const latest = new Promise<string | null>((resolve) => (finishLatest = resolve));
    const picker = vi.spyOn(filePicker, "pickImportFile").mockImplementation(async (kind) => {
      if (kind === "csv") return first;
      return kind === "json" ? latest : null;
    });

    try {
      await act(() => actions.run("import.csv"));
      await act(() => actions.run("import.sql"));
      await act(() => actions.run("import.json"));
      expect(picker.mock.calls).toEqual([["csv"]]);

      await act(async () => finishFirst("/Users/me/Downloads/users.csv"));
      await waitFor(() => expect(picker.mock.calls).toEqual([["csv"], ["json"]]));
      expect(useImportStore.getState()).toMatchObject({ request: { kind: "json" }, path: null });

      const path = "/Users/me/Downloads/users.json";
      await act(async () => finishLatest(path));
      expect(await screen.findByText("users.json")).toBeInTheDocument();
      expect(useImportStore.getState()).toMatchObject({ request: { kind: "json" }, path });
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        finishFirst(null);
        finishLatest(null);
      });
    }
  });

  it("keeps the newer import open when the earlier file panel fails late", async () => {
    await setup();
    let rejectPicker!: (error: Error) => void;
    const pending = new Promise<string | null>((_, reject) => (rejectPicker = reject));
    const picker = vi.spyOn(filePicker, "pickImportFile").mockReturnValueOnce(pending);
    await act(() => actions.run("import.sql"));
    expect(picker).toHaveBeenCalledWith("sql");

    const path = "/Users/me/Downloads/users.csv";
    act(() => openImport({ connectionId: info.connectionId, kind: "csv", table: users }, path));
    await act(async () => rejectPicker(new Error("File panel was closed")));

    expect(useImportStore.getState()).toMatchObject({ request: { kind: "csv" }, path });
    expect(toast.error).not.toHaveBeenCalled();
    expect(await screen.findByText("users.csv")).toBeInTheDocument();
  });

  it("needs a connection", async () => {
    await setup();
    act(() => useConnectionsStore.getState().setActive(null));
    await act(() => actions.run("import.csv"));
    expect(toast.message).toHaveBeenCalledWith("Nothing to import into", expect.anything());
    expect(useImportStore.getState().request).toBeNull();
  });
});

describe("import request lifetime", () => {
  it.each(["csv", "json"] as const)(
    "does not start the approved %s import while Disconnect is pending",
    async (kind) => {
      const qc = await setup();
      let approve!: (allowed: boolean) => void;
      guard.mockImplementationOnce(() => new Promise<boolean>((resolve) => (approve = resolve)));
      const run = vi.spyOn(ipc.imports, kind).mockRejectedValue(new Error("Unexpected import"));
      const disconnect = holdWorkspaceDisconnect(qc, info.connectionId);
      try {
        act(() =>
          openImport(
            { connectionId: info.connectionId, kind, table: users },
            `/Users/me/Downloads/users.${kind}`,
          ),
        );
        const action = await screen.findByRole("button", { name: /^Import/ });
        await waitFor(() => expect(action).toBeEnabled());
        fireEvent.click(action);
        expect(guard).toHaveBeenCalledOnce();
        await disconnect.begin();
        await act(async () => approve(true));
        expect(run).not.toHaveBeenCalled();
        expect(screen.getByRole("dialog")).toBeVisible();
      } finally {
        approve?.(false);
        await disconnect.end();
      }
    },
  );

  it("keeps a native wizard open when its original session disappears", async () => {
    await setup();
    vi.spyOn(nativeFeature, "supportsNativeFeatureWindows").mockReturnValue(true);
    let finish!: (result: null) => void;
    const openNative = vi.spyOn(nativeFeature, "openNativeFeatureWindow").mockImplementation(
      () =>
        new Promise<null>((resolve) => {
          finish = resolve;
        }),
    );
    const path = "/Users/me/Downloads/users.csv";
    act(() => openImport({ connectionId: info.connectionId, kind: "csv", table: users }, path));
    expect(openNative).toHaveBeenCalledTimes(1);
    const [spec, signal] = openNative.mock.calls[0]!;
    expect(spec).toMatchObject({ payload: { connection: { info } } });

    act(() => useConnectionsStore.getState().remove(info.connectionId));
    expect(signal?.aborted).toBe(false);
    expect(openNative).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("dialog")).toBeNull();

    await act(async () => finish(null));
    expect(useImportStore.getState().request).toBeNull();
  });

  it.each([
    { kind: "csv", file: "users.csv", table: users },
    { kind: "json", file: "users.json", table: users },
    { kind: "sql", file: "dump.sql", table: null },
  ] as const)(
    "requires a fresh $kind keyboard shortcut after an import fails",
    async ({ kind, file, table }) => {
      await setup();
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockRejectedValue(new Error("Connection interrupted"));
      const shortcut = { key: "Enter", ctrlKey: true };
      act(() =>
        openImport({ connectionId: info.connectionId, kind, table }, `/Users/me/Downloads/${file}`),
      );
      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());

      await act(async () => {
        fireEvent.keyDown(screen.getByRole("dialog"), shortcut);
      });
      expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
      expect(run).toHaveBeenCalledOnce();

      await act(async () => {
        fireEvent.keyDown(screen.getByRole("dialog"), { ...shortcut, repeat: true });
      });
      expect(run).toHaveBeenCalledOnce();
      await act(async () => {
        fireEvent.keyDown(screen.getByRole("dialog"), { ...shortcut, isComposing: true });
      });
      expect(run).toHaveBeenCalledOnce();

      await act(async () => {
        fireEvent.keyDown(screen.getByRole("dialog"), shortcut);
      });
      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["Import", "SQL preview"])(
    "focuses %s after an inline SQL dump failure according to where the user left focus",
    async (focus) => {
      await setup();
      const user = userEvent.setup();
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
      let fail!: (error: Error) => void;
      const pending = new Promise<never>((_, reject) => (fail = reject));
      const run = vi
        .spyOn(ipc.imports, "sql")
        .mockReturnValueOnce(pending)
        .mockRejectedValue(new Error("Connection interrupted"));

      act(() =>
        openImport(
          { connectionId: info.connectionId, kind: "sql", table: null },
          "/Users/me/Downloads/dump.sql",
        ),
      );
      const start = () => screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start()).toBeEnabled());
      const ignore = screen.getByRole("checkbox", { name: "Ignore errors and continue" });
      await user.click(ignore);
      start().focus();
      await user.keyboard("{Enter}");
      expect(run).toHaveBeenCalledOnce();
      expect(await screen.findByRole("button", { name: "Cancel Import" })).toBeVisible();

      const preview = screen.getByRole("region", { name: "SQL preview" });
      if (focus === "SQL preview") preview.focus();
      await act(async () => fail(new Error("Connection interrupted")));
      expect(await screen.findByRole("alert")).toHaveTextContent("Connection interrupted");
      expect(ignore).toBeChecked();
      expect(start()).toBeEnabled();

      if (focus === "SQL preview") {
        expect(preview).toHaveFocus();
      } else {
        expect(start()).toHaveFocus();
        expect(fireEvent.keyDown(start(), { key: "Enter", repeat: true })).toBe(false);
        expect(fireEvent.keyDown(start(), { key: "Enter", isComposing: true })).toBe(false);
        expect(run).toHaveBeenCalledOnce();
        await user.keyboard("{Enter}");
        await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      }
    },
  );

  it.each([
    { kind: "csv", file: "users.csv", end: "replaced" },
    { kind: "json", file: "users.json", end: "closed" },
    { kind: "sql", file: "dump.sql", end: "replaced" },
  ] as const)(
    "ignores a late $kind confirmation when the request was $end",
    async ({ kind, file, end }) => {
      const user = userEvent.setup();
      await setup();
      let answer!: (ok: boolean) => void;
      guard.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
      const run = vi.spyOn(ipc.imports, kind).mockRejectedValue(new Error("Old import started"));
      act(() =>
        openImport(
          { connectionId: info.connectionId, kind, table: kind === "sql" ? null : users },
          `/Users/me/Downloads/${file}`,
        ),
      );
      const start = await screen.findByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());
      await user.click(start);
      expect(guard).toHaveBeenCalledOnce();

      const nextKind = kind === "sql" ? "csv" : "sql";
      const nextPath = `/Users/me/Downloads/next.${nextKind}`;
      await act(async () => {
        if (end === "closed") closeImport();
        else openImport({ connectionId: info.connectionId, kind: nextKind, table: null }, nextPath);
        answer(true);
      });

      expect(run).not.toHaveBeenCalled();
      if (end === "closed") expect(useImportStore.getState().request).toBeNull();
      else
        expect(useImportStore.getState()).toMatchObject({
          request: { kind: nextKind },
          path: nextPath,
        });
    },
  );

  it("reports a completed SQL dump without closing the newer import", async () => {
    const user = userEvent.setup();
    const qc = await setup();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const original = ipc.imports.sql;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const run = vi.spyOn(ipc.imports, "sql").mockImplementation(async (...args) => {
      await gate;
      return original(...args);
    });
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    await screen.findByTestId("sql-preview");
    await user.click(screen.getByRole("button", { name: /^Import/ }));
    expect(run).toHaveBeenCalledOnce();

    const path = "/Users/me/Downloads/users.csv";
    act(() => openImport({ connectionId: info.connectionId, kind: "csv", table: users }, path));
    act(() => release());

    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Imported SQL dump", expect.anything()),
    );
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tables", info.connectionId] });
    expect(useImportStore.getState()).toMatchObject({ request: { kind: "csv" }, path });
    expect(await screen.findByText("users.csv")).toBeInTheDocument();
  });
});

describe("import mapping", () => {
  beforeAll(() => {
    Element.prototype.hasPointerCapture ??= () => false;
    Element.prototype.releasePointerCapture ??= () => {};
  });

  it.each(["csv", "json"] as const)(
    "uses the latest manual %s assignment when moving a target to an earlier source column",
    async (kind) => {
      const user = userEvent.setup();
      await setup();
      act(() =>
        openImport(
          { connectionId: info.connectionId, kind, table: users },
          `/Users/me/Downloads/users.${kind}`,
        ),
      );
      const dialog = await screen.findByRole("dialog");
      const target = (column: number) =>
        within(dialog).getByRole("combobox", { name: `Target of column ${column}` });
      await waitFor(() => expect(target(1)).toHaveTextContent(/^id$/));
      const assignNameTo = async (column: number) => {
        target(column).focus();
        await user.keyboard("{Enter}");
        await user.click(await screen.findByRole("option", { name: /^name$/ }));
      };

      await assignNameTo(2);
      expect(target(2)).toHaveTextContent(/^name$/);
      await assignNameTo(1);
      expect(target(1)).toHaveTextContent(/^name$/);
      expect(target(2)).toHaveTextContent("Do not import");
      expect(target(3)).toHaveTextContent("Do not import");

      const run = vi.spyOn(ipc.imports, kind).mockResolvedValue({
        rowsImported: 1,
        rowsRead: 1,
        singleTransaction: true,
        createdTable: false,
        cancelled: false,
        failure: null,
        rowsSkipped: 0,
        skipped: [],
        notes: [],
        durationMs: 0,
      });
      await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]?.[1].mapping.slice(0, 3)).toEqual(["name", null, null]);
    },
  );
});

describe("reopening an import file", () => {
  it.each([
    { kind: "csv", firstRead: "finished" },
    { kind: "json", firstRead: "pending" },
  ] as const)(
    "loads fresh $kind destination details when an earlier read is $firstRead",
    async ({ kind, firstRead }) => {
      const user = userEvent.setup();
      await setup();
      const original = await ipc.schema.table(info.connectionId, users);
      const updated = {
        ...original,
        columns: original.columns.map((column) =>
          column.name === "email" ? { ...column, name: "renamed_email" } : column,
        ),
      };
      let finishFirst!: () => void;
      let finishLatest!: () => void;
      const first = new Promise<typeof original>((resolve) => {
        finishFirst = () => resolve(original);
      });
      const latest = new Promise<typeof updated>((resolve) => {
        finishLatest = () => resolve(updated);
      });
      const details = vi
        .spyOn(ipc.schema, "table")
        .mockReturnValueOnce(firstRead === "finished" ? Promise.resolve(original) : first)
        .mockReturnValueOnce(latest);
      const open = () =>
        act(() =>
          openImport(
            { connectionId: info.connectionId, kind, table: users },
            `/Users/me/Downloads/users.${kind}`,
          ),
        );
      const importButton = () => screen.getByRole("button", { name: /^Import/ });

      try {
        open();
        await waitFor(() => expect(details).toHaveBeenCalledOnce());
        if (firstRead === "finished") await waitFor(() => expect(importButton()).toBeEnabled());
        await user.click(screen.getByRole("button", { name: "Cancel" }));

        open();
        await waitFor(() => expect(details).toHaveBeenCalledTimes(2));
        expect(details).toHaveBeenLastCalledWith(info.connectionId, users, true);
        expect(importButton()).toBeDisabled();
        await act(async () => finishLatest());
        await waitFor(() => expect(importButton()).toBeEnabled());

        await act(async () => finishFirst());
        const firstMapping = screen.getByRole("combobox", { name: "Target of column 1" });
        fireEvent.keyDown(firstMapping, { key: "Enter" });
        expect(await screen.findByRole("option", { name: "renamed_email" })).toBeVisible();
        expect(screen.queryByRole("option", { name: "email" })).not.toBeInTheDocument();
      } finally {
        await act(async () => {
          finishFirst();
          finishLatest();
        });
      }
    },
  );

  it.each(["csv", "json"] as const)(
    "reads the latest %s preview at the same path",
    async (kind) => {
      const user = userEvent.setup();
      await setup();
      const readCsv = ipc.imports.previewCsv;
      const readJson = ipc.imports.previewJson;
      let value = "preview before editing";
      const preview =
        kind === "csv"
          ? vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (args) => ({
              ...(await readCsv(args)),
              rows: [[value]],
            }))
          : vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (args) => ({
              ...(await readJson(args)),
              rows: [[value]],
            }));
      const open = () =>
        act(() =>
          openImport(
            { connectionId: info.connectionId, kind, table: users },
            `/Users/me/Downloads/users.${kind}`,
          ),
        );
      open();
      expect(await screen.findByText(value)).toBeInTheDocument();
      expect(preview).toHaveBeenCalledOnce();
      await user.click(screen.getByRole("button", { name: "Cancel" }));
      expect(useImportStore.getState().request).toBeNull();

      value = "preview after editing";
      open();
      expect(await screen.findByText(value)).toBeInTheDocument();
      expect(screen.queryByText("preview before editing")).not.toBeInTheDocument();
      expect(preview).toHaveBeenCalledTimes(2);
    },
  );

  it("reads the latest SQL dump preview at the same path", async () => {
    const user = userEvent.setup();
    await setup();
    const readSql = ipc.imports.previewSql;
    let text = "SELECT 'before editing';";
    const preview = vi.spyOn(ipc.imports, "previewSql").mockImplementation(async (...args) => ({
      ...(await readSql(...args)),
      preview: text,
    }));
    const open = () =>
      act(() =>
        openImport(
          { connectionId: info.connectionId, kind: "sql", table: null },
          "/Users/me/Downloads/dump.sql",
        ),
      );
    open();
    expect(await screen.findByTestId("sql-preview")).toHaveTextContent(text);
    expect(preview).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useImportStore.getState().request).toBeNull();

    text = "SELECT 'after editing';";
    open();
    expect(await screen.findByTestId("sql-preview")).toHaveTextContent(text);
    expect(preview).toHaveBeenCalledTimes(2);
  });
});

describe("SQL dump import", () => {
  it("updates the inline SQL import labels and accessible controls when the language changes", async () => {
    await setup();
    const prefs = getPrefs();
    try {
      act(() => resetPrefsForTests({ ...prefs, uiLanguage: "id" }));
      act(() =>
        openImport({ connectionId: info.connectionId, kind: "sql", table: null }, "/tmp/dump.sql"),
      );
      expect(await screen.findByRole("heading", { name: "Impor dump SQL" })).toBeInTheDocument();
      expect(await screen.findByRole("region", { name: "Pratinjau SQL" })).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /Impor/ })).toBeEnabled();
      expect(screen.getByText("Abaikan kesalahan dan lanjutkan")).toBeInTheDocument();
      act(() => resetPrefsForTests({ ...prefs, uiLanguage: "en-US" }));
      expect(screen.getByRole("heading", { name: "Import SQL Dump" })).toBeInTheDocument();
      expect(screen.getByRole("region", { name: "SQL preview" })).toBeInTheDocument();
    } finally {
      act(() => resetPrefsForTests(prefs));
    }
  });

  it("uses the selected language in the native SQL import and its report", async () => {
    await setup();
    const prefs = getPrefs();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec!: nativePrompt.NativePromptSpec;
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          spec = initial;
          finish = resolve;
          handlers?.onSession?.({ update: (next) => (spec = next) });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    vi.spyOn(ipc.imports, "sql").mockResolvedValueOnce({
      ...importedSql,
      executed: 2,
      cancelled: true,
      rolledBack: 1,
      notes: ["One statement was rolled back."],
    });
    try {
      act(() => resetPrefsForTests({ ...prefs, uiLanguage: "id" }));
      act(() =>
        openImport({ connectionId: info.connectionId, kind: "sql", table: null }, "/tmp/dump.sql"),
      );
      await waitFor(() =>
        expect(spec?.buttons.find((button) => button.id.startsWith("import:"))?.disabled).toBe(
          false,
        ),
      );
      expect(spec.title).toBe("Impor dump SQL");
      expect(spec.fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ label: "Abaikan kesalahan dan lanjutkan" }),
        ]),
      );
      const buttonId = spec.buttons.find((button) => button.id.startsWith("import:"))!.id;
      await act(async () => finish({ buttonId, values: {} }));
      await waitFor(() => expect(spec.title).toBe("Laporan impor SQL"));
      expect(spec.message).toContain("2 pernyataan dijalankan");
      expect(spec.message).toContain("Impor dibatalkan.");
      expect(spec.buttons[0]?.label).toBe("Selesai");
    } finally {
      act(() => resetPrefsForTests(prefs));
    }
  });

  const importedSql = {
    executed: 1,
    failed: 0,
    errors: [],
    stopped: false,
    cancelled: false,
    encoding: "windows1252" as const,
    firstInvalidLine: null,
    invalidUtf8: 0,
    skipped: 0,
    rolledBack: null,
    notes: [],
    durationMs: 1,
  };
  const cancelledSql = {
    ...importedSql,
    executed: 2,
    failed: 1,
    cancelled: true,
    rolledBack: 1,
    notes: ["The dump's transaction was rolled back, and 1 statement was undone."],
    errors: [
      {
        index: 0,
        line: 3,
        message: "Duplicate key",
        sql: "INSERT INTO users VALUES (1)",
      },
    ],
  };

  const requiresRestore = (line: number, reason = "COPY FROM stdin") => ({
    code: "SQL_DUMP_REQUIRES_RESTORE",
    message: `This PostgreSQL dump contains ${reason} on line ${line}. No SQL was executed. Choose this file in File ▸ Restore….`,
  });
  const requiresPsql = (line: number) => ({
    code: "SQL_DUMP_REQUIRES_PSQL",
    message: `This PostgreSQL dump contains COPY TO STDOUT on line ${line}. No SQL was executed. Use psql for this dump or use Export to save table data.`,
  });

  it("offers Restore for legacy string settings and keeps the selected target", async () => {
    const user = userEvent.setup();
    await setup();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const openRestore = vi.spyOn(backupOpen, "openBackupWindow").mockResolvedValue(undefined);
    const error = requiresRestore(7, "a legacy standard_conforming_strings setting");
    const read = ipc.imports.previewSql;
    const preview = vi.spyOn(ipc.imports, "previewSql").mockImplementation((...args) => {
      if (args[2] === null) return Promise.reject(error);
      return read(...args);
    });
    const run = vi.spyOn(ipc.imports, "sql");
    const path = "/Users/me/Downloads/legacy-strings.sql";
    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));

    const dialog = within(await screen.findByRole("dialog", { name: "Import SQL Dump" }));
    expect(await dialog.findByText(error.message)).toBeVisible();
    const restore = () => dialog.getByRole("button", { name: "Open Restore…" });
    const submit = () => dialog.getByRole("button", { name: /^Import/ });
    expect(restore()).toBeEnabled();
    expect(submit()).toBeDisabled();
    expect(dialog.queryByRole("button", { name: "Retry Preview" })).not.toBeInTheDocument();

    const encoding = dialog.getByRole("combobox", { name: "Encoding" });
    fireEvent.keyDown(encoding, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Windows-1252" }), {
      key: "Enter",
    });
    await waitFor(() => expect(submit()).toBeEnabled());
    expect(dialog.queryByText(error.message)).not.toBeInTheDocument();
    expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252");

    fireEvent.keyDown(encoding, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: /^Auto Detect/ }), {
      key: "Enter",
    });
    expect(await dialog.findByText(error.message)).toBeVisible();
    const other = await ipc.connections.connect("p-shop-mysql");
    act(() => useConnectionsStore.getState().add(other));
    expect(useConnectionsStore.getState().activeId).toBe(other.connectionId);
    expect(openRestore).not.toHaveBeenCalled();

    await user.click(restore());
    expect(openRestore).toHaveBeenCalledExactlyOnceWith({
      mode: "restore",
      profileId: info.profileId,
      database: info.currentDatabase,
    });
    expect(useImportStore.getState().request).toBeNull();
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("shows psql guidance for an incompatible inline preview while keeping Encoding focused", async () => {
    await setup();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const error = requiresPsql(5);
    let rejectPreview!: (error: ReturnType<typeof requiresPsql>) => void;
    const preview = vi
      .spyOn(ipc.imports, "previewSql")
      .mockImplementationOnce(() => new Promise((_, reject) => (rejectPreview = reject)));
    const run = vi.spyOn(ipc.imports, "sql");
    const path = "/Users/me/Downloads/export.sql";
    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
    const dialog = within(await screen.findByRole("dialog", { name: "Import SQL Dump" }));
    const encoding = dialog.getByRole("combobox", { name: "Encoding" });
    encoding.focus();
    await waitFor(() => expect(preview).toHaveBeenCalledOnce());

    await act(async () => rejectPreview(error));

    expect(await dialog.findByText(error.message)).toBeVisible();
    expect(encoding).toHaveFocus();
    const submit = dialog.getByRole("button", { name: /^Import/ });
    expect(submit).toBeDisabled();
    expect(dialog.queryByRole("button", { name: "Retry Preview" })).not.toBeInTheDocument();
    expect(dialog.queryByRole("button", { name: "Open Restore…" })).not.toBeInTheDocument();
    expect(dialog.getByRole("button", { name: "Cancel" })).toBeEnabled();

    fireEvent.keyDown(encoding, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Windows-1252" }), {
      key: "Enter",
    });
    await waitFor(() => expect(submit).toBeEnabled());
    expect(dialog.queryByText(error.message)).not.toBeInTheDocument();
    expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252");
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    { tool: "Restore", error: requiresRestore(32_000), defaultLabel: "Open Restore…" },
    { tool: "psql", error: requiresPsql(32_000), defaultLabel: "Cancel" },
  ])(
    "blocks native Import when late preflight requires $tool and allows choosing another file",
    async ({ tool, error, defaultLabel }) => {
      await setup();
      const path = "/Users/me/Downloads/late-copy.sql";
      const replacement = "/Users/me/Downloads/plain-sql.sql";
      const run = vi.spyOn(ipc.imports, "sql").mockRejectedValueOnce(error);
      const preview = vi.spyOn(ipc.imports, "previewSql");
      const openRestore = vi.spyOn(backupOpen, "openBackupWindow").mockResolvedValue(undefined);
      const pickFile = vi.spyOn(filePicker, "pickImportFile").mockResolvedValueOnce(replacement);
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let spec!: nativePrompt.NativePromptSpec;
      let events: nativePrompt.NativePromptHandlers | undefined;
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (initial, signal, handlers) =>
          new Promise((resolve) => {
            spec = initial;
            events = handlers;
            finish = resolve;
            handlers?.onSession?.({ update: (next) => (spec = next) });
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      const button = (label: string) => spec?.buttons.find((item) => item.label === label);
      const submit = (buttonId: string, encoding = "auto") =>
        act(async () => finish({ buttonId, values: { encoding } }));

      act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
      await waitFor(() => expect(button("Import")?.disabled).toBe(false));
      const staleImport = button("Import")!.id;
      await submit(staleImport);
      await waitFor(() => expect(spec?.message).toContain(error.message));
      expect(button("Import")?.disabled).toBe(true);
      expect(button("Retry Preview")).toBeUndefined();
      expect(button("Open Restore…")?.disabled).toBe(tool === "Restore" ? false : undefined);
      expect(spec.defaultButtonId).toBe(button(defaultLabel)?.id);
      expect(spec.focusDefaultButton).toBe(true);
      expect(spec.shortcuts).toEqual([]);

      act(() => events?.onValuesChange?.({ encoding: "windows1252" }));
      await waitFor(() =>
        expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252"),
      );
      const promptCount = prompt.mock.calls.length;
      await submit(staleImport, "windows1252");
      await waitFor(() => expect(prompt.mock.calls.length).toBeGreaterThan(promptCount));
      expect(spec.message).toContain(error.message);
      expect(button("Import")?.disabled).toBe(true);
      expect(run).toHaveBeenCalledOnce();
      expect(guard).toHaveBeenCalledOnce();
      expect(openRestore).not.toHaveBeenCalled();

      await submit("cancel", "windows1252");
      expect(useImportStore.getState().request).toBeNull();
      await act(() => actions.run("import.sql"));
      await waitFor(() => {
        expect(spec.message).toContain("plain-sql.sql");
        expect(button("Import")?.disabled).toBe(false);
      });
      expect(spec.message).not.toContain(error.message);
      expect(pickFile).toHaveBeenCalledExactlyOnceWith("sql");
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it("lets an empty SQL preview be retried after editing the file without losing import options", async () => {
    const user = userEvent.setup();
    await setup();
    const path = "/Users/me/Downloads/finished-copy.sql";
    let contents = " \r\n\t";
    let revision = "empty-preview";
    const read = ipc.imports.previewSql;
    const preview = vi.spyOn(ipc.imports, "previewSql").mockImplementation(async (...args) => ({
      ...(await read(...args)),
      sourceRevision: revision,
      preview: contents,
      statements: contents.trim() ? [contents] : [],
      more: false,
      previewMore: false,
    }));
    const run = vi.spyOn(ipc.imports, "sql").mockResolvedValue(importedSql);
    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));

    const dialog = within(await screen.findByRole("dialog", { name: "Import SQL Dump" }));
    const empty = () => dialog.findByText(/The SQL preview is empty/);
    expect(await empty()).toBeVisible();
    const importButton = () => dialog.getByRole("button", { name: /^Import/ });
    const retry = () => dialog.getByRole("button", { name: "Retry Preview" });
    expect(importButton()).toBeDisabled();

    const encoding = dialog.getByRole("combobox", { name: "Encoding" });
    fireEvent.keyDown(encoding, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "Windows-1252" }), {
      key: "Enter",
    });
    const ignore = dialog.getByRole("checkbox", { name: "Ignore errors and continue" });
    await user.click(ignore);
    expect(await empty()).toBeVisible();
    retry().focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(3));
    expect(await empty()).toBeVisible();
    expect(retry()).toHaveFocus();
    expect(importButton()).toBeDisabled();
    expect(guard).not.toHaveBeenCalled();

    contents = "SELECT 'finished';";
    revision = "finished-preview";
    await user.keyboard("{Enter}");
    const refreshed = await dialog.findByRole("region", { name: "SQL preview" });
    expect(refreshed).toHaveTextContent(contents);
    expect(refreshed).toHaveFocus();
    expect(encoding).toHaveTextContent("Windows-1252");
    expect(ignore).toBeChecked();
    expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252");

    await user.click(importButton());
    expect(run).toHaveBeenCalledExactlyOnceWith(
      info.connectionId,
      expect.objectContaining({ path, stopOnError: false, sourceRevision: revision }),
      "windows1252",
      expect.any(Function),
      { database: info.currentDatabase },
    );
  });

  it("keeps the SQL preview retry and import options reachable by keyboard inline", async () => {
    const user = userEvent.setup();
    await setup();
    const path = "/Users/me/Downloads/dump.sql";
    let failRetry!: (error: Error) => void;
    const heldRetry = new Promise<never>((_, reject) => (failRetry = reject));
    const preview = vi
      .spyOn(ipc.imports, "previewSql")
      .mockRejectedValueOnce(new Error("The file is not ready to read"))
      .mockReturnValueOnce(heldRetry);
    const run = vi.spyOn(ipc.imports, "sql");
    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));

    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The file is not ready to read",
    );
    const ignore = within(dialog).getByRole("checkbox", { name: "Ignore errors and continue" });
    await user.click(ignore);
    expect(within(dialog).getByRole("button", { name: /^Import/ })).toBeDisabled();
    const retry = () => within(dialog).getByRole("button", { name: "Retry Preview" });
    retry().focus();
    await user.keyboard("{Enter}");
    expect(preview).toHaveBeenCalledTimes(2);
    await act(async () => failRetry(new Error("The file is still locked")));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The file is still locked");
    expect(retry()).toHaveFocus();
    expect(within(dialog).getByRole("combobox", { name: "Encoding" })).toBeEnabled();
    await user.keyboard("{Enter}");

    const content = await within(dialog).findByRole("region", { name: "SQL preview" });
    expect(content).toBeVisible();
    expect(content).toHaveFocus();
    expect(within(dialog).getByRole("button", { name: /^Import/ })).toBeEnabled();
    expect(ignore).toBeChecked();
    expect(preview.mock.calls).toEqual([
      [info.connectionId, path, null],
      [info.connectionId, path, null],
      [info.connectionId, path, null],
    ]);
    expect(run).not.toHaveBeenCalled();
  });

  it("keeps Retry Preview keyboard-accessible after a second failure in the native prompt", async () => {
    const user = userEvent.setup();
    await setup();
    const path = "/Users/me/Downloads/dump.sql";
    let failRetry!: (error: Error) => void;
    const heldRetry = new Promise<never>((_, reject) => (failRetry = reject));
    const preview = vi
      .spyOn(ipc.imports, "previewSql")
      .mockRejectedValueOnce(new Error("The dump is open in another program"))
      .mockReturnValueOnce(heldRetry);
    const run = vi.spyOn(ipc.imports, "sql");
    const label = "dialog-qa-sql-import";
    const channel = new NodeBroadcastChannel(nativePrompt.nativePromptChannelName(label));
    vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          let spec = initial;
          channel.onmessage = ({ data }) => {
            const message = data as nativePrompt.NativePromptChannelMessage;
            if (message.type === "hello") channel.postMessage({ type: "prompt", label, spec });
            if (message.type === "action") handlers?.onAction?.(message.buttonId, message.values);
            if (message.type === "values") handlers?.onValuesChange?.(message.values);
            if (message.type === "result") resolve(message.result);
          };
          handlers?.onSession?.({
            update: (next) => {
              spec = next;
              channel.postMessage({ type: "prompt", label, spec });
            },
          });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );

    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
    const view = render(<NativePromptWindow />);
    try {
      expect(await screen.findByText(/The dump is open in another program/)).toBeVisible();
      const ignore = screen.getByRole("checkbox", { name: "Ignore errors and continue" });
      await user.click(ignore);
      const retry = () => screen.getByRole("button", { name: "Retry Preview" });
      retry().focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
      expect(screen.getByRole("button", { name: "Import" })).toBeDisabled();
      await user.keyboard("{Enter}");
      expect(preview).toHaveBeenCalledTimes(2);

      await act(async () => failRetry(new Error("The dump is still unavailable")));
      expect(await screen.findByText(/The dump is still unavailable/)).toBeVisible();
      await waitFor(() => expect(retry()).toHaveFocus());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.getByRole("button", { name: "Import" })).toBeEnabled());
      expect(ignore).toBeChecked();
      expect(preview.mock.calls).toEqual([
        [info.connectionId, path, null],
        [info.connectionId, path, null],
        [info.connectionId, path, null],
      ]);
      expect(prompt).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
    } finally {
      view.unmount();
      channel.close();
      vi.unstubAllGlobals();
    }
  });

  it("keeps the new encoding selection and focus when an earlier preview retry finishes", async () => {
    const user = userEvent.setup();
    await setup();
    const path = "/Users/me/Downloads/dump.sql";
    const read = ipc.imports.previewSql;
    let release!: () => void;
    const heldRetry = new Promise<void>((resolve) => (release = resolve));
    const preview = vi
      .spyOn(ipc.imports, "previewSql")
      .mockImplementation(async (...args) => ({
        ...(await read(...args)),
        preview: "SELECT 'new encoding';",
      }))
      .mockRejectedValueOnce(new Error("The dump could not be read"))
      .mockImplementationOnce(async (...args) => {
        await heldRetry;
        return { ...(await read(...args)), preview: "SELECT 'previous encoding';" };
      });
    const run = vi.spyOn(ipc.imports, "sql");
    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
    try {
      await user.click(await screen.findByRole("button", { name: "Retry Preview" }));
      expect(preview).toHaveBeenCalledTimes(2);
      const encoding = screen.getByRole("combobox", { name: "Encoding" });
      fireEvent.keyDown(encoding, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Windows-1252" }), {
        key: "Enter",
      });
      const content = await screen.findByRole("region", { name: "SQL preview" });
      expect(content).toHaveTextContent("SELECT 'new encoding';");
      await waitFor(() => expect(encoding).toHaveFocus());
      expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252");
      await act(async () => release());
      expect(content).toHaveTextContent("SELECT 'new encoding';");
      expect(encoding).toHaveFocus();
      expect(run).not.toHaveBeenCalled();
    } finally {
      await act(async () => release());
    }
  });

  it("requires a new inline confirmation after the SQL dump changes", async () => {
    const user = userEvent.setup();
    await setup();
    const path = "/Users/me/Downloads/dump.sql";
    const first = "INSERT INTO qa_import VALUES (101);";
    const second = "INSERT INTO qa_import VALUES (202);";
    const read = ipc.imports.previewSql;
    let changed = false;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const preview = vi.spyOn(ipc.imports, "previewSql").mockImplementation(async (...args) => {
      const data = await read(...args);
      if (changed) {
        await held;
        return { ...data, preview: second, sourceRevision: "rev-202" };
      }
      return { ...data, preview: first, sourceRevision: "rev-101" };
    });
    let failApply!: (error: { code: string; message: string }) => void;
    const applying = new Promise<never>((_, reject) => (failApply = reject));
    const run = vi
      .spyOn(ipc.imports, "sql")
      .mockReturnValueOnce(applying)
      .mockResolvedValueOnce(importedSql);

    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
    const dialog = () => within(screen.getByRole("dialog", { name: "Import SQL Dump" }));
    expect(await screen.findByTestId("sql-preview")).toHaveTextContent(first);
    try {
      const encoding = dialog().getByRole("combobox", { name: "Encoding" });
      fireEvent.keyDown(encoding, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Windows-1252" }), {
        key: "Enter",
      });
      await waitFor(() =>
        expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252"),
      );
      const ignoreErrors = dialog().getByRole("checkbox", { name: "Ignore errors and continue" });
      await user.click(ignoreErrors);
      const importButton = () => dialog().getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(importButton()).toBeEnabled());
      changed = true;
      importButton().focus();
      await user.keyboard("{Enter}");
      expect(dialog().getByRole("button", { name: "Cancel Import" })).toBeVisible();
      await act(async () =>
        failApply({ code: "SQL_FILE_CHANGED", message: "The SQL dump changed on disk" }),
      );

      const retry = await screen.findByRole("button", { name: "Retry Preview" });
      expect(importButton()).toBeDisabled();
      expect(dialog().queryByTestId("sql-preview")).not.toBeInTheDocument();
      expect(await dialog().findByRole("alert")).toHaveTextContent(/changed/i);
      expect(run).toHaveBeenCalledExactlyOnceWith(
        info.connectionId,
        expect.objectContaining({ path, stopOnError: false, sourceRevision: "rev-101" }),
        "windows1252",
        expect.any(Function),
        { database: info.currentDatabase },
      );
      expect(preview).toHaveBeenCalledTimes(2);
      expect(retry).toHaveFocus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(preview).toHaveBeenCalledTimes(3));
      expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, "windows1252");
      expect(importButton()).toBeDisabled();
      expect(run).toHaveBeenCalledOnce();

      await act(async () => release());
      expect(await dialog().findByTestId("sql-preview")).toHaveTextContent(second);
      expect(dialog().queryByRole("alert")).not.toBeInTheDocument();
      expect(dialog().getByRole("combobox", { name: "Encoding" })).toHaveTextContent(
        "Windows-1252",
      );
      expect(dialog().getByRole("checkbox", { name: "Ignore errors and continue" })).toBeChecked();
      expect(run).toHaveBeenCalledOnce();
      await user.click(importButton());
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(run).toHaveBeenNthCalledWith(
        2,
        info.connectionId,
        expect.objectContaining({ path, stopOnError: false, sourceRevision: "rev-202" }),
        "windows1252",
        expect.any(Function),
        { database: info.currentDatabase },
      );
    } finally {
      await act(async () => release());
    }
  });

  it("rejects a queued native answer from the old revision after a same-encoding preview refresh", async () => {
    await setup();
    const path = "/Users/me/Downloads/dump.sql";
    const first = "INSERT INTO qa_import VALUES (101);";
    const second = "INSERT INTO qa_import VALUES (202);";
    const read = ipc.imports.previewSql;
    let changed = false;
    const preview = vi.spyOn(ipc.imports, "previewSql").mockImplementation(async (...args) => ({
      ...(await read(...args)),
      preview: changed ? second : first,
      sourceRevision: changed ? "rev-202" : "rev-101",
    }));
    const run = vi
      .spyOn(ipc.imports, "sql")
      .mockRejectedValueOnce({ code: "SQL_FILE_CHANGED", message: "The SQL dump changed on disk" })
      .mockResolvedValueOnce(importedSql);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec!: nativePrompt.NativePromptSpec;
    let events: nativePrompt.NativePromptHandlers | undefined;
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          spec = initial;
          events = handlers;
          finish = resolve;
          handlers?.onSession?.({ update: (next) => (spec = next) });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    const importButton = () => spec?.buttons.find((button) => button.label === "Import");
    const options = { encoding: "windows1252", ignoreErrors: true };
    const submit = (buttonId: string) => act(async () => finish({ buttonId, values: options }));

    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
    await waitFor(() => expect(importButton()?.disabled).toBe(false));
    act(() => events?.onValuesChange?.(options));
    await waitFor(() => {
      expect(importButton()?.disabled).toBe(false);
      expect(importButton()?.id).toContain("windows1252:rev-101");
    });
    const initialButtonId = importButton()!.id;
    changed = true;
    await submit(initialButtonId);
    await waitFor(() => expect(spec?.message).toMatch(/changed/i));
    expect(importButton()?.disabled).toBe(true);
    expect(spec.details?.some((detail) => detail.text.includes(first))).toBe(false);
    expect(run).toHaveBeenCalledExactlyOnceWith(
      info.connectionId,
      expect.objectContaining({ path, stopOnError: false, sourceRevision: "rev-101" }),
      "windows1252",
      expect.any(Function),
      { database: info.currentDatabase },
    );
    expect(preview).toHaveBeenCalledTimes(2);

    act(() => events?.onAction?.("retry-preview", {}));
    await waitFor(() => {
      expect(importButton()?.disabled).toBe(false);
      expect(importButton()?.id).toContain("windows1252:rev-202");
    });
    const refreshedButtonId = importButton()!.id;
    expect(spec.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: second })]),
    );
    expect(spec.fields).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "encoding", value: "windows1252" }),
        expect.objectContaining({ id: "ignoreErrors", value: true }),
      ]),
    );
    expect(preview).toHaveBeenCalledTimes(3);
    expect(run).toHaveBeenCalledOnce();

    const promptsBeforeStaleAnswer = prompt.mock.calls.length;
    await submit(initialButtonId);
    await waitFor(() => expect(prompt.mock.calls.length).toBeGreaterThan(promptsBeforeStaleAnswer));
    expect(run).toHaveBeenCalledOnce();
    expect(guard).toHaveBeenCalledOnce();
    expect(importButton()).toMatchObject({ id: refreshedButtonId, disabled: false });
    expect(spec.message).toContain("Review the current SQL preview");

    await submit(refreshedButtonId);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenNthCalledWith(
      2,
      info.connectionId,
      expect.objectContaining({ path, stopOnError: false, sourceRevision: "rev-202" }),
      "windows1252",
      expect.any(Function),
      { database: info.currentDatabase },
    );
  });

  it("does not apply a queued native import answer to a different database on the same connection", async () => {
    const qc = await setup();
    const path = "/Users/me/Downloads/dump.sql";
    const database = "postgres";
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const performSwitch = ipc.connections.switchDatabase;
    const switchOnServer = vi
      .spyOn(ipc.connections, "switchDatabase")
      .mockImplementationOnce(async (...args) => {
        await held;
        return performSwitch(...args);
      });
    const run = vi.spyOn(ipc.imports, "sql").mockResolvedValue(importedSql);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec!: nativePrompt.NativePromptSpec;
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          spec = initial;
          finish = resolve;
          handlers?.onSession?.({ update: (next) => (spec = next) });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    const importButton = () => spec?.buttons.find((button) => button.label === "Import");
    const submit = (buttonId: string) => act(async () => finish({ buttonId, values: {} }));

    act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));
    await waitFor(() => expect(importButton()?.disabled).toBe(false));
    expect(spec.message).toContain(`Into ${info.name} : ${info.currentDatabase}`);
    const oldButtonId = importButton()!.id;
    let switching: Promise<boolean> | undefined;
    try {
      act(() => {
        switching = switchDatabase(qc, info.connectionId, database);
      });
      await waitFor(() =>
        expect(switchOnServer).toHaveBeenCalledExactlyOnceWith(info.connectionId, database),
      );
      const blockedWhileSwitching = importButton()?.disabled;
      const pendingMessage = spec.message;
      await act(async () => {
        release();
        await expect(switching).resolves.toBe(true);
      });
      expect(useConnectionsStore.getState().byId[info.connectionId]?.info.currentDatabase).toBe(
        database,
      );
      const previousPromptCount = prompt.mock.calls.length;
      await submit(oldButtonId);
      expect(run).not.toHaveBeenCalled();
      expect(guard).not.toHaveBeenCalled();
      expect(blockedWhileSwitching).toBe(true);
      expect(pendingMessage).toContain("The import target is unavailable");

      await waitFor(() => {
        expect(prompt.mock.calls.length).toBeGreaterThan(previousPromptCount);
        expect(spec.message).toContain(`Into ${info.name} : ${database}`);
        expect(spec.message).toContain("The import target changed. Review the current database");
        expect(importButton()?.disabled).toBe(false);
      });
      const newButtonId = importButton()!.id;
      expect(newButtonId).not.toBe(oldButtonId);
      await submit(newButtonId);
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(guard).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledExactlyOnceWith(
        info.connectionId,
        expect.objectContaining({ path, stopOnError: true, sourceRevision: expect.any(String) }),
        null,
        expect.any(Function),
        { database },
      );
    } finally {
      await act(async () => {
        release();
        await switching;
      });
    }
  });

  it("presents the interrupted import outcome at the top of the native report", async () => {
    await setup();
    vi.spyOn(ipc.imports, "sql").mockResolvedValueOnce({
      executed: 4,
      failed: 0,
      errors: [],
      stopped: true,
      cancelled: false,
      encoding: "utf8",
      firstInvalidLine: null,
      invalidUtf8: 0,
      skipped: 0,
      rolledBack: 1,
      notes: ["The import could not read the rest of the dump.", "One statement was rolled back."],
      durationMs: 10,
    });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec!: nativePrompt.NativePromptSpec;
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          spec = initial;
          finish = resolve;
          handlers?.onSession?.({ update: (next) => (spec = next) });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    const importButton = () => spec?.buttons.find((button) => button.label === "Import");
    await waitFor(() => expect(importButton()?.disabled).toBe(false));
    await act(async () => finish({ buttonId: importButton()!.id, values: {} }));

    await waitFor(() => expect(spec.title).toBe("SQL Import Report"));
    expect(spec.message).toContain("4 statements ran");
    expect(spec.message).toContain("could not read the rest of the dump");
    expect(spec.message).toContain("rolled back");
    expect(spec.fields).toEqual([]);
    expect(spec.details).toEqual([]);
    expect(spec.searchDetailsPlaceholder).toBeUndefined();
    expect(spec.defaultButtonId).toBe("done");
  });

  it("keeps partial results from Cancel Import in the native SQL dump report", async () => {
    const qc = await setup();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    let finishImport!: (report: typeof cancelledSql) => void;
    const run = vi
      .spyOn(ipc.imports, "sql")
      .mockReturnValueOnce(new Promise((resolve) => (finishImport = resolve)));
    let resolveCancel!: () => void;
    let rejectCancel!: (error: Error) => void;
    const cancel = vi.spyOn(ipc.imports, "cancel").mockReturnValueOnce(
      new Promise((resolve, reject) => {
        resolveCancel = resolve;
        rejectCancel = reject;
      }),
    );
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let spec!: nativePrompt.NativePromptSpec;
    let events: nativePrompt.NativePromptHandlers | undefined;
    let finishPrompt!: (result: nativePrompt.NativePromptResult | null) => void;
    vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (initial, signal, handlers) =>
        new Promise((resolve) => {
          spec = initial;
          events = handlers;
          finishPrompt = resolve;
          handlers?.onSession?.({ update: (next) => (spec = next) });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    const importButton = () => spec?.buttons.find((button) => button.label === "Import");
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    await waitFor(() => expect(importButton()?.disabled).toBe(false));
    try {
      await act(async () =>
        finishPrompt({ buttonId: importButton()!.id, values: { ignoreErrors: true } }),
      );
      await waitFor(() =>
        expect(spec.buttons).toEqual([
          expect.objectContaining({ id: "cancel-import", disabled: false }),
        ]),
      );
      expect(run.mock.calls[0]?.[1].stopOnError).toBe(false);
      act(() => events?.onAction?.("cancel-import", {}));
      expect(cancel).toHaveBeenCalledExactlyOnceWith(run.mock.calls[0]?.[1].importId, true);
      await act(async () => finishImport(cancelledSql));

      await waitFor(() => expect(spec.title).toBe("SQL Import Report"));
      expect(spec.message).toContain("The import was canceled.");
      expect(spec.message).toContain("2 statements ran · 1 failed");
      expect(spec.message).toContain(cancelledSql.notes[0]);
      expect(spec.details).toEqual([
        { label: "Line 3 · Duplicate key", text: "INSERT INTO users VALUES (1)", copy: true },
      ]);
      expect(spec.defaultButtonId).toBe("done");
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tables", info.connectionId] });
      expect(toast.success).not.toHaveBeenCalled();
      expect(useImportStore.getState().request?.kind).toBe("sql");

      await act(async () => rejectCancel(new Error("The cancellation reply arrived late")));
      expect(toast.error).not.toHaveBeenCalled();
      expect(spec.title).toBe("SQL Import Report");

      await act(async () => finishPrompt({ buttonId: "done", values: {} }));
      expect(useImportStore.getState().request).toBeNull();
      act(() =>
        openImport(
          { connectionId: info.connectionId, kind: "sql", table: null },
          "/Users/me/Downloads/next.sql",
        ),
      );
      await waitFor(() => expect(importButton()?.disabled).toBe(false));
      expect(spec.title).toBe("Import SQL Dump");
      expect(spec.message).toContain("next.sql");
    } finally {
      await act(async () => {
        finishImport(cancelledSql);
        resolveCancel();
      });
    }
  });

  it.each([
    { encoding: "auto", announceEncoding: false, previewReadyBeforeSubmit: false },
    { encoding: "windows1252", announceEncoding: false, previewReadyBeforeSubmit: false },
    { encoding: "windows1252", announceEncoding: true, previewReadyBeforeSubmit: false },
    { encoding: "windows1252", announceEncoding: true, previewReadyBeforeSubmit: true },
  ])(
    "uses the final native SQL import options ($encoding, live update $announceEncoding, new preview ready $previewReadyBeforeSubmit)",
    async ({ encoding, announceEncoding, previewReadyBeforeSubmit }) => {
      await setup();
      const path = "/Users/me/Downloads/dump.sql";
      const read = ipc.imports.previewSql;
      let allowRead!: () => void;
      const reading = new Promise<void>((resolve) => (allowRead = resolve));
      const preview = vi.spyOn(ipc.imports, "previewSql").mockImplementation(async (...args) => {
        if (args[2] === "windows1252") {
          await reading;
          return { ...(await read(...args)), preview: "SELECT 're-read as Windows-1252';" };
        }
        return read(...args);
      });
      const run = vi.spyOn(ipc.imports, "sql");
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      let spec!: nativePrompt.NativePromptSpec;
      let events: nativePrompt.NativePromptHandlers | undefined;
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (initial, signal, handlers) =>
          new Promise((resolve) => {
            spec = initial;
            events = handlers;
            finish = resolve;
            handlers?.onSession?.({ update: (next) => (spec = next) });
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      const importButton = () => spec?.buttons.find((item) => item.label === "Import");
      const submit = (buttonId = importButton()!.id) =>
        act(async () => finish({ buttonId, values: { encoding, ignoreErrors: true } }));
      act(() => openImport({ connectionId: info.connectionId, kind: "sql", table: null }, path));

      try {
        await waitFor(() => expect(importButton()?.disabled).toBe(false));
        const initialButtonId = importButton()!.id;
        if (announceEncoding) act(() => events?.onValuesChange?.({ encoding }));
        if (previewReadyBeforeSubmit) {
          await act(async () => allowRead());
          await waitFor(() => expect(importButton()?.disabled).toBe(false));
        }
        await submit(initialButtonId);
        if (encoding !== "auto") {
          expect(guard).not.toHaveBeenCalled();
          expect(run).not.toHaveBeenCalled();
          await waitFor(() => expect(prompt).toHaveBeenCalledTimes(2));
          expect(importButton()?.disabled).toBe(!previewReadyBeforeSubmit);
          expect(spec.fields).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ id: "encoding", value: encoding }),
              expect.objectContaining({ id: "ignoreErrors", value: true }),
            ]),
          );
          expect(preview).toHaveBeenLastCalledWith(info.connectionId, path, encoding);
          await act(async () => allowRead());
          await waitFor(() => expect(importButton()?.disabled).toBe(false));
          expect(spec.details).toEqual(
            expect.arrayContaining([
              expect.objectContaining({ text: "SELECT 're-read as Windows-1252';" }),
            ]),
          );
          await submit();
        }

        expect(guard).toHaveBeenCalledOnce();
        expect(run).toHaveBeenCalledExactlyOnceWith(
          info.connectionId,
          expect.objectContaining({ path, stopOnError: false }),
          encoding === "auto" ? null : encoding,
          expect.any(Function),
          { database: info.currentDatabase },
        );
      } finally {
        await act(async () => allowRead());
      }
    },
  );

  it.each(["finished", "in progress"] as const)(
    "requires fresh approval if an in-place database switch is %s when Safe Mode answers",
    async (switchState) => {
      const user = userEvent.setup();
      await setup();
      let answer!: (approved: boolean) => void;
      guard.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
      const run = vi.spyOn(ipc.imports, "sql").mockRejectedValue(new Error("Unexpected import"));
      act(() =>
        openImport(
          { connectionId: info.connectionId, kind: "sql", table: null },
          "/Users/me/Downloads/dump.sql",
        ),
      );
      await screen.findByTestId("sql-preview");
      await user.click(screen.getByRole("button", { name: /^Import/ }));
      expect(guard).toHaveBeenCalledOnce();

      const switched = { ...info, currentDatabase: "postgres" };
      await act(async () => {
        if (switchState === "finished") useConnectionsStore.getState().setInfo(switched);
        else useDatabaseSwitchStore.setState({ pending: { [info.connectionId]: "postgres" } });
        answer(true);
      });
      expect(run).not.toHaveBeenCalled();
      expect(await screen.findByRole("alert")).toHaveTextContent("The import target changed");

      act(() => {
        useConnectionsStore.getState().setInfo(switched);
        useDatabaseSwitchStore.setState({ pending: {} });
      });
      expect(screen.getByText(/: postgres/)).toBeVisible();
      await user.click(screen.getByRole("button", { name: /^Import/ }));
      expect(guard).toHaveBeenCalledTimes(2);
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]?.[4]).toEqual({ database: "postgres" });
    },
  );

  it("enables Cancel Import again after a failed cancellation request", async () => {
    const user = userEvent.setup();
    await setup();
    let finish!: (report: Awaited<ReturnType<typeof ipc.imports.sql>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof ipc.imports.sql>>>((resolve) => {
      finish = resolve;
    });
    const run = vi.spyOn(ipc.imports, "sql").mockReturnValue(pending);
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    await screen.findByTestId("sql-preview");
    await user.click(screen.getByRole("button", { name: /^Import/ }));

    try {
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      await expectCancelRetry(run.mock.calls[0]![1].importId, user);
    } finally {
      await act(async () =>
        finish({
          executed: 0,
          failed: 0,
          skipped: 0,
          errors: [],
          stopped: false,
          cancelled: true,
          encoding: "utf8",
          invalidUtf8: 0,
          firstInvalidLine: null,
          rolledBack: null,
          notes: [],
          durationMs: 1,
        }),
      );
    }
  });

  it("labels a running dump and its report with the approved database after a workspace switch", async () => {
    const user = userEvent.setup();
    const qc = await setup();
    const database = info.currentDatabase;
    const report = { ...importedSql, notes: ["Review the completed import."] };
    let finish!: (value: typeof report) => void;
    const pending = new Promise<typeof report>((resolve) => (finish = resolve));
    const run = vi.spyOn(ipc.imports, "sql").mockReturnValueOnce(pending);
    const destination = (dialog: HTMLElement) =>
      dialog.querySelector('[data-slot="import-target"]')?.textContent;

    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    await screen.findByTestId("sql-preview");
    try {
      await user.click(screen.getByRole("button", { name: /^Import/ }));
      await screen.findByRole("button", { name: "Cancel Import" });
      expect(run).toHaveBeenCalledOnce();
      expect(run.mock.calls[0]?.[4]).toEqual({ database });

      await act(async () => {
        await expect(switchDatabase(qc, info.connectionId, "postgres")).resolves.toBe(true);
      });
      expect(useConnectionsStore.getState().byId[info.connectionId]?.info.currentDatabase).toBe(
        "postgres",
      );
      const during = destination(screen.getByRole("dialog", { name: "Import SQL Dump" }));
      await act(async () => finish(report));
      const completed = await screen.findByRole("dialog", { name: "SQL Import Report" });
      expect(within(completed).getByText("Review the completed import.")).toBeVisible();
      expect([during, destination(completed)]).toEqual([
        expect.stringContaining(`: ${database}`),
        expect.stringContaining(`: ${database}`),
      ]);
    } finally {
      await act(async () => finish(report));
    }
  });

  it("previews the dump, then runs it", async () => {
    const user = userEvent.setup();
    const qc = await setup();
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByTestId("sql-preview")).toHaveTextContent(
      "CREATE TABLE `demo_items`",
    );
    expect(within(dialog).getByText("Preview")).toBeInTheDocument();
    expect(
      within(dialog).getByRole("checkbox", { name: "Ignore errors and continue" }),
    ).toHaveAttribute("aria-checked", "false");
    const run = vi.spyOn(ipc.imports, "sql");
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(guard).toHaveBeenCalledWith(info.connectionId, {
      kind: "operation",
      label: "Import SQL dump",
      write: true,
    });
    expect(run.mock.calls[0]![1]).toMatchObject({
      path: "/Users/me/Downloads/dump.sql",
      stopOnError: true,
    });
    expect(toast.success.mock.calls[0]![1]).toMatchObject({
      description: expect.stringContaining("63 statements"),
    });
    expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tables", info.connectionId] });
  });

  it.each([
    {
      description: "a read error after statements ran",
      executed: 4,
      failed: 0,
      rolledBack: 1,
      notes: [
        "The import could not read the rest of the dump.",
        "It was rolled back, and 1 statement was undone.",
      ],
      errors: [],
      cancelled: false,
      status: "The import stopped early.",
    },
    {
      description: "a failed first statement that may have changed rows",
      executed: 0,
      failed: 1,
      rolledBack: null,
      notes: [],
      errors: [
        {
          index: 0,
          line: 1,
          message: "UNIQUE constraint failed: users.id",
          sql: "INSERT OR FAIL INTO users VALUES (1), (1)",
        },
      ],
      cancelled: false,
      status: "The import stopped early.",
    },
    {
      ...cancelledSql,
      description: "a cancellation after successful and failed statements",
      status: "The import was canceled.",
    },
  ])(
    "refreshes the workspace and shows the report for $description",
    async ({ status, ...result }) => {
      const user = userEvent.setup();
      const qc = await setup();
      const invalidate = vi.spyOn(qc, "invalidateQueries");
      vi.spyOn(ipc.imports, "sql").mockResolvedValueOnce({
        ...result,
        stopped: !result.cancelled,
        encoding: "utf8",
        firstInvalidLine: null,
        invalidUtf8: 0,
        skipped: 0,
        durationMs: 10,
      });
      act(() =>
        openImport(
          { connectionId: info.connectionId, kind: "sql", table: null },
          "/Users/me/Downloads/dump.sql",
        ),
      );
      await screen.findByTestId("sql-preview");
      await user.click(screen.getByRole("button", { name: /^Import/ }));

      expect(await screen.findByText((text) => text.endsWith(status))).toBeVisible();
      expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tables", info.connectionId] });
      expect(toast.success).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: /^Import/ })).toBeNull();
      expect(screen.getByRole("button", { name: "Done" })).toBeEnabled();
      for (const note of result.notes) expect(screen.getByText(note)).toBeVisible();
    },
  );

  it("warns about bytes that are not UTF-8 and stays on the report's notes", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/latin.sql",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByTestId("sql-preview");
    expect(within(dialog).getByRole("note")).toHaveTextContent(
      "3 byte sequences are not UTF-8 (the first on line 12): they will be read as Windows-1252.",
    );
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await screen.findByText(/63 statements ran\./);
    const reportDialog = screen.getByRole("dialog");
    const notes = within(reportDialog).getByRole("list", { name: "Notes" });
    expect(notes).toHaveTextContent("decoded as Windows-1252");
    expect(within(reportDialog).getByText(/63 statements ran\./)).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("runs the dump once while the safety guard is still asking", async () => {
    const user = userEvent.setup();
    await setup();
    let answer: (ok: boolean) => void = () => {};
    guard.mockImplementationOnce(() => new Promise<boolean>((resolve) => (answer = resolve)));
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/dump.sql",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByTestId("sql-preview");
    const run = vi.spyOn(ipc.imports, "sql");
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await user.keyboard("{Meta>}{Enter}{/Meta}");
    expect(guard).toHaveBeenCalledOnce();
    act(() => answer(true));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledOnce();
  });

  it("reports the failed statements when it goes on after errors", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "sql", table: null },
        "/Users/me/Downloads/bad.sql",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByTestId("sql-preview");
    await user.click(within(dialog).getByRole("checkbox", { name: "Ignore errors and continue" }));
    await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
    await screen.findByText(/63 statements ran/);
    const reportDialog = screen.getByRole("dialog");
    const errors = within(reportDialog).getByRole("list", { name: "Errors" });
    expect(errors).toHaveTextContent("doesn't exist");
    expect(within(reportDialog).getByText(/63 statements ran/)).toBeInTheDocument();
    await user.click(within(reportDialog).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(useImportStore.getState().request).toBeNull());
  });
});

describe("JSON import", () => {
  it(
    "File ▸ Import ▸ From JSON… maps the keys by name and imports through the wizard",
    {
      timeout: 20_000,
    },
    async () => {
      const user = userEvent.setup();
      await setup();
      await waitFor(() => expect(actions.has("import.json")).toBe(true));
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/users.json");
      act(() => {
        useTabsStore.getState().openTable(info.connectionId, users);
      });
      await act(() => actions.run("import.json"));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText("Import JSON")).toBeInTheDocument();
      expect(window.prompt).toHaveBeenCalledWith("Import from JSON", expect.any(String));
      const status = await within(dialog).findByTestId("csv-status");
      await waitFor(() =>
        expect(status).toHaveTextContent("JSON 7 keys, table 16 columns, matched 7 columns"),
      );
      expect(within(dialog).getByText(/array of objects/)).toBeInTheDocument();
      // No CSV reading options: keys are names, null is NULL.
      expect(within(dialog).queryByRole("checkbox", { name: "First line is header" })).toBeNull();
      expect(within(dialog).queryByRole("combobox", { name: "Delimiter" })).toBeNull();
      expect(within(dialog).getByRole("combobox", { name: "Encoding" })).toBeInTheDocument();
      const run = vi.spyOn(ipc.imports, "json");
      await user.click(within(dialog).getByRole("button", { name: /^Import/ }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce(), { timeout: 5000 });
      expect(guard).toHaveBeenCalledWith(info.connectionId, {
        kind: "operation",
        label: "Import JSON into users",
        write: true,
      });
      const req = run.mock.calls[0]![1];
      expect(req).toMatchObject({
        path: "/Users/me/Downloads/users.json",
        encoding: "utf8",
        keys: ["id", "email", "name", "role", "is_active", "balance", "created_at"],
        target: { kind: "existing", table: users },
        mode: "stopOnError",
      });
      expect(req.mapping).toEqual([
        "id",
        "email",
        "name",
        "role",
        "is_active",
        "balance",
        "created_at",
      ]);
      expect(toast.success.mock.calls[0]![0]).toBe("Imported 240 rows");
    },
  );

  it("shows why a file is not JSON objects", async () => {
    await setup();
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "json", table: users },
        "/Users/me/Downloads/users_notjson.json",
      ),
    );
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("not an object");
  });

  it("enables Cancel Import again after a failed cancellation request", async () => {
    const user = userEvent.setup();
    await setup();
    let finish!: (report: Awaited<ReturnType<typeof ipc.imports.json>>) => void;
    const pending = new Promise<Awaited<ReturnType<typeof ipc.imports.json>>>((resolve) => {
      finish = resolve;
    });
    const run = vi.spyOn(ipc.imports, "json").mockReturnValue(pending);
    act(() =>
      openImport(
        { connectionId: info.connectionId, kind: "json", table: users },
        "/Users/me/Downloads/users.json",
      ),
    );
    const start = await screen.findByRole("button", { name: /^Import/ });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);

    try {
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      await expectCancelRetry(run.mock.calls[0]![1].importId, user);
    } finally {
      await act(async () =>
        finish({
          rowsImported: 0,
          rowsRead: 0,
          singleTransaction: true,
          createdTable: false,
          cancelled: true,
          failure: null,
          rowsSkipped: 0,
          skipped: [],
          notes: [],
          durationMs: 1,
        }),
      );
    }
  });
});
