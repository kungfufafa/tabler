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
import type { Action } from "sonner";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { useDisconnect } from "@/features/connections/useConnections";
import { exportQuery, shownResultSource } from "@/features/editor/controller";
import { actions } from "@/features/palette/actions";
import { pinResult, useResultsStore } from "@/features/results/store";
import { capsOf } from "@/lib/caps";
import { REVEAL_LABEL } from "@/lib/platform";
import {
  ipc,
  type ConnectionInfo,
  type ExportProgress,
  type ExportRequest,
  type ExportResult,
  type ResultColumn,
  type Value,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { newFilterRow, useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { newRun, resultId, type RunState } from "@/features/editor/runModel";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { resultData } from "@/stores/resultData";
import { filterMemoryKey } from "@/features/table-tab/filterMemory";
import { openExportCurrentPage } from "@/features/table-tab/gridActions";
import { rememberDefaultOrder } from "@/features/table-tab/tableViewMemory";
import { runResultsOf } from "./allResults";
import { NotifyHost } from "@/features/notify/NotifyHost";
import * as safety from "@/features/safety/guard";
import { ExportHost } from "./ExportHost";
import * as destination from "./destination";
import {
  DEFAULT_EXPORT_OPTIONS,
  EXPORT_OPTIONS_KEY,
  buildExportRequest,
  loadExportNamePattern,
  saveLastDir,
} from "./options";
import * as patternWindow from "./patternWindow";
import {
  closeExport,
  openExport,
  openExportForActiveTab,
  openExportTables,
  resetExportStore,
  runExport,
  runExportResults,
  useExportStore,
  type ExportSourceSpec,
} from "./store";

const toast = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  message: vi.fn(),
  loading: vi.fn(),
  dismiss: vi.fn(),
}));
vi.mock("sonner", () => ({ toast }));

let info: ConnectionInfo;

/** A connected mock Postgres with `table` open in a tab whose state the grid would have written. */
async function setup(table = "users") {
  info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  const tabId = useTabsStore
    .getState()
    .openTable(info.connectionId, { schema: "public", name: table });
  useTableTabsStore.getState().ensure(tabId);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ExportHost />
    </QueryClientProvider>,
  );
  await waitFor(() => expect(actions.has("export.open")).toBe(true));
  return tabId;
}

/** The table tab's Export button: exports that table's rows with its filter, sort and page. */
async function openFromShortcut() {
  await act(async () => {
    openExportForActiveTab();
  });
  return screen.findByRole("dialog");
}

/** ⇧⌘E / File ▸ Export…: the multi-table export. */
async function openExportKey() {
  await act(() => actions.run("export.open"));
  return screen.findByRole("dialog");
}

/** Spies on the export call (the mock still runs) and answers the save prompt with `path`. */
function spyRun(path = "/Users/me/Downloads/out.file") {
  vi.spyOn(window, "prompt").mockReturnValue(path);
  return vi.spyOn(ipc.exports, "run");
}

const requestOf = (spy: ReturnType<typeof spyRun>) => spy.mock.calls[0]![1] as ExportRequest;

/** An export that runs until the test finishes it, reporting progress on demand. */
function controlledRun(path = "/Users/me/Downloads/out.csv") {
  vi.spyOn(window, "prompt").mockReturnValue(path);
  const ctl = {
    progress: (_p: ExportProgress) => {},
    finish: (_r: ExportResult) => {},
  };
  const spy = vi.spyOn(ipc.exports, "run").mockImplementation(
    (_connectionId, _req, onProgress) =>
      new Promise<ExportResult>((resolve) => {
        ctl.progress = onProgress;
        ctl.finish = resolve;
      }),
  );
  return { spy, ctl };
}

const exportButton = (dialog: HTMLElement) =>
  within(dialog).getByRole("button", { name: /^Export…/ });

const exportDestinationConflict = (path: string) => ({
  code: "IO",
  message: `Export destination "${path}" changed while the export was running. Choose a file and retry.`,
});

/** The progress bar's fill (its width is the percentage done). */
const progressFill = () =>
  within(screen.getByRole("dialog")).getByRole("status").querySelector<HTMLElement>("[style]");

beforeAll(() => {
  // jsdom lacks these; Radix Select needs them to open and scroll to the selected item.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  localStorage.clear();
  // The success toast (the "open containing folder" popup has tests of its own).
  resetPrefsForTests({ ...DEFAULT_PREFS, exportRevealPopup: false });
  resetExportStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
});

describe("ExportDialog", () => {
  it("localizes table source details without changing column names", async () => {
    const tabId = await setup();
    useTableTabsStore.getState().update(tabId, {
      filters: [newFilterRow("id", "gt", "10")],
      sort: [{ column: "name", dir: "desc", nulls: null }],
    });
    const dialog = await openFromShortcut();
    const form = within(dialog);
    expect(form.getByText(/1 filter/)).toBeInTheDocument();
    expect(form.getByText(/sorted by name ↓/)).toBeInTheDocument();

    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    expect(form.getByText("public.users")).toBeInTheDocument();
    expect(form.getByText(/1 filter/)).toBeInTheDocument();
    expect(form.getByText(/diurutkan menurut name ↓/)).toBeInTheDocument();
  });

  it("keeps table selection and search when the export language changes", async () => {
    await setup();
    act(() => openExportTables(info.connectionId, [{ schema: "public", name: "users" }]));
    const dialog = await screen.findByRole("dialog");
    const form = within(dialog);
    await waitFor(() => expect(form.getByText(/· 1 of \d+ tables/)).toBeInTheDocument());
    const format = form.getByRole("radio", { name: "CSV" });
    const fileName = form.getByRole("textbox", { name: "File name preview" });
    expect(
      format.compareDocumentPosition(fileName) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    fireEvent.change(form.getByRole("textbox", { name: "Search tables" }), {
      target: { value: "users" },
    });

    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    expect(form.getByRole("textbox", { name: "Cari tabel" })).toHaveValue("users");
    expect(form.getByText(/1 dari \d+ tabel/)).toBeInTheDocument();
    expect(form.getByRole("button", { name: /Ekspor satu tabel/ })).toBeInTheDocument();

    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "en-US" }));
    expect(form.getByRole("textbox", { name: "Search tables" })).toHaveValue("users");
  });

  it("updates export labels without changing the draft when the UI language changes", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    const form = within(dialog);
    const name = form.getByRole("textbox", { name: "File name" });
    fireEvent.change(name, { target: { value: "weekly-report" } });
    await user.click(form.getByRole("checkbox", { name: "Convert line break to space" }));
    expect(form.getByRole("checkbox", { name: "Convert line break to space" })).toBeChecked();

    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    expect(form.getByRole("textbox", { name: "Nama berkas" })).toHaveValue("weekly-report");
    expect(form.getByRole("checkbox", { name: "Ubah pemisah baris menjadi spasi" })).toBeChecked();
    expect(form.getByRole("button", { name: "Sesuaikan" })).toBeInTheDocument();
    expect(form.getByRole("combobox", { name: "Pengodean" })).toBeInTheDocument();

    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "en-US" }));
    expect(form.getByRole("textbox", { name: "File name" })).toHaveValue("weekly-report");
    expect(form.getByRole("checkbox", { name: "Convert line break to space" })).toBeChecked();
  });

  it.each([
    { format: "CSV", fileName: "Customer report.v2.CSV" },
    { format: "SQL", fileName: "Nightly snapshot.SQL.GZ" },
  ])(
    "suggests the typed $format file name with its existing extension only once",
    async ({ format, fileName }) => {
      const user = userEvent.setup();
      await setup();
      const pick = vi.spyOn(destination, "pickExportPath").mockResolvedValue(null);
      const dialog = await openFromShortcut();
      const form = within(dialog);
      await user.click(form.getByRole("radio", { name: format }));
      if (format === "SQL")
        await user.click(form.getByRole("checkbox", { name: "Compress the file using Gzip" }));
      const name = form.getByRole("textbox", { name: "File name" });
      await user.clear(name);
      await user.type(name, fileName);

      await user.click(exportButton(dialog));

      expect(pick.mock.lastCall?.[0]).toBe(fileName);
      expect(name).toHaveValue(fileName);
    },
  );

  it.each(["stays on Retry", "moves to the file name"])(
    "retries table details in the same draft when focus %s",
    async (focus) => {
      const user = userEvent.setup();
      await setup();
      const currentDetails = ipc.schema.table;
      let finishRetry!: () => void;
      const pending = new Promise<void>((resolve) => (finishRetry = resolve));
      const details = vi
        .spyOn(ipc.schema, "table")
        .mockRejectedValueOnce(new Error("Table details could not be loaded"))
        .mockRejectedValueOnce(new Error("The table is still unavailable"))
        .mockImplementationOnce(async (...args) => {
          await pending;
          return currentDetails(...args);
        });
      const run = spyRun("/tmp/weekly-users.json");
      const dialog = await openFromShortcut();
      const form = within(dialog);
      const name = form.getByRole("textbox", { name: "File name" });
      const json = form.getByRole("radio", { name: "JSON" });
      await user.clear(name);
      await user.type(name, "weekly-users");
      await user.click(json);
      expect(await form.findByRole("alert")).toHaveTextContent("Table details could not be loaded");
      expect(exportButton(dialog)).toBeDisabled();

      const retry = form.getByRole("button", { name: "Retry Table Details" });
      await user.click(retry);
      expect(await form.findByText("The table is still unavailable")).toBeInTheDocument();
      expect(retry).toHaveFocus();
      expect(retry).not.toHaveAttribute("aria-disabled");
      await user.keyboard("{Enter}");
      expect(retry).toHaveAttribute("aria-disabled", "true");
      await user.keyboard("{Enter}");
      expect(details).toHaveBeenCalledTimes(3);
      expect(exportButton(dialog)).toBeDisabled();
      expect(await form.findByText("Loading table details")).toBeInTheDocument();
      if (focus === "moves to the file name") await user.click(name);

      await act(async () => finishRetry());
      expect(await form.findByPlaceholderText("Export all fields...")).toBeInTheDocument();
      expect(form.queryByRole("alert")).not.toBeInTheDocument();
      expect(name).toHaveValue("weekly-users");
      expect(json).toBeChecked();
      await waitFor(() =>
        expect(focus === "moves to the file name" ? name : exportButton(dialog)).toHaveFocus(),
      );
      await user.click(exportButton(dialog));
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(requestOf(run)).toMatchObject({
        path: "/tmp/weekly-users.json",
        format: { format: "json" },
      });
    },
  );

  it.each(["single table", "multiple tables"])(
    "inserts filename tokens at the selection for %s",
    async (source) => {
      const user = userEvent.setup();
      await setup();
      vi.spyOn(patternWindow, "editExportNamePattern").mockResolvedValue({ kind: "unavailable" });
      const dialog = source === "single table" ? await openFromShortcut() : await openExportKey();
      if (source === "multiple tables")
        await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
      await user.click(within(dialog).getByRole("button", { name: "Customize" }));
      const customize = await screen.findByRole("dialog", { name: "Customize file name" });
      const field = within(customize).getByRole<HTMLTextAreaElement>("textbox", {
        name: "Patterns",
      });
      await waitFor(() => expect(field).toHaveFocus());
      fireEvent.change(field, { target: { value: "{table}-draft-{database}" } });
      field.setSelectionRange(8, 13);
      await user.click(within(customize).getByRole("button", { name: "schema name" }));
      expect(field).toHaveValue("{table}-{schema}-{database}");
      expect(field).toHaveFocus();
      expect(field.selectionStart).toBe(16);
      expect(field.selectionEnd).toBe(16);
      await user.keyboard("{Escape}");
    },
  );

  it.each(["single table", "multiple tables"])(
    "Ctrl+Enter applies the inline filename pattern for %s without opening a destination picker",
    async (source) => {
      const user = userEvent.setup();
      await setup();
      const pickFile = vi.spyOn(destination, "pickExportPath").mockResolvedValue(null);
      const pickFolder = vi.spyOn(destination, "pickExportFolder").mockResolvedValue(null);
      vi.spyOn(patternWindow, "editExportNamePattern").mockResolvedValue({ kind: "unavailable" });
      const dialog = source === "single table" ? await openFromShortcut() : await openExportKey();
      if (source === "multiple tables") {
        await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
        await waitFor(() => expect(exportButton(dialog)).toBeEnabled());
      }

      const customizeButton = within(dialog).getByRole("button", { name: "Customize" });
      await user.click(customizeButton);
      const customize = await screen.findByRole("dialog", { name: "Customize file name" });
      expect(exportButton(dialog)).toBeDisabled();
      const pattern = within(customize).getByRole("textbox", { name: "Patterns" });
      await user.clear(pattern);
      await user.type(pattern, "first-draft");
      fireEvent.keyDown(pattern, { key: "Enter", ctrlKey: true, isComposing: true });
      expect(customize).toBeInTheDocument();
      expect(loadExportNamePattern()).not.toBe("first-draft");
      fireEvent.keyDown(pattern, { key: "Escape", isComposing: true });
      expect(customize).toBeInTheDocument();
      fireEvent.keyDown(pattern, { key: "Escape", repeat: true });
      expect(customize).toBeInTheDocument();
      fireEvent.keyDown(pattern, { key: "Enter", ctrlKey: true, repeat: true });
      expect(customize).toBeInTheDocument();
      await user.keyboard("{Escape}");
      expect(loadExportNamePattern()).not.toBe("first-draft");
      await waitFor(() => expect(customizeButton).toHaveFocus());

      fireEvent.keyDown(customizeButton, { key: "Escape", repeat: true });
      expect(dialog).toBeVisible();
      fireEvent.keyDown(customizeButton, { key: "Escape", isComposing: true });
      expect(dialog).toBeVisible();

      await user.keyboard("{Enter}");
      const reopened = await screen.findByRole("dialog", { name: "Customize file name" });
      const reopenedPattern = within(reopened).getByRole("textbox", { name: "Patterns" });
      expect(reopenedPattern).toHaveValue(loadExportNamePattern());
      await user.clear(reopenedPattern);
      await user.keyboard("{Control>}{Enter}{/Control}");
      expect(reopened).toBeInTheDocument();
      await user.type(reopenedPattern, "quarterly-report");
      await user.keyboard("{Control>}{Enter}{/Control}");
      fireEvent.keyDown(exportButton(dialog), { key: "Enter", ctrlKey: true, repeat: true });

      expect(pickFile).not.toHaveBeenCalled();
      expect(pickFolder).not.toHaveBeenCalled();
      expect(loadExportNamePattern()).toBe("quarterly-report");
      expect(screen.queryByRole("dialog", { name: "Customize file name" })).not.toBeInTheDocument();
      await waitFor(() => expect(customizeButton).toHaveFocus());
      expect(exportButton(dialog)).toBeEnabled();
    },
  );

  it("keeps Customize focused while the native filename editor opens and after Cancel", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    const customize = within(dialog).getByRole("button", { name: "Customize" });
    let finish!: (result: patternWindow.PatternEditorResult) => void;
    const pending = new Promise<patternWindow.PatternEditorResult>((resolve) => {
      finish = resolve;
    });
    const editor = vi
      .spyOn(patternWindow, "editExportNamePattern")
      .mockReturnValueOnce(pending)
      .mockResolvedValue({ kind: "cancelled" });

    await user.click(customize);
    expect(editor).toHaveBeenCalledOnce();
    expect(customize).toHaveFocus();
    expect(customize).toBeEnabled();
    expect(customize).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(editor).toHaveBeenCalledOnce();

    await act(async () => finish({ kind: "cancelled" }));
    expect(customize).not.toHaveAttribute("aria-disabled", "true");
    expect(customize).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(editor).toHaveBeenCalledTimes(2);
  });

  it("only applies a name pattern from the current single export", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    let finish!: (result: patternWindow.PatternEditorResult) => void;
    const pending = new Promise<patternWindow.PatternEditorResult>((resolve) => {
      finish = resolve;
    });
    const editor = vi
      .spyOn(patternWindow, "editExportNamePattern")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ kind: "applied", pattern: "current-{table}" });
    await user.click(within(dialog).getByRole("button", { name: "Customize" }));
    expect(editor).toHaveBeenCalledOnce();

    act(() => closeExport());
    const current = await openFromShortcut();
    await user.click(within(current).getByRole("button", { name: "Customize" }));
    await waitFor(() => expect(loadExportNamePattern()).toBe("current-{table}"));

    await act(async () => finish({ kind: "applied", pattern: "stale-{table}" }));
    expect(loadExportNamePattern()).toBe("current-{table}");
    expect(within(current).getByRole("textbox", { name: "File name" })).toHaveValue(
      "current-users",
    );
  });

  it("ignores a save picker result from a closed and reopened export", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    let finish!: (path: string | null) => void;
    const picker = vi.spyOn(destination, "pickExportPath").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const run = vi.spyOn(ipc.exports, "run");
    await user.click(exportButton(dialog));
    expect(picker).toHaveBeenCalledOnce();
    act(() => closeExport());
    await openFromShortcut();
    await act(async () => {
      finish("/tmp/old.csv");
    });
    expect(run).not.toHaveBeenCalled();
    expect(useExportStore.getState().open).toBe(true);
    expect(localStorage.getItem(EXPORT_OPTIONS_KEY)).toBeNull();
  });

  it("ignores a folder picker result after the tables export was closed", async () => {
    const user = userEvent.setup();
    await setup();
    act(() => openExportTables(info.connectionId, [{ schema: "public", name: "users" }]));
    const dialog = await screen.findByRole("dialog");
    await waitFor(() => expect(within(dialog).getByText(/· 1 of \d+ tables/)).toBeInTheDocument());
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    let finish!: (path: string | null) => void;
    const picker = vi.spyOn(destination, "pickExportFolder").mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    expect(picker).toHaveBeenCalledOnce();
    act(() => closeExport());
    await act(async () => {
      finish("/tmp/old-export");
    });
    expect(run).not.toHaveBeenCalled();
    expect(localStorage.getItem(EXPORT_OPTIONS_KEY)).toBeNull();
  });

  it("exports the table tab's rows with its filter and the sort columns that still exist", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    useTableTabsStore.getState().update(tabId, {
      filters: [newFilterRow("id", "gt", "10")],
      sort: [
        { column: "retired_column", dir: "asc", nulls: null },
        { column: "name", dir: "desc", nulls: null },
      ],
      count: { count: 40, exact: true },
    });
    const dialog = await openFromShortcut();
    expect(within(dialog).getByText("public.users")).toBeInTheDocument();
    expect(within(dialog).getByText(/1 filter/)).toBeInTheDocument();
    expect(await within(dialog).findByText("40 rows match the filter")).toBeInTheDocument();

    await user.click(within(dialog).getByRole("radio", { name: "JSON" }));
    await user.click(within(dialog).getByRole("radio", { name: "NDJSON" }));
    const run = spyRun("/Users/me/Downloads/users.ndjson");
    await user.click(within(dialog).getByRole("button", { name: /^Export…/ }));

    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(window.prompt).toHaveBeenCalledWith(
      "Save export as",
      "/Users/me/Downloads/users.ndjson",
    );
    const req = requestOf(run);
    expect(req.path).toBe("/Users/me/Downloads/users.ndjson");
    expect(req.format).toEqual({ format: "json", ndjson: true, pretty: false });
    expect(req.maxRows).toBeNull();
    expect(req.source).toMatchObject({
      kind: "table",
      table: { schema: "public", name: "users" },
      filter: {
        conjunction: "and",
        items: [{ column: "id", op: "gt", values: [{ t: "int", v: 10 }] }],
      },
      sort: [{ column: "name", dir: "desc", nulls: null }],
      columns: null,
    });
    const [title, opts] = toast.success.mock.calls[0]!;
    expect(title).toBe("Exported 40 rows");
    expect(opts.description).toMatch(/^users\.ndjson · /);
    expect(opts.action.label).toBe(REVEAL_LABEL);
    // Revealing is a no-op in the browser mock.
    expect(() => opts.action.onClick()).not.toThrow();
    // The dialog closes and the choices are remembered.
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(JSON.parse(localStorage.getItem(EXPORT_OPTIONS_KEY)!)).toMatchObject({
      format: "json",
      json: { ndjson: true },
    });
  });

  it("reopens with the last used format and exports only the current page", async () => {
    const user = userEvent.setup();
    localStorage.setItem(
      EXPORT_OPTIONS_KEY,
      JSON.stringify({
        format: "csv",
        csv: { delimiter: "\t", header: true, quoteAll: true, nullAs: "NULL" },
      }),
    );
    const tabId = await setup();
    useTableTabsStore.getState().update(tabId, {
      limit: 20,
      offset: 0,
      page: { rows: 20, durationMs: 1, sql: 'SELECT * FROM "users" LIMIT 20 OFFSET 0' },
      count: { count: 50, exact: true },
    });
    const dialog = await openFromShortcut();
    expect(within(dialog).getByRole("combobox", { name: "Delimiter" })).toHaveTextContent("Tab");
    await user.click(within(dialog).getByRole("radio", { name: "Current page" }));
    expect(within(dialog).getByText("Rows 1–20")).toBeInTheDocument();
    const run = spyRun();
    await user.click(within(dialog).getByRole("button", { name: /^Export…/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(window.prompt).toHaveBeenCalledWith("Save export as", expect.stringMatching(/\.tsv$/));
    const req = requestOf(run);
    expect(req.maxRows).toBe(20);
    expect(req.source.kind).toBe("table");
    // Options stored by an earlier version keep their meaning.
    expect(req.format).toEqual({
      format: "csv",
      delimiter: "\t",
      header: true,
      quote: "double",
      nullAs: "NULL",
      lineBreak: "\n",
      decimal: ".",
      lineBreakToSpace: false,
    });
    expect(toast.success.mock.calls[0]![0]).toBe("Exported 20 rows");
  });

  it("offers no SQL script to a session without SQL export", async () => {
    const user = userEvent.setup();
    localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ format: "sqlInsert" }));
    await setup();
    // A Redshift session exports its tables, but writes no SQL script.
    const caps = capsOf(info);
    act(() =>
      useConnectionsStore.getState().setInfo({
        ...info,
        capabilities: { ...caps, features: caps.features.filter((f) => f !== "exportSql") },
      }),
    );
    const dialog = await openFromShortcut();
    expect(within(dialog).queryByRole("radio", { name: "SQL" })).toBeNull();
    expect(within(dialog).getByRole("radio", { name: "CSV" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    const run = spyRun();
    await user.click(within(dialog).getByRole("button", { name: /^Export…/ }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(requestOf(run).format.format).toBe("csv");
  });

  it("shows progress and cancels a big export with a neutral toast", async () => {
    const user = userEvent.setup();
    await setup("events_big");
    const dialog = await openFromShortcut();
    spyRun();
    await user.click(within(dialog).getByRole("button", { name: /^Export…/ }));
    await waitFor(() => expect(useExportStore.getState().run?.rows ?? 0).toBeGreaterThan(0));
    expect(within(dialog).getByRole("status")).toHaveTextContent(/rows/);
    await user.click(within(dialog).getByRole("button", { name: "Cancel Export" }));
    await waitFor(() =>
      expect(toast.message).toHaveBeenCalledWith("Export canceled", {
        description: "No file was written.",
      }),
    );
    expect(toast.success).not.toHaveBeenCalled();
    expect(useExportStore.getState().run).toBeNull();
    // Still open, ready for another try.
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: /^Export…/ })).toBeEnabled();
  });

  it("allows a Cancel retry while exporting and ignores its rejection after success", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    const path = "/Users/me/Downloads/out.csv";
    const { spy, ctl } = controlledRun(path);
    let rejectCancel!: (error: Error) => void;
    const pending = new Promise<void>((_, reject) => (rejectCancel = reject));
    const cancel = vi
      .spyOn(ipc.exports, "cancel")
      .mockRejectedValueOnce(new Error("Cancellation request timed out"))
      .mockReturnValueOnce(pending);
    await user.click(exportButton(dialog));
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());

    const stop = within(dialog).getByRole("button", { name: "Cancel Export" });
    await user.click(stop);
    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith("Could not cancel the export", {
        description: "Cancellation request timed out",
      }),
    );
    expect(stop).toBeEnabled();
    toast.error.mockClear();

    await user.click(stop);
    const id = requestOf(spy).exportId;
    expect(cancel.mock.calls).toEqual([
      [id, true],
      [id, true],
    ]);
    await act(async () => ctl.finish({ path, rows: 20, bytes: 1680, durationMs: 9 }));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Exported 20 rows", expect.anything()),
    );

    await act(async () => rejectCancel(new Error("Export already ended")));
    expect(toast.error).not.toHaveBeenCalled();
    expect(useExportStore.getState().run).toBeNull();
  });

  it("keeps the export footer usable by keyboard through cancellation and a failed run", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    const path = "C:\\QA\\users.csv";
    const pick = vi
      .spyOn(destination, "pickExportPath")
      .mockResolvedValueOnce(path)
      .mockResolvedValue(null);
    const error = exportDestinationConflict(path);
    let fail!: (error: unknown) => void;
    const run = vi
      .spyOn(ipc.exports, "run")
      .mockImplementationOnce(() => new Promise<ExportResult>((_, reject) => (fail = reject)));
    let rejectCancel!: (error: Error) => void;
    const cancel = vi
      .spyOn(ipc.exports, "cancel")
      .mockImplementationOnce(() => new Promise<void>((_, reject) => (rejectCancel = reject)));

    try {
      await user.click(exportButton(dialog));
      const stop = await within(dialog).findByRole("button", { name: "Cancel Export" });
      expect(stop).toHaveFocus();
      expect(fireEvent.keyDown(stop, { key: "Enter", repeat: true })).toBe(false);
      expect(cancel).not.toHaveBeenCalled();

      await user.keyboard("{Enter}");
      expect(cancel).toHaveBeenCalledExactlyOnceWith(requestOf(run).exportId, true);
      expect(stop).toBeDisabled();
      await act(async () => rejectCancel(new Error("Cancellation request timed out")));
      expect(stop).toBeEnabled();
      expect(stop).toHaveFocus();

      await act(async () => fail(error));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(error.message);
      const retry = exportButton(dialog);
      expect(retry).toBeEnabled();
      expect(retry).toHaveFocus();
      expect(fireEvent.keyDown(retry, { key: "Enter", repeat: true })).toBe(false);
      await user.keyboard("{Enter}");
      expect(pick).toHaveBeenCalledTimes(2);
      expect(pick.mock.lastCall?.[0]).toBe("users.csv");
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        rejectCancel?.(new Error(error.message));
        fail?.(error);
      });
    }
  });

  it("exports a query passed by openExport and shows backend errors inline", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openExport({
        connectionId: info.connectionId,
        source: { kind: "sql", sql: "SELECT 1;\nSELECT 2" },
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Query result")).toBeInTheDocument();
    expect(within(dialog).queryByRole("radio", { name: "Current page" })).not.toBeInTheDocument();

    // INSERTs of a query go into `untitled` unless a table is named.
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    const exportButton = within(dialog).getByRole("button", { name: /^Export…/ });
    expect(exportButton).toBeEnabled();
    expect(within(dialog).getByLabelText("Table name")).toHaveAttribute("placeholder", "untitled");
    await user.type(within(dialog).getByLabelText("Table name"), "archive");
    expect(exportButton).toBeEnabled();

    const run = spyRun("/Users/me/Downloads/q.sql");
    await user.click(exportButton);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "an export runs a single statement, but the SQL contains 2",
    );
    expect(requestOf(run).format).toMatchObject({
      format: "sqlInsert",
      tableName: "archive",
      batchSize: 100,
    });
    expect(toast.error).not.toHaveBeenCalled();
    expect(within(dialog).queryByRole("button", { name: "Copy error details" })).toBeNull();
  });

  it("copies the original multiline export failure without eliding recovery paths", async () => {
    const user = userEvent.setup();
    await setup();
    const message = [
      "Could not finish the export",
      String.raw`Could not restore "C:\QA\Monthly Reports\report.csv".`,
      String.raw`Original file: "C:\QA\Monthly Reports\.report.csv.tabler-export-recovery".`,
    ].join("\n");
    spyRun().mockRejectedValue({ code: "IO", message });
    const dialog = await openFromShortcut();
    await user.click(exportButton(dialog));

    const copy = await within(dialog).findByRole("button", { name: "Copy error details" });
    await user.click(copy);
    await expect(navigator.clipboard.readText()).resolves.toBe(message);
    expect(toast.success).toHaveBeenCalledWith("Error details copied");
  });

  it("ignores query approval from a closed export", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openExport({
        connectionId: info.connectionId,
        source: { kind: "sql", sql: "SELECT 1" },
      }),
    );
    const dialog = await screen.findByRole("dialog");
    let approve!: (ok: boolean) => void;
    const approval = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const guard = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    const run = spyRun();
    await user.click(exportButton(dialog));
    expect(guard).toHaveBeenCalledOnce();

    act(() => closeExport());
    const current = await openFromShortcut();
    await act(async () => approve(true));
    expect(run).not.toHaveBeenCalled();
    expect(exportButton(current)).toBeEnabled();
  });

  it("keeps a query export single-flight until safety approval is answered", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openExport({
        connectionId: info.connectionId,
        source: { kind: "sql", sql: "SELECT 1" },
      }),
    );
    const dialog = await screen.findByRole("dialog");
    let approve!: (ok: boolean) => void;
    const approval = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    const guard = vi
      .spyOn(safety, "guardExecution")
      .mockReturnValueOnce(approval)
      .mockResolvedValueOnce(true);
    const run = spyRun();
    const button = exportButton(dialog);
    await user.click(button);
    expect(button).toBeDisabled();
    await user.click(button);
    expect(guard).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();

    await act(async () => approve(false));
    expect(button).toBeEnabled();
    await user.click(button);
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
  });

  it("does not let a late direct query approval replace a running export", async () => {
    await setup();
    let approve!: (ok: boolean) => void;
    const approval = new Promise<boolean>((resolve) => {
      approve = resolve;
    });
    vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
    const { spy, ctl } = controlledRun();
    const activeResult = { path: "/tmp/active.csv", rows: 1, bytes: 40, durationMs: 2 };
    const approved = buildExportRequest({
      exportId: "awaiting-approval",
      path: "/tmp/query.csv",
      input: { kind: "sql", sql: "SELECT 1" },
      options: DEFAULT_EXPORT_OPTIONS,
      sqlTableName: "",
    });
    const active = buildExportRequest({
      exportId: "already-active",
      path: activeResult.path,
      input: {
        kind: "rows",
        table: null,
        columns: [
          { name: "value", dataType: "integer", kind: "int", nullable: false, table: null },
        ],
        rows: [[{ t: "int", v: 1 }]],
      },
      options: DEFAULT_EXPORT_OPTIONS,
      sqlTableName: "",
    });
    let awaitingApproval!: Promise<ExportResult | null>;
    let alreadyActive!: Promise<ExportResult | null>;
    act(() => {
      awaitingApproval = runExport(info.connectionId, approved);
      alreadyActive = runExport(info.connectionId, active);
    });
    expect(useExportStore.getState().run?.exportId).toBe(active.exportId);
    spy.mockResolvedValueOnce({ ...activeResult, path: approved.path });

    await act(async () => {
      approve(true);
      expect(await awaitingApproval).toBeNull();
    });
    expect(spy).toHaveBeenCalledOnce();
    expect(useExportStore.getState().run?.exportId).toBe(active.exportId);
    await act(async () => {
      ctl.finish(activeResult);
      expect(await alreadyActive).toEqual(activeResult);
    });
  });

  it("does nothing when the save panel is dismissed", async () => {
    const user = userEvent.setup();
    await setup();
    const dialog = await openFromShortcut();
    vi.spyOn(window, "prompt").mockReturnValue(null);
    const run = vi.spyOn(ipc.exports, "run");
    await user.click(within(dialog).getByRole("button", { name: /^Export…/ }));
    expect(run).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("exports a page after the first with its hidden columns left out", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    const table = { schema: "public", name: "users" };
    // The grid's browse statement selects every column.
    const page = await ipc.browse.rows(info.connectionId, {
      table,
      columns: null,
      filter: null,
      sort: [],
      limit: 5,
      offset: 5,
    });
    expect(page.sql).toContain('"email"');
    useTableTabsStore.getState().update(tabId, {
      limit: 5,
      offset: 5,
      columnState: { widths: {}, order: [], hidden: ["email", "name"] },
      page: { rows: page.rows.length, durationMs: 1, sql: page.sql },
      count: { count: 40, exact: true },
    });
    const dialog = await openFromShortcut();
    // The grid's visible columns are always the ones written; there is no choice to make.
    await within(dialog).findByRole("radio", { name: "Current page" });
    expect(within(dialog).queryByText(/Only visible columns/)).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: "Current page" }));
    // Nothing blocks it: the page is a table query that starts at the offset.
    expect(within(dialog).queryByText(/Pages after the first/)).not.toBeInTheDocument();
    expect(exportButton(dialog)).toBeEnabled();
    expect(within(dialog).getByText(/^Rows 6–/)).toBeInTheDocument();
    const run = spyRun();
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const source = requestOf(run).source;
    expect(source).toMatchObject({ kind: "table", table, offset: 5 });
    const columns = source.kind === "table" ? source.columns : null;
    expect(columns).toHaveLength(14);
    expect(columns).not.toContain("email");
    expect(columns).not.toContain("name");
    expect(requestOf(run).maxRows).toBe(5);
  });

  it("exports a later page even while it is still loading", async () => {
    const user = userEvent.setup();
    const tabId = await setup("post_tags");
    const browse = (offset: number) =>
      `SELECT "post_id", "tag_id" FROM "public"."post_tags" LIMIT 200 OFFSET ${offset}`;
    // "Next" was clicked: the offset moved, the tab still holds page 1 while page 2 loads.
    useTableTabsStore.getState().update(tabId, {
      limit: 200,
      offset: 200,
      page: { rows: 200, durationMs: 1, sql: browse(0) },
      count: { count: 400, exact: true },
    });
    const dialog = await openFromShortcut();
    await user.click(within(dialog).getByRole("radio", { name: "Current page" }));
    // The rows of page 1 are not page 2's: the hint does not count them.
    expect(within(dialog).getByText("Up to 200 rows from row 201")).toBeVisible();
    expect(exportButton(dialog)).toBeEnabled();

    act(() =>
      useTableTabsStore.getState().update(tabId, {
        page: { rows: 200, durationMs: 1, sql: browse(200) },
      }),
    );
    expect(await within(dialog).findByText("Rows 201–400")).toBeInTheDocument();
    const run = spyRun();
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(requestOf(run).source).toMatchObject({ kind: "table", offset: 200 });
    expect(requestOf(run).maxRows).toBe(200);
  });

  it("exports the current page in the remembered primary key order without an explicit sort", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    const table = { schema: "public", name: "users" };
    const order = [{ column: "id", dir: "desc", nulls: null }] as const;
    const page = await ipc.browse.rows(info.connectionId, {
      table,
      columns: null,
      filter: null,
      sort: [...order],
      limit: 5,
      offset: 5,
    });
    expect(page.sql).toContain('"id" DESC');
    useTableTabsStore.getState().update(tabId, {
      limit: 5,
      offset: 5,
      page: { rows: page.rows.length, durationMs: 1, sql: page.sql },
    });
    expect(useTableTabsStore.getState().slices[tabId]?.sort).toEqual([]);
    rememberDefaultOrder(filterMemoryKey(info.profileId, info.currentDatabase, table), "pkDesc");
    act(() => openExportCurrentPage(info.connectionId, table, tabId));
    const dialog = await screen.findByRole("dialog", { name: "Export result" });
    const run = spyRun("/Users/me/Downloads/current-page.csv");
    await waitFor(() => expect(exportButton(dialog)).toBeEnabled());
    await user.click(exportButton(dialog));

    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(requestOf(run)).toMatchObject({
      source: { kind: "table", table, offset: 5, sort: order },
      maxRows: 5,
    });
  });

  it("requires a new current-page export when only the remembered order changes during Save", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    const table = { schema: "public", name: "users" };
    const key = filterMemoryKey(info.profileId, info.currentDatabase, table);
    rememberDefaultOrder(key, "pkDesc");
    const initialSlice = useTableTabsStore.getState().slices[tabId];
    const path = "/tmp/reordered-current-page.csv";
    let choose!: (path: string | null) => void;
    const pick = vi
      .spyOn(destination, "pickExportPath")
      .mockReturnValueOnce(new Promise((resolve) => (choose = resolve)))
      .mockResolvedValueOnce(path);
    const run = vi
      .spyOn(ipc.exports, "run")
      .mockResolvedValue({ path, rows: 5, bytes: 50, durationMs: 1 });
    act(() => openExportCurrentPage(info.connectionId, table, tabId));
    const dialog = await screen.findByRole("dialog", { name: "Export result" });
    await waitFor(() => expect(exportButton(dialog)).toBeEnabled());
    try {
      await user.click(exportButton(dialog));
      expect(pick).toHaveBeenCalledOnce();
      exportButton(dialog).blur();
      expect(document.body).toHaveFocus();
      act(() => rememberDefaultOrder(key, "pkAsc"));
      expect(useTableTabsStore.getState().slices[tabId]).toBe(initialSlice);
      await act(async () => choose(path));

      expect(run).not.toHaveBeenCalled();
      expect(await within(dialog).findByText(/The table view changed/)).toBeVisible();
      expect(exportButton(dialog)).toHaveFocus();
      await user.keyboard("{Enter}");
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(pick).toHaveBeenCalledTimes(2);
      expect(requestOf(run).source).toMatchObject({
        kind: "table",
        sort: [{ column: "id", dir: "asc", nulls: null }],
      });
    } finally {
      await act(async () => choose(null));
    }
  });

  it.each(["before Save", "while Save is open", "and reopens while Save is open"])(
    "keeps a current-page export blocked when its source tab closes %s",
    async (when) => {
      const user = userEvent.setup();
      const tabId = await setup();
      const table = { schema: "public", name: "users" };
      useTableTabsStore.getState().update(tabId, {
        filters: [newFilterRow("id", "gt", "10")],
        limit: 5,
        offset: 10,
        columnState: { widths: {}, order: [], hidden: ["email"] },
      });
      const path = "/tmp/current-page.csv";
      let choose: ((path: string | null) => void) | undefined;
      const pick = vi.spyOn(destination, "pickExportPath").mockResolvedValue(path);
      if (when !== "before Save") {
        pick.mockReturnValueOnce(new Promise((resolve) => (choose = resolve)));
      }
      const run = vi
        .spyOn(ipc.exports, "run")
        .mockResolvedValue({ path, rows: 5, bytes: 50, durationMs: 1 });
      act(() => openExportCurrentPage(info.connectionId, table, tabId));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      await waitFor(() => expect(exportButton(dialog)).toBeEnabled());
      act(() => void useTabsStore.getState().newQuery(info.connectionId));
      expect(exportButton(dialog)).toBeEnabled();

      try {
        if (when !== "before Save") {
          await user.click(exportButton(dialog));
          expect(pick).toHaveBeenCalledOnce();
        }
        act(() => {
          const tabs = useTabsStore.getState();
          tabs.close(tabId);
          if (when === "and reopens while Save is open") {
            tabs.reopenClosed();
            expect(useTabsStore.getState().activeId).toBe(tabId);
            expect(useTableTabsStore.getState().ensure(tabId).offset).toBe(0);
          }
        });
        await act(async () => choose?.(path));

        await user.click(exportButton(dialog));
        fireEvent.keyDown(within(dialog).getByLabelText("File name"), {
          key: "Enter",
          ctrlKey: true,
        });
        expect(pick).toHaveBeenCalledTimes(when === "before Save" ? 0 : 1);
        expect(run).not.toHaveBeenCalled();
        expect(exportButton(dialog)).toBeDisabled();
        expect(within(dialog).getByRole("alert")).toHaveTextContent(
          "Cancel and start the export from the table tab again.",
        );
        if (when === "and reopens while Save is open") {
          await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
          act(() => openExportCurrentPage(info.connectionId, table, tabId));
          const fresh = await screen.findByRole("dialog", { name: "Export result" });
          await waitFor(() => expect(exportButton(fresh)).toBeEnabled());
          await user.click(exportButton(fresh));
          await waitFor(() => expect(run).toHaveBeenCalledOnce());
          expect(requestOf(run).source).toMatchObject({ kind: "table", table, offset: 0 });
        }
      } finally {
        await act(async () => choose?.(null));
      }
    },
  );

  it("asks for another export after the source changes while Save is open", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    useTableTabsStore.getState().update(tabId, {
      filters: [newFilterRow("id", "gt", "10")],
      limit: 20,
      offset: 0,
      page: { rows: 20, durationMs: 1, sql: 'SELECT * FROM "users" LIMIT 20 OFFSET 0' },
    });
    let saveFirst!: (path: string | null) => void;
    let saveRetry!: (path: string | null) => void;
    const pick = vi
      .spyOn(destination, "pickExportPath")
      .mockReturnValueOnce(new Promise((resolve) => (saveFirst = resolve)))
      .mockReturnValueOnce(new Promise((resolve) => (saveRetry = resolve)));
    const path = "/tmp/view.ndjson";
    const run = vi
      .spyOn(ipc.exports, "run")
      .mockResolvedValue({ path, rows: 8, bytes: 105, durationMs: 1 });
    const dialog = await openFromShortcut();
    await user.click(within(dialog).getByRole("radio", { name: "Current page" }));
    await user.click(within(dialog).getByRole("radio", { name: "JSON" }));
    await user.click(within(dialog).getByRole("radio", { name: "NDJSON" }));
    await waitFor(() => expect(exportButton(dialog)).toBeEnabled());

    try {
      await user.click(exportButton(dialog));
      expect(pick).toHaveBeenCalledOnce();
      const fileName = within(dialog).getByLabelText("File name");
      fileName.focus();
      act(() =>
        useTableTabsStore.getState().update(tabId, {
          filters: [newFilterRow("id", "gt", "40")],
          sort: [{ column: "name", dir: "desc", nulls: null }],
          columnState: { widths: {}, order: ["email"], hidden: ["bio"] },
          offset: 20,
        }),
      );
      expect(within(dialog).getByText("Up to 20 rows from row 21")).toBeVisible();
      await act(async () => saveFirst(path));

      expect(run).not.toHaveBeenCalled();
      expect(await within(dialog).findByText(/The table view changed/)).toBeVisible();
      expect(fileName).toHaveFocus();
      expect(within(dialog).getByRole("radio", { name: "NDJSON" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await user.click(exportButton(dialog));
      expect(pick).toHaveBeenCalledTimes(2);
      // A completed fetch does not change the requested filter, columns or page.
      act(() =>
        useTableTabsStore.getState().update(tabId, {
          page: { rows: 8, durationMs: 1, sql: 'SELECT * FROM "users" LIMIT 20 OFFSET 20' },
        }),
      );
      await act(async () => saveRetry(path));
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      const req = requestOf(run);
      expect(req.maxRows).toBe(20);
      expect(req.format).toEqual({ format: "json", ndjson: true, pretty: false });
      expect(req.source).toMatchObject({
        kind: "table",
        offset: 20,
        filter: { items: [{ column: "id", op: "gt", values: [{ t: "int", v: 40 }] }] },
        sort: [{ column: "name", dir: "desc", nulls: null }],
      });
      if (req.source.kind !== "table") throw new Error("Expected a table export");
      expect(req.source.columns?.[0]).toBe("email");
      expect(req.source.columns).not.toContain("bio");
    } finally {
      await act(async () => {
        saveFirst(null);
        saveRetry(null);
      });
    }
  });

  it("leaves generated columns out of an INSERT export of the visible columns", async () => {
    const user = userEvent.setup();
    const table = ipc.schema.table;
    vi.spyOn(ipc.schema, "table").mockImplementation(async (...args) => {
      const meta = await table(...args);
      return {
        ...meta,
        columns: meta.columns.map((c) => (c.name === "score" ? { ...c, isGenerated: true } : c)),
      };
    });
    const tabId = await setup();
    useTableTabsStore.getState().update(tabId, {
      columnState: { widths: {}, order: [], hidden: ["bio"] },
    });
    const dialog = await openFromShortcut();
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    const run = spyRun();
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    const source = requestOf(run).source;
    const columns = source.kind === "table" ? source.columns : null;
    expect(columns).toContain("id");
    // Hidden, and generated (an INSERT of it would fail on import).
    expect(columns).not.toContain("bio");
    expect(columns).not.toContain("score");
  });

  it("reopens a running page export as it was started, with its progress", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    useTableTabsStore.getState().update(tabId, {
      limit: 20,
      offset: 0,
      page: { rows: 20, durationMs: 1, sql: 'SELECT * FROM "users" LIMIT 20 OFFSET 0' },
      count: { count: 1_000_000, exact: true },
    });
    const { spy, ctl } = controlledRun();
    let dialog = await openFromShortcut();
    await user.click(within(dialog).getByRole("radio", { name: "Current page" }));
    await user.click(exportButton(dialog));
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(requestOf(spy).maxRows).toBe(20);
    act(() => ctl.progress({ rows: 10, bytes: 840 }));
    expect(progressFill()!.style.width).toBe("50%");

    // Close while it runs, then reopen (⌘⇧E / the toolbar button).
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(useExportStore.getState().run).not.toBeNull();
    // The closed dialog leaves a progress toast behind, with Show to bring it back.
    expect(toast.loading).toHaveBeenLastCalledWith(
      "Exporting out.csv",
      expect.objectContaining({
        id: "export-progress",
        description: "10 of 20 rows · 840 B",
        action: expect.objectContaining({ label: "Show" }),
      }),
    );
    dialog = await openFromShortcut();
    expect(toast.dismiss).toHaveBeenCalledWith("export-progress");
    expect(within(dialog).getByRole("radio", { name: "Current page" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    // 10 of the page's 20 rows, not of the table's million.
    expect(progressFill()!.style.width).toBe("50%");

    act(() =>
      ctl.finish({ path: "/Users/me/Downloads/out.csv", rows: 20, bytes: 1680, durationMs: 9 }),
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
  });

  it("reopens a running query export with its INSERT table name", async () => {
    const user = userEvent.setup();
    await setup();
    const source = { kind: "sql" as const, sql: "SELECT 1" };
    act(() => openExport({ connectionId: info.connectionId, source }));
    let dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    await user.type(within(dialog).getByLabelText("Table name"), "archive");
    const { spy, ctl } = controlledRun("/Users/me/Downloads/q.sql");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(spy).toHaveBeenCalledOnce());
    expect(requestOf(spy).format).toMatchObject({ tableName: "archive" });

    act(() => closeExport());
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    act(() => openExport({ connectionId: info.connectionId, source }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Table name")).toHaveValue("archive");
    expect(within(dialog).queryByText(/needs a target table name/)).not.toBeInTheDocument();

    act(() => ctl.finish({ path: "/Users/me/Downloads/q.sql", rows: 1, bytes: 40, durationMs: 2 }));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    // The next export starts from a fresh form.
    act(() => openExport({ connectionId: info.connectionId, source }));
    dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByLabelText("Table name")).toHaveValue("");
  });

  describe("a result shown in the SQL editor", () => {
    const columns: ResultColumn[] = [
      { name: "id", dataType: "int8", kind: "int", nullable: false, table: "users" },
      { name: "email", dataType: "text", kind: "text", nullable: true, table: "users" },
    ];
    const rows: Value[][] = [
      [
        { t: "int", v: 1 },
        { t: "text", v: "ana@example.com" },
      ],
      [{ t: "int", v: 2 }, { t: "null" }],
    ];
    const held = (patch: Partial<Extract<ExportSourceSpec, { kind: "rows" }>> = {}) =>
      ({
        kind: "rows",
        columns,
        rows,
        label: "Result 2",
        table: "users",
        sql: "select id, email from users",
        truncated: false,
        stopped: null,
        ...patch,
      }) as const;

    it("clears an Excel error when retrying the same held result as JSON", async () => {
      const user = userEvent.setup();
      await setup();
      const heldRows: Value[][] = [[{ t: "decimal", v: "1" + "0".repeat(32_767) }]];
      const source = held({
        columns: [
          { name: "amount", dataType: "numeric", kind: "decimal", nullable: false, table: null },
        ],
        rows: heldRows,
        table: null,
        sql: "SELECT amount FROM intake",
      });
      const error = {
        code: "UNSUPPORTED",
        message:
          "an exact number exceeds Excel's 32,767-character cell limit; export as CSV or JSON to preserve it",
      };
      const path = "C:\\QA\\result_2.json";
      const pick = vi
        .spyOn(destination, "pickExportPath")
        .mockResolvedValueOnce("C:\\QA\\Original choice.XLSX")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(path);
      const run = vi
        .spyOn(ipc.exports, "run")
        .mockRejectedValueOnce(error)
        .mockResolvedValueOnce({ path, rows: 1, bytes: 32_800, durationMs: 10 });
      const query = vi.spyOn(ipc.query, "run");

      act(() => openExport({ connectionId: info.connectionId, source }));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      const form = within(dialog);
      await user.click(form.getByRole("radio", { name: "Excel" }));
      await user.click(exportButton(dialog));
      expect(await form.findByRole("alert")).toHaveTextContent(error.message);
      expect(exportButton(dialog)).toBeEnabled();
      expect(exportButton(dialog)).toHaveFocus();
      expect(run.mock.calls[0]![1].format.format).toBe("xlsx");

      const json = form.getByRole("radio", { name: "JSON" });
      await user.click(json);
      expect(form.queryByRole("alert")).not.toBeInTheDocument();
      await user.click(exportButton(dialog));
      expect(pick).toHaveBeenLastCalledWith(
        "result_2.json",
        { name: "JSON", extensions: ["json"] },
        "C:\\QA",
      );
      expect(json).toHaveAttribute("aria-checked", "true");
      expect(exportButton(dialog)).toHaveFocus();
      expect(form.queryByRole("alert")).not.toBeInTheDocument();
      expect(run).toHaveBeenCalledOnce();

      await user.click(exportButton(dialog));
      await waitFor(() => expect(dialog).not.toBeInTheDocument());
      expect(run).toHaveBeenCalledTimes(2);
      const request = run.mock.calls[1]![1];
      expect(request).toMatchObject({
        path,
        format: { format: "json", ndjson: false },
        source: { kind: "rows", columns: source.columns, rows: heldRows },
      });
      expect(query).not.toHaveBeenCalled();
    });

    it("seeds the retry picker with the failed save name until the export name changes", async () => {
      const user = userEvent.setup();
      await setup();
      act(() => openExport({ connectionId: info.connectionId, source: held() }));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      const name = within(dialog).getByRole("textbox", { name: "File name" });
      await user.clear(name);
      await user.type(name, "suggested");
      const path = "C:\\QA\\Customer report.v2.CSV";
      const error = exportDestinationConflict(path);
      const pick = vi
        .spyOn(destination, "pickExportPath")
        .mockResolvedValueOnce(path)
        .mockResolvedValue(null);
      const run = vi.spyOn(ipc.exports, "run").mockRejectedValueOnce(error);

      await user.click(exportButton(dialog));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(error.message);
      expect(run.mock.calls[0]![1]).toMatchObject({ path, source: { kind: "rows" } });

      await user.click(exportButton(dialog));
      await user.click(exportButton(dialog));
      expect(pick.mock.calls.map(([fileName]) => fileName)).toEqual([
        "suggested.csv",
        "Customer report.v2.CSV",
        "Customer report.v2.CSV",
      ]);
      expect(pick.mock.calls[1]?.[2]).toBe("C:\\QA");
      expect(run).toHaveBeenCalledOnce();

      await user.clear(name);
      await user.type(name, "new name");
      await user.click(exportButton(dialog));
      expect(pick.mock.lastCall?.[0]).toBe("new name.csv");
      expect(run).toHaveBeenCalledOnce();

      const retryPath = "D:\\Exports\\new file.csv";
      pick.mockResolvedValueOnce(retryPath);
      run.mockResolvedValueOnce({ path: retryPath, rows: 2, bytes: 40, durationMs: 5 });
      await user.click(exportButton(dialog));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(run.mock.lastCall?.[1].path).toBe(retryPath);
    });

    it("keeps the exact retry destination when a running result export is reopened before it fails", async () => {
      const user = userEvent.setup();
      await setup();
      const request = { connectionId: info.connectionId, source: held() };
      act(() => openExport(request));
      const original = await screen.findByRole("dialog", { name: "Export result" });
      const path = "C:\\QA\\Customer report.v2.CSV";
      const error = exportDestinationConflict(path);
      const pick = vi
        .spyOn(destination, "pickExportPath")
        .mockResolvedValueOnce(path)
        .mockResolvedValue(null);
      let fail!: (error: unknown) => void;
      const run = vi.spyOn(ipc.exports, "run").mockImplementationOnce(
        () =>
          new Promise<ExportResult>((_resolve, reject) => {
            fail = reject;
          }),
      );

      await user.click(exportButton(original));
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      await user.keyboard("{Escape}");
      await waitFor(() => expect(original).not.toBeInTheDocument());
      expect(useExportStore.getState().run?.path).toBe(path);

      act(() => openExport(request));
      const reopened = await screen.findByRole("dialog", { name: "Export result" });
      expect(reopened).not.toBe(original);
      expect(within(reopened).getByRole("button", { name: "Cancel Export" })).toBeVisible();
      await act(async () => fail(error));
      expect(await within(reopened).findByRole("alert")).toHaveTextContent(error.message);

      await user.click(exportButton(reopened));
      expect(pick.mock.lastCall?.[0]).toBe("Customer report.v2.CSV");
      expect(pick.mock.lastCall?.[2]).toBe("C:\\QA");

      await user.click(within(reopened).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(reopened).not.toBeInTheDocument());
      act(() => openExport(request));
      const fresh = await screen.findByRole("dialog", { name: "Export result" });
      await user.click(exportButton(fresh));
      expect(pick.mock.lastCall?.[0]).toBe("result_2.csv");
      expect(run).toHaveBeenCalledOnce();
    });

    it.each(["page", "dialog", "file name"] as const)(
      "preserves keyboard control when the result's save picker is cancelled with focus on the %s",
      async (returnedFocus) => {
        const user = userEvent.setup();
        await setup();
        act(() => openExport({ connectionId: info.connectionId, source: held() }));
        const dialog = await screen.findByRole("dialog", { name: "Export result" });
        const name = within(dialog).getByRole("textbox", { name: "File name" });
        await user.clear(name);
        await user.type(name, "saved-result");
        const json = within(dialog).getByRole("radio", { name: "JSON" });
        await user.click(json);
        let finish!: (path: string | null) => void;
        const pending = new Promise<string | null>((resolve) => {
          finish = resolve;
        });
        const pick = vi
          .spyOn(destination, "pickExportPath")
          .mockReturnValueOnce(pending)
          .mockResolvedValueOnce(null);
        const run = vi.spyOn(ipc.exports, "run");
        const submit = exportButton(dialog);

        try {
          await user.click(submit);
          expect(pick).toHaveBeenCalledExactlyOnceWith(
            "saved-result.json",
            { name: "JSON", extensions: ["json"] },
            null,
          );
          expect(submit).toHaveFocus();
          expect(submit).toBeEnabled();
          expect(submit).toHaveAttribute("aria-disabled", "true");
          await user.keyboard("{Enter}");
          expect(pick).toHaveBeenCalledOnce();

          act(() => {
            if (returnedFocus === "page") submit.blur();
            else if (returnedFocus === "dialog") dialog.focus();
            else name.focus();
          });
          expect(
            returnedFocus === "page" ? document.body : returnedFocus === "dialog" ? dialog : name,
          ).toHaveFocus();

          await act(async () => finish(null));
          expect(dialog).toBeVisible();
          expect(returnedFocus === "file name" ? name : submit).toHaveFocus();
          expect(submit).not.toHaveAttribute("aria-disabled", "true");
          expect(name).toHaveValue("saved-result");
          expect(json).toBeChecked();
          expect(run).not.toHaveBeenCalled();

          if (returnedFocus === "file name") submit.focus();
          await user.keyboard("{Enter}");
          expect(pick).toHaveBeenCalledTimes(2);
          expect(pick.mock.calls[1]).toEqual(pick.mock.calls[0]);
          expect(run).not.toHaveBeenCalled();
        } finally {
          finish(null);
        }
      },
    );

    it("writes the rows as they are, with no row or column choices", async () => {
      const user = userEvent.setup();
      await setup();
      act(() => openExport({ connectionId: info.connectionId, source: held() }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("heading", { name: "Export result" })).toBeVisible();
      expect(within(dialog).queryByText("· 2 rows")).toBeNull();
      expect(within(dialog).queryByText("select id, email from users")).toBeNull();
      expect(within(dialog).queryByRole("radio", { name: "Current page" })).toBeNull();
      expect(within(dialog).queryByRole("radio", { name: "All rows" })).toBeNull();
      expect(within(dialog).queryByText(/Only visible columns/)).toBeNull();

      // INSERTs go into the result's table unless another is named.
      await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
      expect(within(dialog).getByLabelText("Table name")).toHaveAttribute("placeholder", "users");
      expect(exportButton(dialog)).toBeEnabled();
      const run = spyRun("/Users/me/Downloads/users.sql");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(window.prompt).toHaveBeenCalledWith(
        "Save export as",
        "/Users/me/Downloads/result_2.sql",
      );
      const req = requestOf(run);
      expect(req.source).toEqual({ kind: "rows", columns, rows, table: "users" });
      expect(req.format).toMatchObject({ format: "sqlInsert", tableName: "", batchSize: 100 });
      expect(req.maxRows).toBeNull();
      expect(toast.success).toHaveBeenCalledWith("Exported 2 rows", expect.anything());
    });

    it("Fields writes only the typed fields, in their order, and refuses unknown names", async () => {
      const user = userEvent.setup();
      await setup();
      act(() => openExport({ connectionId: info.connectionId, source: held() }));
      const dialog = await screen.findByRole("dialog");
      const fields = within(dialog).getByRole("textbox", {
        name: "Select fields to export (separate by , and without space)",
      });
      expect(fields).toHaveAttribute("placeholder", "Export all fields...");
      await user.type(fields, "email, nope");
      expect(within(dialog).getByText(/No field named "nope"/)).toBeInTheDocument();
      expect(exportButton(dialog)).toBeDisabled();
      await user.clear(fields);
      await user.type(fields, "email,id");
      expect(within(dialog).getByText("2 of 2 fields, in the order typed")).toBeInTheDocument();
      const run = spyRun("/Users/me/Downloads/users.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).source).toEqual({
        kind: "rows",
        columns: [columns[1], columns[0]],
        rows: rows.map(([id, email]) => [email, id]),
        table: "users",
      });
    });

    it("blocks a duplicate result field name and exports a corrected selection on retry", async () => {
      const user = userEvent.setup();
      await setup();
      const contact = { ...columns[1]!, name: "contact" };
      const source = held({
        columns: [columns[0]!, contact, { ...contact }],
        rows: [
          [
            { t: "int", v: 23 },
            { t: "text", v: "primary" },
            { t: "text", v: "alternate" },
          ],
        ],
        sql: null,
      });
      act(() => openExport({ connectionId: info.connectionId, source }));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      const fields = within(dialog).getByRole("textbox", { name: /^Select fields to export/ });
      const path = "D:\\Exports\\one-column.csv";
      const pick = vi.spyOn(destination, "pickExportPath").mockResolvedValue(path);
      const run = vi.spyOn(ipc.exports, "run").mockResolvedValue({
        path,
        rows: 1,
        bytes: 8,
        durationMs: 1,
      });

      await user.type(fields, "contact");
      await user.click(exportButton(dialog));
      expect(pick).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(fields).toHaveAttribute("aria-invalid", "true");
      expect(fields).toHaveAccessibleDescription(/More than one field is named "contact"/);
      expect(within(dialog).getByText(/More than one field is named "contact"/)).toBeVisible();

      await user.clear(fields);
      await user.type(fields, "id");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(pick).toHaveBeenCalledOnce();
      expect(requestOf(run).source).toEqual({
        kind: "rows",
        columns: [columns[0]],
        rows: [[{ t: "int", v: 23 }]],
        table: "users",
      });
    });

    it("shows the JSON column naming notice only when the selected result fields are repeated", async () => {
      const user = userEvent.setup();
      await setup();
      const source = held({
        columns: [columns[0]!, columns[1]!, { ...columns[1]! }],
        rows: rows.map(([id, email]) => [id!, email!, { t: "text", v: "alternate" }]),
        truncated: true,
      });
      act(() => openExport({ connectionId: info.connectionId, source }));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      const form = within(dialog);
      const fields = form.getByRole("textbox", { name: /^Select fields to export/ });
      const notice = () => form.queryByText(/JSON keeps the first occurrence/);

      expect(notice()).not.toBeInTheDocument();
      await user.click(form.getByRole("radio", { name: "JSON" }));
      expect(notice()).toHaveTextContent(/adds suffixes such as _2 and _3/);
      expect(exportButton(dialog)).toBeEnabled();

      await user.type(fields, "email");
      expect(form.getByText(/More than one field is named "email"/)).toBeVisible();
      expect(notice()).not.toBeInTheDocument();
      await user.clear(fields);
      await user.type(fields, "id");
      expect(notice()).not.toBeInTheDocument();
      await user.clear(fields);
      expect(notice()).toBeVisible();

      await user.click(form.getByRole("radio", { name: "All rows" }));
      expect(notice()).not.toBeInTheDocument();
      await user.click(form.getByRole("radio", { name: "The 2 rows shown" }));
      expect(notice()).toBeVisible();
      await user.click(form.getByRole("radio", { name: "CSV" }));
      expect(notice()).not.toBeInTheDocument();
    });

    it("shows the naming notice in All Results JSON and NDJSON if another result repeats a field", async () => {
      const user = userEvent.setup();
      await setup();
      const source = held({
        runResults: [
          held(),
          held({
            label: "Result 3",
            columns: [columns[0]!, { ...columns[0]! }],
            rows: [
              [
                { t: "int", v: 2 },
                { t: "int", v: 3 },
              ],
            ],
          }),
        ],
      });
      act(() => openExport({ connectionId: info.connectionId, source }));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      const form = within(dialog);
      const notice = () => form.queryByText(/JSON keeps the first occurrence/);

      await user.click(form.getByRole("radio", { name: "JSON" }));
      expect(notice()).not.toBeInTheDocument();
      await user.click(form.getByRole("radio", { name: "All results (2)" }));
      expect(notice()).toBeVisible();
      await user.click(form.getByRole("radio", { name: "NDJSON" }));
      expect(notice()).toBeVisible();
      expect(exportButton(dialog)).toBeEnabled();
      await user.click(form.getByRole("radio", { name: "This result" }));
      expect(notice()).not.toBeInTheDocument();
    });

    it("inserts into untitled when the result's table is unknown", async () => {
      const user = userEvent.setup();
      await setup();
      act(() =>
        openExport({ connectionId: info.connectionId, source: held({ table: null, sql: null }) }),
      );
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
      // A join or a computed column: nothing to type, nothing blocks the export.
      expect(exportButton(dialog)).toBeEnabled();
      expect(within(dialog).queryByText(/needs a target table name/)).toBeNull();
      expect(within(dialog).getByLabelText("Table name")).toHaveAttribute(
        "placeholder",
        "untitled",
      );
      const run = spyRun("/Users/me/Downloads/join.sql");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).format).toMatchObject({ format: "sqlInsert", tableName: "untitled" });
      vi.restoreAllMocks();

      // A name typed overrides it.
      act(() =>
        openExport({ connectionId: info.connectionId, source: held({ table: null, sql: null }) }),
      );
      const again = await screen.findByRole("dialog");
      await user.click(within(again).getByRole("radio", { name: "SQL" }));
      await user.type(within(again).getByLabelText("Table name"), "archive");
      const second = spyRun("/Users/me/Downloads/join2.sql");
      await user.click(exportButton(again));
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
      expect(requestOf(second).format).toMatchObject({ tableName: "archive" });
    });

    it("offers all rows of a cut-off result by running its statement again", async () => {
      const user = userEvent.setup();
      await setup();
      const source = held({ truncated: true, sql: "select * from events_big" });
      act(() => openExport({ connectionId: info.connectionId, source }));
      let dialog = await screen.findByRole("dialog");
      const shown = within(dialog).getByRole("radio", { name: "The 2 rows shown" });
      expect(shown).toHaveAttribute("aria-checked", "true");

      // Default: the rows shown.
      let run = spyRun("/Users/me/Downloads/shown.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).source).toMatchObject({ kind: "rows", rows });
      vi.restoreAllMocks();

      act(() => openExport({ connectionId: info.connectionId, source }));
      dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All rows" }));
      expect(within(dialog).getByText(/Runs the statement again/)).toBeInTheDocument();
      run = spyRun("/Users/me/Downloads/all.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
      expect(requestOf(run).source).toEqual({ kind: "sql", sql: "select * from events_big" });
    });

    it("says when the statement stopped early, and offers to run it again", async () => {
      const user = userEvent.setup();
      await setup();
      const source = held({ stopped: "cancelled", sql: "select * from events_big" });
      act(() => openExport({ connectionId: info.connectionId, source }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/statement was canceled/)).toBeInTheDocument();
      // Default: the rows that arrived, as shown; "All rows" runs the statement again.
      expect(within(dialog).getByRole("radio", { name: "The 2 rows shown" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      await user.click(within(dialog).getByRole("radio", { name: "All rows" }));
      const run = spyRun("/Users/me/Downloads/all.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).source).toEqual({ kind: "sql", sql: "select * from events_big" });
    });

    it("a result that failed partway says so too", async () => {
      await setup();
      act(() =>
        openExport({ connectionId: info.connectionId, source: held({ stopped: "error" }) }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/failed partway: only the rows/)).toBeInTheDocument();
      expect(within(dialog).getByRole("radio", { name: "All rows" })).toBeInTheDocument();
    });

    it("never runs a writing statement again", async () => {
      const user = userEvent.setup();
      await setup();
      const sql = "delete from users where id < 10 returning id, email";
      act(() =>
        openExport({ connectionId: info.connectionId, source: held({ truncated: true, sql }) }),
      );
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("radio", { name: "All rows" })).toBeNull();
      expect(within(dialog).getByText(/only the rows shown are written/)).toBeInTheDocument();
      const run = spyRun("/Users/me/Downloads/deleted.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).source).toMatchObject({ kind: "rows", rows });
    });

    it("runs no statement again on a session that exports no queries", async () => {
      const user = userEvent.setup();
      await setup();
      // A Redshift session exports its tables and the rows a result shows, never a query.
      const caps = capsOf(info);
      act(() =>
        useConnectionsStore.getState().setInfo({
          ...info,
          capabilities: { ...caps, dialect: "redshift" },
        }),
      );
      act(() =>
        openExport({ connectionId: info.connectionId, source: { kind: "sql", sql: "SELECT 1" } }),
      );
      expect(toast.error).toHaveBeenCalledWith(
        "Exporting a query is not available for this connection",
        expect.anything(),
      );
      expect(screen.queryByRole("dialog")).toBeNull();

      const source = held({ truncated: true, sql: "select * from events_big" });
      act(() => openExport({ connectionId: info.connectionId, source }));
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("radio", { name: "All rows" })).toBeNull();
      expect(within(dialog).getByText(/only the rows shown are written/)).toBeInTheDocument();
      const run = spyRun("/Users/me/Downloads/shown.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).source).toMatchObject({ kind: "rows", rows });
    });

    const capped: Value = { t: "bytes", v: { base64: "", len: 70_000, truncated: true } };

    it("exports a result with a cut binary value by running its statement again", async () => {
      const user = userEvent.setup();
      await setup();
      act(() =>
        openExport({
          connectionId: info.connectionId,
          source: held({ rows: [[{ t: "int", v: 1 }, capped]] }),
        }),
      );
      const dialog = await screen.findByRole("dialog");
      // Not cut at the row limit, yet the rows shown can't be written: "All rows" is the default.
      expect(within(dialog).getByRole("radio", { name: "All rows" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      expect(within(dialog).getByText(/binary values in full/)).toBeInTheDocument();
      const run = spyRun("/Users/me/Downloads/blob.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).source).toEqual({ kind: "sql", sql: "select id, email from users" });
      vi.restoreAllMocks();

      // The rows shown can't be exported as they are.
      act(() =>
        openExport({
          connectionId: info.connectionId,
          source: held({ rows: [[{ t: "int", v: 1 }, capped]] }),
        }),
      );
      const again = await screen.findByRole("dialog");
      await user.click(within(again).getByRole("radio", { name: "The 1 rows shown" }));
      expect(within(again).getByText(/cut to its 64 KiB preview/)).toBeInTheDocument();
      expect(exportButton(again)).toBeDisabled();
    });

    it("points to the table when running the statement again can't help", async () => {
      await setup();
      // MySQL caps blobs in query exports too; and a later result set has no statement to rerun.
      const mysql = await ipc.connections.connect("p-shop-mysql");
      useConnectionsStore.getState().add(mysql);
      act(() =>
        openExport({
          connectionId: mysql.connectionId,
          source: held({ rows: [[{ t: "int", v: 1 }, capped]] }),
        }),
      );
      let dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("radio", { name: "All rows" })).toBeNull();
      expect(within(dialog).getByText(/Export its table instead/)).toBeInTheDocument();
      expect(exportButton(dialog)).toBeDisabled();

      act(() => closeExport());
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      act(() =>
        openExport({
          connectionId: info.connectionId,
          source: held({ rows: [[{ t: "int", v: 1 }, capped]], sql: null }),
        }),
      );
      dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByText(/Export its table instead/)).toBeInTheDocument();
      expect(exportButton(dialog)).toBeDisabled();
      await ipc.connections.disconnect(mysql.connectionId);
    });

    it("lets go of the result's rows once the dialog has closed", async () => {
      const user = userEvent.setup();
      await setup();
      act(() => openExport({ connectionId: info.connectionId, source: held() }));
      let dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      await waitFor(() => expect(useExportStore.getState().target).toBeNull());

      // Closed while the export runs: released when it ends.
      act(() => openExport({ connectionId: info.connectionId, source: held() }));
      dialog = await screen.findByRole("dialog");
      const { ctl } = controlledRun("/Users/me/Downloads/r.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(useExportStore.getState().run).not.toBeNull());
      act(() => closeExport());
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(useExportStore.getState().target).not.toBeNull();
      act(() =>
        ctl.finish({ path: "/Users/me/Downloads/r.csv", rows: 2, bytes: 40, durationMs: 2 }),
      );
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(useExportStore.getState().target).toBeNull();
    });
  });

  /** The checkbox of the table labelled `label` in `list`. */
  const tableBox = (list: HTMLElement, label: string) =>
    within(within(list).getByText(label).closest("label")!).getByRole("checkbox");

  it("without a table tab, ⌘⇧E exports the current schema's tables", async () => {
    const user = userEvent.setup();
    await setup();
    act(() => {
      useConnectionsStore.getState().setActive(info.connectionId);
      useConnectionsStore.getState().setCurrentSchema(info.connectionId, "public");
      useTabsStore.getState().newQuery(info.connectionId);
    });
    const dialog = await openExportKey();
    // Every database is listed; the current one is open with the tables of all its schemas.
    const dbs = await within(dialog).findByRole("list", { name: "Databases" });
    expect(within(dbs).getByText("ecommerce_sales")).toBeInTheDocument();
    const list = await within(dialog).findByRole("list", { name: "Tables of tabler_dev" });
    await within(list).findByText("public.users");
    await waitFor(() =>
      expect(tableBox(list, "public.users")).toHaveAttribute("aria-checked", "true"),
    );
    // Only the current schema's tables are checked.
    expect(tableBox(list, "public.posts")).toHaveAttribute("aria-checked", "true");
    expect(tableBox(list, "inventory.items")).toHaveAttribute("aria-checked", "false");
    // Narrow to the tables matching "post": uncheck all (some → all → none), search, pick them.
    const all = within(dialog).getByRole("checkbox", { name: "Select all tables" });
    expect(all).toHaveAttribute("aria-checked", "mixed");
    await user.click(all);
    expect(all).toHaveAttribute("aria-checked", "true");
    await user.click(all);
    expect(all).toHaveAttribute("aria-checked", "false");
    await user.type(within(dialog).getByRole("textbox", { name: "Search tables" }), "post");
    const posts = within(list).getAllByRole("checkbox");
    expect(posts.length).toBeGreaterThan(1);
    for (const b of posts) await user.click(b);
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    expect(within(dialog).getByRole("radio", { name: "One file" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
    await user.click(within(dialog).getByRole("checkbox", { name: "Include table structure" }));
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/public.sql");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledOnce();
    const req = run.mock.calls[0]![1];
    expect(req.layout).toBe("singleFile");
    expect(req.target).toBe("/Users/me/Downloads/public.sql");
    expect(req.database).toBeNull();
    expect(req.encoding).toBe("utf8");
    expect(req.tables.length).toBe(posts.length);
    expect(req.tables.every((t) => t.name.includes("post"))).toBe(true);
    expect(req.format).toMatchObject({ format: "sqlInsert", structure: true, content: true });
    expect(toast.success.mock.calls[0]![0]).toBe(`Exported ${posts.length} tables`);
  });

  it("writes Excel files per table into a folder when asked", async () => {
    const user = userEvent.setup();
    await setup();
    act(() => openExportTables(info.connectionId, [{ schema: "public", name: "users" }]));
    const dialog = await screen.findByRole("dialog");
    const list = await within(dialog).findByRole("list", { name: "Tables of tabler_dev" });
    await within(list).findByText("public.users");
    // Only the table passed is checked.
    await waitFor(() => expect(within(dialog).getByText(/· 1 of \d+ tables/)).toBeInTheDocument());
    await user.click(within(dialog).getByRole("radio", { name: "Excel" }));
    // A workbook is never transcoded: no encoding choice.
    expect(within(dialog).queryByRole("combobox", { name: "Encoding" })).toBeNull();
    await user.click(within(dialog).getByRole("radio", { name: "One file per table" }));
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports/");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(window.prompt).toHaveBeenCalledWith("Export the tables into folder", expect.any(String));
    expect(run.mock.calls[0]![1]).toMatchObject({
      layout: "filePerTable",
      target: "/Users/me/Exports",
      tables: [{ schema: "public", name: "users" }],
      format: { format: "xlsx", header: true },
      database: null,
      createFolder: false,
    });
  });

  it("preserves unrelated per-table SQL settings when a global script option changes", async () => {
    const user = userEvent.setup();
    await setup();
    act(() =>
      openExportTables(info.connectionId, [
        { schema: "public", name: "users" },
        { schema: "public", name: "posts" },
      ]),
    );
    const dialog = await screen.findByRole("dialog");
    const checkbox = (name: string) => within(dialog).getByRole("checkbox", { name });
    await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
    const dropUsers = await within(dialog).findByRole("checkbox", { name: "Drop of public.users" });
    await user.click(checkbox("Drop table if exists"));
    expect(dropUsers).toBeChecked();
    expect(checkbox("Drop of public.posts")).toBeChecked();
    await user.click(dropUsers);
    await user.click(checkbox("Data of public.posts"));
    expect(dropUsers).not.toBeChecked();
    expect(checkbox("Data of public.posts")).not.toBeChecked();

    await user.click(checkbox("Include table structure"));
    expect(checkbox("Structure of public.users")).toBeChecked();
    expect(checkbox("Structure of public.posts")).toBeChecked();
    expect(dropUsers).not.toBeChecked();
    expect(checkbox("Drop of public.posts")).toBeChecked();
    expect(checkbox("Data of public.posts")).not.toBeChecked();

    // The global content option still changes content for every table, even one with an override.
    await user.click(checkbox("Include table content"));
    await user.click(checkbox("Include table content"));
    expect(checkbox("Data of public.posts")).toBeChecked();
    expect(dropUsers).not.toBeChecked();

    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/qa.sql");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Exported 2 tables", expect.anything()),
    );
    expect(run).toHaveBeenCalledOnce();
    const request = run.mock.calls[0]![1];
    expect(
      Object.fromEntries(
        request.tables.map((table, index) => [table.name, request.tableScripts?.[index]]),
      ),
    ).toEqual({
      users: { structure: true, dropTable: false, content: true },
      posts: { structure: true, dropTable: true, content: true },
    });
  });

  it("exports tables of several databases, a folder per database", async () => {
    const user = userEvent.setup();
    await setup();
    act(() => openExportTables(info.connectionId, [{ schema: "public", name: "users" }]));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByRole("list", { name: "Tables of tabler_dev" });
    // Checking a closed database opens it and checks all its tables once they are loaded.
    await user.click(
      await within(dialog).findByRole("checkbox", { name: "Select all tables of ecommerce_sales" }),
    );
    const other = await within(dialog).findByRole("list", { name: "Tables of ecommerce_sales" });
    await within(other).findByText("orders");
    await waitFor(() => expect(tableBox(other, "orders")).toHaveAttribute("aria-checked", "true"));
    expect(
      within(dialog).getByRole("checkbox", { name: "Select all tables of ecommerce_sales" }),
    ).toHaveAttribute("aria-checked", "true");
    expect(within(dialog).getByText(/into a folder, a folder per database/)).toBeInTheDocument();
    // One file per table in CSV, in the encoding chosen.
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    await user.click(within(dialog).getByRole("combobox", { name: "Encoding" }));
    await user.click(await screen.findByRole("option", { name: "UTF-8 with BOM" }));
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
    const run = vi.spyOn(ipc.exports, "runTables");
    await user.click(exportButton(dialog));
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(run).toHaveBeenCalledTimes(2);
    expect(run.mock.calls[0]![1]).toMatchObject({
      tables: [{ schema: "public", name: "users" }],
      target: "/Users/me/Exports/tabler_dev",
      database: null,
      createFolder: true,
      encoding: "utf8Bom",
      layout: "filePerTable",
    });
    const second = run.mock.calls[1]![1];
    expect(second).toMatchObject({
      target: "/Users/me/Exports/ecommerce_sales",
      database: "ecommerce_sales",
      createFolder: true,
    });
    expect(second.tables.map((t) => t.name)).toEqual([
      "customers",
      "orders",
      "order_items",
      "daily_revenue",
    ]);
    expect(toast.success.mock.calls[0]![0]).toBe("Exported 5 tables from 2 databases");
  });

  it("Export Single Table… switches to a single-table form with TablePlus formats", async () => {
    const user = userEvent.setup();
    const tabId = await setup();
    const table = { schema: "public", name: "users" };
    act(() => openExportTables(info.connectionId, [table]));
    const dialog = await screen.findByRole("dialog");
    await user.click(await within(dialog).findByRole("button", { name: "Export Single Table…" }));
    await waitFor(() =>
      expect(
        within(screen.getByRole("dialog")).queryByRole("list", { name: "Databases" }),
      ).toBeNull(),
    );
    const single = screen.getByRole("dialog");
    expect(within(single).getAllByText(/users/).length).toBeGreaterThan(0);
    const formats = within(single).getByRole("radiogroup", { name: "Format" });
    expect(
      within(formats)
        .getAllByRole("radio")
        .map((radio) => radio.textContent),
    ).toEqual(["CSV", "JSON", "SQL", "Excel"]);
    act(() => useTabsStore.getState().close(tabId));
    const run = spyRun();
    await waitFor(() => expect(exportButton(single)).toBeEnabled());
    await user.click(exportButton(single));
    await waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(requestOf(run).source).toMatchObject({ kind: "table", table, filter: null });
    expect(requestOf(run).source).not.toHaveProperty("offset");
  });

  it("shows the open containing folder popup after an export when the preference is on", async () => {
    const user = userEvent.setup();
    resetPrefsForTests(DEFAULT_PREFS);
    await setup();
    render(<NotifyHost />);
    const dialog = await openFromShortcut();
    const spy = spyRun("/Users/me/Downloads/users.csv");
    await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
    await user.click(exportButton(dialog));
    const popup = await screen.findByRole("alertdialog");
    expect(spy).toHaveBeenCalledOnce();
    expect(within(popup).getByText("Export completed")).toBeInTheDocument();
    expect(within(popup).getByText(/^Exported \d+ rows$/)).toBeInTheDocument();
    expect(within(popup).getByText(/users\.csv · /)).toBeInTheDocument();
    expect(within(popup).getByRole("button", { name: REVEAL_LABEL })).toBeInTheDocument();
    expect(toast.success).not.toHaveBeenCalled();
    // OK has the focus: Return closes it.
    expect(within(popup).getByRole("button", { name: "OK" })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  /** The "Encoding" select of the dialog. */
  const encodingSelect = (dialog: HTMLElement) =>
    within(dialog).getByRole("combobox", { name: "Encoding" });

  describe("CSV Space quote and custom decimal separator", () => {
    it("offers Space as a quote and sends it", async () => {
      const user = userEvent.setup();
      await setup();
      const dialog = await openFromShortcut();
      await user.click(within(dialog).getByRole("combobox", { name: "Quote" }));
      await user.click(screen.getByRole("option", { name: "Space" }));
      const run = spyRun("/Users/me/Downloads/space.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).format).toMatchObject({ format: "csv", quote: "space" });
    });

    it("takes a custom decimal separator, and refuses one that cannot be written", async () => {
      const user = userEvent.setup();
      await setup();
      const dialog = await openFromShortcut();
      await user.click(within(dialog).getByRole("combobox", { name: "Decimal" }));
      await user.click(screen.getByRole("option", { name: "Other…" }));
      // Nothing typed yet: not a separator.
      expect(within(dialog).getByText(/Type the decimal separator/)).toBeVisible();
      expect(exportButton(dialog)).toBeDisabled();
      const field = within(dialog).getByRole("textbox", { name: "Custom decimal separator" });
      await user.type(field, "5");
      expect(within(dialog).getByText(/not a digit or a quote/)).toBeVisible();
      expect(exportButton(dialog)).toBeDisabled();
      await user.clear(field);
      await user.type(field, "#");
      expect(exportButton(dialog)).toBeEnabled();
      const run = spyRun("/Users/me/Downloads/hash.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).format).toMatchObject({ format: "csv", decimal: "#" });
      // Remembered with the other options: the field is open the next time.
      expect(JSON.parse(localStorage.getItem(EXPORT_OPTIONS_KEY)!).csv.decimal).toBe("#");
    });
  });

  describe("the columns of the grid", () => {
    it("follows the grid's order when columns were only dragged", async () => {
      const user = userEvent.setup();
      const tabId = await setup();
      // Nothing hidden, `email` dragged to the front.
      useTableTabsStore.getState().update(tabId, {
        columnState: { widths: {}, order: ["email"], hidden: [] },
      });
      const dialog = await openFromShortcut();
      await within(dialog).findByRole("radio", { name: "Current page" });
      const run = spyRun("/Users/me/Downloads/ordered.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      const source = requestOf(run).source;
      expect(source.kind === "table" ? source.columns : null).toEqual(
        expect.arrayContaining(["email", "id"]),
      );
      expect(source.kind === "table" ? source.columns?.[0] : null).toBe("email");
    });

    it("has no column choice while the grid is as the table is", async () => {
      await setup();
      const dialog = await openFromShortcut();
      await within(dialog).findByRole("radio", { name: "Current page" });
      expect(within(dialog).queryByText(/in grid order|Only visible columns/)).toBeNull();
    });
  });

  describe("the encoding of View Using Encoding", () => {
    it("preselects the connection's encoding and writes the file in it", async () => {
      const user = userEvent.setup();
      localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ format: "csv" }));
      await setup();
      vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("latin1");
      const dialog = await openFromShortcut();
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Latin-1"));
      expect(within(dialog).getByText("Follows View Using Encoding (latin1)")).toBeVisible();
      const run = spyRun("/Users/me/Downloads/latin.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).encoding).toBe("latin1");
      // The remembered choice is the user's, not the connection's.
      expect(JSON.parse(localStorage.getItem(EXPORT_OPTIONS_KEY)!).encoding).toBe("utf8");
    });

    it("keeps the remembered choice for a UTF-8 connection", async () => {
      localStorage.setItem(
        EXPORT_OPTIONS_KEY,
        JSON.stringify({ format: "csv", encoding: "utf8Bom" }),
      );
      await setup();
      const spy = vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("utf8mb4");
      const dialog = await openFromShortcut();
      await waitFor(() => expect(spy).toHaveBeenCalled());
      expect(encodingSelect(dialog)).toHaveTextContent("UTF-8 with BOM");
      expect(within(dialog).queryByText(/Follows View Using Encoding/)).toBeNull();
    });

    it("lets the user's own choice win", async () => {
      const user = userEvent.setup();
      localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ format: "csv" }));
      await setup();
      vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("WIN1252");
      const dialog = await openFromShortcut();
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Windows-1252"));
      await user.click(encodingSelect(dialog));
      await user.click(await screen.findByRole("option", { name: "UTF-16 LE" }));
      expect(encodingSelect(dialog)).toHaveTextContent("UTF-16 LE");
      expect(within(dialog).queryByText(/Follows View Using Encoding/)).toBeNull();
      const run = spyRun("/Users/me/Downloads/utf16.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).encoding).toBe("utf16Le");
    });

    // Export Current Page… (the grid's right-click menu) opens the dialog with a pre-set form (a
    // draft written from outside); the connection's encoding applies to it like to any other.
    it("also follows it in the dialog opened by Export Current Page…", async () => {
      const user = userEvent.setup();
      localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ format: "csv" }));
      const tabId = await setup();
      vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("latin1");
      act(() =>
        openExportCurrentPage(info.connectionId, { schema: "public", name: "users" }, tabId),
      );
      const dialog = await screen.findByRole("dialog");
      expect(within(dialog).getByRole("heading", { name: "Export result" })).toBeVisible();
      expect(within(dialog).queryByRole("radio", { name: "Current page" })).toBeNull();
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Latin-1"));
      expect(within(dialog).getByText("Follows View Using Encoding (latin1)")).toBeVisible();
      const run = spyRun("/Users/me/Downloads/page.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(run).encoding).toBe("latin1");
      expect(JSON.parse(localStorage.getItem(EXPORT_OPTIONS_KEY)!).encoding).toBe("utf8");
    });

    it("lets a manual choice win in the Export Current Page… dialog, also when it reopens", async () => {
      const user = userEvent.setup();
      localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ format: "csv" }));
      const tabId = await setup();
      vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("latin1");
      act(() =>
        openExportCurrentPage(info.connectionId, { schema: "public", name: "users" }, tabId),
      );
      let dialog = await screen.findByRole("dialog");
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Latin-1"));
      await user.click(encodingSelect(dialog));
      await user.click(await screen.findByRole("option", { name: "UTF-16 LE" }));
      expect(within(dialog).queryByText(/Follows View Using Encoding/)).toBeNull();
      const { spy, ctl } = controlledRun("/Users/me/Downloads/page.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(spy).toHaveBeenCalledOnce());
      expect(requestOf(spy).encoding).toBe("utf16Le");
      // Closed and reopened while it runs: the choice is still the user's.
      act(() => closeExport());
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      dialog = await openFromShortcut();
      expect(encodingSelect(dialog)).toHaveTextContent("UTF-16 LE");
      expect(useExportStore.getState().draft).toMatchObject({ encodingTouched: true });
      act(() =>
        ctl.finish({ path: "/Users/me/Downloads/page.csv", rows: 3, bytes: 90, durationMs: 1 }),
      );
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    });

    it("still follows it when a form that followed it reopens on a running export", async () => {
      const user = userEvent.setup();
      localStorage.setItem(EXPORT_OPTIONS_KEY, JSON.stringify({ format: "csv" }));
      await setup();
      vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("latin1");
      let dialog = await openFromShortcut();
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Latin-1"));
      const { spy, ctl } = controlledRun("/Users/me/Downloads/users.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(spy).toHaveBeenCalledOnce());
      act(() => closeExport());
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      dialog = await openFromShortcut();
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Latin-1"));
      expect(within(dialog).getByText("Follows View Using Encoding (latin1)")).toBeVisible();
      // The form remembers the user's own encoding next to the one it follows.
      expect(useExportStore.getState().draft).toMatchObject({
        encodingTouched: false,
        rememberedEncoding: "utf8",
      });
      expect(useExportStore.getState().draft?.options.encoding).toBe("latin1");
      act(() =>
        ctl.finish({ path: "/Users/me/Downloads/users.csv", rows: 3, bytes: 90, durationMs: 1 }),
      );
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    });

    it("also sets the encoding of the multi-table export", async () => {
      const user = userEvent.setup();
      await setup();
      vi.spyOn(ipc.connections, "getEncoding").mockResolvedValue("latin1");
      act(() => openExportTables(info.connectionId, [{ schema: "public", name: "users" }]));
      const dialog = await screen.findByRole("dialog");
      await within(dialog).findByRole("list", { name: "Tables of tabler_dev" });
      await user.click(within(dialog).getByRole("radio", { name: "CSV" }));
      await waitFor(() => expect(encodingSelect(dialog)).toHaveTextContent("Latin-1"));
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
      const run = vi.spyOn(ipc.exports, "runTables");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]![1].encoding).toBe("latin1");
    });
  });

  describe("⇧⌘E and File ▸ Export… (the multi-table export)", () => {
    it("opens the tables export with the active table checked, not its single export", async () => {
      await setup();
      const dialog = await openExportKey();
      const source = useExportStore.getState().target?.source;
      expect(source).toMatchObject({
        kind: "tables",
        schema: "public",
        tables: [{ schema: "public", name: "users" }],
      });
      const list = await within(dialog).findByRole("list", { name: "Tables of tabler_dev" });
      await within(list).findByText("public.users");
      await waitFor(() =>
        expect(tableBox(list, "public.users")).toHaveAttribute("aria-checked", "true"),
      );
      // Only the table of the tab: the others are there to be picked.
      expect(tableBox(list, "public.posts")).toHaveAttribute("aria-checked", "false");
    });

    it("keeps the table tab's own Export button on its filtered rows", async () => {
      const tabId = await setup();
      useTableTabsStore.getState().update(tabId, {
        filters: [newFilterRow("id", "gt", "10")],
      });
      await openFromShortcut();
      expect(useExportStore.getState().target?.source).toEqual({
        kind: "table",
        table: { schema: "public", name: "users" },
        tabId,
      });
    });

    it("exports the whole current schema when no table tab is active", async () => {
      await setup();
      act(() => {
        useConnectionsStore.getState().setActive(info.connectionId);
        useConnectionsStore.getState().setCurrentSchema(info.connectionId, "public");
        useTabsStore.getState().newQuery(info.connectionId);
      });
      await openExportKey();
      expect(useExportStore.getState().target?.source).toMatchObject({
        kind: "tables",
        schema: "public",
        all: true,
      });
    });
  });

  describe("all results of a run", () => {
    const col = (name: string): ResultColumn => ({
      name,
      dataType: "int8",
      kind: "int",
      nullable: false,
      table: null,
    });

    /** A query tab whose finished run holds `count` result sets, as the editor leaves it. */
    function runWithResults(count: number, runId = "run-1", seed = 0): string {
      const tabId = useTabsStore.getState().newQuery(info.connectionId);
      const run: RunState = {
        ...newRun(runId, "select 1; select 2; select 3", 0),
        status: "done",
        finishedAt: 1,
        totalMs: 1,
        statements: [],
        results: [],
      };
      for (let i = 0; i < count; i++) {
        const id = resultId(runId, i, 0);
        run.statements.push({
          index: i,
          sql: `select ${i + 1} as n${i}`,
          span: { start: 0, end: 1, line: 1 },
          status: "ok",
          result: null,
          error: null,
        } as RunState["statements"][number]);
        run.results.push({
          id,
          statementIndex: i,
          set: 0,
          columns: [col(`n${i}`)],
          done: true,
          truncated: false,
          durationMs: 1,
        });
        resultData.setColumns(id, [col(`n${i}`)]);
        resultData.append(id, [[{ t: "int", v: seed + i }], [{ t: "int", v: seed + i + 10 }]]);
      }
      updateQueryTab(tabId, { run, pane: run.results[0]!.id });
      return tabId;
    }

    const shown = (tabId: string, index = 0) => {
      const result = getQueryTab(tabId).run!.results[index]!;
      updateQueryTab(tabId, { pane: result.id });
      return shownResultSource(tabId)!;
    };

    beforeEach(() => {
      useQueryTabsStore.setState({ slices: {} });
      useResultsStore.setState({ pins: {} });
      resultData.dropWhere(() => true);
    });

    it.each(["Cancel", "Escape"] as const)(
      "returns focus to the query result's Export action after %s so it can reopen",
      async (closeWith) => {
        const user = userEvent.setup();
        await setup();
        const tab = runWithResults(2);
        render(
          <button type="button" onClick={() => exportQuery(tab)}>
            Export query result
          </button>,
        );
        const opener = screen.getByRole("button", { name: "Export query result" });
        await user.click(opener);
        const dialog = await screen.findByRole("dialog", { name: "Export result" });
        if (closeWith === "Cancel")
          await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
        else await user.keyboard("{Escape}");

        await waitFor(() => expect(opener).toHaveFocus());
        expect(dialog).not.toBeInTheDocument();
        await user.keyboard("{Enter}");
        expect(await screen.findByRole("dialog", { name: "Export result" })).toBeInTheDocument();
      },
    );

    it("leaves focus on another control when it moved during the export dialog close", async () => {
      const user = userEvent.setup();
      await setup();
      const tab = runWithResults(2);
      render(
        <>
          <button type="button" onClick={() => exportQuery(tab)}>
            Export query result
          </button>
          <button type="button">Another workspace control</button>
        </>,
      );
      const other = screen.getByRole("button", { name: "Another workspace control" });
      await user.click(screen.getByRole("button", { name: "Export query result" }));
      const dialog = await screen.findByRole("dialog", { name: "Export result" });
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      other.focus();

      await waitFor(() => expect(useExportStore.getState().target).toBeNull());
      expect(other).toHaveFocus();
    });

    it("exports all results from the query that invoked Export even if another tab gains focus", async () => {
      const user = userEvent.setup();
      await setup();
      const original = runWithResults(2);
      const other = runWithResults(3, "run-2", 100);
      act(() => {
        useTabsStore.getState().activate(original);
        exportQuery(original);
        useTabsStore.getState().activate(other);
      });

      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All results (2)" }));
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
      const all = vi.spyOn(ipc.exports, "runResults");
      await user.click(exportButton(dialog));

      await waitFor(() => expect(all).toHaveBeenCalledOnce());
      expect(all.mock.calls[0]![1].results.map((result) => result.rows[0])).toEqual([
        [{ t: "int", v: 0 }],
        [{ t: "int", v: 1 }],
      ]);
    });

    it("exports a committed pin alongside the other results of its run", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(2);
      const [first, second] = getQueryTab(tabId).run!.results;
      act(() => {
        const pinId = pinResult(tabId, first!, "Result 1", "select 1")!;
        // A commit updates the pin's buffer. The hidden source buffer is still the original.
        resultData.replaceRows(pinId, [[{ t: "int", v: 42 }], [{ t: "int", v: 10 }]]);
        updateQueryTab(tabId, { pane: second!.id });
        exportQuery(tabId);
      });

      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All results (2)" }));
      vi.spyOn(destination, "pickExportFolder").mockResolvedValue("C:\\QA\\Results");
      const all = vi.spyOn(ipc.exports, "runResults");
      await user.click(exportButton(dialog));

      await waitFor(() => expect(all).toHaveBeenCalledOnce());
      expect(all.mock.calls[0]![1].results).toMatchObject([
        { label: "Result 1", rows: [[{ t: "int", v: 42 }], [{ t: "int", v: 10 }]] },
        { label: "Result 2", rows: [[{ t: "int", v: 1 }], [{ t: "int", v: 11 }]] },
      ]);
    });

    it("blocks duplicate SQL result columns before the picker while keeping CSV and JSON available", async () => {
      const user = userEvent.setup();
      await setup();
      const tab = runWithResults(2);
      const duplicate = getQueryTab(tab).run!.results[1]!;
      const duplicateRows = [
        [
          { t: "int" as const, v: 1 },
          { t: "int" as const, v: 2 },
        ],
      ];
      act(() => {
        resultData.setColumns(duplicate.id, [col("id"), col("id")]);
        resultData.replaceRows(duplicate.id, duplicateRows);
        openExport({ connectionId: info.connectionId, source: shown(tab, 1) });
      });
      const dialog = await screen.findByRole("dialog");
      const form = within(dialog);
      const pickFile = vi.spyOn(destination, "pickExportPath").mockResolvedValue(null);
      const pickFolder = vi
        .spyOn(destination, "pickExportFolder")
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce("C:\\QA\\Results");
      const one = vi.spyOn(ipc.exports, "run");
      const all = vi.spyOn(ipc.exports, "runResults");

      await user.click(form.getByRole("radio", { name: "SQL" }));
      expect(exportButton(dialog)).toBeDisabled();
      expect(
        form.getByText(/More than one field is named "id".*unique column aliases/),
      ).toBeVisible();
      await user.click(form.getByRole("radio", { name: "All results (2)" }));
      expect(exportButton(dialog)).toBeDisabled();
      expect(form.getByText(/Result 2: .*"id".*unique column aliases/)).toBeVisible();
      fireEvent.keyDown(dialog, { key: "Enter", ctrlKey: true });
      expect(pickFile).not.toHaveBeenCalled();
      expect(pickFolder).not.toHaveBeenCalled();
      expect(one).not.toHaveBeenCalled();
      expect(all).not.toHaveBeenCalled();

      await user.click(form.getByRole("radio", { name: "CSV" }));
      expect(exportButton(dialog)).toBeEnabled();
      await user.click(exportButton(dialog));
      await waitFor(() => expect(pickFolder).toHaveBeenCalledOnce());
      expect(all).not.toHaveBeenCalled();

      await user.click(form.getByRole("radio", { name: "JSON" }));
      expect(exportButton(dialog)).toBeEnabled();
      await user.click(exportButton(dialog));
      await waitFor(() => expect(all).toHaveBeenCalledOnce());
      expect(all.mock.calls[0]![1]).toMatchObject({ format: { format: "json" } });
      expect(all.mock.calls[0]![1].results[1]).toMatchObject({
        columns: [{ name: "id" }, { name: "id" }],
        rows: duplicateRows,
      });
    });

    it("offers this result or all of them when the run holds several", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(2);
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId, 1) }));
      const dialog = await screen.findByRole("dialog");
      const scope = within(dialog).getByRole("radiogroup", { name: "Results" });
      expect(within(scope).getByRole("radio", { name: "This result" })).toHaveAttribute(
        "aria-checked",
        "true",
      );
      // This result is what it was: the one shown.
      const single = spyRun("/Users/me/Downloads/one.csv");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(requestOf(single).source).toMatchObject({ kind: "rows" });
      vi.restoreAllMocks();

      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId, 1) }));
      const again = await screen.findByRole("dialog");
      await user.click(within(again).getByRole("radio", { name: "All results (2)" }));
      await user.click(within(again).getByRole("radio", { name: "Excel" }));
      expect(within(again).getByText("One workbook with a sheet per result")).toBeVisible();
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/results.xlsx");
      const all = vi.spyOn(ipc.exports, "runResults");
      const one = vi.spyOn(ipc.exports, "run");
      await user.click(exportButton(again));
      await waitFor(() => expect(toast.success).toHaveBeenCalledTimes(2));
      expect(one).not.toHaveBeenCalled();
      const req = all.mock.calls[0]![1];
      expect(req).toMatchObject({
        layout: "singleFile",
        target: "/Users/me/Downloads/results.xlsx",
        format: { format: "xlsx", header: true },
      });
      expect(req.results.map((r) => r.label)).toEqual(["Result 1", "Result 2"]);
      expect(req.results.map((r) => r.rows.length)).toEqual([2, 2]);
      expect(toast.success.mock.calls[1]![0]).toBe("Exported 2 results");
    });

    it("seeds a failed all-results save with the exact compound extension for that scope only", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(2);
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId) }));
      const dialog = await screen.findByRole("dialog");
      const form = within(dialog);
      const all = form.getByRole("radio", { name: "All results (2)" });
      const one = form.getByRole("radio", { name: "This result" });
      await user.click(all);
      await user.click(form.getByRole("radio", { name: "SQL" }));
      await user.click(form.getByRole("checkbox", { name: "Compress the file using Gzip" }));
      const path = "C:\\QA\\Reports Dec.SQL.gz";
      const error = exportDestinationConflict(path);
      const pick = vi
        .spyOn(destination, "pickExportPath")
        .mockResolvedValueOnce(path)
        .mockResolvedValue(null);
      const run = vi.spyOn(ipc.exports, "runResults").mockRejectedValueOnce(error);

      await user.click(exportButton(dialog));
      expect(await form.findByRole("alert")).toHaveTextContent(error.message);
      expect(run.mock.calls[0]![1]).toMatchObject({ target: path, layout: "singleFile" });
      await user.click(exportButton(dialog));
      expect(pick.mock.lastCall?.[0]).toBe("Reports Dec.SQL.gz");

      await user.click(one);
      await user.click(all);
      await user.click(exportButton(dialog));
      expect(pick.mock.lastCall?.[0]).toBe("results.sql.gz");
      expect(run).toHaveBeenCalledOnce();

      pick.mockResolvedValueOnce(path);
      run.mockRejectedValueOnce(error);
      await user.click(exportButton(dialog));
      await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
      expect(await form.findByRole("alert")).toHaveTextContent(error.message);
      await user.click(form.getByRole("radio", { name: "Excel" }));
      await user.click(exportButton(dialog));
      expect(pick.mock.lastCall?.[0]).toBe("results.xlsx");
      expect(run).toHaveBeenCalledTimes(2);
    });

    it.each(["CSV", "JSON"] as const)(
      "keeps the %s results folder for retry when another export changes the last folder",
      async (format) => {
        const user = userEvent.setup();
        await setup();
        const tabId = runWithResults(2);
        act(() => exportQuery(tabId));
        const dialog = await screen.findByRole("dialog", { name: "Export result" });
        const form = within(dialog);
        await user.click(form.getByRole("radio", { name: "All results (2)" }));
        await user.click(form.getByRole("radio", { name: format }));
        const prefix = form.getByLabelText("File prefix");
        await user.clear(prefix);
        await user.type(prefix, "Weekly Extract");
        const folder = "C:\\QA\\Weekly Extracts";
        const nextFolder = "C:\\QA\\Corrected";
        const error = new Error("Could not create one of the result files");
        const pick = vi
          .spyOn(destination, "pickExportFolder")
          .mockResolvedValueOnce(folder)
          .mockResolvedValueOnce(null)
          .mockResolvedValueOnce(nextFolder);
        const run = vi.spyOn(ipc.exports, "runResults").mockRejectedValueOnce(error);

        await user.click(exportButton(dialog));
        expect(await form.findByRole("alert")).toHaveTextContent(error.message);
        expect(run.mock.calls[0]![1]).toMatchObject({ target: folder, layout: "filePerTable" });
        saveLastDir("D:\\Another Export");

        await user.click(exportButton(dialog));
        expect(pick.mock.lastCall).toEqual([folder, "Export Results To"]);
        expect(run).toHaveBeenCalledOnce();
        expect(prefix).toHaveValue("Weekly Extract");
        expect(form.getByRole("radio", { name: format })).toHaveAttribute("aria-checked", "true");

        await user.click(exportButton(dialog));
        await waitFor(() => expect(run).toHaveBeenCalledTimes(2));
        expect(pick.mock.lastCall).toEqual([folder, "Export Results To"]);
        const previous = run.mock.calls[0]![1];
        expect(run.mock.calls[1]![1]).toMatchObject({
          target: nextFolder,
          layout: previous.layout,
          format: previous.format,
          results: previous.results,
        });
      },
    );

    it("keeps Cancel available after a detached folder export's cancel request fails", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(2);
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId) }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All results (2)" }));
      vi.spyOn(destination, "pickExportFolder").mockResolvedValue("C:\\QA\\Exports");
      const canceled = { code: "CANCELLED", message: "export canceled" };
      let finish: (() => void) | undefined;
      const run = vi.spyOn(ipc.exports, "runResults").mockImplementation(
        () =>
          new Promise((_, reject) => {
            finish = () => reject(canceled);
          }),
      );
      const cancel = vi
        .spyOn(ipc.exports, "cancel")
        .mockRejectedValueOnce(new Error("Cancellation request timed out"))
        .mockResolvedValue(undefined);
      const client = new QueryClient();
      const disconnect = renderHook(useDisconnect, {
        wrapper: ({ children }) => (
          <QueryClientProvider client={client}>{children}</QueryClientProvider>
        ),
      });
      let closing: Promise<void> | undefined;
      try {
        await user.click(exportButton(dialog));
        const request = run.mock.calls[0]![1];
        expect(request).toMatchObject({ target: "C:\\QA\\Exports", layout: "filePerTable" });

        await act(async () => {
          closing = disconnect.result.current.mutateAsync(info.connectionId);
        });
        expect(useExportStore.getState().open).toBe(false);
        expect(toast.loading).toHaveBeenLastCalledWith(
          "Exporting Exports",
          expect.objectContaining({ action: expect.objectContaining({ label: "Cancel Export" }) }),
        );
        const { action } = toast.loading.mock.lastCall![1] as { action: Action };
        // Sonner removes its toast when a click on the action is not prevented.
        const button = render(
          <button onClick={action.onClick}>Cancel detached export</button>,
        ).getByRole("button", { name: "Cancel detached export" });
        await act(async () => {
          expect(fireEvent.click(button)).toBe(false);
        });
        expect(cancel).toHaveBeenCalledExactlyOnceWith(request.exportId, true);
        expect(toast.error).toHaveBeenCalledWith("Could not cancel the export", {
          description: "Cancellation request timed out",
        });
        expect(useExportStore.getState().run?.cancelling).toBe(false);

        await act(async () => {
          expect(fireEvent.click(button)).toBe(false);
        });
        expect(cancel.mock.calls).toEqual([
          [request.exportId, true],
          [request.exportId, true],
        ]);
        expect(useExportStore.getState().run?.cancelling).toBe(true);
        await act(async () => {
          finish?.();
          await closing;
        });
        expect(toast.dismiss).toHaveBeenCalledWith("export-progress");
        expect(toast.message).toHaveBeenCalledWith("Export canceled", {
          description: "No file was written.",
        });

        const next = await ipc.connections.connect("p-local-pg");
        const nextRequest = { ...request, exportId: "next-folder-export" };
        await act(async () => {
          useConnectionsStore.getState().add(next);
          void runExportResults(next.connectionId, nextRequest);
        });
        await act(async () => {
          expect(fireEvent.click(button)).toBe(false);
        });
        expect(cancel).toHaveBeenCalledTimes(2);
        expect(useExportStore.getState().run).toMatchObject({
          exportId: nextRequest.exportId,
          cancelling: false,
        });
      } finally {
        await act(async () => {
          finish?.();
          await closing;
        });
      }
    });

    it("writes a file per result into a folder for CSV and JSON", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(3);
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId) }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All results (3)" }));
      expect(
        within(dialog).getByText(/One \.csv file per result in the folder you choose/),
      ).toBeVisible();
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Exports");
      const all = vi.spyOn(ipc.exports, "runResults");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(window.prompt).toHaveBeenCalledWith("Export Results To", expect.any(String));
      expect(all.mock.calls[0]![1]).toMatchObject({
        layout: "filePerTable",
        target: "/Users/me/Exports",
        name: "results",
        format: { format: "csv" },
      });
      expect(all.mock.calls[0]![1].results).toHaveLength(3);
    });

    it("sends a SQL script of every result, each to its own table", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(2);
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId) }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All results (2)" }));
      await user.click(within(dialog).getByRole("radio", { name: "SQL" }));
      // Each result names its own table: there is no single name to type.
      expect(within(dialog).queryByLabelText("Table name")).toBeNull();
      vi.spyOn(window, "prompt").mockReturnValue("/Users/me/Downloads/results.sql");
      const all = vi.spyOn(ipc.exports, "runResults");
      await user.click(exportButton(dialog));
      await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
      expect(all.mock.calls[0]![1]).toMatchObject({
        layout: "singleFile",
        format: { format: "sqlInsert", tableName: "", content: true },
      });
    });

    it("has no such choice for a run holding one result, or for a pinned one", async () => {
      await setup();
      const tabId = runWithResults(1);
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId) }));
      let dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("radiogroup", { name: "Results" })).toBeNull();
      act(() => closeExport());
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

      const two = runWithResults(2, "run-2");
      const first = getQueryTab(two).run!.results[0]!;
      act(() => {
        const pin = pinResult(two, first, "Result 1", "select 1");
        if (pin === null) throw new Error("Could not pin the finished result");
        updateQueryTab(two, { pane: pin });
        exportQuery(two);
      });
      dialog = await screen.findByRole("dialog");
      expect(within(dialog).queryByRole("radiogroup", { name: "Results" })).toBeNull();
    });

    it("warns about results that are not whole and refuses a cut binary value", async () => {
      const user = userEvent.setup();
      await setup();
      const tabId = runWithResults(2);
      updateQueryTab(tabId, (s) => ({
        run: s.run && {
          ...s.run,
          results: s.run.results.map((r, i) => (i === 0 ? { ...r, truncated: true } : r)),
          statements: s.run.statements.map((st, i) =>
            i === 1 ? { ...st, status: "cancelled" } : st,
          ),
        },
      }));
      act(() => openExport({ connectionId: info.connectionId, source: shown(tabId) }));
      const dialog = await screen.findByRole("dialog");
      await user.click(within(dialog).getByRole("radio", { name: "All results (2)" }));
      expect(within(dialog).getByText(/1 result stopped at the row limit/)).toBeVisible();
      expect(within(dialog).getByText(/1 result canceled or failed partway/)).toBeVisible();
      expect(exportButton(dialog)).toBeEnabled();
      // A binary value cut to its preview in the second result.
      const second = runResultsOf(tabId)[1]!;
      resultData.replaceRows(resultId("run-1", 1, 0), [
        [{ t: "bytes", v: { base64: "", len: 70_000, truncated: true } }],
      ]);
      expect(second.rows).not.toBe(runResultsOf(tabId)[1]!.rows);
    });
  });
});
