import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { rowKeys } from "@/features/table-tab/useTableRows";
import {
  ipc,
  type ConnectionInfo,
  type CsvImportReport,
  type CsvPreview,
  type CsvPreviewRequest,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { CsvImportWizard } from "./CsvImportWizard";
import { ImportHost } from "./ImportHost";
import { partialImportKey, rememberPartialImport } from "./partialImports";
import { openImport, useImportStore, type ImportRequest } from "./store";

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn(), message: vi.fn(), warning: vi.fn() },
}));
const guard = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/features/safety/guard", () => ({ guardExecution: guard }));
vi.mock("@tauri-apps/api/window", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => ({ onCloseRequested: async () => () => undefined }),
}));

let info: ConnectionInfo;

async function openWizard(
  file: string,
  kind: "csv" | "json" = "csv",
  windowed = false,
  table: ImportRequest["table"] = { schema: "public", name: "users" },
  checkConnection?: () => Promise<boolean>,
  callbacks?: { onClose: () => void; onNativeReady: (requestClose: NativeFeatureClose) => void },
) {
  info = await ipc.connections.connect("p-local-pg");
  const store = useConnectionsStore.getState();
  store.add(info);
  store.setActive(info.connectionId);
  store.setCurrentSchema(info.connectionId, "public");
  const request: ImportRequest = {
    connectionId: info.connectionId,
    kind,
    table,
  };
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      {windowed ? (
        <CsvImportWizard
          request={request}
          path={file}
          windowed
          onClose={callbacks?.onClose ?? (() => undefined)}
          onNativeReady={callbacks?.onNativeReady}
          checkConnection={checkConnection}
        />
      ) : (
        <ImportHost />
      )}
    </QueryClientProvider>,
  );
  if (!windowed) act(() => openImport(request, file));
  await screen.findByRole("dialog");
  return qc;
}

/** A preview the detection could not split: one column whatever the delimiter. */
function oneColumn(req: CsvPreviewRequest): CsvPreview {
  return {
    path: req.path,
    fileName: "notes.csv",
    size: 20,
    delimiter: req.format.delimiter ?? ",",
    encoding: "utf8",
    columns: [
      { name: "note", detected: { name: "note", ty: "text", precision: null, scale: null } },
    ],
    rows: [["a;b"]],
    sampledRows: 1,
    more: false,
  };
}

function failedImport(rowsImported: number): CsvImportReport {
  return {
    rowsImported,
    rowsRead: 3,
    singleTransaction: rowsImported === 0,
    createdTable: false,
    cancelled: false,
    failure: { message: "Invalid field", detail: null, firstRow: 3, lastRow: 3, line: 4 },
    rowsSkipped: 0,
    skipped: [],
    notes: [],
    durationMs: 1,
  };
}

function mockWindowsPreview(kind: "csv" | "json", resolvedPaths: Record<string, string>) {
  const pathsFor = (path: string) => ({
    path: resolvedPaths[path] ?? path,
    fileName: path.split(/[\\/]/).at(-1) ?? path,
  });
  // Use the browser mock's fixture rows while substituting the native file path result.
  if (kind === "csv") {
    const preview = ipc.imports.previewCsv;
    vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (request) => ({
      ...(await preview({ ...request, path: "/Downloads/users.csv" })),
      ...pathsFor(request.path),
    }));
  } else {
    const preview = ipc.imports.previewJson;
    vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => ({
      ...(await preview({ ...request, path: "/Downloads/users.json" })),
      ...pathsFor(request.path),
    }));
  }
}

beforeAll(() => {
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
});

beforeEach(() => {
  localStorage.clear();
  useImportStore.setState({ request: null, path: null, session: 0 });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useDatabaseSwitchStore.setState({ pending: {} });
  guard.mockReset().mockResolvedValue(true);
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPrefsForTests();
});

it.each([false, true])(
  "updates CSV controls and mapping options when the language changes (windowed %s)",
  async (windowed) => {
    await openWizard("/Downloads/users.csv", "csv", windowed);
    await screen.findByText("user0@example.com");
    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    expect(screen.getByRole("heading", { name: "Impor CSV" })).toBeInTheDocument();
    expect(screen.getByRole("group", { name: "Opsi impor" })).toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Pratinjau berkas" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Batal" })).toBeInTheDocument();
    const strategy = screen.getByRole("combobox", { name: "Strategi pencocokan" });
    fireEvent.keyDown(strategy, { key: "Enter" });
    expect(
      await screen.findByRole("option", { name: "Cocokkan kolom berdasarkan urutan" }),
    ).toBeInTheDocument();
    fireEvent.keyDown(
      await screen.findByRole("option", { name: "Cocokkan kolom berdasarkan urutan" }),
      { key: "Enter" },
    );
    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "en-US" }));
    expect(screen.getByRole("combobox", { name: "Matching strategy" })).toHaveTextContent(
      "Match Columns by Order",
    );
  },
);

it("localizes the partial JSON import warning and restart confirmation", async () => {
  const run = vi.spyOn(ipc.imports, "json").mockResolvedValueOnce(failedImport(2));
  await openWizard("/Downloads/users.json", "json", true);
  await screen.findByText("user0@example.com");
  fireEvent.click(screen.getByRole("button", { name: /^Import/ }));
  await screen.findByRole("alert");
  act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
  expect(screen.getByRole("alert")).toHaveTextContent(
    "2 baris dari batch sebelumnya tetap tersimpan.",
  );
  fireEvent.click(screen.getByRole("button", { name: /^Mulai ulang impor…/ }));
  const confirmation = await screen.findByRole("alertdialog", { name: "Mulai ulang impor?" });
  expect(confirmation).toHaveTextContent(/2 baris.*menggandakan baris/);
  fireEvent.click(within(confirmation).getByRole("button", { name: "Batal" }));
  await waitFor(() => expect(confirmation).not.toBeInTheDocument());
  expect(run).toHaveBeenCalledOnce();
});

it.each([false, true])(
  "keeps actions outside the scrolling import panels (windowed %s)",
  async (windowed) => {
    await openWizard("/Downloads/users.csv", "csv", windowed);
    const dialog = screen.getByRole("dialog");
    const controls = within(dialog).getByRole("group", { name: "Import options" });
    const preview = within(dialog).getByRole("region", { name: "File preview" });
    const cancel = within(dialog).getByRole("button", { name: "Cancel" });
    const submit = within(dialog).getByRole("button", { name: /^Import/ });
    await waitFor(() => expect(submit).toBeEnabled());

    expect(dialog).toHaveClass("overflow-hidden");
    expect(controls).toHaveClass("min-h-0", "overflow-y-auto");
    expect(preview).toHaveClass("min-h-[min(10rem,25dvh)]", "overflow-auto");
    const footer = cancel.closest<HTMLElement>('[data-slot="dialog-footer"]');
    expect(footer).toHaveClass("shrink-0");
    expect(footer).toContainElement(submit);
    expect(controls).not.toContainElement(footer);
    expect(preview).not.toContainElement(footer);
  },
);

it("defaults unmatched CSV headers to Do not import and disables Import", async () => {
  vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (request) => ({
    path: request.path,
    fileName: "unmatched.csv",
    size: 48,
    delimiter: ",",
    encoding: "utf8",
    columns: ["source_email", "source_name", "source_role"].map((name) => ({
      name,
      detected: { name, ty: "text", precision: null, scale: null },
    })),
    rows: [["qa@example.invalid", "Tabler QA", "viewer"]],
    sampledRows: 1,
    more: false,
  }));
  await openWizard("/Downloads/unmatched.csv");
  await screen.findByText(/CSV 3 columns, table \d+ columns, matched 0 columns/);

  for (const index of [1, 2, 3]) {
    expect(screen.getByRole("combobox", { name: `Target of column ${index}` })).toHaveTextContent(
      "Do not import",
    );
  }
  expect(screen.getByRole("button", { name: /^Import/ })).toBeDisabled();
  expect(
    screen.getByText(/CSV 3 columns, table \d+ columns, matched 0 columns/),
  ).toBeInTheDocument();
});

it.each([
  { decision: "status", target: "status" },
  { decision: "Do not import", target: null },
])("requires a decision for an ambiguous CSV header ($decision)", async ({ decision, target }) => {
  const readTable = ipc.schema.table;
  vi.spyOn(ipc.schema, "table").mockImplementation(async (connectionId, table, refresh) => {
    const result = await readTable(connectionId, table, refresh);
    return {
      ...result,
      columns: ["Status", "status", "id"].map((name, index) => ({
        ...result.columns[index]!,
        name,
      })),
    };
  });
  const readPreview = ipc.imports.previewCsv;
  vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (request) => {
    const result = await readPreview(request);
    return {
      ...result,
      columns: ["STATUS", "id"].map((name, index) => ({ ...result.columns[index]!, name })),
      rows: [["active", "42"]],
    };
  });
  const run = vi.spyOn(ipc.imports, "csv").mockRejectedValue(new Error("Import intercepted"));
  await openWizard("/Downloads/users.csv");
  const importButton = screen.getByRole("button", { name: /^Import/ });
  await waitFor(() => expect(importButton).toBeEnabled());
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Matching strategy" }), { key: "Enter" });
  fireEvent.keyDown(
    await screen.findByRole("option", { name: "Match Columns by Name – Case insensitive" }),
    { key: "Enter" },
  );

  const firstTarget = screen.getByRole("combobox", { name: "Target of column 1" });
  expect(firstTarget).toHaveAttribute("aria-invalid", "true");
  expect(firstTarget).toHaveTextContent("Choose a target");
  expect(screen.getByRole("alert")).toHaveTextContent(
    "Some headers match multiple destination columns",
  );
  expect(importButton).toBeDisabled();
  fireEvent.click(importButton);
  expect(guard).not.toHaveBeenCalled();
  expect(run).not.toHaveBeenCalled();

  fireEvent.keyDown(firstTarget, { key: "Enter" });
  fireEvent.keyDown(await screen.findByRole("option", { name: decision }), {
    key: "Enter",
  });
  expect(firstTarget).not.toHaveAttribute("aria-invalid", "true");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(importButton).toBeEnabled();
  fireEvent.click(importButton);
  await waitFor(() => expect(run).toHaveBeenCalledOnce());
  expect(run.mock.calls[0]![1].mapping).toEqual([target, "id"]);
});

describe("restarting a failed import", () => {
  it.each(["csv", "json"] as const)(
    "reports the destination a canceled %s import created before writing any rows",
    async (kind) => {
      const name = "retained_empty_table";
      const report = {
        ...failedImport(0),
        rowsRead: 0,
        createdTable: true,
        cancelled: true,
        failure: null,
      };
      let finish!: (result: CsvImportReport) => void;
      const importing = new Promise<CsvImportReport>((resolve) => (finish = resolve));
      const run = vi.spyOn(ipc.imports, kind).mockReturnValueOnce(importing);
      const cancel = vi.spyOn(ipc.imports, "cancel").mockResolvedValue(undefined);
      const messagesBefore = vi.mocked(toast.message).mock.calls.length;
      const qc = await openWizard(`/Users/me/Downloads/users.${kind}`, kind);
      const invalidate = vi.spyOn(qc, "invalidateQueries");
      fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
      fireEvent.change(screen.getByRole("textbox", { name: "New table name" }), {
        target: { value: name },
      });
      const start = screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());

      try {
        fireEvent.click(start);
        fireEvent.click(await screen.findByRole("button", { name: "Cancel Import" }));
        await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        await act(async () => finish(report));

        const outcome = await screen.findByRole("dialog", {
          name: `${kind.toUpperCase()} Import Report`,
        });
        expect(outcome).toHaveTextContent("Import canceled");
        expect(outcome).toHaveTextContent(/no rows were imported/i);
        expect(outcome).toHaveTextContent(/destination table was created and still exists/i);
        expect(outcome).toHaveTextContent(name);
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ["tables", info.connectionId] });
        expect(vi.mocked(toast.message).mock.calls.slice(messagesBefore)).not.toContainEqual([
          "Import canceled",
          { description: "Nothing was imported." },
        ]);
        expect(run).toHaveBeenCalledOnce();

        fireEvent.click(within(outcome).getByRole("button", { name: "Done" }));
        await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        expect(run).toHaveBeenCalledOnce();
      } finally {
        await act(async () => finish(report));
      }
    },
  );

  it.each([
    { kind: "csv", windowed: false },
    { kind: "json", windowed: true },
  ] as const)(
    "retries the destination table list in the $kind wizard",
    async ({ kind, windowed }) => {
      const user = userEvent.setup();
      const readTables = ipc.schema.tables;
      let finishRetry!: () => void;
      const pending = new Promise<void>((resolve) => (finishRetry = resolve));
      const inventory = vi
        .spyOn(ipc.schema, "tables")
        .mockRejectedValueOnce(new Error("Could not read the destination tables"))
        .mockRejectedValueOnce(new Error("The table list is still unavailable"))
        .mockImplementationOnce(async (connectionId, schema) => {
          await pending;
          return (await readTables(connectionId, schema)).filter(({ name }) => name === "users");
        });

      try {
        await openWizard(`/Downloads/users.${kind}`, kind, windowed, null);
        const preview = await screen.findByText("user0@example.com");
        const importButton = screen.getByRole("button", { name: /^Import/ });
        expect(importButton).toBeDisabled();
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Could not read the destination tables",
        );
        const strategy = screen.getByRole("combobox", { name: "Matching strategy" });
        fireEvent.keyDown(strategy, { key: "Enter" });
        fireEvent.keyDown(await screen.findByRole("option", { name: "Match Columns by Order" }), {
          key: "Enter",
        });
        await waitFor(() => expect(strategy).toHaveFocus());
        const retry = screen.getByRole("button", { name: "Retry Table List" });
        retry.focus();
        await user.keyboard("{Enter}");
        expect(await screen.findByText("The table list is still unavailable")).toBeInTheDocument();
        expect(retry).toHaveFocus();

        await user.keyboard("{Enter}");
        await waitFor(() => expect(retry).toHaveAttribute("aria-disabled", "true"));
        expect(retry).toHaveFocus();
        await user.keyboard("{Enter}");
        expect(inventory).toHaveBeenCalledTimes(3);
        expect(importButton).toBeDisabled();
        if (windowed) strategy.focus();

        await act(async () => finishRetry());
        await waitFor(() => expect(importButton).toBeEnabled());
        const destination = screen.getByRole("combobox", { name: "Table" });
        expect(destination).toHaveTextContent("users");
        expect(windowed ? strategy : destination).toHaveFocus();
        expect(strategy).toHaveTextContent("Match Columns by Order");
        expect(preview).toBeInTheDocument();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(guard).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishRetry());
      }
    },
  );

  it("focuses the new table name when a recovered inventory is empty", async () => {
    const user = userEvent.setup();
    vi.spyOn(ipc.schema, "tables")
      .mockRejectedValueOnce(new Error("Could not read the destination tables"))
      .mockResolvedValueOnce([]);
    await openWizard("/Downloads/users.csv", "csv", false, null);
    const retry = await screen.findByRole("button", { name: "Retry Table List" });
    retry.focus();
    await user.keyboard("{Enter}");

    const name = await screen.findByRole("textbox", { name: "New table name" });
    expect(name).toHaveValue("users");
    expect(name).toHaveFocus();
  });

  it.each(["csv", "json"] as const)(
    "confirms before re-reading a partially imported %s and preserves the draft on cancel",
    async (kind) => {
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockResolvedValueOnce(failedImport(2))
        .mockResolvedValue(failedImport(0));
      await openWizard(`/Users/me/Downloads/users.${kind}`, kind, kind === "json");
      await screen.findByText("user0@example.com");
      const mapping = () => screen.getByRole("combobox", { name: "Target of column 1" });
      fireEvent.keyDown(mapping(), { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });
      fireEvent.click(screen.getByRole("button", { name: /^Import/ }));
      expect(await screen.findByRole("alert")).toHaveTextContent(/2 rows .* stay imported/);
      const key = { key: "Enter", ctrlKey: true };
      fireEvent.keyDown(screen.getByRole("dialog"), key);
      const confirmation = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(confirmation).toHaveTextContent(/2 rows.*from the beginning.*duplicate/i);
      expect(within(confirmation).getByRole("button", { name: "Cancel" })).toHaveFocus();
      expect(fireEvent.keyDown(confirmation, { ...key, repeat: true })).toBe(false);
      expect(fireEvent.keyDown(confirmation, key)).toBe(false);
      expect(run).toHaveBeenCalledOnce();

      fireEvent.click(within(confirmation).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(confirmation).not.toBeInTheDocument());
      expect(mapping()).toHaveTextContent("email");
      expect(screen.getByRole("alert")).toHaveTextContent(/2 rows .* stay imported/);
      const restart = screen.getByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(restart).toHaveFocus());
      expect(run).toHaveBeenCalledOnce();

      // Declining Safe Mode after the explicit restart also leaves the first result intact.
      guard.mockResolvedValueOnce(false);
      fireEvent.click(restart);
      const declined = await screen.findByRole("alertdialog", { name: "Restart import?" });
      fireEvent.click(within(declined).getByRole("button", { name: "Restart Import" }));
      await waitFor(() => expect(declined).not.toBeInTheDocument());
      await waitFor(() => expect(restart).toBeEnabled());
      expect(run).toHaveBeenCalledOnce();
      expect(screen.getByRole("alert")).toHaveTextContent(/2 rows .* stay imported/);

      guard.mockRejectedValueOnce(new Error("Safe Mode is unavailable"));
      fireEvent.click(restart);
      const rejected = await screen.findByRole("alertdialog", { name: "Restart import?" });
      fireEvent.click(within(rejected).getByRole("button", { name: "Restart Import" }));
      await waitFor(() => expect(rejected).not.toBeInTheDocument());
      expect(screen.getByRole("alert")).toHaveTextContent(
        /Safe Mode is unavailable.*2 rows .* stay imported/,
      );
      expect(run).toHaveBeenCalledOnce();

      fireEvent.click(restart);
      const prompt = await screen.findByRole("alertdialog", { name: "Restart import?" });
      const approve = within(prompt).getByRole("button", { name: "Restart Import" });
      fireEvent.click(approve);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.lastCall?.[1]).toMatchObject({ mapping: run.mock.calls[0]?.[1].mapping });

      // The previous committed rows still matter if the second attempt wrote none.
      const again = await screen.findByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(again).toBeEnabled());
      fireEvent.keyDown(again, key);
      expect(await screen.findByRole("alertdialog", { name: "Restart import?" })).toHaveTextContent(
        /2 rows/,
      );
      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["failure", "cancellation"] as const)(
    "offers a guarded restart after reopening a partial %s",
    async (outcome) => {
      const kind = outcome === "failure" ? "csv" : "json";
      const path = `/Users/me/Downloads/users.${kind}`;
      let finish!: (report: CsvImportReport) => void;
      const pending = new Promise<CsvImportReport>((resolve) => (finish = resolve));
      const run = vi.spyOn(ipc.imports, kind).mockReturnValueOnce(pending);
      const cancel = vi.spyOn(ipc.imports, "cancel").mockResolvedValue(undefined);
      await openWizard(path, kind);
      const importButton = await screen.findByRole("button", { name: /^Import/ });
      await waitFor(() => expect(importButton).toBeEnabled());
      fireEvent.click(importButton);
      const cancelImport = await screen.findByRole("button", { name: "Cancel Import" });
      if (outcome === "cancellation") {
        fireEvent.click(cancelImport);
        await waitFor(() => expect(cancel).toHaveBeenCalledOnce());
      }
      await act(async () =>
        finish(
          outcome === "cancellation"
            ? { ...failedImport(2), cancelled: true, failure: null }
            : failedImport(2),
        ),
      );
      if (outcome === "failure") fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      else {
        expect(await screen.findByRole("status")).toHaveTextContent("Import canceled");
        expect(screen.getByRole("status")).toHaveTextContent(/2 rows .* stay imported/);
        expect(screen.getByRole("button", { name: /^Restart Import/ })).toBeEnabled();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      cleanup();

      // A new native-wizard component and connection ID read the saved outcome for the profile.
      await openWizard(path, kind, true);
      const restart = await screen.findByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(restart).toBeEnabled());
      expect(screen.getByRole("status")).toHaveTextContent("An earlier attempt committed 2 rows");
      fireEvent.keyDown(restart, { key: "Enter", ctrlKey: true });
      expect(await screen.findByRole("alertdialog", { name: "Restart import?" })).toHaveTextContent(
        /2 rows/,
      );
      expect(run).toHaveBeenCalledOnce();
      cleanup();

      await openWizard(`/Users/me/Downloads/users-other.${kind}`, kind, true);
      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());
      expect(screen.queryByRole("button", { name: /^Restart Import/ })).not.toBeInTheDocument();
      cleanup();

      await openWizard(path, kind, true, { schema: "public", name: "posts" });
      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());
      expect(screen.queryByRole("button", { name: /^Restart Import/ })).not.toBeInTheDocument();
      expect(run).toHaveBeenCalledOnce();
    },
  );

  it.each([
    { kind: "csv", cancelled: false },
    { kind: "json", cancelled: false },
    { kind: "csv", cancelled: true },
    { kind: "json", cancelled: true },
  ] as const)(
    "restarts a partial $kind import into the table it already created (canceled: $cancelled)",
    async ({ kind, cancelled }) => {
      const user = userEvent.setup();
      const users = { schema: "public", name: "users" };
      const created = { ...users, name: "retry_import_users" };
      let finishMetadata!: () => void;
      const readingMetadata = new Promise<void>((resolve) => (finishMetadata = resolve));
      let finishImport!: (report: CsvImportReport) => void;
      const importing = new Promise<CsvImportReport>((resolve) => (finishImport = resolve));
      const readTable = ipc.schema.table;
      const metadata = vi.spyOn(ipc.schema, "table").mockImplementation(async (id, table) => {
        if (table.name !== created.name) return readTable(id, table);
        await readingMetadata;
        const previous = await readTable(id, users);
        return {
          ...previous,
          table: created,
          columns: previous.columns
            .filter((column) => column.name !== "email")
            .map((column) => (column.name === "id" ? { ...column, name: "custom_id" } : column)),
        };
      });
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockReturnValueOnce(importing)
        .mockResolvedValueOnce(failedImport(0));
      const preview = vi.spyOn(ipc.imports, kind === "csv" ? "previewCsv" : "previewJson");

      const file = `/Users/me/Downloads/users.${kind}`;
      await openWizard(file, kind, kind === "json", users);
      const insertOption = screen.getByRole("combobox", { name: "Insert option" });
      fireEvent.keyDown(insertOption, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "UPDATE ON DUPLICATE" }), {
        key: "Enter",
      });
      const create = screen.getByRole("checkbox", { name: "Create new table" });
      fireEvent.click(create);
      fireEvent.change(screen.getByRole("textbox", { name: "New table name" }), {
        target: { value: created.name },
      });
      fireEvent.change(await screen.findByRole("textbox", { name: "Name of column 1" }), {
        target: { value: "custom_id" },
      });
      fireEvent.click(screen.getByRole("checkbox", { name: "Import column 2" }));
      const start = screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());
      start.focus();
      await user.keyboard("{Enter}");
      await screen.findByRole("button", { name: "Cancel Import" });
      expect(start).not.toBeInTheDocument();
      screen.getByRole("dialog").focus();
      if (cancelled) {
        vi.spyOn(ipc.imports, "cancel").mockResolvedValue(undefined);
        fireEvent.click(screen.getByRole("button", { name: "Cancel Import" }));
      }
      await act(async () =>
        finishImport({
          ...failedImport(2),
          createdTable: true,
          ...(cancelled && { cancelled: true, failure: null }),
        }),
      );

      const failure = await screen.findByRole(cancelled ? "status" : "alert");
      if (cancelled) expect(failure).toHaveTextContent("Import canceled");
      expect(failure).toHaveTextContent(/2 rows .* stay imported/);
      expect(failure).toHaveTextContent(
        "The destination table was created and is selected for retry",
      );
      expect(run.mock.calls[0]?.[1].target).toMatchObject({ kind: "create", table: created });
      expect(run.mock.calls[0]?.[1].mapping.slice(0, 2)).toEqual(["custom_id", null]);
      expect(create).not.toBeChecked();
      expect(screen.getByRole("combobox", { name: "Table" })).toHaveTextContent(created.name);
      await waitFor(() => expect(metadata).toHaveBeenCalledWith(info.connectionId, created, true));
      const restart = screen.getByRole("button", { name: /^Restart Import/ });
      expect(restart).toBeDisabled();
      const cancel = screen.getByRole("button", { name: "Cancel" });
      if (kind === "json") cancel.focus();
      await act(async () => finishMetadata());
      await waitFor(() => expect(restart).toBeEnabled());
      expect(kind === "csv" ? restart : cancel).toHaveFocus();
      expect(screen.getByRole("combobox", { name: "Target of column 1" })).toHaveTextContent(
        "custom_id",
      );
      expect(screen.getByRole("combobox", { name: "Target of column 2" })).toHaveTextContent(
        "Do not import",
      );
      expect(insertOption).toHaveTextContent("STOP ON ERROR");
      if (kind === "csv") {
        expect(fireEvent.keyDown(restart, { key: "Enter", repeat: true })).toBe(false);
        expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
        await user.keyboard("{Enter}");
      } else {
        await user.click(restart);
      }
      let confirmation = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(confirmation).toHaveTextContent(/2 rows/);
      expect(run).toHaveBeenCalledOnce();
      await user.click(within(confirmation).getByRole("button", { name: "Cancel" }));

      const readCount = preview.mock.calls.length;
      await user.click(screen.getByRole("button", { name: "Refresh Preview" }));
      await waitFor(() => expect(preview).toHaveBeenCalledTimes(readCount + 1));
      expect(preview).toHaveBeenLastCalledWith(
        kind === "csv"
          ? { path: file, format: { delimiter: ",", encoding: "utf8", header: true, quote: '"' } }
          : { path: file, encoding: "utf8" },
      );
      expect(run).toHaveBeenCalledOnce();
      expect(guard).toHaveBeenCalledOnce();
      expect(screen.queryByText(/Invalid field/)).not.toBeInTheDocument();
      expect(screen.getByText("An earlier attempt committed 2 rows to this table.")).toBeVisible();
      const repairedRestart = screen.getByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(repairedRestart).toBeEnabled());
      expect(screen.getByRole("combobox", { name: "Table" })).toHaveTextContent(created.name);
      expect(screen.getByRole("combobox", { name: "Target of column 1" })).toHaveTextContent(
        "custom_id",
      );
      expect(screen.getByRole("combobox", { name: "Target of column 2" })).toHaveTextContent(
        "Do not import",
      );
      await user.click(repairedRestart);
      confirmation = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(confirmation).toHaveTextContent(/2 rows/);
      expect(run).toHaveBeenCalledOnce();
      fireEvent.click(within(confirmation).getByRole("button", { name: "Restart Import" }));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(guard).toHaveBeenCalledTimes(2);
      expect(run.mock.lastCall?.[1]).toMatchObject({
        target: { kind: "existing", table: created },
        mapping: run.mock.calls[0]?.[1].mapping,
        mode: "stopOnError",
      });
    },
  );

  it.each(["csv", "json"] as const)(
    "requires restart confirmation for a Windows alias of a partially imported %s",
    async (kind) => {
      const path = `C:\\Fixtures\\users.${kind}`;
      const alias = `c:/Fixtures/./USERS.${kind.toUpperCase()}`;
      const resolved = `\\\\?\\${path}`;
      const otherPath = `C:\\Fixtures\\users-other.${kind}`;
      mockWindowsPreview(kind, { [path]: resolved, [alias]: resolved });
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockResolvedValueOnce(failedImport(2))
        .mockResolvedValue(failedImport(0));

      await openWizard(path, kind);
      const start = await screen.findByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());
      fireEvent.click(start);
      expect(await screen.findByRole("alert")).toHaveTextContent(/2 rows .* stay imported/);
      expect(run.mock.calls[0]?.[1].path).toBe(path);
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      cleanup();

      await openWizard(alias, kind, true);
      const restart = await screen.findByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(restart).toBeEnabled());
      expect(screen.getByText(`USERS.${kind.toUpperCase()}`)).toHaveAttribute("title", alias);
      fireEvent.click(restart);
      const confirm = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(confirm).toHaveTextContent(/2 rows/);
      expect(run).toHaveBeenCalledOnce();
      fireEvent.click(within(confirm).getByRole("button", { name: "Restart Import" }));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.lastCall?.[1].path).toBe(alias);
      cleanup();

      await openWizard(otherPath, kind, true);
      const ordinary = await screen.findByRole("button", { name: /^Import/ });
      await waitFor(() => expect(ordinary).toBeEnabled());
      fireEvent.click(ordinary);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(3));
      expect(run.mock.lastCall?.[1].path).toBe(otherPath);
      expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    },
  );

  it.each([
    { catalogMode: "lowercase", canonicalName: "retry_import_users", otherName: "other_users" },
    {
      catalogMode: "case-sensitive",
      canonicalName: "Retry_Import_Users",
      otherName: "retry_import_users",
    },
  ])(
    "keeps a partial MySQL restart tied to its authoritative $catalogMode table",
    async ({ canonicalName, otherName }) => {
      const file = "C:/Fixtures/users.csv";
      const connect = ipc.connections.connect;
      const pg = await connect("p-local-pg");
      const mysql = await connect("p-shop-mysql");
      const schema = mysql.currentDatabase!;
      const original = { schema, name: "users" };
      const requested = { schema, name: "Retry_Import_Users" };
      const canonicalTarget = { schema, name: canonicalName };
      const unrelatedTarget = { schema, name: otherName };
      const fallback = await ipc.schema.table(pg.connectionId, { ...original, schema: "public" });
      let tableCreated = false;

      vi.spyOn(ipc.connections, "connect").mockImplementation(() => connect("p-shop-mysql"));
      vi.spyOn(ipc.schema, "table").mockImplementation(async (_connectionId, table) => ({
        ...fallback,
        table,
      }));
      vi.spyOn(ipc.schema, "tables").mockImplementation(async () =>
        [original, unrelatedTarget, ...(tableCreated ? [canonicalTarget] : [])].map((table) => ({
          ...table,
          kind: "table",
          rowEstimate: null,
          sizeBytes: null,
          comment: null,
        })),
      );
      const partialReport = { ...failedImport(2), createdTable: true, canonicalTarget };
      const run = vi
        .spyOn(ipc.imports, "csv")
        .mockImplementationOnce(async () => {
          tableCreated = true;
          return partialReport;
        })
        .mockResolvedValue(failedImport(0));

      mockWindowsPreview("csv", { [file]: file });
      await openWizard(file, "csv", false, original);
      await screen.findByText("user0@example.com");
      fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
      fireEvent.change(screen.getByRole("textbox", { name: "New table name" }), {
        target: { value: requested.name },
      });
      const start = screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());
      fireEvent.click(start);
      expect(await screen.findByRole("alert")).toHaveTextContent("2 rows");
      expect(run.mock.calls[0]?.[1].target).toMatchObject({ kind: "create", table: requested });
      await waitFor(() =>
        expect(screen.getByRole("button", { name: /^Restart Import/ })).toBeEnabled(),
      );
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      cleanup();

      await openWizard(file, "csv", true, canonicalTarget);
      const restart = screen.getByRole("button", { name: /^(Restart )?Import/ });
      await waitFor(() => expect(restart).toBeEnabled());
      expect(screen.getByRole("combobox", { name: "Table" })).toHaveTextContent(canonicalName);
      expect(restart).toHaveAccessibleName(/^Restart Import/);
      fireEvent.click(restart);
      const canceled = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(canceled).toHaveTextContent(/2 rows/);
      expect(run).toHaveBeenCalledOnce();
      fireEvent.click(within(canceled).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(canceled).not.toBeInTheDocument());
      expect(run).toHaveBeenCalledOnce();
      expect(screen.getByRole("combobox", { name: "Table" })).toHaveTextContent(canonicalName);

      fireEvent.click(restart);
      const confirmed = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(confirmed).toHaveTextContent(/2 rows/);
      fireEvent.click(within(confirmed).getByRole("button", { name: "Restart Import" }));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.calls[1]?.[1]).toMatchObject({
        path: file,
        target: { kind: "existing", table: canonicalTarget },
      });
      cleanup();

      await openWizard(file, "csv", true, unrelatedTarget);
      const ordinary = screen.getByRole("button", { name: /^(Restart )?Import/ });
      await waitFor(() => expect(ordinary).toBeEnabled());
      expect(screen.getByRole("combobox", { name: "Table" })).toHaveTextContent(otherName);
      expect(ordinary).toHaveAccessibleName(/^Import/);
      expect(screen.queryByText(/An earlier attempt committed/)).not.toBeInTheDocument();
      expect(run).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["resolved", "picked"] as const)(
    "rechecks other windows' partial outcomes under the %s path after Safe Mode approval",
    async (recordPath) => {
      const path = "c:/Fixtures/./users.csv";
      const resolved = "\\\\?\\C:\\Fixtures\\users.csv";
      const table = { schema: "public", name: "users" };
      mockWindowsPreview("csv", { [path]: resolved });
      let approve!: (allowed: boolean) => void;
      guard.mockReturnValueOnce(new Promise<boolean>((resolve) => (approve = resolve)));
      const run = vi.spyOn(ipc.imports, "csv");
      await openWizard(path, "csv", false, table);
      const button = await screen.findByRole("button", { name: /^Import/ });
      await waitFor(() => expect(button).toBeEnabled());
      fireEvent.click(button);
      await waitFor(() => expect(guard).toHaveBeenCalledOnce());
      // Storage reads must work before the notice from another WebView has arrived.
      const source = recordPath === "resolved" ? resolved : path;
      rememberPartialImport(
        partialImportKey("csv", source, info.profileId, info.currentDatabase, table),
        2,
      );
      await act(async () => approve(true));
      expect(await screen.findByRole("alertdialog", { name: "Restart import?" })).toHaveTextContent(
        /2 rows/,
      );
      expect(run).not.toHaveBeenCalled();
    },
  );

  it.each(["csv", "json"] as const)(
    "rechecks a newer partial %s outcome even when the committed row count is unchanged",
    async (kind) => {
      const path = `/Downloads/users.${kind}`;
      const table = { schema: "public", name: "users" };
      const run = vi.spyOn(ipc.imports, kind).mockResolvedValue(failedImport(2));
      await openWizard(path, kind, kind === "json", table);
      const start = screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());
      fireEvent.click(start);
      const restart = await screen.findByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(restart).toBeEnabled());
      const findReview = () => screen.findByRole("alertdialog", { name: "Restart import?" });
      const confirm = (review: HTMLElement) =>
        fireEvent.click(within(review).getByRole("button", { name: "Restart Import" }));
      const key = partialImportKey(kind, path, info.profileId, info.currentDatabase, table);

      fireEvent.click(restart);
      const firstReview = await findReview();
      expect(firstReview).toHaveTextContent(/2 rows/);
      // Another wizard wrote the same number of rows after this review opened.
      rememberPartialImport(key, 2);
      confirm(firstReview);
      expect(await findReview()).toHaveTextContent("A newer import attempt committed 2 rows");
      expect(guard).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();

      let approve!: (allowed: boolean) => void;
      guard.mockReturnValueOnce(new Promise<boolean>((resolve) => (approve = resolve)));
      confirm(await findReview());
      expect(guard).toHaveBeenCalledTimes(2);
      rememberPartialImport(key, 2);
      await act(async () => approve(true));

      const latestReview = await findReview();
      expect(latestReview).toHaveTextContent("A newer import attempt committed 2 rows");
      expect(run).toHaveBeenCalledOnce();
      confirm(latestReview);
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(guard).toHaveBeenCalledTimes(3);
    },
  );

  it.each(["csv", "json"] as const)(
    "rechecks a changed partial %s outcome under the picked alias while keeping the draft",
    async (kind) => {
      const path = `c:/Fixtures/./USERS.${kind.toUpperCase()}`;
      const resolved = `\\\\?\\C:\\Fixtures\\users.${kind}`;
      const table = { schema: "public", name: "users" };
      mockWindowsPreview(kind, { [path]: resolved });
      const run = vi.spyOn(ipc.imports, kind).mockResolvedValue(failedImport(2));
      await openWizard(path, kind, kind === "json", table);
      const firstColumn = await screen.findByRole("combobox", { name: "Target of column 1" });
      fireEvent.keyDown(firstColumn, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });
      expect(firstColumn).toHaveTextContent("email");

      // Distinct records can land in the same millisecond under the resolved and picked paths.
      vi.spyOn(Date, "now").mockReturnValue(Date.now());
      const start = screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(start).toBeEnabled());
      fireEvent.click(start);
      const restart = await screen.findByRole("button", { name: /^Restart Import/ });
      await waitFor(() => expect(restart).toBeEnabled());

      let approve!: (allowed: boolean) => void;
      guard.mockReturnValueOnce(new Promise<boolean>((resolve) => (approve = resolve)));
      fireEvent.click(restart);
      const prior = await screen.findByRole("alertdialog", { name: "Restart import?" });
      fireEvent.click(within(prior).getByRole("button", { name: "Restart Import" }));
      expect(guard).toHaveBeenCalledTimes(2);

      rememberPartialImport(
        partialImportKey(kind, path, info.profileId, info.currentDatabase, table),
        2,
      );
      await act(async () => approve(true));
      const updated = await screen.findByRole("alertdialog", { name: "Restart import?" });
      expect(updated).toHaveTextContent("A newer import attempt committed 2 rows");
      expect(run).toHaveBeenCalledOnce();
      fireEvent.click(within(updated).getByRole("button", { name: "Restart Import" }));

      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      const initial = run.mock.calls[0]![1];
      expect(initial.mapping[0]).toBe("email");
      expect(run.mock.lastCall?.[1]).toMatchObject({
        path,
        target: initial.target,
        sourceRevision: initial.sourceRevision,
        mapping: initial.mapping,
      });
    },
  );

  it.each([
    { kind: "csv", moveFocus: false },
    { kind: "json", moveFocus: false },
    { kind: "json", moveFocus: true },
  ] as const)(
    "returns keyboard focus after a failed $kind import only when focus was lost (move focus $moveFocus)",
    async ({ kind, moveFocus }) => {
      const user = userEvent.setup();
      let finish!: (report: CsvImportReport) => void;
      const pending = new Promise<CsvImportReport>((resolve) => (finish = resolve));
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockReturnValueOnce(pending)
        .mockResolvedValue(failedImport(0));
      await openWizard(`/Users/me/Downloads/users.${kind}`, kind, kind === "json");
      const importButton = () => screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(importButton()).toBeEnabled());

      try {
        importButton().focus();
        await user.keyboard("{Enter}");
        await screen.findByRole("button", { name: "Cancel Import" });
        const preview = screen.getByRole("region", { name: "File preview" });
        if (moveFocus) preview.focus();
        await act(async () => finish(failedImport(0)));
        expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was imported.");
        if (moveFocus) {
          expect(preview).toHaveFocus();
          expect(run).toHaveBeenCalledOnce();
          return;
        }
        expect(importButton()).toHaveFocus();

        expect(fireEvent.keyDown(importButton(), { key: "Enter", repeat: true })).toBe(false);
        expect(run).toHaveBeenCalledOnce();
        await user.keyboard("{Enter}");
        expect(run).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[1]?.[1]).toMatchObject({
          path: run.mock.calls[0]?.[1].path,
          target: run.mock.calls[0]?.[1].target,
          mapping: run.mock.calls[0]?.[1].mapping,
        });
      } finally {
        await act(async () => finish(failedImport(0)));
      }
    },
  );

  it("retries directly when no attempt has committed rows", async () => {
    const run = vi.spyOn(ipc.imports, "csv").mockResolvedValue(failedImport(0));
    await openWizard("/Users/me/Downloads/users.csv");
    const button = await screen.findByRole("button", { name: /^Import/ });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was imported.");
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.keyDown(button, { key: "Enter", ctrlKey: true });
    await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });
});

it.each([
  { kind: "csv", windowed: false },
  { kind: "json", windowed: true },
] as const)(
  "returns keyboard focus for another $kind preview retry",
  async ({ kind, windowed }) => {
    const user = userEvent.setup();
    let rejectRetry!: (error: Error) => void;
    const held = new Promise<never>((_resolve, reject) => (rejectRetry = reject));
    const initialError = new Error("The selected file is not ready");
    const retryError = new Error("The selected file is still not ready");
    const preview =
      kind === "csv" ? vi.spyOn(ipc.imports, "previewCsv") : vi.spyOn(ipc.imports, "previewJson");
    preview.mockRejectedValueOnce(initialError).mockReturnValueOnce(held);
    await openWizard(`/Users/me/Downloads/users.${kind}`, kind, windowed);

    const retry = await screen.findByRole("button", { name: "Retry Preview" });
    retry.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));
    await act(async () => rejectRetry(retryError));
    expect(await screen.findByText(retryError.message)).toBeInTheDocument();
    const retryAgain = await screen.findByRole("button", { name: "Retry Preview" });
    expect(retryAgain).toHaveFocus();
    expect(fireEvent.keyDown(retryAgain, { key: "Enter", repeat: true })).toBe(false);
    expect(preview).toHaveBeenCalledTimes(2);

    await user.keyboard("{Enter}");
    expect(await screen.findByText("user0@example.com")).toBeInTheDocument();
    expect(screen.getByTestId("csv-preview")).toHaveFocus();
    expect(preview).toHaveBeenCalledTimes(3);
    expect(guard).not.toHaveBeenCalled();
  },
);

it("keeps the user's focus when a preview retry succeeds in the background", async () => {
  const user = userEvent.setup();
  let finishRetry!: () => void;
  const held = new Promise<void>((resolve) => (finishRetry = resolve));
  const read = ipc.imports.previewCsv;
  const preview = vi
    .spyOn(ipc.imports, "previewCsv")
    .mockRejectedValueOnce(new Error("The selected file is not ready"))
    .mockImplementationOnce(async (request) => {
      await held;
      return read(request);
    });
  await openWizard("/Users/me/Downloads/users.csv");
  const retry = await screen.findByRole("button", { name: "Retry Preview" });
  retry.focus();
  await user.keyboard("{Enter}");
  await waitFor(() => expect(preview).toHaveBeenCalledTimes(2));

  const encoding = screen.getByRole("combobox", { name: "Encoding" });
  encoding.focus();
  await act(async () => finishRetry());

  expect(await screen.findByText("user0@example.com")).toBeInTheDocument();
  expect(encoding).toHaveFocus();
  expect(guard).not.toHaveBeenCalled();
});

describe("JSON key discovery", () => {
  it("shows an example outside the displayed rows when the quick preview found all keys", async () => {
    const read = ipc.imports.previewJson;
    vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => ({
      ...(await read(request)),
      keys: ["id", "memo"],
      columns: [
        { name: "id", detected: { name: "id", ty: "integer", precision: null, scale: null } },
        { name: "memo", detected: { name: "memo", ty: "text", precision: null, scale: null } },
      ],
      rows: Array.from({ length: 100 }, (_, index) => [String(index + 1), null]),
      sampledRows: 101,
      more: true,
      keysComplete: true,
      keyExamples: [{ key: "memo", row: 101, line: 104, value: "real value" }],
    }));
    await openWizard("/Downloads/sparse.jsonl", "json");

    const example = await screen.findByTitle("Object 101, line 104: real value");
    expect(example).toHaveTextContent("Object 101: real value");
    expect(example).toBeVisible();
    expect(screen.queryByRole("button", { name: "Scan All Keys" })).toBeNull();
  });

  it.each(["json", "jsonl"])(
    "scans %s keys beyond the preview and preserves the edited destination",
    async (extension) => {
      const file = `/Downloads/late-keys.${extension}`;
      const run = vi.spyOn(ipc.imports, "json");
      const scan = vi.spyOn(ipc.imports, "scanJson");
      await openWizard(file, "json");
      const scanButton = await screen.findByRole("button", { name: "Scan All Keys" });
      await waitFor(() => expect(scanButton).toBeEnabled());
      fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
      fireEvent.change(screen.getByRole("textbox", { name: "New table name" }), {
        target: { value: "discovered" },
      });
      fireEvent.change(screen.getByRole("textbox", { name: "Name of column 1" }), {
        target: { value: "source_id" },
      });
      expect(screen.queryByRole("textbox", { name: "Name of column 2" })).toBeNull();
      fireEvent.click(scanButton);
      expect(await screen.findByText(/All JSON keys detected/)).toBeVisible();
      const example = screen.getByTitle(/Object 1,001, line .*: Note 1001/);
      expect(example).toHaveTextContent("Object 1,001: Note 1001");
      expect(screen.getByRole("textbox", { name: "Name of column 1" })).toHaveValue("source_id");
      expect(screen.getByRole("textbox", { name: "Name of column 2" })).toHaveValue("memo");
      expect(scan.mock.lastCall?.[0]).toMatchObject({
        path: file,
        encoding: "utf8",
        sourceRevision: `mock-tabular:${file}`,
      });
      expect(guard).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: /^Import(?!…)/ }));
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.lastCall?.[1]).toMatchObject({
        keys: ["id", "memo"],
        mapping: ["source_id", "memo"],
        sourceRevision: `mock-tabular:${file}:all`,
        target: {
          kind: "create",
          table: { name: "discovered" },
          columns: [
            { name: "source_id", ty: "integer" },
            { name: "memo", ty: "text" },
          ],
        },
      });
      expect(screen.queryByRole("alertdialog")).toBeNull();
    },
  );

  it("retains existing destination overrides and adds the newly discovered key", async () => {
    const run = vi.spyOn(ipc.imports, "json");
    await openWizard("/Downloads/late-keys.jsonl", "json");
    const firstTarget = await screen.findByRole("combobox", { name: "Target of column 1" });
    await waitFor(() => expect(firstTarget).toBeEnabled());
    fireEvent.keyDown(firstTarget, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Scan All Keys" }));

    const secondTarget = await screen.findByRole("combobox", { name: "Target of column 2" });
    expect(firstTarget).toHaveTextContent("email");
    fireEvent.keyDown(secondTarget, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "name" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: /^Import(?!…)/ }));
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.lastCall?.[1]).toMatchObject({
      keys: ["id", "memo"],
      mapping: ["email", "name"],
    });
  });

  it("blocks a newly discovered key from duplicating a renamed destination column", async () => {
    const run = vi.spyOn(ipc.imports, "json");
    await openWizard("/Downloads/late-keys.jsonl", "json");
    const scan = await screen.findByRole("button", { name: "Scan All Keys" });
    await waitFor(() => expect(scan).toBeEnabled());
    fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
    const first = screen.getByRole("textbox", { name: "Name of column 1" });
    fireEvent.change(first, { target: { value: " memo " } });
    fireEvent.click(scan);
    expect(await screen.findByText(/All JSON keys detected/)).toBeVisible();

    const importButton = screen.getByRole("button", { name: /^Import(?!…)/ });
    const second = screen.getByRole("textbox", { name: "Name of column 2" });
    expect(first).toHaveValue(" memo ");
    expect(second).toHaveValue("memo");
    expect(importButton).toBeDisabled();
    expect(first).toHaveAttribute("aria-invalid", "true");
    expect(second).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText(/Column names must be unique/)).toBeVisible();
    fireEvent.keyDown(first, { key: "Enter", ctrlKey: true });
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    const keepSecond = screen.getByRole("checkbox", { name: "Import column 2" });
    fireEvent.click(keepSecond);
    expect(importButton).toBeEnabled();
    fireEvent.click(keepSecond);
    expect(importButton).toBeDisabled();
    fireEvent.change(second, { target: { value: "comment_body" } });
    expect(importButton).toBeEnabled();
    expect(first).not.toHaveAttribute("aria-invalid");
    expect(second).not.toHaveAttribute("aria-invalid");
    fireEvent.click(importButton);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.lastCall?.[1]).toMatchObject({
      keys: ["id", "memo"],
      mapping: ["memo", "comment_body"],
    });
  });

  it.each(["rename", "uncheck"] as const)(
    "requires a name for a checked column and resumes import after %s",
    async (repair) => {
      const run = vi.spyOn(ipc.imports, "json");
      await openWizard("/Downloads/users.json", "json");
      await screen.findByText("user0@example.com");
      fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
      const first = screen.getByRole("textbox", { name: "Name of column 1" });
      const second = screen.getByRole("textbox", { name: "Name of column 2" });
      const importButton = screen.getByRole("button", { name: /^Import(?!…)/ });
      await waitFor(() => expect(importButton).toBeEnabled());
      fireEvent.change(first, { target: { value: "   " } });
      fireEvent.change(second, { target: { value: "email_contact" } });

      expect(importButton).toBeDisabled();
      expect(first).toHaveAttribute("aria-invalid", "true");
      expect(second).not.toHaveAttribute("aria-invalid");
      expect(screen.getByText(/Each selected column needs a name/)).toBeVisible();
      fireEvent.click(importButton);
      fireEvent.keyDown(first, { key: "Enter", ctrlKey: true });
      expect(guard).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(first).toHaveValue("   ");
      expect(second).toHaveValue("email_contact");

      if (repair === "rename") fireEvent.change(first, { target: { value: "  imported_id  " } });
      else fireEvent.click(screen.getByRole("checkbox", { name: "Import column 1" }));
      expect(first).not.toHaveAttribute("aria-invalid");
      expect(second).toHaveValue("email_contact");
      expect(importButton).toBeEnabled();
      fireEvent.keyDown(second, { key: "Enter", ctrlKey: true });
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      const request = run.mock.calls[0]![1];
      expect(request.mapping.slice(0, 2)).toEqual([
        repair === "rename" ? "imported_id" : null,
        "email_contact",
      ]);
      const leadingNames =
        repair === "rename" ? ["imported_id", "email_contact"] : ["email_contact"];
      expect(request.target.kind).toBe("create");
      if (request.target.kind === "create") {
        const names = request.target.columns.map((column) => column.name);
        expect(names.slice(0, leadingNames.length)).toEqual(leadingNames);
        expect(names).not.toContain("");
      }
    },
  );

  it.each([
    { profile: "p-sample-sqlite", dialect: "SQLite", ascii: true, accented: false },
    { profile: "p-shop-mysql", dialect: "MySQL", ascii: true, accented: true },
    { profile: "p-local-pg", dialect: "PostgreSQL", ascii: false, accented: false },
  ])(
    "uses $dialect rules for case-only differences in column names",
    async ({ profile, ascii, accented }) => {
      const connect = ipc.connections.connect;
      vi.spyOn(ipc.connections, "connect").mockImplementationOnce(() => connect(profile));
      await openWizard("/Downloads/late-keys.jsonl", "json", false, null);
      const scan = await screen.findByRole("button", { name: "Scan All Keys" });
      await waitFor(() => expect(scan).toBeEnabled());
      const creating = screen.getByRole("checkbox", { name: "Create new table" });
      if (creating.getAttribute("aria-checked") !== "true") fireEvent.click(creating);
      const first = screen.getByRole("textbox", { name: "Name of column 1" });
      fireEvent.change(first, { target: { value: "Memo" } });
      fireEvent.click(scan);
      expect(await screen.findByText(/All JSON keys detected/)).toBeVisible();

      const second = screen.getByRole("textbox", { name: "Name of column 2" });
      const importButton = screen.getByRole("button", { name: /^Import(?!…)/ });
      const expectsCollision = (collides: boolean) => {
        expect(first.hasAttribute("aria-invalid")).toBe(collides);
        expect(second.hasAttribute("aria-invalid")).toBe(collides);
        expect(importButton).toHaveProperty("disabled", collides);
      };
      expect(first).toHaveValue("Memo");
      expect(second).toHaveValue("memo");
      expectsCollision(ascii);

      fireEvent.change(first, { target: { value: "É" } });
      fireEvent.change(second, { target: { value: "é" } });
      expectsCollision(accented);
    },
  );

  it("discards a scan result delivered after the user canceled and runs a fresh scan", async () => {
    const read = ipc.imports.scanJson;
    let resolveScan!: (result: Awaited<ReturnType<typeof read>>) => void;
    const scan = vi.spyOn(ipc.imports, "scanJson").mockImplementationOnce((_request, progress) => {
      progress({ rowsRead: 480, bytes: 500, totalBytes: 1_000 });
      return new Promise((resolve) => (resolveScan = resolve));
    });
    const cancel = vi.spyOn(ipc.imports, "cancel");
    const run = vi.spyOn(ipc.imports, "json");
    const user = userEvent.setup();
    await openWizard("/Downloads/late-keys.jsonl", "json");
    const scanButton = await screen.findByRole("button", { name: "Scan All Keys" });
    await waitFor(() => expect(scanButton).toBeEnabled());
    await user.click(scanButton);
    const stop = await screen.findByRole("button", { name: "Cancel Scan" });
    expect(screen.getByRole("status")).toHaveTextContent("480");
    expect(screen.getByRole("button", { name: /^Import/ })).toBeDisabled();
    expect(fireEvent.keyDown(stop, { key: "Enter", repeat: true })).toBe(false);
    expect(cancel).not.toHaveBeenCalled();
    await user.keyboard("{Enter}");
    const request = scan.mock.calls[0]![0];
    expect(cancel).toHaveBeenCalledExactlyOnceWith(request.importId, true);

    const late = await read({ ...request, importId: crypto.randomUUID() }, () => undefined);
    await act(async () => resolveScan(late));
    expect(screen.queryByRole("combobox", { name: "Target of column 2" })).toBeNull();
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Scan All Keys" }));
    expect(await screen.findByText(/All JSON keys detected/)).toBeVisible();
    expect(scan.mock.calls[1]![0].importId).not.toBe(request.importId);
  });

  it.each([false, true])("preserves focus on scan completion after moving it: %s", async (move) => {
    const read = ipc.imports.scanJson;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const scan = vi.spyOn(ipc.imports, "scanJson").mockImplementation(async (request, progress) => {
      await held;
      return read(request, progress);
    });
    const user = userEvent.setup();
    await openWizard("/Downloads/late-keys.jsonl", "json");
    const start = await screen.findByRole("button", { name: "Scan All Keys" });
    await waitFor(() => expect(start).toBeEnabled());
    await user.click(start);
    const stop = await screen.findByRole("button", { name: "Cancel Scan" });
    expect(stop).toHaveFocus();
    const cancel = screen.getByRole("button", { name: /^Cancel$/ });
    if (move) {
      await user.tab({ shift: true });
      expect(cancel).toHaveFocus();
    }

    await act(async () => release());
    const summary = await screen.findByText(/All JSON keys detected/);
    expect(move ? cancel : summary).toHaveFocus();
    expect(scan).toHaveBeenCalledOnce();
  });

  it("refreshes inferred types after a complete scan and keeps explicit types and skipped keys", async () => {
    const preview = ipc.imports.previewJson;
    vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => {
      const sample = await preview(request);
      return {
        ...sample,
        keysComplete: false,
        columns: sample.columns.map((column, index) =>
          index < 2 ? { ...column, detected: { ...column.detected, ty: "integer" } } : column,
        ),
      };
    });
    const scan = ipc.imports.scanJson;
    vi.spyOn(ipc.imports, "scanJson").mockImplementation(async (request, onProgress) => {
      const all = await scan(request, onProgress);
      return {
        ...all,
        columns: all.columns.map((column, index) =>
          index < 2 ? { ...column, detected: { ...column.detected, ty: "text" } } : column,
        ),
      };
    });
    const run = vi.spyOn(ipc.imports, "json");
    await openWizard("/Downloads/users.json", "json");
    const scanButton = await screen.findByRole("button", { name: "Scan All Keys" });
    await waitFor(() => expect(scanButton).toBeEnabled());
    fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
    const first = screen.getByRole("combobox", { name: "Type of column 1" });
    const second = screen.getByRole("combobox", { name: "Type of column 2" });
    expect(first).toHaveTextContent("integer");
    expect(second).toHaveTextContent("integer");
    fireEvent.keyDown(second, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "bigint" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("checkbox", { name: "Import column 3" }));
    fireEvent.click(scanButton);

    expect(await screen.findByText(/All JSON keys detected/)).toBeVisible();
    expect(first).toHaveTextContent("text");
    expect(second).toHaveTextContent("bigint");
    expect(screen.getByRole("checkbox", { name: "Import column 3" })).not.toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: /^Import(?!…)/ }));
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    const request = run.mock.calls[0]![1];
    expect(request.mapping.slice(0, 3)).toEqual(["id", "email", null]);
    expect(request.target).toMatchObject({
      kind: "create",
      columns: expect.arrayContaining([
        { name: "id", ty: "text", precision: null, scale: null },
        { name: "email", ty: "bigint", precision: null, scale: null },
      ]),
    });
  });

  it("requires a fresh quick preview if the source changed before scanning", async () => {
    const preview = vi.spyOn(ipc.imports, "previewJson");
    const scan = vi.spyOn(ipc.imports, "scanJson").mockRejectedValueOnce({
      code: "IMPORT_SOURCE_CHANGED",
      message: "The JSON file changed on disk.",
    });
    const run = vi.spyOn(ipc.imports, "json");
    await openWizard("/Downloads/late-keys.jsonl", "json");
    const button = await screen.findByRole("button", { name: "Scan All Keys" });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent("The JSON file changed on disk.");
    expect(screen.getByRole("button", { name: /^Import/ })).toBeDisabled();
    expect(button).toBeDisabled();
    expect(run).not.toHaveBeenCalled();
    expect(guard).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Retry Preview" }));
    await waitFor(() => expect(button).toBeEnabled());
    expect(preview).toHaveBeenCalledTimes(2);
    fireEvent.click(button);
    expect(await screen.findByText(/All JSON keys detected/)).toBeVisible();
    expect(scan).toHaveBeenCalledTimes(2);
  });

  it("requires consent for sampled keys and holds ignored keys in a report until Done", async () => {
    const read = ipc.imports.previewJson;
    vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => ({
      ...(await read(request)),
      sampledRows: 1_000,
      more: true,
      keysComplete: false,
    }));
    const note = 'Keys that were not in the previewed objects were not imported: "memo".';
    const run = vi.spyOn(ipc.imports, "json").mockResolvedValue({
      ...failedImport(1_001),
      rowsRead: 1_001,
      failure: null,
      notes: [note],
    });
    await openWizard("/Downloads/users.jsonl", "json");

    const wizard = screen.getByRole("dialog", { name: "Import JSON" });
    const start = await within(wizard).findByRole("button", { name: /^Import…/ });
    expect(
      await within(wizard).findByText(/Keys are detected in the first 1,000 objects/),
    ).toBeVisible();
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    const review = await screen.findByRole("alertdialog", { name: "Import detected JSON keys?" });
    expect(review).toHaveTextContent("Keys that first appear later will be skipped.");
    fireEvent.click(within(review).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(start).toHaveFocus());
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();

    fireEvent.keyDown(start, { key: "Enter", ctrlKey: true });
    const confirm = await screen.findByRole("alertdialog", { name: "Import detected JSON keys?" });
    fireEvent.click(within(confirm).getByRole("button", { name: "Import Detected Keys" }));
    const report = await screen.findByRole("dialog", { name: "JSON Import Report" });
    expect(report).toHaveTextContent("Imported 1,001 rows.");
    expect(report).toHaveTextContent(note);
    expect(guard).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledOnce();
    fireEvent.click(within(report).getByRole("button", { name: "Done" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("updates a sampled-key review if another attempt has committed rows", async () => {
    const file = "/Downloads/users.jsonl";
    const read = ipc.imports.previewJson;
    vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => ({
      ...(await read(request)),
      path: file,
      sampledRows: 1_000,
      more: true,
      keysComplete: false,
    }));
    const run = vi.spyOn(ipc.imports, "json");
    await openWizard(file, "json");

    const start = await screen.findByRole("button", { name: /^Import…/ });
    await waitFor(() => expect(start).toBeEnabled());
    fireEvent.click(start);
    const review = await screen.findByRole("alertdialog", { name: "Import detected JSON keys?" });
    act(() => {
      const table = { schema: "public", name: "users" };
      rememberPartialImport(
        partialImportKey("json", file, info.profileId, info.currentDatabase, table),
        3,
      );
    });
    const approve = within(review).getByRole("button", { name: "Import Detected Keys" });
    approve.focus();
    fireEvent.click(approve);
    const updated = await screen.findByRole("alertdialog", { name: "Restart import?" });
    expect(updated).toHaveTextContent(
      /committed 3 rows.*can duplicate rows.*keys.*will be skipped/i,
    );
    expect(within(updated).getByRole("button", { name: "Cancel" })).toHaveFocus();
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });
});

describe("CSV import wizard: CSV default options", () => {
  it("uses the blank-line choice for both the preview and the import", async () => {
    const preview = vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (request) => {
      const rows = request.format.includeBlankLines ? [[null], [""]] : [[""]];
      return { ...oneColumn(request), sourceHeader: ["note"], rows, sampledRows: rows.length };
    });
    const run = vi.spyOn(ipc.imports, "csv").mockResolvedValue(failedImport(0));
    await openWizard("/Downloads/notes.csv");
    const include = screen.getByRole("checkbox", { name: "Include blank lines as rows" });
    expect(include).not.toBeChecked();
    await waitFor(() => expect(preview).toHaveBeenCalled());
    expect(preview.mock.lastCall?.[0].format.includeBlankLines).toBeUndefined();

    fireEvent.click(include);
    expect(await within(screen.getByTestId("csv-preview")).findByText("NULL")).toBeVisible();
    expect(preview.mock.lastCall?.[0].format.includeBlankLines).toBe(true);

    fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
    const button = screen.getByRole("button", { name: /^Import(?!…)/ });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.lastCall?.[1]).toMatchObject({
      format: { includeBlankLines: true },
      expectedHeader: ["note"],
      emptyAsNull: true,
    });
  });

  it("keeps a detected delimiter that splits the file", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, csvDelimiter: ";" });
    const preview = vi.spyOn(ipc.imports, "previewCsv");
    await openWizard("/Users/me/Downloads/users.csv");
    await waitFor(() => expect(preview.mock.calls.length).toBeGreaterThan(0));
    await screen.findByText("user0@example.com");
    // The resolved options reuse the first preview: no second read with another delimiter.
    expect(preview.mock.calls.every(([r]) => r.format.delimiter === null)).toBe(true);
    expect(screen.getByRole("combobox", { name: "Delimiter" })).toHaveTextContent("Comma");
  });

  it("falls back to the preferred delimiter and quote when the detection is not sure", async () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, csvDelimiter: ";", csvQuote: "single" });
    const preview = vi
      .spyOn(ipc.imports, "previewCsv")
      .mockImplementation(async (req) => oneColumn(req));
    await openWizard("/Users/me/Downloads/notes.csv");
    await waitFor(() =>
      expect(preview).toHaveBeenLastCalledWith(
        expect.objectContaining({
          format: expect.objectContaining({ delimiter: ";", quote: "'" }) as unknown,
        }),
      ),
    );
    expect(preview.mock.calls[0]![0].format).toMatchObject({ delimiter: null, quote: "'" });
  });
});

describe("CSV import wizard: keeping the user's settings", () => {
  const pressEscape = () =>
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape", code: "Escape" });

  it("closes on Escape at once while nothing was changed", async () => {
    await openWizard("/Users/me/Downloads/users.csv");
    await screen.findByText("user0@example.com");
    pressEscape();
    await waitFor(() => expect(useImportStore.getState().request).toBeNull());
  });

  it.each([false, true])(
    "closes without a warning after restoring settings (windowed=%s)",
    async (windowed) => {
      const onClose = vi.fn();
      await openWizard("/Users/me/Downloads/users.csv", "csv", windowed, undefined, undefined, {
        onClose,
        onNativeReady: vi.fn(),
      });
      await screen.findByText("user0@example.com");
      const emptyAsNull = screen.getByRole("checkbox", { name: "Empty unquoted field as NULL" });
      const create = screen.getByRole("checkbox", { name: "Create new table" });
      fireEvent.click(emptyAsNull);
      fireEvent.click(create);
      fireEvent.click(emptyAsNull);
      fireEvent.click(create);

      pressEscape();
      await waitFor(() => {
        expect(screen.queryByRole("alertdialog")).toBeNull();
        if (windowed) expect(onClose).toHaveBeenCalledOnce();
        else expect(useImportStore.getState().request).toBeNull();
      });
    },
  );

  it("still warns when another setting remains changed", async () => {
    await openWizard("/Users/me/Downloads/users.csv");
    await screen.findByText("user0@example.com");
    const emptyAsNull = screen.getByRole("checkbox", { name: "Empty unquoted field as NULL" });
    fireEvent.click(emptyAsNull);
    fireEvent.click(screen.getByRole("checkbox", { name: "First line is header" }));
    fireEvent.click(emptyAsNull);
    pressEscape();
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("Discard unsaved changes?");
  });

  it("allows a native close after settings are restored", async () => {
    const onClose = vi.fn();
    const onNativeReady = vi.fn<(close: NativeFeatureClose) => void>();
    await openWizard("/Users/me/Downloads/users.csv", "csv", true, undefined, undefined, {
      onClose,
      onNativeReady,
    });
    await screen.findByText("user0@example.com");
    await waitFor(() => expect(onNativeReady).toHaveBeenCalledOnce());
    const checkbox = screen.getByRole("checkbox", { name: "Empty unquoted field as NULL" });
    fireEvent.click(checkbox);
    fireEvent.click(checkbox);
    act(() => onNativeReady.mock.calls[0]![0]());
    expect(onClose).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("closes after restoring a column mapping and a new table name", async () => {
    await openWizard("/Users/me/Downloads/users.csv");
    await screen.findByText("user0@example.com");
    const target = screen.getByRole("combobox", { name: "Target of column 1" });
    await waitFor(() => expect(target).toHaveTextContent("id"));
    const selectTarget = async (name: string) => {
      fireEvent.keyDown(target, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name }), { key: "Enter" });
    };
    await selectTarget("Do not import");
    await selectTarget("id");
    const create = screen.getByRole("checkbox", { name: "Create new table" });
    fireEvent.click(create);
    const name = screen.getByRole("textbox", { name: "New table name" });
    const original = (name as HTMLInputElement).value;
    fireEvent.change(name, { target: { value: "temporary_name" } });
    fireEvent.change(name, { target: { value: original } });
    fireEvent.click(create);
    pressEscape();
    await waitFor(() => expect(useImportStore.getState().request).toBeNull());
    expect(screen.queryByRole("alertdialog")).toBeNull();
  });

  it("closes an open column menu before Escape closes the wizard", async () => {
    const user = userEvent.setup();
    await openWizard("/Users/me/Downloads/users.csv");
    await screen.findByText("user0@example.com");

    screen.getByRole("combobox", { name: "Target of column 1" }).focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByRole("listbox")).toBeVisible();

    await user.keyboard("{Escape}");
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(useImportStore.getState().request).not.toBeNull();

    await user.keyboard("{Escape}");
    await waitFor(() => expect(useImportStore.getState().request).toBeNull());
  });

  it("asks before Escape throws away changed settings; Cancel still closes at once", async () => {
    await openWizard("/Users/me/Downloads/users.csv");
    await screen.findByText("user0@example.com");
    fireEvent.click(screen.getByRole("checkbox", { name: "Empty unquoted field as NULL" }));
    pressEscape();
    const ask = await screen.findByRole("alertdialog");
    expect(ask).toHaveTextContent("Discard unsaved changes?");
    fireEvent.click(within(ask).getByRole("button", { name: "Keep Editing" }));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(useImportStore.getState().request).not.toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(useImportStore.getState().request).toBeNull();
  });

  it("puts the cursor in the name field when Create new table is turned on", async () => {
    // The mock has no file at this path: the header and the name come from the path alone.
    await openWizard("C:\\Users\\me\\Downloads\\users.csv");
    expect(screen.getByRole("dialog")).toHaveTextContent("users.csv");
    expect(screen.getByRole("dialog")).not.toHaveTextContent("C:\\Users");
    fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
    const name = await screen.findByRole("textbox", { name: "New table name" });
    await waitFor(() => expect(name).toHaveFocus());
    // The name comes from the file name, not the whole Windows path.
    expect(name).toHaveValue("users");
  });

  it.each(["fallback", "windowed"] as const)(
    "keeps column choices while editing custom CSV characters in the %s wizard",
    async (mode) => {
      const preview = vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (req) => {
        const sample = oneColumn(req);
        if (req.format.delimiter !== "~" && req.format.delimiter !== "+") return sample;
        return {
          ...sample,
          columns: ["id", "email"].map((name) => ({
            name,
            detected: { ...sample.columns[0]!.detected, name },
          })),
          rows: [["1001", "user0@example.com"]],
        };
      });
      await openWizard("C:\\Fixtures\\users.csv", "csv", mode === "windowed");
      await screen.findByText("a;b");
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Delimiter" }), { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Custom…" }), { key: "Enter" });
      const input = screen.getByRole("textbox", { name: "Custom delimiter" });
      fireEvent.change(input, { target: { value: "~" } });
      await screen.findByText("user0@example.com");

      fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
      const firstName = () => screen.getByRole("textbox", { name: "Name of column 1" });
      await waitFor(() => expect(firstName()).toHaveValue("id"));
      fireEvent.change(firstName(), { target: { value: "user_id" } });
      const reads = preview.mock.calls.length;
      expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled();

      fireEvent.change(input, { target: { value: "" } });
      expect(screen.getByRole("button", { name: /^Import/ })).toBeDisabled();
      await waitFor(() =>
        expect(screen.getByTestId("csv-preview")).toHaveAttribute("aria-busy", "false"),
      );
      fireEvent.change(input, { target: { value: "~" } });

      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());
      expect(firstName()).toHaveValue("user_id");
      expect(preview).toHaveBeenCalledTimes(reads);

      fireEvent.keyDown(screen.getByRole("combobox", { name: "Quote" }), { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Custom…" }), { key: "Enter" });
      const quote = screen.getByRole("textbox", { name: "Custom quote" });
      fireEvent.change(quote, { target: { value: "~" } });
      expect(screen.getByText("The delimiter and quote must be different.")).toBeInTheDocument();
      expect(screen.getByRole("button", { name: /^Import/ })).toBeDisabled();
      expect(preview).toHaveBeenCalledTimes(reads);

      fireEvent.change(input, { target: { value: "+" } });
      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());
      expect(preview.mock.lastCall?.[0].format).toMatchObject({ delimiter: "+", quote: "~" });
      expect(firstName()).toHaveValue("user_id");
    },
  );

  it("keeps the edited mapping when a changed file format fails and is reverted", async () => {
    const read = ipc.imports.previewCsv;
    let rejectPreview!: (error: Error) => void;
    const pending = new Promise<CsvPreview>((_, reject) => (rejectPreview = reject));
    const preview = vi
      .spyOn(ipc.imports, "previewCsv")
      .mockImplementation((req) => (req.format.header ? read(req) : pending));
    await openWizard("/Users/me/Downloads/users.csv");
    await screen.findByText("user0@example.com");

    fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
    const firstName = () => screen.getByRole("textbox", { name: "Name of column 1" });
    await waitFor(() => expect(firstName()).toHaveValue("id"));
    fireEvent.change(firstName(), { target: { value: "user_id" } });
    const header = screen.getByRole("checkbox", { name: "First line is header" });
    fireEvent.click(header);
    await waitFor(() =>
      expect(preview).toHaveBeenLastCalledWith(
        expect.objectContaining({ format: expect.objectContaining({ header: false }) }),
      ),
    );
    const nameWhilePending = (firstName() as HTMLInputElement).value;
    const mappingWasDisabled = (firstName() as HTMLInputElement).disabled;

    await act(async () => rejectPreview(new Error("Could not read with these settings")));
    await screen.findByText("Could not read with these settings");
    fireEvent.click(header);
    await screen.findByText("user0@example.com");

    expect(firstName()).toHaveValue("user_id");
    expect(firstName()).toBeEnabled();
    expect(nameWhilePending).toBe("user_id");
    expect(mappingWasDisabled).toBe(true);
  });

  it.each(["csv", "json"] as const)(
    "retries a failed %s preview with the same options and column mapping",
    async (kind) => {
      let finishRetry!: () => void;
      const pending = new Promise<void>((resolve) => (finishRetry = resolve));
      let attempts = 0;
      const readWithSelectedEncoding = async () => {
        attempts += 1;
        if (attempts === 1) throw new Error("Could not open the file for reading");
        await pending;
      };
      const readCsv = ipc.imports.previewCsv;
      const readJson = ipc.imports.previewJson;
      const preview =
        kind === "csv"
          ? vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (request) => {
              if (request.format.encoding === "latin1") await readWithSelectedEncoding();
              return readCsv(request);
            })
          : vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => {
              if (request.encoding === "latin1") await readWithSelectedEncoding();
              return readJson(request);
            });
      await openWizard(`/Users/me/Downloads/users.${kind}`, kind);
      await screen.findByText("user0@example.com");
      fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
      const column = () => screen.getByRole("textbox", { name: "Name of column 1" });
      const table = screen.getByRole("textbox", { name: "New table name" });
      const importButton = screen.getByRole("button", { name: /^Import/ });
      fireEvent.change(column(), { target: { value: "user_id" } });
      fireEvent.change(table, { target: { value: "users_copy" } });
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Encoding" }), { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: /^Latin-1/ }), { key: "Enter" });

      await screen.findByText("Could not open the file for reading");
      expect(importButton).toBeDisabled();
      const requestedOptions = preview.mock.lastCall?.[0];
      fireEvent.click(screen.getByRole("button", { name: "Retry Preview" }));
      await waitFor(() =>
        expect(screen.getByTestId("csv-preview")).toHaveAttribute("aria-busy", "true"),
      );
      expect(importButton).toBeDisabled();
      expect(attempts).toBe(2);
      expect(preview.mock.lastCall?.[0]).toEqual(requestedOptions);

      await act(async () => finishRetry());
      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());
      expect(screen.getByText("user0@example.com")).toBeInTheDocument();
      expect(column()).toHaveValue("user_id");
      expect(table).toHaveValue("users_copy");
      expect(screen.getByRole("combobox", { name: "Encoding" })).toHaveTextContent("Latin-1");
      expect(screen.queryByRole("button", { name: "Retry Preview" })).not.toBeInTheDocument();
    },
  );

  it.each(["existing", "create"] as const)(
    "requires a fresh CSV preview after a header change for the %s destination",
    async (destination) => {
      const read = ipc.imports.previewCsv;
      // Moving blank header fields can change their data without changing the display names.
      const original = ["id", "", " ", "role", "is_active", "balance", "created_at"];
      const changed = ["id", " ", "", "role", "is_active", "balance", "created_at"];
      let sourceHeader = original;
      let finishRetry!: () => void;
      const retrying = new Promise<void>((resolve) => (finishRetry = resolve));
      const preview = vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (req) => {
        if (sourceHeader === changed) await retrying;
        const result = await read(req);
        return {
          ...result,
          sourceHeader,
          columns: result.columns.map((column, i) =>
            i === 1 || i === 2 ? { ...column, name: `column_${i + 1}` } : column,
          ),
        };
      });
      const run = vi
        .spyOn(ipc.imports, "csv")
        .mockRejectedValueOnce({
          code: "CSV_HEADER_CHANGED",
          message: "The CSV header changed since the preview.",
        })
        .mockRejectedValue(new Error("Import intercepted"));

      try {
        await openWizard("/Users/me/Downloads/users.csv");
        const importButton = screen.getByRole("button", { name: /^Import/ });
        const firstName = () => screen.getByRole("textbox", { name: "Name of column 1" });
        const firstType = () => screen.getByRole("combobox", { name: "Type of column 1" });
        const secondColumn = () => screen.getByRole("checkbox", { name: "Import column 2" });
        const firstTarget = () => screen.getByRole("combobox", { name: "Target of column 1" });
        await waitFor(() => expect(importButton).toBeEnabled());
        if (destination === "create") {
          fireEvent.click(screen.getByRole("checkbox", { name: "Create new table" }));
          fireEvent.change(screen.getByRole("textbox", { name: "New table name" }), {
            target: { value: "users_copy" },
          });
          fireEvent.change(firstName(), { target: { value: "user_id" } });
          fireEvent.click(secondColumn());
          fireEvent.keyDown(firstType(), { key: "Enter" });
          fireEvent.keyDown(await screen.findByRole("option", { name: "text" }), { key: "Enter" });
        } else {
          fireEvent.keyDown(firstTarget(), { key: "Enter" });
          fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });
        }

        fireEvent.click(importButton);
        expect(await screen.findByRole("alert")).toHaveTextContent("The CSV header changed");
        const oldRequest = run.mock.calls[0]![1];
        expect(oldRequest.expectedHeader).toEqual(original);
        expect(oldRequest.mapping[0]).toBe(destination === "create" ? "user_id" : "email");
        expect(importButton).toBeDisabled();
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", ctrlKey: true });
        expect(run).toHaveBeenCalledOnce();

        sourceHeader = changed;
        fireEvent.click(screen.getByRole("button", { name: "Retry Preview" }));
        await waitFor(() =>
          expect(screen.getByTestId("csv-preview")).toHaveAttribute("aria-busy", "true"),
        );
        expect(importButton).toBeDisabled();
        expect(preview.mock.lastCall?.[0].format).toMatchObject({ header: true, delimiter: "," });

        await act(async () => finishRetry());
        await waitFor(() => expect(importButton).toBeEnabled());
        expect(run).toHaveBeenCalledOnce();
        if (destination === "create") {
          expect(screen.getByRole("textbox", { name: "New table name" })).toHaveValue("users_copy");
          expect(firstName()).toHaveValue("id");
          expect(firstType()).toHaveTextContent("integer");
          expect(secondColumn()).toBeChecked();
        } else {
          expect(firstTarget()).toHaveTextContent("id");
        }

        fireEvent.click(importButton);
        await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        expect(run.mock.lastCall?.[1].expectedHeader).toEqual(changed);
        expect(run.mock.lastCall?.[1].mapping[0]).toBe("id");
      } finally {
        await act(async () => finishRetry());
      }
    },
  );

  it.each(["csv", "json"] as const)(
    "blocks %s import after the file changes, then retains the mapping for the fresh preview",
    async (kind) => {
      const path = `/Users/me/Downloads/users.${kind}`;
      const original = "user0@example.com";
      const refreshed = "redo0@example.com";
      const message = "The import file changed since the preview. Review it before importing.";
      let revised = false;
      let failImport!: (error: { code: string; message: string }) => void;
      const importing = new Promise<never>((_, reject) => (failImport = reject));
      let finishRetry!: () => void;
      const retrying = new Promise<void>((resolve) => (finishRetry = resolve));
      const source = async (rows: (string | null)[][]) => {
        if (!revised) return { rows, sourceRevision: "original-revision" };
        await retrying;
        return {
          rows: rows.map((row) => row.map((cell) => (cell === original ? refreshed : cell))),
          sourceRevision: "updated-revision",
        };
      };
      const readCsv = ipc.imports.previewCsv;
      const readJson = ipc.imports.previewJson;
      const preview =
        kind === "csv"
          ? vi.spyOn(ipc.imports, "previewCsv").mockImplementation(async (request) => {
              const result = await readCsv(request);
              return { ...result, ...(await source(result.rows)) };
            })
          : vi.spyOn(ipc.imports, "previewJson").mockImplementation(async (request) => {
              const result = await readJson(request);
              return { ...result, ...(await source(result.rows)) };
            });
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockReturnValueOnce(importing)
        .mockRejectedValue(new Error("Import intercepted"));

      try {
        await openWizard(path, kind, kind === "json");
        await screen.findByText(original);
        const importButton = () => screen.getByRole("button", { name: /^Import/ });
        await waitFor(() => expect(importButton()).toBeEnabled());
        const firstTarget = () => screen.getByRole("combobox", { name: "Target of column 1" });
        fireEvent.keyDown(firstTarget(), { key: "Enter" });
        fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });

        importButton().focus();
        fireEvent.click(importButton());
        await screen.findByRole("button", { name: "Cancel Import" });
        await act(async () => failImport({ code: "IMPORT_SOURCE_CHANGED", message }));
        expect(await screen.findByRole("alert")).toHaveTextContent(message);
        const retry = screen.getByRole("button", { name: "Retry Preview" });
        expect(retry).toHaveFocus();
        const originalRequest = run.mock.calls[0]![1];
        expect(originalRequest).toMatchObject({
          path,
          sourceRevision: "original-revision",
          target: { kind: "existing", table: { schema: "public", name: "users" } },
        });
        expect(originalRequest.mapping[0]).toBe("email");
        expect(importButton()).toBeDisabled();
        fireEvent.click(importButton());
        fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", ctrlKey: true });
        expect(run).toHaveBeenCalledOnce();

        revised = true;
        fireEvent.click(retry);
        await waitFor(() =>
          expect(screen.getByTestId("csv-preview")).toHaveAttribute("aria-busy", "true"),
        );
        expect(importButton()).toBeDisabled();
        expect(preview.mock.lastCall?.[0].path).toBe(path);
        expect(run).toHaveBeenCalledOnce();

        await act(async () => finishRetry());
        await screen.findByText(refreshed);
        expect(screen.queryByText(original)).not.toBeInTheDocument();
        await waitFor(() => expect(importButton()).toBeEnabled());
        expect(firstTarget()).toHaveTextContent("email");
        fireEvent.click(importButton());
        await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        expect(run.mock.lastCall?.[1]).toMatchObject({
          path,
          sourceRevision: "updated-revision",
          target: originalRequest.target,
          mapping: originalRequest.mapping,
        });
      } finally {
        await act(async () => {
          if (run.mock.calls.length > 0) failImport({ code: "IMPORT_SOURCE_CHANGED", message });
          finishRetry();
        });
      }
    },
  );
});

describe("CSV/JSON import destination approval", () => {
  it("keeps the native tunnel action a connection check", async () => {
    const table = { schema: "public", name: "users" };
    const checkConnection = vi.fn(async () => false);
    await openWizard("/Users/me/Downloads/users.csv", "csv", true, table, checkConnection);
    const store = useConnectionsStore.getState();
    act(() => {
      store.setInfo({ ...info, tunnel: { localPort: 5432 } });
      store.setStatus(info.connectionId, "lost");
    });
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Check connection" }));
    expect(await screen.findByText("Connection is still unavailable. Try again.")).toBeVisible();
    expect(checkConnection).toHaveBeenCalledOnce();
  });

  it.each(["csv", "json"] as const)(
    "keeps the native %s mapping and waits for the connection to recover before importing",
    async (kind) => {
      const run = vi.spyOn(ipc.imports, kind).mockRejectedValue(new Error("Import intercepted"));
      let finishCheck!: (connected: boolean) => void;
      const checkConnection = vi.fn(
        () => new Promise<boolean>((resolve) => (finishCheck = resolve)),
      );
      const table = { schema: "public", name: "users" };
      await openWizard(
        `/Users/me/Downloads/users.${kind}`,
        kind,
        true,
        kind === "csv" ? null : table,
        checkConnection,
      );
      if (kind === "csv") {
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Table" }), { key: "Enter" });
        fireEvent.keyDown(await screen.findByRole("option", { name: "users" }), { key: "Enter" });
      }
      const preview = await screen.findByText("user0@example.com");
      const dialog = screen.getByRole("dialog");
      const importButton = screen.getByRole("button", { name: /^Import/ });
      const target = screen.getByRole("combobox", { name: "Target of column 1" });
      await waitFor(() => expect(importButton).toBeEnabled());
      fireEvent.keyDown(target, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Do not import" }), {
        key: "Enter",
      });
      expect(target).toHaveTextContent("Do not import");

      const { setCurrentSchema, setStatus, setSwitchingDatabase } = useConnectionsStore.getState();
      act(() => setStatus(info.connectionId, "lost", "Server closed the connection"));
      expect(importButton).toBeDisabled();
      expect(screen.getByText(/Connection lost/)).toBeInTheDocument();
      fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
      expect(guard).not.toHaveBeenCalled();

      act(() => setSwitchingDatabase(info.connectionId, true));
      expect(screen.getByRole("status")).toHaveTextContent("Switching the destination database");
      expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
      act(() => setSwitchingDatabase(info.connectionId, false));

      const check = screen.getByRole("button", { name: "Reconnect" });
      fireEvent.click(check);
      fireEvent.click(check);
      expect(checkConnection).toHaveBeenCalledOnce();
      expect(check).toHaveAttribute("aria-disabled", "true");
      expect(screen.getByRole("status")).toHaveTextContent("Reconnecting");
      expect(target).toHaveTextContent("Do not import");
      await act(async () => finishCheck(false));
      expect(screen.getByRole("status")).toHaveTextContent("Connection is still unavailable");
      expect(check).toHaveAttribute("aria-disabled", "false");
      fireEvent.click(check);
      expect(checkConnection).toHaveBeenCalledTimes(2);
      await act(async () => finishCheck(true));
      expect(importButton).toBeDisabled();

      act(() => {
        setCurrentSchema(info.connectionId, "audit");
        setStatus(info.connectionId, "reconnecting");
      });
      expect(importButton).toBeDisabled();
      expect(screen.getByText(/Reconnecting/)).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
      expect(screen.getByText(/public\.users/)).toBeInTheDocument();
      expect(target).toHaveTextContent("Do not import");
      expect(preview).toBeInTheDocument();

      act(() => setStatus(info.connectionId, "connected"));
      await waitFor(() => expect(importButton).toBeEnabled());
      expect(screen.queryByText(/Reconnecting|Connection lost/)).not.toBeInTheDocument();
      expect(target).toHaveTextContent("Do not import");
      expect(run).not.toHaveBeenCalled();
      fireEvent.click(importButton);
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]![0]).toBe(info.connectionId);
      expect(run.mock.calls[0]![1].target).toMatchObject({ table });
      expect(run.mock.calls[0]![1].mapping[0]).toBeNull();
    },
  );

  it("keeps the native draft on its original destination when another session replaces it", async () => {
    const run = vi.spyOn(ipc.imports, "csv");
    const table = { schema: "public", name: "users" };
    const checkConnection = vi.fn(async () => false);
    await openWizard("/Users/me/Downloads/users.csv", "csv", true, table, checkConnection);
    const importButton = screen.getByRole("button", { name: /^Import/ });
    await waitFor(() => expect(importButton).toBeEnabled());
    const target = screen.getByRole("combobox", { name: "Target of column 1" });
    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });

    const { remove, add } = useConnectionsStore.getState();
    act(() => {
      remove(info.connectionId);
      add({ ...info, connectionId: "replacement-session" });
    });
    expect(screen.getByText(/This connection is unavailable/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Reconnect" })).toBeNull();
    expect(importButton).toBeDisabled();
    expect(target).toHaveTextContent("email");
    expect(screen.getByText("user0@example.com")).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Enter", ctrlKey: true });
    expect(guard).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it("preserves mappings across a verified replacement and validates the new table before importing", async () => {
    const source = await ipc.connections.connect("p-local-pg");
    const nextId = "verified-import-replacement";
    const table = { schema: "public", name: "users" };
    const tableDetails = await ipc.schema.table(source.connectionId, table);
    const readTable = ipc.schema.table;
    let finishMetadata!: (meta: typeof tableDetails) => void;
    const replacementMetadata = new Promise<typeof tableDetails>((resolve) => {
      finishMetadata = resolve;
    });
    const metadata = vi.spyOn(ipc.schema, "table").mockImplementation((id, target) => {
      return id === nextId ? replacementMetadata : readTable(id, target);
    });
    const readTables = ipc.schema.tables;
    vi.spyOn(ipc.schema, "tables").mockImplementation((id, schema) => {
      return readTables(id === nextId ? source.connectionId : id, schema);
    });
    let approveOriginal!: (approve: boolean) => void;
    guard.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => (approveOriginal = resolve)),
    );
    const run = vi.spyOn(ipc.imports, "csv").mockRejectedValue(new Error("Import intercepted"));
    const store = useConnectionsStore.getState();
    store.add(source);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (connectionId: string) => (
      <QueryClientProvider client={qc}>
        <CsvImportWizard
          request={{ connectionId, kind: "csv", table }}
          path="/Users/me/Downloads/users.csv"
          windowed
          onClose={() => undefined}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(view(source.connectionId));
    const importButton = screen.getByRole("button", { name: /^Import/ });
    await waitFor(() => expect(importButton).toBeEnabled());
    const target = screen.getByRole("combobox", { name: "Target of column 1" });
    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });
    fireEvent.click(importButton);
    expect(guard).toHaveBeenCalledOnce();

    act(() => {
      store.remove(source.connectionId);
      store.add({ ...source, connectionId: nextId });
      rerender(view(nextId));
    });
    await waitFor(() => expect(metadata).toHaveBeenCalledWith(nextId, table, true));
    await act(async () => approveOriginal(true));
    expect(importButton).toBeDisabled();
    expect(target).toHaveTextContent("email");
    expect(screen.getByRole("combobox", { name: "Table" })).toHaveTextContent("users");
    expect(screen.getByText("user0@example.com")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(run).not.toHaveBeenCalled();

    await act(async () =>
      finishMetadata({
        ...tableDetails,
        columns: tableDetails.columns.filter((column) => column.name !== "email"),
      }),
    );
    expect(await screen.findByRole("alert")).toHaveTextContent("Destination columns changed");
    expect(importButton).toBeDisabled();
    expect(target).toHaveTextContent("Choose a new target");
    fireEvent.keyDown(target, { key: "Enter" });
    fireEvent.keyDown(await screen.findByRole("option", { name: "id" }), { key: "Enter" });
    fireEvent.click(importButton);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(run.mock.calls[0]![0]).toBe(nextId);
    expect(run.mock.calls[0]![1].mapping[0]).toBe("id");
  });

  it("keeps the rebound JSON wizard open when an import from the old session settles", async () => {
    const source = await ipc.connections.connect("p-local-pg");
    const nextId = "verified-json-replacement";
    const table = { schema: "public", name: "users" };
    const readTable = ipc.schema.table;
    vi.spyOn(ipc.schema, "table").mockImplementation((id, target) =>
      readTable(id === nextId ? source.connectionId : id, target),
    );
    let finishOldImport!: (error: { code: string; message: string }) => void;
    const running = vi
      .spyOn(ipc.imports, "json")
      .mockImplementationOnce(() => new Promise((_, reject) => (finishOldImport = reject)));
    const store = useConnectionsStore.getState();
    store.add(source);
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const close = vi.fn();
    const view = (connectionId: string) => (
      <QueryClientProvider client={qc}>
        <CsvImportWizard
          request={{ connectionId, kind: "json", table }}
          path="/Users/me/Downloads/users.json"
          windowed
          onClose={close}
        />
      </QueryClientProvider>
    );
    const { rerender } = render(view(source.connectionId));
    const importButton = () => screen.getByRole("button", { name: /^Import/ });
    await waitFor(() => expect(importButton()).toBeEnabled());
    fireEvent.click(importButton());
    await screen.findByRole("button", { name: "Cancel Import" });

    act(() => {
      store.remove(source.connectionId);
      store.add({ ...source, connectionId: nextId });
      rerender(view(nextId));
    });
    expect(screen.getByRole("button", { name: "Cancel Import" })).toBeInTheDocument();
    expect(running).toHaveBeenCalledOnce();
    await act(async () => finishOldImport({ code: "CANCELLED", message: "Old session closed" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Check the destination for rows");
    await waitFor(() => expect(importButton()).toBeEnabled());
    expect(close).not.toHaveBeenCalled();
    expect(running).toHaveBeenCalledOnce();
  });

  it.each([
    { kind: "csv", windowed: false, correction: "email_renamed", expected: "email_renamed" },
    { kind: "json", windowed: true, correction: "Do not import", expected: null },
  ] as const)(
    "reviews a missing manual column mapping in the $kind wizard before importing",
    async ({ kind, windowed, correction, expected }) => {
      const run = vi.spyOn(ipc.imports, kind).mockRejectedValue(new Error("Import intercepted"));
      const readTable = ipc.schema.table;
      const metadata = vi.spyOn(ipc.schema, "table");
      const qc = await openWizard(`/Users/me/Downloads/users.${kind}`, kind, windowed);
      const preview = await screen.findByText("user0@example.com");
      const importButton = screen.getByRole("button", { name: /^Import/ });
      const firstTarget = screen.getByRole("combobox", { name: "Target of column 1" });
      const secondTarget = screen.getByRole("combobox", { name: "Target of column 2" });
      await waitFor(() => expect(importButton).toBeEnabled());
      fireEvent.keyDown(firstTarget, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "email" }), { key: "Enter" });
      expect(firstTarget).toHaveTextContent("email");
      fireEvent.keyDown(secondTarget, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "id" }), { key: "Enter" });

      metadata.mockImplementation(async (connectionId, target) => {
        const result = await readTable(connectionId, target);
        return {
          ...result,
          columns: result.columns.map((column) =>
            column.name === "email" ? { ...column, name: "email_renamed" } : column,
          ),
        };
      });
      await act(async () =>
        qc.invalidateQueries({
          queryKey: rowKeys.meta(info.connectionId, { schema: "public", name: "users" }),
        }),
      );
      expect(metadata).toHaveBeenCalledTimes(2);
      expect(await screen.findByRole("alert")).toHaveTextContent("Destination columns changed");
      expect(importButton).toBeDisabled();
      expect(firstTarget).toHaveTextContent("Choose a new target");
      expect(secondTarget).toHaveTextContent("id");
      expect(preview).toBeInTheDocument();
      expect(guard).not.toHaveBeenCalled();

      fireEvent.keyDown(firstTarget, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: correction }), { key: "Enter" });
      await waitFor(() => expect(importButton).toBeEnabled());
      fireEvent.click(importButton);
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      const mapping = run.mock.calls[0]![1].mapping;
      expect(mapping[0]).toBe(expected);
      expect(mapping[1]).toBe("id");
      expect(mapping).not.toContain("email");
    },
  );

  it.each(["manual", "positional"] as const)(
    "refreshes the destination after a stale %s CSV mapping is rejected",
    async (strategy) => {
      const table = { schema: "public", name: "users" };
      const readTable = ipc.schema.table;
      const readOrdered: typeof readTable = async (connectionId, target) => {
        const latest = await readTable(connectionId, target);
        const named = ["email", "id"];
        return {
          ...latest,
          columns: [
            ...named.map((name) => latest.columns.find((column) => column.name === name)!),
            ...latest.columns.filter((column) => !named.includes(column.name)),
          ],
        };
      };
      let finishRefresh!: () => void;
      const refreshing = new Promise<void>((resolve) => (finishRefresh = resolve));
      const metadata = vi
        .spyOn(ipc.schema, "table")
        .mockImplementationOnce(readOrdered)
        .mockImplementationOnce(async (connectionId, target) => {
          await refreshing;
          const latest = await readOrdered(connectionId, target);
          return {
            ...latest,
            columns: latest.columns.map((column) =>
              column.name === "email" ? { ...column, name: "email_renamed" } : column,
            ),
          };
        });
      const report = { ...failedImport(0), rowsImported: 2, rowsRead: 2, failure: null };
      const message = '"email" is not a column the import can fill';
      const run = vi
        .spyOn(ipc.imports, "csv")
        .mockRejectedValueOnce({ code: "INVALID_INPUT", message })
        .mockResolvedValueOnce(report);

      try {
        await openWizard("/Users/me/Downloads/users.csv", "csv", true, table);
        const preview = await screen.findByText("user0@example.com");
        const dialog = screen.getByRole("dialog");
        const firstTarget = screen.getByRole("combobox", { name: "Target of column 1" });
        const secondTarget = screen.getByRole("combobox", { name: "Target of column 2" });
        const importButton = () => screen.getByRole("button", { name: /^Import/ });
        const choose = async (target: HTMLElement, column: string) => {
          fireEvent.keyDown(target, { key: "Enter" });
          fireEvent.keyDown(await screen.findByRole("option", { name: column }), { key: "Enter" });
        };
        await waitFor(() => expect(importButton()).toBeEnabled());
        if (strategy === "manual") {
          await choose(firstTarget, "email");
          await choose(secondTarget, "id");
        } else {
          await choose(
            screen.getByRole("combobox", { name: "Matching strategy" }),
            "Match Columns by Order",
          );
        }
        fireEvent.click(importButton());
        await waitFor(() => expect(run).toHaveBeenCalledOnce());
        expect(run.mock.calls[0]![1].mapping.slice(0, 2)).toEqual(["email", "id"]);

        await waitFor(() => expect(metadata).toHaveBeenCalledTimes(2));
        expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
        expect(screen.getByRole("status")).toHaveTextContent("Refreshing table details");
        fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
        expect(run).toHaveBeenCalledOnce();
        expect(metadata.mock.calls).toEqual([
          [info.connectionId, table, true],
          [info.connectionId, table, true],
        ]);
        expect(preview).toBeInTheDocument();

        await act(async () => finishRefresh());
        expect(await screen.findByText(/Destination columns changed/)).toBeVisible();
        expect(firstTarget).toHaveTextContent("Choose a new target");
        expect(secondTarget).toHaveTextContent("id");
        expect(importButton()).toBeDisabled();
        await choose(firstTarget, "email_renamed");
        await waitFor(() => expect(importButton()).toBeEnabled());
        fireEvent.click(importButton());
        await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        expect(run.mock.calls[1]![1].mapping.slice(0, 2)).toEqual(["email_renamed", "id"]);
        expect(run.mock.calls[1]![1].target).toEqual(run.mock.calls[0]![1].target);
      } finally {
        await act(async () => finishRefresh());
      }
    },
  );

  it.each(["csv", "json"] as const)(
    "keeps the reviewed %s mapping after an automatic table refresh fails",
    async (kind) => {
      const table = { schema: "public", name: "users" };
      const readTable = ipc.schema.table;
      const readOrdered: typeof readTable = async (connectionId, target) => {
        const latest = await readTable(connectionId, target);
        const named = ["email", "id"];
        return {
          ...latest,
          columns: [
            ...named.map((name) => latest.columns.find((column) => column.name === name)!),
            ...latest.columns.filter((column) => !named.includes(column.name)),
          ],
        };
      };
      const metadata = vi
        .spyOn(ipc.schema, "table")
        .mockImplementationOnce(readOrdered)
        .mockRejectedValueOnce({ code: "IO", message: "Table details unavailable" })
        .mockImplementationOnce(async (connectionId, target) => {
          const latest = await readOrdered(connectionId, target);
          return {
            ...latest,
            columns: latest.columns.map((column) =>
              column.name === "email" ? { ...column, name: "email_renamed" } : column,
            ),
          };
        });
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockRejectedValueOnce({
          code: "INVALID_INPUT",
          message: '"email" is not a column the import can fill',
        })
        .mockResolvedValueOnce({ ...failedImport(0), rowsImported: 2, failure: null });

      await openWizard(`/Users/me/Downloads/users.${kind}`, kind, kind === "json", table);
      const preview = await screen.findByText("user0@example.com");
      const button = () => screen.getByRole("button", { name: /^Import/ });
      const firstTarget = screen.getByRole("combobox", { name: "Target of column 1" });
      const secondTarget = screen.getByRole("combobox", { name: "Target of column 2" });
      await waitFor(() => expect(button()).toBeEnabled());
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Matching strategy" }), {
        key: "Enter",
      });
      fireEvent.keyDown(await screen.findByRole("option", { name: "Match Columns by Order" }), {
        key: "Enter",
      });
      fireEvent.click(button());
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]![1].mapping.slice(0, 2)).toEqual(["email", "id"]);

      const retry = await screen.findByRole("button", { name: "Retry Table Details" });
      expect(button()).toBeDisabled();
      fireEvent.click(retry);
      await waitFor(() => expect(retry).not.toBeInTheDocument());
      expect(metadata.mock.calls).toEqual([
        [info.connectionId, table, true],
        [info.connectionId, table, true],
        [info.connectionId, table, true],
      ]);
      expect(firstTarget).toHaveTextContent("Choose a new target");
      expect(secondTarget).toHaveTextContent("id");
      expect(button()).toBeDisabled();
      expect(await screen.findByText(/Destination columns changed/)).toBeVisible();
      expect(preview).toBeInTheDocument();

      fireEvent.keyDown(firstTarget, { key: "Enter" });
      fireEvent.keyDown(await screen.findByRole("option", { name: "email_renamed" }), {
        key: "Enter",
      });
      await waitFor(() => expect(button()).toBeEnabled());
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      fireEvent.click(button());
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(run.mock.calls[1]![1].mapping.slice(0, 2)).toEqual(["email_renamed", "id"]);
      expect(guard).toHaveBeenCalledTimes(2);
    },
  );

  it.each(["Cancel", "native close"])(
    "allows %s while refreshing the destination",
    async (method) => {
      const readTable = ipc.schema.table;
      let finishRefresh!: () => void;
      const refreshing = new Promise<void>((resolve) => (finishRefresh = resolve));
      const metadata = vi
        .spyOn(ipc.schema, "table")
        .mockImplementationOnce(readTable)
        .mockImplementationOnce(async (...args) => {
          await refreshing;
          return readTable(...args);
        });
      const run = vi
        .spyOn(ipc.imports, "csv")
        .mockRejectedValueOnce({ code: "INVALID_INPUT", message: "The destination changed" });
      const cancel = vi.spyOn(ipc.imports, "cancel");
      const windowed = method === "native close";
      const onClose = vi.fn();
      const onNativeReady = vi.fn<(close: NativeFeatureClose) => void>();

      try {
        await openWizard("/Users/me/Downloads/users.csv", "csv", windowed, undefined, undefined, {
          onClose,
          onNativeReady,
        });
        const button = () => screen.getByRole("button", { name: /^Import/ });
        await waitFor(() => expect(button()).toBeEnabled());
        if (windowed) {
          fireEvent.keyDown(screen.getByRole("combobox", { name: "Matching strategy" }), {
            key: "Enter",
          });
          fireEvent.keyDown(await screen.findByRole("option", { name: "Match Columns by Order" }), {
            key: "Enter",
          });
        }
        fireEvent.click(button());
        await waitFor(() => expect(metadata).toHaveBeenCalledTimes(2));

        expect(screen.getByRole("status")).toHaveTextContent("Refreshing table details");
        expect(button()).toBeDisabled();
        if (windowed) {
          await waitFor(() => expect(onNativeReady).toHaveBeenCalledOnce());
          const requestClose = onNativeReady.mock.calls[0]![0];
          act(() => requestClose());
          const confirm = await screen.findByRole("alertdialog");
          expect(confirm).toHaveTextContent("Discard unsaved changes?");
          expect(onClose).not.toHaveBeenCalled();
          fireEvent.click(within(confirm).getByRole("button", { name: "Keep Editing" }));
          await waitFor(() => expect(confirm).not.toBeInTheDocument());
          expect(button()).toBeDisabled();
          act(() => requestClose());
          const confirmAgain = await screen.findByRole("alertdialog");
          fireEvent.click(within(confirmAgain).getByRole("button", { name: "Discard" }));
          expect(onClose).toHaveBeenCalledOnce();
          cleanup();
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
          await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
        }
        expect(run).toHaveBeenCalledOnce();
        expect(cancel).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishRefresh());
      }
    },
  );

  it.each(["csv", "json"] as const)(
    "keeps the approved primary key on a %s upsert and requires a new approval after it changes",
    async (kind) => {
      const table = { schema: "public", name: "users" };
      const readTable = ipc.schema.table;
      let primaryKeyChanged = false;
      const metadata = vi.spyOn(ipc.schema, "table").mockImplementation(async (id, target) => {
        const result = await readTable(id, target);
        return primaryKeyChanged ? { ...result, primaryKey: ["email"] } : result;
      });
      const report = { ...failedImport(0), rowsImported: 2, rowsRead: 2, failure: null };
      const message =
        "The destination primary key changed. Review the table and approve the import again.";
      const run = vi
        .spyOn(ipc.imports, kind)
        .mockRejectedValueOnce({ code: "IMPORT_UPSERT_KEY_CHANGED", message })
        .mockResolvedValueOnce(report);
      let finishApproval!: (approved: boolean) => void;
      guard.mockImplementationOnce(() => new Promise((resolve) => (finishApproval = resolve)));

      try {
        const qc = await openWizard(`/Users/me/Downloads/users.${kind}`, kind, false, table);
        const button = () => screen.getByRole("button", { name: /^Import/ });
        await waitFor(() => expect(button()).toBeEnabled());
        fireEvent.keyDown(screen.getByRole("combobox", { name: "Insert option" }), {
          key: "Enter",
        });
        fireEvent.keyDown(await screen.findByRole("option", { name: "UPDATE ON DUPLICATE" }), {
          key: "Enter",
        });
        fireEvent.click(button());
        expect(guard).toHaveBeenCalledOnce();
        expect(run).not.toHaveBeenCalled();

        const original = await readTable(info.connectionId, table);
        primaryKeyChanged = true;
        act(() => {
          qc.setQueriesData(
            { queryKey: [...rowKeys.meta(info.connectionId, table), info.currentDatabase] },
            { ...original, primaryKey: ["email"] },
          );
        });
        await act(async () => finishApproval(true));
        await waitFor(() => expect(run).toHaveBeenCalledOnce());
        expect(run.mock.calls[0]![3]).toEqual({
          database: info.currentDatabase,
          upsertPrimaryKey: ["id"],
        });
        expect(await screen.findByText(message)).toBeVisible();
        expect(screen.getByText("Primary key: email")).toBeVisible();
        expect(metadata).toHaveBeenCalledTimes(2);
        expect(metadata).toHaveBeenLastCalledWith(info.connectionId, table, true);
        expect(guard).toHaveBeenCalledOnce();

        await waitFor(() => expect(button()).toBeEnabled());
        fireEvent.click(button());
        await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        expect(guard).toHaveBeenCalledTimes(2);
        expect(run.mock.calls[1]![3]).toEqual({
          database: info.currentDatabase,
          upsertPrimaryKey: ["email"],
        });
        expect(run.mock.calls[1]![1].mapping).toEqual(run.mock.calls[0]![1].mapping);
      } finally {
        await act(async () => finishApproval?.(false));
      }
    },
  );

  it.each([
    { kind: "csv", windowed: false },
    { kind: "json", windowed: true },
  ] as const)(
    "retries the selected table without closing the $kind wizard",
    async ({ kind, windowed }) => {
      const user = userEvent.setup();
      const readTable = ipc.schema.table;
      let finishRetry!: () => void;
      const retrying = new Promise<void>((resolve) => (finishRetry = resolve));
      const table = { schema: "public", name: "users" };
      const metadata = vi
        .spyOn(ipc.schema, "table")
        .mockRejectedValueOnce({ code: "IO", message: "Could not read the table columns" })
        .mockRejectedValueOnce({ code: "IO", message: "The destination is still unavailable" })
        .mockImplementationOnce(async (connectionId, target) => {
          await retrying;
          return readTable(connectionId, target);
        });

      try {
        await openWizard(`/Users/me/Downloads/users.${kind}`, kind, windowed);
        const preview = await screen.findByText("user0@example.com");
        const importButton = screen.getByRole("button", { name: /^Import/ });
        expect(importButton).toBeDisabled();
        expect(await screen.findByRole("alert")).toHaveTextContent(
          "Could not read the table columns",
        );
        const retry = screen.getByRole("button", { name: "Retry Table Details" });
        retry.focus();
        await user.keyboard("{Enter}");
        expect(await screen.findByText("The destination is still unavailable")).toBeInTheDocument();
        expect(screen.getByRole("button", { name: "Retry Table Details" })).toHaveFocus();

        await user.keyboard("{Enter}");
        await waitFor(() => expect(metadata).toHaveBeenCalledTimes(3));
        expect(importButton).toBeDisabled();
        expect(preview).toBeInTheDocument();
        expect(metadata.mock.calls).toEqual([
          [info.connectionId, table, true],
          [info.connectionId, table, true],
          [info.connectionId, table, true],
        ]);

        await act(async () => finishRetry());
        await waitFor(() => expect(importButton).toBeEnabled());
        const destination = screen.getByRole("combobox", { name: "Table" });
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
        expect(destination).toHaveTextContent("users");
        expect(destination).toHaveFocus();
        expect(preview).toBeInTheDocument();
        expect(guard).not.toHaveBeenCalled();
      } finally {
        await act(async () => finishRetry());
      }
    },
  );

  it("preserves focus moved to another option while destination details retry", async () => {
    const user = userEvent.setup();
    const readTable = ipc.schema.table;
    let finishRetry!: () => void;
    const held = new Promise<void>((resolve) => (finishRetry = resolve));
    const metadata = vi
      .spyOn(ipc.schema, "table")
      .mockRejectedValueOnce(new Error("Could not read the table columns"))
      .mockImplementationOnce(async (connectionId, target) => {
        await held;
        return readTable(connectionId, target);
      });
    try {
      await openWizard("/Downloads/users.csv");
      const retry = await screen.findByRole("button", { name: "Retry Table Details" });
      retry.focus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(metadata).toHaveBeenCalledTimes(2));

      const encoding = screen.getByRole("combobox", { name: "Encoding" });
      encoding.focus();
      await act(async () => finishRetry());

      await waitFor(() => expect(screen.getByRole("button", { name: /^Import/ })).toBeEnabled());
      expect(encoding).toHaveFocus();
    } finally {
      await act(async () => finishRetry());
    }
  });

  it.each([
    { kind: "csv", switchState: "finished" },
    { kind: "json", switchState: "pending" },
  ] as const)(
    "rechecks the $kind destination when the database switch is $switchState",
    async ({ kind, switchState }) => {
      let resolveApproval!: (approve: boolean) => void;
      guard.mockImplementationOnce(
        () => new Promise<boolean>((resolve) => (resolveApproval = resolve)),
      );
      const run = vi.spyOn(ipc.imports, kind).mockRejectedValue(new Error("Import intercepted"));
      await openWizard(`/Users/me/Downloads/users.${kind}`, kind);
      const importButton = () => screen.getByRole("button", { name: /^Import/ });
      await waitFor(() => expect(importButton()).toBeEnabled());
      fireEvent.click(importButton());
      expect(guard).toHaveBeenCalledOnce();

      const nextInfo = { ...info, currentDatabase: "postgres" };
      try {
        await act(async () => {
          if (switchState === "finished") useConnectionsStore.getState().setInfo(nextInfo);
          else useDatabaseSwitchStore.setState({ pending: { [info.connectionId]: "postgres" } });
          resolveApproval(true);
        });
        expect(run).not.toHaveBeenCalled();
        expect(await screen.findByRole("alert")).toHaveTextContent("The import target changed");

        act(() => {
          useConnectionsStore.getState().setInfo(nextInfo);
          useDatabaseSwitchStore.setState({ pending: {} });
        });
        expect(screen.getByText(/: postgres/)).toBeInTheDocument();
        await waitFor(() => expect(importButton()).toBeEnabled());
        fireEvent.click(importButton());
        expect(guard).toHaveBeenCalledTimes(2);
        await waitFor(() =>
          expect(run).toHaveBeenCalledExactlyOnceWith(
            info.connectionId,
            expect.objectContaining({ target: expect.objectContaining({ kind: "existing" }) }),
            expect.any(Function),
            { database: "postgres" },
          ),
        );
      } finally {
        resolveApproval(false);
      }
    },
  );
});
