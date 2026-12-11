import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { ipc, type ConnectionInfo, type SchemaInfo, type TableSummary } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { useTabsStore } from "@/stores/tabs";
import { NotifyHost } from "@/features/notify/NotifyHost";
import { resetLockForTests, useLockStore } from "@/features/lock/store";
import { ExportHost } from "./ExportHost";
import {
  openExportTables,
  openExportTablesForActiveTab,
  resetExportStore,
  useExportStore,
} from "./store";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

const table = (name: string): TableSummary => ({
  name,
  schema: "public",
  kind: "table",
  rowEstimate: null,
  sizeBytes: null,
  comment: null,
});

const database = (name: string, isCurrent: boolean) => ({
  name,
  owner: null,
  encoding: null,
  isCurrent,
});

let info: ConnectionInfo;

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  localStorage.clear();
  resetLockForTests();
  resetPrefsForTests({ ...DEFAULT_PREFS, exportRevealPopup: false });
  resetExportStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

/** The export dialog of a connection whose databases are `names` (the first is the current one). */
async function openWith(
  names: string[],
  tables: Record<string, string>,
  qc = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  vi.spyOn(ipc.schema, "databases").mockResolvedValue(names.map((n, i) => database(n, i === 0)));
  vi.spyOn(ipc.exports, "databaseTables").mockImplementation(async (_c, db) => [
    table(tables[db ?? names[0]!] ?? "t"),
  ]);
  render(
    <QueryClientProvider client={qc}>
      <ExportHost />
      <NotifyHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(actions.has("export.open")).toBe(true));
  act(() => openExportTables(info.connectionId, [{ schema: "public", name: tables[names[0]!]! }]));
  return screen.findByRole("dialog");
}

async function checkAllOf(
  user: ReturnType<typeof userEvent.setup>,
  dialog: HTMLElement,
  db: string,
) {
  await user.click(
    await within(dialog).findByRole("checkbox", { name: `Select all tables of ${db}` }),
  );
  await waitFor(() =>
    expect(
      within(dialog).getByRole("checkbox", { name: `Select all tables of ${db}` }),
    ).toHaveAttribute("aria-checked", "true"),
  );
}

it("retries the database list by keyboard without losing the export draft", async () => {
  const user = userEvent.setup();
  info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  const databases = [database("tabler_dev", true), database("reports", false)];
  let rejectRetry!: (error: Error) => void;
  const retryResult = new Promise<typeof databases>((_resolve, reject) => (rejectRetry = reject));
  const inventory = vi
    .spyOn(ipc.schema, "databases")
    .mockRejectedValueOnce(new Error("Database list unavailable"))
    .mockReturnValueOnce(retryResult)
    .mockResolvedValueOnce(databases);
  vi.spyOn(ipc.exports, "databaseTables").mockResolvedValue([table("accounts")]);

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ExportHost />
    </QueryClientProvider>,
  );
  act(() => openExportTables(info.connectionId, [{ schema: "public", name: "accounts" }]));
  const dialog = within(await screen.findByRole("dialog"));
  const accounts = await dialog.findByRole("checkbox", { name: "accounts" });
  await waitFor(() => expect(accounts).toBeChecked());
  const csv = dialog.getByRole("radio", { name: "CSV" });
  await user.click(csv);
  expect(await dialog.findByText("Database list unavailable")).toBeVisible();
  const retry = dialog.getByRole("button", { name: "Retry databases" });

  try {
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(inventory).toHaveBeenCalledTimes(2));
    expect(retry).toHaveAttribute("aria-disabled", "true");
    expect(retry).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(inventory).toHaveBeenCalledTimes(2);
  } finally {
    await act(async () => rejectRetry(new Error("Database list still unavailable")));
  }

  expect(await dialog.findByText("Database list still unavailable")).toBeVisible();
  expect(retry).toHaveFocus();
  await user.keyboard("{Enter}");
  const reports = await dialog.findByRole("checkbox", { name: "Select all tables of reports" });
  expect(inventory).toHaveBeenCalledTimes(3);
  const search = dialog.getByRole("textbox", { name: "Search tables" });
  expect(search).toHaveFocus();
  expect(fireEvent.keyDown(search, { key: "Enter", repeat: true })).toBe(false);
  expect(accounts).toBeChecked();
  expect(reports).not.toBeChecked();
  expect(csv).toBeChecked();
});

it.each(["loads", "needs a retry"] as const)(
  "preselects only the default PostgreSQL schema when its lookup %s",
  async (lookup) => {
    const user = userEvent.setup();
    let resolveSchemas!: (schemas: SchemaInfo[]) => void;
    let rejectSchemas!: (error: Error) => void;
    const schemas = new Promise<SchemaInfo[]>((resolve, reject) => {
      resolveSchemas = resolve;
      rejectSchemas = reject;
    });
    const defaultSchema = [{ name: "public", isDefault: true }];
    info = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(info);
    const listSchemas = vi
      .spyOn(ipc.schema, "schemas")
      .mockReturnValueOnce(schemas)
      .mockResolvedValue(defaultSchema);
    vi.spyOn(ipc.exports, "databaseTables").mockResolvedValue([
      table("accounts"),
      { ...table("transactions"), schema: "private" },
    ]);
    const picker = vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ExportHost />
      </QueryClientProvider>,
    );
    act(() => openExportTablesForActiveTab());
    const dialog = within(await screen.findByRole("dialog"));
    const exportButton = dialog.getByRole("button", { name: /^Export…/ });
    const publicTable = await dialog.findByRole("checkbox", { name: "public.accounts" });
    const privateTable = dialog.getByRole("checkbox", { name: "private.transactions" });
    try {
      expect(privateTable).not.toBeChecked();
      expect(publicTable).not.toBeChecked();
      expect(exportButton).toBeDisabled();
      expect(picker).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        if (lookup === "needs a retry") rejectSchemas(new Error("Network interrupted"));
        else resolveSchemas(defaultSchema);
      });
    }

    if (lookup === "needs a retry") {
      expect(await dialog.findByText("Could not determine the current schema.")).toBeVisible();
      expect(exportButton).toBeDisabled();
      await user.click(dialog.getByRole("button", { name: "Retry schema lookup" }));
      expect(listSchemas).toHaveBeenCalledTimes(2);
    }
    await waitFor(() => expect(publicTable).toBeChecked());
    expect(privateTable).not.toBeChecked();
    await user.click(dialog.getByRole("radio", { name: "CSV" }));
    await user.click(exportButton);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0]![1].tables).toEqual([{ schema: "public", name: "accounts" }]);
  },
);

it.each(["clears the database", "chooses one table"] as const)(
  "keeps the explicit selection when a late default schema arrives after the user %s",
  async (selection) => {
    const user = userEvent.setup();
    let resolveSchemas!: (schemas: SchemaInfo[]) => void;
    const schemas = new Promise<SchemaInfo[]>((resolve) => (resolveSchemas = resolve));
    info = await ipc.connections.connect("p-local-pg");
    useConnectionsStore.getState().add(info);
    const current = info.currentDatabase!;
    vi.spyOn(ipc.schema, "databases").mockResolvedValue([
      database(current, true),
      database("blog", false),
    ]);
    vi.spyOn(ipc.schema, "schemas").mockReturnValue(schemas);
    vi.spyOn(ipc.exports, "databaseTables").mockImplementation(async (_id, db) =>
      db === "blog"
        ? [table("posts")]
        : [table("accounts"), { ...table("transactions"), schema: "private" }],
    );
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={qc}>
        <ExportHost />
        <NotifyHost />
      </QueryClientProvider>,
    );
    act(() => openExportTablesForActiveTab());
    const dialog = await screen.findByRole("dialog");
    const ui = within(dialog);
    const publicTable = await ui.findByRole("checkbox", { name: "public.accounts" });
    const privateTable = ui.getByRole("checkbox", { name: "private.transactions" });
    const exportButton = ui.getByRole("button", { name: /^Export…/ });
    await checkAllOf(user, dialog, "blog");
    expect(exportButton).toBeDisabled();

    if (selection === "clears the database") {
      await checkAllOf(user, dialog, current);
      await user.click(ui.getByRole("checkbox", { name: `Select all tables of ${current}` }));
    } else {
      await user.click(privateTable);
    }
    expect(publicTable).not.toBeChecked();

    await act(async () => resolveSchemas([{ name: "public", isDefault: true }]));
    await waitFor(() => expect(exportButton).toBeEnabled());
    expect(publicTable).not.toBeChecked();
    expect(privateTable).toHaveAttribute("aria-checked", String(selection === "chooses one table"));
    expect(ui.getByRole("checkbox", { name: "posts" })).toBeChecked();
    await user.click(ui.getByRole("radio", { name: "CSV" }));
    await user.click(exportButton);
    const expected = [
      ...(selection === "chooses one table"
        ? [[null, [{ schema: "private", name: "transactions" }]]]
        : []),
      ["blog", [{ schema: "public", name: "posts" }]],
    ];
    await waitFor(() => expect(run).toHaveBeenCalledTimes(expected.length));
    await waitFor(() => expect(useExportStore.getState().run).toBeNull());
    expect(run.mock.calls.map(([, req]) => [req.database, req.tables])).toEqual(expected);
  },
);

describe("exporting several databases whose file names collide", () => {
  const exportButton = (dialog: HTMLElement) =>
    within(dialog).getByRole("button", { name: /^Export…/ });

  async function failAfterFirstDatabase(
    user: ReturnType<typeof userEvent.setup>,
    failWarehouse = false,
  ) {
    const dialog = await openWith(["tabler_dev", "reports", "warehouse"], {
      tabler_dev: "users",
      reports: "audit_notes",
      warehouse: "events",
    });
    const ui = within(dialog);
    await checkAllOf(user, dialog, "reports");
    await checkAllOf(user, dialog, "warehouse");
    await user.click(ui.getByRole("radio", { name: "SQL" }));
    const folder = vi.spyOn(window, "prompt").mockReturnValue("/QA/Exports");
    const published: string[] = [];
    const failures = new Set(failWarehouse ? ["reports", "warehouse"] : ["reports"]);
    const run = vi.spyOn(ipc.exports, "runTables").mockImplementation(async (_id, request) => {
      if (request.database && failures.delete(request.database)) {
        throw new Error("QA destination unavailable");
      }
      published.push(request.target);
      return {
        tables: request.tables.map((table) => ({ table, path: request.target, rows: 1 })),
        paths: [request.target],
        rows: request.tables.length,
        bytes: 10,
        durationMs: 1,
      };
    });
    vi.setSystemTime(new Date(2026, 11, 10, 4, 20));
    await user.click(exportButton(dialog));
    expect(await ui.findByRole("alert")).toHaveTextContent("QA destination unavailable");
    expect(published).toEqual(["/QA/Exports/tabler_dev_20261210-0420.sql"]);
    return { dialog, ui, folder, published, run };
  }

  it("retries remaining database groups without picking a folder or changing output names", async () => {
    const user = userEvent.setup();
    try {
      const { ui, folder, published, run } = await failAfterFirstDatabase(user, true);
      expect(run.mock.calls.map(([, request]) => request.database)).toEqual([null, "reports"]);
      expect(ui.getByText(/tabler_dev_20261210-0420\.sql/)).toBeVisible();
      expect(ui.getByRole("alert")).toHaveTextContent("Could not export reports.");
      expect(ui.getByRole("button", { name: "Copy error details" })).toBeVisible();
      const originalWorkerIds = run.mock.calls.map(([, request]) => request.exportId);

      vi.setSystemTime(new Date(2026, 11, 10, 4, 21));
      await user.click(ui.getByRole("button", { name: "Retry remaining" }));
      await waitFor(() =>
        expect(ui.getByRole("alert")).toHaveTextContent("Could not export warehouse."),
      );
      expect(ui.getByText(/tabler_dev_20261210-0420\.sql/)).toBeVisible();
      expect(ui.getByText(/reports_20261210-0420\.sql/)).toBeVisible();
      vi.setSystemTime(new Date(2026, 11, 10, 4, 22));
      await user.click(ui.getByRole("button", { name: "Retry remaining" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());

      expect(folder).toHaveBeenCalledOnce();
      expect(run.mock.calls.map(([, request]) => [request.database, request.target])).toEqual([
        [null, "/QA/Exports/tabler_dev_20261210-0420.sql"],
        ["reports", "/QA/Exports/reports_20261210-0420.sql"],
        ["reports", "/QA/Exports/reports_20261210-0420.sql"],
        ["warehouse", "/QA/Exports/warehouse_20261210-0420.sql"],
        ["warehouse", "/QA/Exports/warehouse_20261210-0420.sql"],
      ]);
      const retryWorkerIds = run.mock.calls.slice(2).map(([, request]) => request.exportId);
      expect(new Set([...originalWorkerIds, ...retryWorkerIds]).size).toBe(5);
      expect(run.mock.calls.slice(2).every(([, request]) => request.preserveExisting)).toBe(true);
      expect(published).toEqual([
        "/QA/Exports/tabler_dev_20261210-0420.sql",
        "/QA/Exports/reports_20261210-0420.sql",
        "/QA/Exports/warehouse_20261210-0420.sql",
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  async function failWhileDetached(user: ReturnType<typeof userEvent.setup>) {
    const dialog = await openWith(["tabler_dev", "reports"], {
      tabler_dev: "users",
      reports: "audit_notes",
    });
    await checkAllOf(user, dialog, "reports");
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    const picker = vi.spyOn(window, "prompt").mockReturnValue("C:/QA/Exports");
    let fail!: (error: Error) => void;
    const destinationUnavailable = new Promise<never>((_resolve, reject) => (fail = reject));
    let attemptedReports = false;
    const run = vi.spyOn(ipc.exports, "runTables").mockImplementation(async (_id, request) => {
      if (request.database === "reports" && !attemptedReports) {
        attemptedReports = true;
        return destinationUnavailable;
      }
      return {
        tables: request.tables.map((table) => ({ table, path: request.target, rows: 1 })),
        paths: [request.target],
        rows: 1,
        bytes: 10,
        durationMs: 1,
      };
    });
    await user.click(exportButton(dialog));
    // Let the first database publish its file, then hold the second database before it fails.
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    await user.keyboard("{Escape}");
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    expect(useExportStore.getState().run).not.toBeNull();
    await act(async () => fail(new Error("QA destination unavailable")));

    expect(toast.error).toHaveBeenCalledWith(
      "Could not export",
      expect.objectContaining({
        description: expect.stringContaining("QA destination unavailable"),
        action: expect.objectContaining({ label: "Show" }),
      }),
    );
    const notice = toast.error.mock.lastCall![1] as {
      id: string;
      action: { onClick: () => void };
      onDismiss: () => void;
    };
    expect(useExportStore.getState().tablesRecovery?.id).toBe(notice.id);
    return { notice, run, picker };
  }

  it.each(["the original draft", "a draft reordered by native serialization"] as const)(
    "reopens a partially saved export with %s and retries only the remaining database",
    async (snapshot) => {
      const user = userEvent.setup();
      const { notice, run, picker } = await failWhileDetached(user);
      if (snapshot === "a draft reordered by native serialization") {
        const draft = useExportStore.getState().tablesDraft!;
        // Rust stores JSON object properties in key order before forwarding the snapshot.
        const reordered = JSON.parse(
          JSON.stringify(draft, (_key, value: unknown) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) return value;
            const record = value as Record<string, unknown>;
            return Object.fromEntries(
              Object.keys(record)
                .sort()
                .map((key) => [key, record[key]]),
            );
          }),
        ) as typeof draft;
        expect(reordered).toEqual(draft);
        expect(Object.keys(reordered.options)).not.toEqual(Object.keys(draft.options));
        act(() => useExportStore.setState({ tablesDraft: reordered }));
      }

      act(() => notice.action.onClick());
      const reopened = within(await screen.findByRole("dialog"));
      expect(reopened.getByRole("region", { name: "Files already saved" })).toHaveTextContent(
        run.mock.calls[0]![1].target.split("/").at(-1)!,
      );
      expect(reopened.getByRole("alert")).toHaveTextContent("QA destination unavailable");

      await user.click(reopened.getByRole("button", { name: "Retry remaining" }));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(picker).toHaveBeenCalledOnce();
      const requests = run.mock.calls.map(([, request]) => request);
      expect(requests.map((request) => request.database)).toEqual([null, "reports", "reports"]);
      expect(requests[2]!.target).toBe(requests[1]!.target);
      expect(requests[2]!.exportId).not.toBe(requests[1]!.exportId);
      expect(requests[2]!.preserveExisting).toBe(true);
    },
  );

  it.each(["source disconnects", "another export opens", "toast is dismissed"] as const)(
    "discards detached recovery when the %s",
    async (event) => {
      const user = userEvent.setup();
      const { notice, run, picker } = await failWhileDetached(user);
      act(() => {
        if (event === "source disconnects")
          useConnectionsStore.getState().remove(info.connectionId);
        else if (event === "another export opens") openExportTables(info.connectionId, []);
        else notice.onDismiss();
      });
      const state = useExportStore.getState();
      expect(state.tablesRecovery).toBeNull();
      expect(state.open).toBe(event === "another export opens");
      expect(toast.dismiss).toHaveBeenCalledWith(notice.id);

      // A callback already queued by the toaster cannot reopen or replace a different draft.
      act(() => notice.action.onClick());
      expect(useExportStore.getState()).toBe(state);
      expect(run).toHaveBeenCalledTimes(2);
      expect(picker).toHaveBeenCalledOnce();
    },
  );

  it("distinguishes saved files with the same name in different database folders", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "reports", "warehouse"], {
      tabler_dev: "users",
      reports: "users",
      warehouse: "users",
    });
    await checkAllOf(user, dialog, "reports");
    await checkAllOf(user, dialog, "warehouse");
    const ui = within(dialog);
    await user.click(ui.getByRole("radio", { name: "CSV" }));
    const picker = vi.spyOn(window, "prompt").mockReturnValue("C:/QA/Exports");
    vi.spyOn(ipc.exports, "runTables").mockImplementation(async (_id, request) => {
      if (request.database === "warehouse") throw new Error("QA destination unavailable");
      const path = `${request.target}/users.csv`.replaceAll("/", "\\");
      return { tables: [], paths: [path], rows: 1, bytes: 10, durationMs: 1 };
    });
    await user.click(exportButton(dialog));

    const saved = within(await ui.findByRole("region", { name: "Files already saved" }));
    expect(saved.getByText("tabler_dev/users.csv")).toBeVisible();
    expect(saved.getByText("reports/users.csv")).toBeVisible();

    const startNew = saved.getByRole("button", { name: "Start new export…" });
    picker.mockImplementationOnce(() => {
      startNew.blur();
      return null;
    });
    await user.click(startNew);
    expect(picker).toHaveBeenCalledTimes(2);
    expect(startNew).toHaveFocus();
    expect(ui.getByRole("button", { name: "Retry remaining" })).toBeEnabled();
  });

  it.each([
    ["tables", "checkbox", "Select all tables of reports", [null, "warehouse"], "sql"],
    ["format", "radio", "Excel", [null, "reports", "warehouse"], "xlsx"],
    [
      "options",
      "checkbox",
      "Compress the file using Gzip",
      [null, "reports", "warehouse"],
      "sql.gz",
    ],
  ] as const)(
    "offers a fresh export after changing the reviewed %s following a partial failure",
    async (_change, role, control, databases, extension) => {
      const user = userEvent.setup();
      try {
        const { dialog, ui, folder, published, run } = await failAfterFirstDatabase(user);
        expect(ui.getByRole("button", { name: "Retry remaining" })).toBeEnabled();

        await user.click(ui.getByRole(role, { name: control }));
        expect(ui.queryByRole("button", { name: "Retry remaining" })).not.toBeInTheDocument();
        expect(run).toHaveBeenCalledTimes(2);

        vi.setSystemTime(new Date(2026, 11, 10, 4, 21));
        await user.click(exportButton(dialog));
        await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());

        expect(folder).toHaveBeenCalledTimes(2);
        expect(run.mock.calls.slice(2).map(([, request]) => request.database)).toEqual(databases);
        expect(published).toEqual([
          "/QA/Exports/tabler_dev_20261210-0420.sql",
          ...databases.map(
            (name) => `/QA/Exports/${name ?? "tabler_dev"}_20261210-0421.${extension}`,
          ),
        ]);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it("preserves the fallback dialog's selected databases and format through a lock", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "blog"], { tabler_dev: "a", blog: "b" });
    await checkAllOf(user, dialog, "blog");
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    act(() => useLockStore.setState({ status: "locked", lockCount: 1 }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => useLockStore.setState({ status: "unlocked" }));
    const restored = await screen.findByRole("dialog");
    expect(within(restored).getByRole("radio", { name: "SQL" })).toBeChecked();
    await waitFor(() =>
      expect(
        within(restored).getByRole("checkbox", { name: "Select all tables of blog" }),
      ).toBeChecked(),
    );
  });

  it("preserves per-table Drop and Data choices when the export dialog reopens after a lock", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "blog"], { tabler_dev: "a", blog: "b" });
    await checkAllOf(user, dialog, "blog");
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    await user.click(within(dialog).getByRole("checkbox", { name: "Drop table if exists" }));
    const dropA = await within(dialog).findByRole("checkbox", { name: "Drop of a" });
    const dataB = await within(dialog).findByRole("checkbox", { name: "Data of b" });
    await user.click(dropA);
    await user.click(dataB);
    expect(dropA).not.toBeChecked();
    expect(dataB).not.toBeChecked();

    act(() => useLockStore.setState({ status: "locked", lockCount: 1 }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => useLockStore.setState({ status: "unlocked" }));
    const restored = await screen.findByRole("dialog");
    expect(await within(restored).findByRole("checkbox", { name: "Drop of a" })).not.toBeChecked();
    expect(within(restored).getByRole("checkbox", { name: "Data of b" })).not.toBeChecked();
    expect(within(restored).getByRole("checkbox", { name: "Data of a" })).toBeChecked();
    expect(within(restored).getByRole("checkbox", { name: "Drop of b" })).toBeChecked();

    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(restored));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run.mock.calls.map(([, request]) => [request.database, request.tableScripts])).toEqual([
      [null, [expect.objectContaining({ dropTable: false, content: true })]],
      ["blog", [expect.objectContaining({ dropTable: true, content: false })]],
    ]);
  });

  it.each(["returns", "stays unavailable"] as const)(
    "keeps an explicitly requested table pending when it is absent from the catalog and %s",
    async (outcome) => {
      const user = userEvent.setup();
      const dialog = await openWith(["tabler_dev"], { tabler_dev: "accounts" });
      expect(await within(dialog).findByRole("checkbox", { name: "accounts" })).toBeChecked();
      expect(exportButton(dialog)).toBeEnabled();

      const initialInventory = [table("accounts"), table("notes")];
      vi.mocked(ipc.exports.databaseTables).mockResolvedValue(initialInventory);
      act(() =>
        openExportTables(info.connectionId, [
          { schema: "public", name: "accounts" },
          { schema: "public", name: "recent_orders" },
        ]),
      );
      const reopened = await screen.findByRole("dialog");
      const catalog = within(reopened);
      expect(await catalog.findByRole("checkbox", { name: "accounts" })).toBeChecked();
      expect(exportButton(reopened)).toBeDisabled();
      expect(await catalog.findByText("Some selected tables are unavailable.")).toBeVisible();
      const prompt = vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
      const run = vi.spyOn(ipc.exports, "runTables");
      await user.click(catalog.getByRole("textbox", { name: "Search tables" }));
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(prompt).not.toHaveBeenCalled();

      await user.click(await catalog.findByRole("checkbox", { name: "notes" }));
      expect(exportButton(reopened)).toBeDisabled();
      if (outcome === "returns") {
        vi.mocked(ipc.exports.databaseTables).mockResolvedValue([
          ...initialInventory,
          table("recent_orders"),
        ]);
        await user.click(catalog.getByRole("button", { name: "Retry tables for tabler_dev" }));
        expect(await catalog.findByRole("checkbox", { name: "recent_orders" })).toBeChecked();
      } else {
        await user.click(catalog.getByRole("button", { name: "Clear unavailable selections" }));
      }
      await user.click(exportButton(reopened));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(run.mock.calls.map(([, request]) => request.tables.map(({ name }) => name))).toEqual([
        outcome === "returns" ? ["accounts", "notes", "recent_orders"] : ["accounts", "notes"],
      ]);
    },
  );

  it.each(["loads", "fails"] as const)(
    "does not export a partial restored selection when the second database %s later",
    async (outcome) => {
      const user = userEvent.setup();
      const qc = new QueryClient();
      const dialog = await openWith(["tabler_dev", "blog"], { tabler_dev: "a", blog: "b" }, qc);
      await checkAllOf(user, dialog, "blog");
      await waitFor(() => {
        expect(within(dialog).getByRole("checkbox", { name: "a" })).toBeChecked();
        expect(within(dialog).getByRole("checkbox", { name: "b" })).toBeChecked();
      });
      const prompt = vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
      const run = vi.spyOn(ipc.exports, "runTables");
      let loadSecond!: (tables: TableSummary[]) => void;
      let failSecond!: (error: Error) => void;
      const second = new Promise<TableSummary[]>((resolve, reject) => {
        loadSecond = resolve;
        failSecond = reject;
      });
      act(() => useLockStore.setState({ status: "locked", lockCount: 1 }));
      qc.removeQueries({ queryKey: ["export", "databaseTables"] });
      vi.mocked(ipc.exports.databaseTables).mockImplementation(async (_id, db) =>
        db === "blog" ? second : [table("a")],
      );
      act(() => useLockStore.setState({ status: "unlocked" }));
      const restored = await screen.findByRole("dialog");
      const selected = await within(restored).findByRole("checkbox", { name: "a" });
      expect(selected).toBeChecked();
      expect(exportButton(restored)).toBeDisabled();
      expect(
        within(restored).queryByRole("button", { name: "Export Single Table…" }),
      ).not.toBeInTheDocument();
      await user.click(within(restored).getByPlaceholderText("Search tables and databases"));
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(prompt).not.toHaveBeenCalled();

      if (outcome === "loads") {
        loadSecond([table("b")]);
        expect(await within(restored).findByRole("checkbox", { name: "b" })).toBeChecked();
      } else {
        failSecond(new Error("Database unreachable"));
        const clear = await within(restored).findByRole("button", {
          name: "Clear unavailable selections",
        });
        expect(exportButton(restored)).toBeDisabled();
        await user.click(clear);
      }
      await user.click(exportButton(restored));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(run.mock.calls.map((c) => c[1].database)).toEqual(
        outcome === "loads" ? [null, "blog"] : [null],
      );
    },
  );

  it("gives each database its own folder", async () => {
    const user = userEvent.setup();
    // The connection's current database is tabler_dev; the others reduce to the same name.
    const dialog = await openWith(["tabler_dev", "tabler dev", "Tabler_Dev"], {
      tabler_dev: "a",
      "tabler dev": "b",
      Tabler_Dev: "c",
    });
    await checkAllOf(user, dialog, "tabler dev");
    await checkAllOf(user, dialog, "Tabler_Dev");
    // CSV: one file per table, a folder per database.
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledTimes(3);
    expect(run.mock.calls.every(([, request]) => request.preserveExisting)).toBe(true);
    const targets = run.mock.calls.map((c) => c[1].target);
    expect(targets).toEqual([
      "/Users/me/Exports/tabler_dev",
      "/Users/me/Exports/tabler_dev_2",
      "/Users/me/Exports/Tabler_Dev_3",
    ]);
    expect(new Set(targets.map((t) => t.toLowerCase())).size).toBe(3);
    expect(run.mock.calls.map((c) => c[1].database)).toEqual([null, "tabler dev", "Tabler_Dev"]);
  });

  it("preserves existing files on repeated folder exports and allows a different destination", async () => {
    const user = userEvent.setup();
    const folder = "/QA/Exports";
    const alternate = "/QA/Next";
    const picked = vi.spyOn(window, "prompt").mockReturnValue(folder);
    const collision = `Export destination "${folder}/users.csv" already exists. Start a new export to choose a different destination.`;
    const run = vi.spyOn(ipc.exports, "runTables").mockImplementationOnce(async (_id, request) => ({
      tables: [],
      paths: [`${request.target}/users.csv`],
      rows: 1,
      bytes: 10,
      durationMs: 1,
    }));
    run.mockRejectedValueOnce(new Error(collision));

    const first = await openWith(["tabler_dev"], { tabler_dev: "users" });
    await user.click(within(first).getByRole("radio", { name: "CSV" }));
    await user.click(exportButton(first));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    await waitFor(() => expect(first).not.toBeInTheDocument());

    act(() => openExportTables(info.connectionId, [{ schema: "public", name: "users" }]));
    const retry = await screen.findByRole("dialog");
    const retryUi = within(retry);
    await user.click(exportButton(retry));
    expect(await retryUi.findByRole("alert")).toHaveTextContent(collision);
    expect(picked).toHaveBeenLastCalledWith("Export the tables into folder", folder);
    expect(run.mock.calls.map(([, request]) => [request.target, request.preserveExisting])).toEqual(
      [
        [folder, true],
        [folder, true],
      ],
    );

    picked.mockReturnValue(alternate);
    await user.click(exportButton(retry));
    await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
    expect(run.mock.calls[2]?.[1]).toMatchObject({ target: alternate, preserveExisting: true });
  });

  it("honors explicit file selection for a single SQL export", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev"], { tabler_dev: "users" });
    const target = "/QA/Exports/all.sql";
    const picked = vi.spyOn(window, "prompt").mockReturnValue(target);
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    await user.click(exportButton(dialog));

    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledOnce();
    expect(picked).toHaveBeenCalledWith("Save export as", expect.any(String));
    expect(run.mock.calls[0]?.[1]).toMatchObject({ layout: "singleFile", target });
    expect(run.mock.calls[0]?.[1].preserveExisting).toBeUndefined();
  });

  it("keeps databases with trailing dots in separate Windows export folders", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "sales", "sales."], {
      tabler_dev: "a",
      sales: "items",
      "sales.": "items",
    });
    await checkAllOf(user, dialog, "sales");
    await checkAllOf(user, dialog, "sales.");
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    const destination = "/Users/me/Exports";
    vi.spyOn(window, "prompt").mockReturnValue(destination);
    const run = vi.spyOn(ipc.exports, "runTables");

    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());

    expect(run.mock.calls.map(([, request]) => [request.database, request.target])).toEqual([
      [null, `${destination}/tabler_dev`],
      ["sales", `${destination}/sales`],
      ["sales.", `${destination}/sales_2`],
    ]);
  });

  it("lets search matches collapse and keeps Select all on the visible tables", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "blog"], {
      tabler_dev: "a_items",
      blog: "b_items",
    });
    const ui = within(dialog);
    await user.click(await ui.findByRole("checkbox", { name: "a_items" }));
    await user.click(ui.getByRole("button", { name: "Open blog" }));
    expect(await ui.findByRole("checkbox", { name: "b_items" })).not.toBeChecked();
    await user.click(ui.getByRole("button", { name: "Close blog" }));
    expect(ui.queryByRole("list", { name: "Tables of blog" })).not.toBeInTheDocument();

    const search = ui.getByRole("textbox", { name: "Search tables" });
    fireEvent.change(search, { target: { value: "items" } });
    expect(ui.getByRole("list", { name: "Tables of blog" })).toBeInTheDocument();
    await user.click(ui.getByRole("button", { name: "Close blog" }));
    expect(ui.getByRole("button", { name: "Open blog" })).toHaveAttribute("aria-expanded", "false");
    expect(ui.queryByRole("list", { name: "Tables of blog" })).not.toBeInTheDocument();
    await user.click(ui.getByRole("checkbox", { name: "Select all tables" }));
    expect(ui.getByRole("checkbox", { name: "a_items" })).toBeChecked();

    act(() => useLockStore.setState({ status: "locked", lockCount: 1 }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    act(() => useLockStore.setState({ status: "unlocked" }));
    const restored = within(await screen.findByRole("dialog"));
    const restoredSearch = restored.getByRole("textbox", { name: "Search tables" });
    expect(restoredSearch).toHaveValue("items");
    expect(restored.getByRole("button", { name: "Open blog" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    fireEvent.change(restoredSearch, { target: { value: "b_items" } });
    expect(restored.getByRole("button", { name: "Close blog" })).toHaveAttribute(
      "aria-expanded",
      "true",
    );
    expect(restored.getByRole("checkbox", { name: "b_items" })).not.toBeChecked();
    fireEvent.change(restoredSearch, { target: { value: "" } });
    expect(restored.getByRole("button", { name: "Open blog" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
    expect(restored.getByRole("checkbox", { name: "a_items" })).toBeChecked();
  });

  it("customizes per-table names from database, schema and table tokens", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "blog"], { tabler_dev: "a", blog: "b" });
    await checkAllOf(user, dialog, "blog");
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    await user.click(within(dialog).getByRole("button", { name: "Customize" }));
    const customize = await screen.findByRole("dialog", { name: "Customize file name" });
    const pattern = within(customize).getByRole("textbox", { name: "Patterns" });
    await user.clear(pattern);
    fireEvent.change(pattern, {
      target: { value: "{database}{slash}{schema}{underscore}{table}" },
    });
    expect(within(customize).getByLabelText("File name preview")).toHaveTextContent(
      "tabler_dev/public_a",
    );
    await user.click(within(customize).getByRole("button", { name: "OK" }));
    await waitFor(() => expect(dialog).not.toHaveAttribute("aria-hidden", "true"));

    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run.mock.calls.map((call) => call[1].fileNames)).toEqual([
      ["tabler_dev/public_a"],
      ["blog/public_b"],
    ]);
  });

  it.each([
    {
      format: "SQL",
      singleHint: "One script with every table, parents before the tables that reference them",
      databaseHint: "One script per database, with referenced tables first",
      extension: "sql.gz",
    },
    {
      format: "Excel",
      singleHint: "One workbook with a sheet per table",
      databaseHint: "One workbook per database, with a sheet per table",
      extension: "xlsx",
    },
  ])(
    "explains the destination for $format as the selected databases change",
    async ({ format, singleHint, databaseHint, extension }) => {
      const user = userEvent.setup();
      const dialog = await openWith(["tabler_dev", "blog"], { tabler_dev: "users", blog: "posts" });
      const ui = within(dialog);
      await user.click(ui.getByRole("radio", { name: format }));
      if (format === "SQL")
        await user.click(ui.getByRole("checkbox", { name: "Compress the file using Gzip" }));
      expect(ui.getByRole("radio", { name: "One file" })).toBeChecked();
      expect(ui.getByText(singleHint)).toBeVisible();

      await checkAllOf(user, dialog, "blog");
      const perDatabase = await ui.findByRole("radio", { name: "One file per database" });
      expect(perDatabase).toBeChecked();
      expect(ui.getByText(databaseHint)).toBeVisible();
      const perTable = ui.getByRole("radio", { name: "One file per table" });
      await user.click(perTable);
      expect(
        ui.getByText(`One .${extension} file per table in a folder for each database`),
      ).toBeVisible();

      await user.click(ui.getByRole("button", { name: "Close blog" }));
      expect(perTable).toBeChecked();
      expect(perDatabase).toBeVisible();
      await user.click(ui.getByRole("checkbox", { name: "Select all tables of blog" }));
      expect(ui.getByRole("radio", { name: "One file" })).not.toBeChecked();
      expect(perTable).toBeChecked();
      expect(
        ui.getByText(`One .${extension} file per table in the folder you choose`),
      ).toBeVisible();

      await checkAllOf(user, dialog, "blog");
      await user.click(ui.getByRole("radio", { name: "One file per database" }));
      const destination = "/Users/me/Exports";
      const prompt = vi.spyOn(window, "prompt").mockReturnValue(destination);
      const run = vi.spyOn(ipc.exports, "runTables");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(prompt).toHaveBeenCalledWith("Export the tables into folder", expect.any(String));
      expect(run.mock.calls.map(([, request]) => request.layout)).toEqual([
        "singleFile",
        "singleFile",
      ]);
      expect(run.mock.calls.every(([, request]) => request.preserveExisting)).toBe(true);
      const targets = run.mock.calls.map(([, request]) => request.target);
      expect(targets).toHaveLength(2);
      expect(targets[0]).toMatch(`${destination}/tabler_dev_`);
      expect(targets[1]).toMatch(`${destination}/blog_`);
      expect(targets.every((target) => target.endsWith(`.${extension}`))).toBe(true);
    },
  );

  it("gives each database its own file when everything goes into one file", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "$$", "@@"], {
      tabler_dev: "a",
      $$: "b",
      "@@": "c",
    });
    await checkAllOf(user, dialog, "$$");
    await checkAllOf(user, dialog, "@@");
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    await user.click(within(dialog).getByRole("radio", { name: "One file per database" }));
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const targets = run.mock.calls.map((c) => c[1].target);
    expect(targets).toHaveLength(3);
    expect(targets[0]).toMatch(/^\/Users\/me\/Exports\/tabler_dev_\d[\w-]*\.sql$/);
    expect(targets[1]).toMatch(/^\/Users\/me\/Exports\/database_\d[\w-]*\.sql$/);
    expect(targets[2]).toMatch(/^\/Users\/me\/Exports\/database_2_\d[\w-]*\.sql$/);
    expect(new Set(targets).size).toBe(3);
  });

  it("keeps the names of databases that do not collide", async () => {
    const user = userEvent.setup();
    const dialog = await openWith(["tabler_dev", "blog"], { tabler_dev: "a", blog: "b" });
    await checkAllOf(user, dialog, "blog");
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run.mock.calls.map((c) => c[1].target)).toEqual([
      "/Users/me/Exports/tabler_dev",
      "/Users/me/Exports/blog",
    ]);
  });
});
