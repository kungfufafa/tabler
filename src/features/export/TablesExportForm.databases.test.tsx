import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { ipc, type ConnectionInfo, type TableSummary } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { useTabsStore } from "@/stores/tabs";
import { NotifyHost } from "@/features/notify/NotifyHost";
import { resetLockForTests, useLockStore } from "@/features/lock/store";
import { ExportHost } from "./ExportHost";
import { openExportTables, resetExportStore } from "./store";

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

describe("exporting several databases whose file names collide", () => {
  const exportButton = (dialog: HTMLElement) =>
    within(dialog).getByRole("button", { name: /^Export…/ });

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
    const targets = run.mock.calls.map((c) => c[1].target);
    expect(targets).toEqual([
      "/Users/me/Exports/tabler_dev",
      "/Users/me/Exports/tabler_dev_2",
      "/Users/me/Exports/Tabler_Dev_3",
    ]);
    expect(new Set(targets.map((t) => t.toLowerCase())).size).toBe(3);
    expect(run.mock.calls.map((c) => c[1].database)).toEqual([null, "tabler dev", "Tabler_Dev"]);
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
    await user.click(within(dialog).getByRole("radio", { name: "One file" }));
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
