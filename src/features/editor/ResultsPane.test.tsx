import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { useActivePendingCount } from "@/app/useActivePendingCount";
import { pendingRestoreEdits } from "@/features/backup/restoreWorkspaceState";
import { CommitTestHost } from "@/features/commit/testHost";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import * as destination from "@/features/export/destination";
import { ExportDialog } from "@/features/export/ExportDialog";
import { resetExportStore, useExportStore } from "@/features/export/store";
import { actions } from "@/features/palette/actions";
import { READ_ONLY_RESULT } from "@/features/results/editability";
import { RerunConfirmDialog } from "@/features/results/RerunConfirmDialog";
import {
  pendingForTab,
  pinsOf,
  setResultStaging,
  stagingOf,
  useResultsStore,
} from "@/features/results/store";
import * as safety from "@/features/safety/guard";
import { setCell } from "@/features/staging/model";
import { ipc, type ConnectionInfo, type QueryEvent } from "@/lib/ipc";
import { resetMockQueryState } from "@/lib/ipc/mock/query";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { getQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { flushResultVersions, resultData } from "@/stores/resultData";
import { useTabsStore, type Tab } from "@/stores/tabs";
import { getEditorView } from "./editorStates";
import { QueryTab } from "./QueryTab";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

// jsdom has no layout: CodeMirror measures through these, the grids' virtualizers need a size.
const sizes: Array<[string, number]> = [
  ["offsetWidth", 1200],
  ["offsetHeight", 600],
  ["clientWidth", 1200],
  ["clientHeight", 600],
];
const saved = new Map<string, PropertyDescriptor | undefined>();
beforeAll(() => {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.setPointerCapture ??= () => {};
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
  for (const [prop, value] of sizes) {
    saved.set(prop, Object.getOwnPropertyDescriptor(HTMLElement.prototype, prop));
    Object.defineProperty(HTMLElement.prototype, prop, { configurable: true, get: () => value });
  }
});
afterAll(() => {
  for (const [prop, desc] of saved) {
    if (desc) Object.defineProperty(HTMLElement.prototype, prop, desc);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[prop];
  }
});

let info: ConnectionInfo;

beforeAll(async () => {
  info = await ipc.connections.connect("p-local-pg");
});

afterAll(async () => {
  await ipc.connections.disconnect(info.connectionId);
});

beforeEach(() => {
  resetMockQueryState({ emptyHistory: true });
  resetPrefsForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(info);
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    closeRequest: null,
    queryCounter: 0,
  });
  useQueryTabsStore.setState({ slices: {} });
  useResultsStore.setState({ edits: {}, editability: {}, pins: {} });
  resetExportStore();
});

afterEach(() => {
  Object.values(toast).forEach((fn) => fn.mockReset());
});

/** The toolbar's count (what the action control shows). */
function PendingProbe() {
  return <output data-testid="pending">{useActivePendingCount()}</output>;
}

function setup({ keyboard = false, exportDialog = false, tabDrafts = false } = {}) {
  const id = useTabsStore.getState().newQuery(info.connectionId);
  const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
    Tab,
    { kind: "query" }
  >;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const content = (
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <CellDraftTabContext.Provider value={tabDrafts ? id : null}>
          <QueryTab tab={tab} />
        </CellDraftTabContext.Provider>
        <RerunConfirmDialog />
        <CommitTestHost />
        <PendingProbe />
        {exportDialog && <ExportDialog />}
      </TooltipProvider>
    </QueryClientProvider>
  );
  const utils = render(keyboard ? <KeyboardProvider>{content}</KeyboardProvider> : content);
  const run = async (text: string) => {
    act(() => {
      const v = getEditorView(id)!;
      v.dispatch({ changes: { from: 0, to: v.state.doc.length, insert: text } });
    });
    await act(() => actions.run("query.run"));
    act(() => flushResultVersions());
  };
  return { id, run, ...utils };
}

const footer = () => screen.getByRole("toolbar", { name: "Result" });

const firstEmailCell = () =>
  document.querySelector<HTMLElement>('[data-scope="grid"] [data-cell][data-r="0"][data-c="1"]');

async function editFirstEmail(value: string) {
  const cell = await waitFor(() => {
    const found = firstEmailCell();
    expect(found).toBeInTheDocument();
    return found!;
  });
  fireEvent.pointerDown(cell, { button: 0, pointerId: 1 });
  fireEvent.pointerUp(cell, { button: 0, pointerId: 1 });
  fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter", code: "Enter" });
  const field = await screen.findByRole("textbox", { name: "Edit email" });
  fireEvent.change(field, { target: { value } });
  fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
}

function gridUndo(redo = false) {
  const grid = document.querySelector<HTMLElement>('[data-scope="grid"]')!;
  act(() => grid.focus());
  fireEvent.keyDown(grid, {
    key: redo ? "Z" : "z",
    code: "KeyZ",
    ctrlKey: !isMac,
    metaKey: isMac,
    shiftKey: redo,
  });
}

// The first test also pays for mounting CodeMirror and the grid.
describe("results pane", { timeout: 20_000 }, () => {
  it("reports an unstaged result cell to Restore without changing the editor", async () => {
    const { id, run } = setup({ tabDrafts: true });
    await run("select id, email from users limit 5");
    const resultId = getQueryTab(id).run!.results[0]!.id;
    await waitFor(() =>
      expect(useResultsStore.getState().editability[resultId]?.kind).toBe("editable"),
    );
    const cell = firstEmailCell()!;
    fireEvent.pointerDown(cell, { button: 0, pointerId: 1 });
    fireEvent.pointerUp(cell, { button: 0, pointerId: 1 });
    fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter", code: "Enter" });
    const field = await screen.findByRole("textbox", { name: "Edit email" });
    fireEvent.change(field, { target: { value: "draft@example.com" } });

    const target = { connectionIds: [info.connectionId] };
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(0);
    expect(pendingRestoreEdits(target, info.currentDatabase!)).toEqual(["users"]);
    expect(pendingRestoreEdits(target, "another_database")).toEqual([]);
    expect(field).toHaveFocus();
    expect(field).toHaveValue("draft@example.com");

    fireEvent.keyDown(field, { key: "Escape", code: "Escape" });
    expect(pendingRestoreEdits(target, info.currentDatabase!)).toEqual([]);
  });

  it("shows TablePlus's footer: rows, time, Show Message, Pin, row numbers, Export…", async () => {
    const { id, run } = setup();
    await run("select id, email from users limit 5");
    const bar = await waitFor(() => footer());
    expect(within(bar).getByText("5 rows")).toBeInTheDocument();
    expect(within(bar).getByText(/^\d+ ms$/)).toBeInTheDocument();
    fireEvent.click(within(bar).getByRole("button", { name: /Show Message/ }));
    expect(getQueryTab(id).pane).toBe("messages");
  });

  it("says the row limit cut the result", async () => {
    const { id, run } = setup();
    act(() => useQueryTabsStore.getState().update(id, { rowLimit: 100 }));
    await run("select * from events_big");
    expect(
      await within(footer()).findByText("100 rows (auto limited 100 rows)"),
    ).toBeInTheDocument();
  });

  it("toggles the row numbers (a preference)", async () => {
    const { run } = setup();
    await run("select id from users limit 2");
    fireEvent.click(await within(footer()).findByRole("button", { name: "Hide Row Numbers" }));
    expect(getPrefs().resultRowNumbers).toBe(false);
    expect(within(footer()).getByRole("button", { name: "Show Row Numbers" })).toBeInTheDocument();
  });

  describe("selection when result rows move", () => {
    const press = (element: Element, shiftKey = false) => {
      fireEvent.pointerDown(element, { button: 0, pointerId: 1, shiftKey });
      fireEvent.pointerUp(element, { button: 0, pointerId: 1, shiftKey });
    };
    const copy = (grid: Element) => {
      const setData = vi.fn();
      fireEvent.copy(grid, { clipboardData: { setData } });
      return setData;
    };

    it("sorts mixed integers and floats without rounding the larger integer", async () => {
      const { id, run } = setup();
      await run("select id from users limit 3");
      const resultId = getQueryTab(id).run!.results[0]!.id;
      act(() => {
        resultData.replaceRows(resultId, [
          [{ t: "bigInt", v: "9007199254740993" }],
          [{ t: "float", v: 9007199254740992 }],
          [{ t: "int", v: 7 }],
        ]);
        flushResultVersions();
      });

      const grid = document.querySelector('[data-scope="grid"]')!;
      const header = grid.querySelector<HTMLElement>('[data-header="0"]')!;
      const shown = () =>
        [...grid.querySelectorAll('[data-cell][data-c="0"]')].map((cell) => cell.textContent);
      const original = ["9007199254740993", "9007199254740992", "7"];
      expect(shown()).toEqual(original);
      press(grid.querySelector('[data-cell][data-r="0"][data-c="0"]')!);
      press(header);
      expect(shown()).toEqual(original);

      press(header);
      expect(within(header).getByRole("img", { name: "Sorted ascending" })).toBeInTheDocument();
      expect(shown()).toEqual(["7", "9007199254740992", "9007199254740993"]);
      expect(copy(grid)).toHaveBeenCalledExactlyOnceWith("text/plain", "9007199254740993");

      press(header);
      expect(shown()).toEqual(original);
    });

    it("keeps Copy and Delete on the selected record after sorting the result", async () => {
      const { id, run } = setup();
      await run("select id, email from users limit 5");
      const resultId = getQueryTab(id).run!.results[0]!.id;
      await waitFor(() =>
        expect(useResultsStore.getState().editability[resultId]?.kind).toBe("editable"),
      );
      const original = firstEmailCell()!;
      const selectedEmail = original.textContent!;
      const grid = original.closest('[data-scope="grid"]')!;
      press(original);
      const originalCopy = copy(grid).mock.calls[0]?.[1];
      expect(originalCopy).toContain(selectedEmail);
      const header = grid.querySelector<HTMLElement>('[data-header="0"]')!;
      press(header);

      expect(within(header).getByRole("img", { name: "Sorted descending" })).toBeInTheDocument();
      expect(firstEmailCell()).not.toHaveTextContent(selectedEmail);
      expect(copy(grid)).toHaveBeenCalledExactlyOnceWith("text/plain", originalCopy);

      fireEvent.keyDown(grid, { key: "Delete" });
      const changes = stagingOf(useResultsStore.getState(), resultId).changes;
      expect([...changes.keys()]).toEqual(["r0"]);
      expect(changes.get("r0")?.status).toBe("deleted");
    });

    it("keeps a result's sort when returning to it or changing the result layout", async () => {
      const { run } = setup();
      await run("select id, email from users limit 5; select id from posts limit 3;");
      const first = await screen.findByRole("tab", { name: /^Result 1/ });
      const second = screen.getByRole("tab", { name: /^Result 2/ });
      const header = () => document.querySelector<HTMLElement>('[data-header="0"]')!;

      const firstEmail = firstEmailCell()!.textContent;
      press(header());
      expect(within(header()).getByRole("img", { name: "Sorted descending" })).toBeInTheDocument();
      const sortedEmail = firstEmailCell()!.textContent;
      expect(sortedEmail).not.toBe(firstEmail);

      fireEvent.click(second);
      expect(within(header()).queryByRole("img", { name: /Sorted/ })).not.toBeInTheDocument();
      fireEvent.click(first);
      expect(within(header()).getByRole("img", { name: "Sorted descending" })).toBeInTheDocument();
      expect(firstEmailCell()).toHaveTextContent(sortedEmail!);

      act(() => setPref("resultViewMode", "append"));
      const stackedFirst = screen.getByRole("region", { name: "Result 1" });
      const stackedSecond = screen.getByRole("region", { name: "Result 2" });
      expect(
        within(stackedFirst).getByRole("img", { name: "Sorted descending" }),
      ).toBeInTheDocument();
      expect(within(stackedSecond).queryByRole("img", { name: /Sorted/ })).not.toBeInTheDocument();

      await run("select id, email from users limit 5");
      const replacement = screen.getByRole("region", { name: "Result 1" });
      expect(within(replacement).queryByRole("img", { name: /Sorted/ })).not.toBeInTheDocument();
    });

    it("clears a selection whose range would cover different records after sorting", async () => {
      const { run } = setup();
      await run("select id, email from users limit 5");
      const original = firstEmailCell()!;
      const grid = original.closest('[data-scope="grid"]')!;
      press(original);
      press(grid.querySelector('[data-cell][data-r="1"][data-c="1"]')!, true);
      expect(copy(grid).mock.calls[0]?.[1].split("\n")).toHaveLength(2);

      press(grid.querySelector('[data-header="0"]')!);

      expect(copy(grid)).not.toHaveBeenCalled();
    });

    it("clears selection when a result commit replaces the buffer's row indexes", async () => {
      const { id, run } = setup();
      await run("select id, email from users limit 5");
      const resultId = getQueryTab(id).run!.results[0]!.id;
      const original = firstEmailCell()!;
      const grid = original.closest('[data-scope="grid"]')!;
      press(original);
      expect(copy(grid)).toHaveBeenCalledOnce();

      act(() => {
        resultData.replaceRows(resultId, resultData.get(resultId)!.rows.slice(1));
        flushResultVersions();
      });

      expect(copy(grid)).not.toHaveBeenCalled();
    });

    it("copies the same selected record after sorting a tabular plan", async () => {
      const { id, run } = setup();
      await run("select id, email from users limit 5");
      const result = resultData.get(getQueryTab(id).run!.results[0]!.id)!;
      const explain = vi.spyOn(ipc.query, "explain").mockResolvedValueOnce({
        columns: result.columns,
        rows: result.rows,
        text: null,
        durationMs: 1,
      });
      try {
        await act(() => actions.run("query.explain"));
        expect(screen.getByRole("tab", { name: "Plan" })).toHaveAttribute("aria-selected", "true");
        const original = firstEmailCell()!;
        const selectedEmail = original.textContent!;
        const grid = original.closest('[data-scope="grid"]')!;
        press(original);
        const originalCopy = copy(grid).mock.calls[0]?.[1];
        expect(originalCopy).toContain(selectedEmail);

        press(grid.querySelector('[data-header="0"]')!);

        expect(firstEmailCell()).not.toHaveTextContent(selectedEmail);
        expect(copy(grid)).toHaveBeenCalledExactlyOnceWith("text/plain", originalCopy);
      } finally {
        explain.mockRestore();
      }
    });
  });

  it("keeps Pin Result and row numbers out of the ⚙ menu (the footer has them)", async () => {
    const { run } = setup();
    await run("select id from users limit 2");
    fireEvent.keyDown(await screen.findByRole("button", { name: "Result options" }), {
      key: "Enter",
    });
    const menu = await screen.findByRole("menu");
    expect(
      within(menu).getByRole("menuitemradio", { name: /Split Results into Tabs/ }),
    ).toBeInTheDocument();
    expect(within(menu).queryByText(/Pin Result|Row Numbers/)).not.toBeInTheDocument();
  });

  it.each([
    { trigger: "Result options", from: "tabs", to: "append", choice: /Append All Results/ },
    { trigger: "Editor settings", from: "append", to: "tabs", choice: /Split Results into Tabs/ },
  ] as const)(
    "$trigger keeps an invalid result draft focused and stages the correction before changing layout",
    async ({ trigger, from, to, choice }) => {
      const user = userEvent.setup();
      setPref("resultViewMode", from);
      const { id, run } = setup({ tabDrafts: true });
      await run("select id, score from users limit 5; select id from posts limit 3;");
      const result = getQueryTab(id).run!.results[0]!;
      const cell = await waitFor(() => {
        const found = document.querySelector<HTMLElement>('[data-cell][data-r="0"][data-c="1"]');
        expect(found).toBeInTheDocument();
        return found!;
      });
      fireEvent.pointerDown(cell, { button: 0, pointerId: 1 });
      fireEvent.pointerUp(cell, { button: 0, pointerId: 1 });
      fireEvent.keyDown(cell.closest('[data-scope="grid"]')!, { key: "Enter", code: "Enter" });
      const field = await screen.findByRole("textbox", { name: "Edit score" });
      expect(field).toHaveFocus();
      fireEvent.change(field, { target: { value: "bad score" } });

      const chooseLayout = async () => {
        const button = screen.getByRole("button", { name: trigger });
        fireEvent.keyDown(button, { key: "Enter" });
        if (trigger === "Editor settings") {
          fireEvent.keyDown(await screen.findByRole("menuitem", { name: "Result View Mode" }), {
            key: "ArrowRight",
          });
        }
        await user.click(await screen.findByRole("menuitemradio", { name: choice }));
      };
      await chooseLayout();

      expect(getPrefs().resultViewMode).toBe(from);
      await waitFor(() => expect(field).toHaveFocus());
      expect(field).toHaveValue("bad score");
      expect(field).toHaveAttribute("aria-invalid", "true");

      fireEvent.change(field, { target: { value: "12.5" } });
      await chooseLayout();

      expect(getPrefs().resultViewMode).toBe(to);
      expect(stagingOf(useResultsStore.getState(), result.id).changes.size).toBe(1);
      expect(document.querySelector('[data-slot="appended-results"]') !== null).toBe(
        to === "append",
      );
    },
  );

  it("closes a stale Plan tab with its ×", async () => {
    const { id, run } = setup();
    await run("select id from users limit 2");
    await act(() => actions.run("query.explain"));
    expect(await screen.findByRole("tab", { name: "Plan" })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    const close = screen.getByRole("button", { name: "Close Plan" });
    act(() => close.focus());
    fireEvent.click(close);
    expect(getQueryTab(id).plan).toBeNull();
    expect(screen.queryByRole("tab", { name: "Plan" })).not.toBeInTheDocument();
    // Back to the run's result.
    expect(getQueryTab(id).pane).toBe(getQueryTab(id).run!.results[0]!.id);
    const result = screen.getByRole("tab", { name: "Result 1" });
    expect(result).toHaveAttribute("aria-selected", "true");
    expect(result).toHaveFocus();
  });

  it("closes the Plan tab with Delete while it has focus", async () => {
    const { id, run } = setup();
    await run("select id from users limit 2");
    await act(() => actions.run("query.explain"));
    const tab = await screen.findByRole("tab", { name: "Plan" });
    act(() => tab.focus());
    fireEvent.keyDown(tab, { key: "ArrowDown" });
    expect(getQueryTab(id).plan).not.toBeNull();
    fireEvent.keyDown(tab, { key: "Delete" });
    expect(getQueryTab(id).plan).toBeNull();
    expect(screen.queryByRole("tab", { name: "Plan" })).not.toBeInTheDocument();
    const result = screen.getByRole("tab", { name: "Result 1" });
    expect(result).toHaveFocus();
    fireEvent.keyDown(result, { key: "ArrowRight" });
    const messages = screen.getByRole("tab", { name: "Messages" });
    expect(messages).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(messages).toHaveFocus());
  });

  it("preserves newer editor focus after navigating the results strip with an arrow key", async () => {
    const { id, run } = setup();
    await run("select id from users limit 2");
    const result = screen.getByRole("tab", { name: "Result 1" });
    const messages = screen.getByRole("tab", { name: "Messages" });
    const editor = getEditorView(id)!;
    act(() => result.focus());
    fireEvent.keyDown(result, { key: "ArrowRight" });
    expect(messages).toHaveAttribute("aria-selected", "true");
    expect(messages).toHaveFocus();

    act(() => editor.focus());
    expect(editor.contentDOM).toHaveFocus();
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));
    expect(editor.contentDOM).toHaveFocus();
    expect(messages).toHaveAttribute("aria-selected", "true");
  });

  it("returns keyboard focus to the editor after closing the only Plan tab", async () => {
    const { id } = setup();
    await waitFor(() => expect(getEditorView(id)).toBeDefined());
    const editor = getEditorView(id)!;
    act(() => editor.dispatch({ changes: { from: 0, insert: "select id from users" } }));
    await act(() => actions.run("query.explain"));

    const tab = await screen.findByRole("tab", { name: "Plan" });
    act(() => tab.focus());
    fireEvent.keyDown(tab, { key: "Backspace" });

    expect(screen.queryByRole("tab", { name: "Plan" })).not.toBeInTheDocument();
    expect(editor.contentDOM).toHaveFocus();
  });

  it("edits a result from one table and commits it with ⌘S", async () => {
    const { id, run } = setup();
    await run("select id, email from users limit 5");
    const resultId = getQueryTab(id).run!.results[0]!.id;
    await waitFor(() =>
      expect(useResultsStore.getState().editability[resultId]?.kind).toBe("editable"),
    );
    // ⌘I (the grid's New row) stages a row; the toolbar counts it.
    await waitFor(() => expect(actions.has("grid.new-row")).toBe(true));
    await act(() => actions.run("grid.new-row"));
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    expect(screen.getByTestId("pending")).toHaveTextContent("1");
    await waitFor(() => expect(actions.has("grid.commit")).toBe(true));
    // ⌘S in the editor commits (with the workspace's other changes) instead of saving the file.
    await act(() => actions.run("query.save"));
    await waitFor(() => expect(pendingForTab(useResultsStore.getState(), id)).toBe(0));
    expect(resultData.rowCount(resultId)).toBe(6);
    expect(toast.success).toHaveBeenCalledWith(
      expect.stringMatching(/^Committed 1 change/),
      expect.anything(),
    );
    expect(toast.message).toHaveBeenCalledWith(
      "The result's rows were updated in place",
      expect.objectContaining({ action: expect.objectContaining({ label: "Re-run" }) }),
    );
    expect(getQueryTab(id).filePath).toBeNull();
  });

  it("discards staged result edits with ⇧⌘⌫", async () => {
    const { id, run } = setup();
    await run("select id, email from users limit 5");
    await waitFor(() => expect(actions.has("grid.new-row")).toBe(true));
    await act(() => actions.run("grid.new-row"));
    await waitFor(() => expect(actions.has("grid.discard")).toBe(true));
    await act(() => actions.run("grid.discard"));
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(0);
    expect(toast.message).toHaveBeenCalledWith("Discarded 1 change");
  });

  it("asks before running a History entry that would replace edited result rows", async () => {
    const { id, run } = setup({ keyboard: true });
    await run("select id, email from users limit 5");
    await editFirstEmail("unsaved@tabler.test");
    const previous = getQueryTab(id).run!.id;
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    const dispatch = vi.spyOn(ipc.query, "run");
    try {
      await act(() => actions.run("query.history"));
      await screen.findByRole("option", { name: /select id, email from users/ });
      fireEvent.keyDown(screen.getByRole("combobox", { name: "Search history" }), {
        key: "Enter",
        ctrlKey: !isMac,
        metaKey: isMac,
      });

      const question = await screen.findByRole("alertdialog");
      expect(question).toHaveTextContent("Discard 1 uncommitted result change and run?");
      expect(dispatch).not.toHaveBeenCalled();
      fireEvent.click(within(question).getByRole("button", { name: "Cancel" }));
      expect(getQueryTab(id).run?.id).toBe(previous);
      expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
      expect(screen.getByText("unsaved@tabler.test")).toBeInTheDocument();
    } finally {
      dispatch.mockRestore();
    }
  });

  it("redoes the last result edit after undo made the workspace clean", async () => {
    const { id, run } = setup({ keyboard: true });
    await run("select id, email from users limit 5");
    await waitFor(() => expect(actions.has("grid.new-row")).toBe(true));
    await editFirstEmail("redo@example.com");
    expect(screen.getByTestId("pending")).toHaveTextContent("1");
    gridUndo();
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(0);
    expect(firstEmailCell()).not.toHaveTextContent("redo@example.com");
    gridUndo(true);
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    expect(firstEmailCell()).toHaveTextContent("redo@example.com");
  });

  it("moves keyboard focus to the selected result tab after pinning", async () => {
    const user = userEvent.setup();
    const { run } = setup();
    await run("select id from users limit 2");
    const button = await within(footer()).findByRole("button", { name: "Pin Result" });
    act(() => button.focus());
    await user.keyboard("{Enter}");

    expect(screen.getByRole("tab", { name: /Pinned.*Result 1/, selected: true })).toHaveFocus();
  });

  it.each([false, true])(
    "moves keyboard focus to the selected result tab after unpinning (staged edits: %s)",
    async (staged) => {
      const user = userEvent.setup();
      const { run } = setup();
      await run("select id, email from users limit 2");
      fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
      if (staged) await editFirstEmail("pinned-draft@example.com");
      const button = within(footer()).getByRole("button", { name: "Unpin Result" });
      act(() => button.focus());
      await user.keyboard("{Enter}");
      if (staged) {
        const discard = await screen.findByRole("button", { name: "Discard and Unpin" });
        act(() => discard.focus());
        await user.keyboard("{Enter}");
      }

      expect(screen.getByRole("tab", { name: "Result 1", selected: true })).toHaveFocus();
      await user.keyboard("{ArrowRight}");
      expect(screen.getByRole("tab", { name: "Messages", selected: true })).toHaveFocus();
    },
  );

  it("asks before unpinning staged result edits and keeps them on Cancel", async () => {
    const { id, run } = setup();
    await run("select id, email from users limit 2");
    fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
    const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
    await editFirstEmail("pinned-draft@example.com");
    const unpin = within(footer()).getByRole("button", { name: "Unpin Result" });

    fireEvent.click(unpin);
    const first = await screen.findByRole("alertdialog", {
      name: "Discard 1 uncommitted result change and unpin?",
    });
    expect(pin).toBeInTheDocument();
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    await act(async () => {
      fireEvent.click(within(first).getByRole("button", { name: "Cancel" }));
    });
    expect(pin).toBeInTheDocument();
    expect(firstEmailCell()).toHaveTextContent("pinned-draft@example.com");

    fireEvent.click(unpin);
    fireEvent.click(await screen.findByRole("button", { name: "Discard and Unpin" }));
    await waitFor(() => expect(pin).not.toBeInTheDocument());
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(0);
  });

  it("keeps newer edits of the same count when an earlier Unpin confirmation returns", async () => {
    const { id, run } = setup();
    await run("select id, email from users limit 2");
    fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
    const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
    await editFirstEmail("pinned-earlier@example.com");
    const pinId = pinsOf(useResultsStore.getState(), id)[0]!.id;
    const rowKey = [...stagingOf(useResultsStore.getState(), pinId).changes.keys()][0]!;
    fireEvent.click(within(footer()).getByRole("button", { name: "Unpin Result" }));
    const discard = await screen.findByRole("button", { name: "Discard and Unpin" });

    act(() => {
      setResultStaging(id, pinId, (staging) =>
        setCell(
          staging,
          rowKey,
          1,
          { t: "text", v: "pinned-newer@example.com" },
          resultData.get(pinId)!.rows[0],
        ),
      );
    });
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    fireEvent.click(discard);
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(pin).toBeInTheDocument();
    expect(firstEmailCell()).toHaveTextContent("pinned-newer@example.com");
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
  });

  it("ignores an old Unpin button after leaving and returning to the result tab", async () => {
    const { id, run } = setup();
    await run("select id, email from users limit 2");
    fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
    const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
    await editFirstEmail("pinned-kept@example.com");
    fireEvent.click(within(footer()).getByRole("button", { name: "Unpin Result" }));
    const discard = await screen.findByRole("button", { name: "Discard and Unpin" });

    await act(async () => {
      useTabsStore.setState({ activeId: null });
      useTabsStore.setState({ activeId: id });
      discard.click();
    });

    expect(screen.queryByRole("alertdialog")).toBeNull();
    expect(pin).toBeInTheDocument();
    expect(firstEmailCell()).toHaveTextContent("pinned-kept@example.com");
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
  });

  it.each(["the tab is retargeted", "a database switch starts"] as const)(
    "keeps the edited pin when %s before Unpin is confirmed",
    async (transition) => {
      const { id, run } = setup();
      await run("select id, email from users limit 2");
      fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
      const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
      await editFirstEmail("pinned-before-session-change@example.com");
      fireEvent.click(within(footer()).getByRole("button", { name: "Unpin Result" }));
      const discard = await screen.findByRole("button", { name: "Discard and Unpin" });

      await act(async () => {
        const connections = useConnectionsStore.getState();
        if (transition === "the tab is retargeted") {
          const replacement = "edited-pin-replacement-session";
          connections.add({ ...info, connectionId: replacement }, { activate: false });
          useTabsStore.getState().retargetConnection(info.connectionId, replacement);
          connections.setActive(replacement);
        } else {
          connections.setSwitchingDatabase(info.connectionId, true);
        }
        discard.click();
      });

      expect(screen.queryByRole("alertdialog")).toBeNull();
      expect(pin).toBeInTheDocument();
      expect(firstEmailCell()).toHaveTextContent("pinned-before-session-change@example.com");
      expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    },
  );

  it("redoes on the focused pin only after edits on a different result are cleared", async () => {
    const { id, run } = setup({ keyboard: true });
    await run("select id, email from users limit 2");
    await waitFor(() => expect(actions.has("grid.new-row")).toBe(true));
    await editFirstEmail("pinned-redo@example.com");
    gridUndo();
    fireEvent.click(within(footer()).getByRole("button", { name: "Pin Result" }));
    await screen.findByRole("tab", { name: /Pinned.*Result 1/ });

    await run("select id, email from users limit 3");
    const ordinary = await screen.findByRole("tab", { name: /^Result 1.*3 rows/ });
    fireEvent.click(ordinary);
    await waitFor(() => expect(actions.has("grid.new-row")).toBe(true));
    gridUndo(true);
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(0);
    await editFirstEmail("other-result@example.com");

    const pinned = screen.getByRole("tab", { name: /Pinned.*Result 1/ });
    fireEvent.click(pinned);
    await waitFor(() => expect(actions.has("grid.new-row")).toBe(true));
    gridUndo(true);
    expect(toast.message).toHaveBeenCalledWith(
      "Commit or discard the other result's changes first",
      expect.anything(),
    );
    expect(firstEmailCell()).not.toHaveTextContent("pinned-redo@example.com");
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);

    fireEvent.click(ordinary);
    gridUndo();
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(0);
    fireEvent.click(pinned);
    gridUndo(true);
    expect(pendingForTab(useResultsStore.getState(), id)).toBe(1);
    expect(firstEmailCell()).toHaveTextContent("pinned-redo@example.com");
  });

  it("says why a computed result cannot be edited", async () => {
    const { id, run } = setup();
    await run("select 1 as n");
    const resultId = getQueryTab(id).run!.results[0]!.id;
    await waitFor(() =>
      expect(useResultsStore.getState().editability[resultId]?.kind).toBe("readOnly"),
    );
    const grid = document.querySelector<HTMLElement>('[data-scope="grid"]')!;
    fireEvent.keyDown(grid, { key: "Enter" });
    expect(toast.message).toHaveBeenCalledWith(READ_ONLY_RESULT, expect.anything());
    expect(actions.has("grid.new-row")).toBe(false);
  });

  it("keeps a self-join read-only", async () => {
    const { id, run } = setup();
    // Editing "manager" must never write the employee's own row.
    await run("select e.id, m.email as manager from users e join users m on m.id = e.id");
    const resultId = getQueryTab(id).run!.results[0]!.id;
    await waitFor(() =>
      expect(useResultsStore.getState().editability[resultId]?.kind).toBe("readOnly"),
    );
    expect(actions.has("grid.new-row")).toBe(false);
  });

  it("stacks every result set in one tab in append mode", async () => {
    setPref("resultViewMode", "append");
    const { run } = setup();
    await run("select id from users limit 2; select id from posts limit 3;");
    expect(await screen.findByRole("tab", { name: /Results/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.queryByRole("tab", { name: /Result 1/ })).not.toBeInTheDocument();
    expect(screen.getByRole("region", { name: "Result 1" })).toHaveTextContent(/Result 1 · 2 rows/);
    expect(screen.getByRole("region", { name: "Result 2" })).toHaveTextContent(/Result 2 · 3 rows/);
  });

  it("keeps a pinned result when the query runs again", async () => {
    const { id, run } = setup();
    await run("select id from users limit 2");
    fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
    // The only result tab: no counts in its label (the footer has them).
    expect(await screen.findByRole("tab", { name: /Pinned.*Result 1/ })).toHaveTextContent(
      /^Result 1$/,
    );
    await run("select id from posts limit 3");
    const tabs = screen.getAllByRole("tab", { name: /Result 1/ });
    expect(tabs.map((t) => t.textContent)).toEqual([
      expect.stringMatching(/Result 1 · 2 rows/),
      expect.stringMatching(/Result 1 · 3 rows/),
    ]);
    expect(Object.values(useResultsStore.getState().pins[id] ?? [])).toHaveLength(1);
  });

  it.each([
    ["rows", "pin"],
    ["an error", "pin"],
    ["rows", "plan"],
    ["rows", "messages"],
  ] as const)(
    "after receiving %s, preserves the %s selected while the query was running",
    async (outcome, pane) => {
      const { id, run } = setup();
      await run("select id from users limit 2");
      if (pane === "pin")
        fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
      else if (pane === "plan") await act(() => actions.run("query.explain"));
      const selectedPane = pane === "pin" ? useResultsStore.getState().pins[id]![0]!.id : pane;
      const dispatch = ipc.query.run;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const delayed = vi.spyOn(ipc.query, "run").mockImplementationOnce(async (...args) => {
        await held;
        return dispatch(...args);
      });
      const sql = outcome === "rows" ? "select id from posts limit 3" : "select * from nope";
      let running!: Promise<boolean>;
      act(() => {
        const view = getEditorView(id)!;
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: sql } });
        running = actions.run("query.run");
      });

      try {
        await waitFor(() => expect(delayed).toHaveBeenCalledOnce());
        expect(getQueryTab(id).run?.status).toBe("running");
        const selected = screen.getByRole("tab", {
          name: pane === "pin" ? /Pinned.*Result 1/ : pane === "plan" ? "Plan" : "Messages",
        });
        act(() => selected.focus());
        fireEvent.click(selected);
        expect(selected).toHaveAttribute("aria-selected", "true");

        await act(async () => {
          release();
          await running;
          flushResultVersions();
        });

        expect(getQueryTab(id).pane).toBe(selectedPane);
        expect(selected).toHaveAttribute("aria-selected", "true");
        expect(selected).toHaveFocus();
        if (pane === "pin") {
          expect(within(footer()).getByText("2 rows")).toBeInTheDocument();
          if (outcome === "rows") {
            const bar = within(screen.getByRole("toolbar", { name: "Query" }));
            const summary = bar.getByText(/^1 statement ·/);
            expect(summary).not.toHaveTextContent("3 rows");
          }
        }
        if (outcome === "rows") {
          fireEvent.click(screen.getByRole("tab", { name: /^Result 1\b/ }));
          expect(within(footer()).getByText("3 rows")).toBeInTheDocument();
        } else {
          fireEvent.click(screen.getByRole("tab", { name: /Messages/ }));
          expect(screen.getByText('relation "nope" does not exist')).toBeInTheDocument();
        }
        if (pane === "messages") {
          await run("select id from users limit 1");
          expect(screen.getByRole("tab", { name: /^Result 1\b/ })).toHaveAttribute(
            "aria-selected",
            "true",
          );
        }
      } finally {
        await act(async () => {
          release();
          await running;
        });
        delayed.mockRestore();
      }
    },
  );

  it.each(["selected result", "automatic result"] as const)(
    "handles a later statement error with the %s",
    async (choice) => {
      const { id } = setup();
      const dispatch = ipc.query.run;
      let release!: () => void;
      const held = new Promise<void>((resolve) => (release = resolve));
      const delayed = vi
        .spyOn(ipc.query, "run")
        .mockImplementationOnce(
          async (connectionId, queryId, sql, options, onEvent, databaseTarget) => {
            const subsequent: QueryEvent[] = [];
            const summaries = await dispatch(
              connectionId,
              queryId,
              sql,
              options,
              (event) => {
                if ("index" in event.data && event.data.index === 0) onEvent(event);
                else subsequent.push(event);
              },
              databaseTarget,
            );
            await held;
            subsequent.forEach(onEvent);
            return summaries;
          },
        );
      let running!: Promise<boolean>;
      act(() => {
        const view = getEditorView(id)!;
        view.dispatch({ changes: { from: 0, insert: "select 41; select * from nope;" } });
        running = actions.run("query.run");
      });

      try {
        const result = await screen.findByRole("tab", { name: /^Result 1\b/ });
        expect(result).toHaveAttribute("aria-selected", "true");
        expect(getQueryTab(id).run?.status).toBe("running");
        if (choice === "selected result") {
          act(() => result.focus());
          fireEvent.click(result);
        }
        await act(async () => {
          release();
          await running;
        });
        const messages = screen.getByRole("tab", { name: /Messages/ });
        expect(choice === "selected result" ? result : messages).toHaveAttribute(
          "aria-selected",
          "true",
        );
        if (choice === "selected result") expect(result).toHaveFocus();
        fireEvent.click(messages);
        expect(screen.getByText('relation "nope" does not exist')).toBeInTheDocument();
      } finally {
        await act(async () => {
          release();
          await running;
        });
        delayed.mockRestore();
      }
    },
  );

  it.each([1, 2])(
    "shows the completed result after canceling a columns-only statement with Result %i selected",
    async (selected) => {
      const { id } = setup();
      const dispatch = ipc.query.run;
      const streaming = vi
        .spyOn(ipc.query, "run")
        .mockImplementationOnce((connectionId, queryId, sql, options, onEvent, databaseTarget) =>
          dispatch(
            connectionId,
            queryId,
            sql,
            options,
            (event) => {
              onEvent(event);
              if (event.event === "started" && event.data.index === 1) {
                // PostgreSQL describes the sleeping SELECT before it returns its first row.
                onEvent({
                  event: "columns",
                  data: {
                    index: 1,
                    set: 0,
                    columns: [
                      {
                        name: "pg_sleep",
                        dataType: "void",
                        kind: "other",
                        nullable: null,
                        table: null,
                      },
                    ],
                  },
                });
              }
            },
            databaseTarget,
          ),
        );
      let running!: Promise<boolean>;
      act(() => {
        const view = getEditorView(id)!;
        view.dispatch({ changes: { from: 0, insert: "select 41; select pg_sleep(20);" } });
        running = actions.run("query.run");
      });
      try {
        const completed = await screen.findByRole("tab", { name: /^Result 1\b/ });
        const waiting = await screen.findByRole("tab", { name: /^Result 2\b/ });
        fireEvent.click(selected === 1 ? completed : waiting);
        expect(getQueryTab(id).run?.results).toHaveLength(2);
        const [finished, empty] = getQueryTab(id).run!.results;

        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        await act(() => running);

        expect(getQueryTab(id).run?.status).toBe("cancelled");
        expect(getQueryTab(id).pane).toBe(finished!.id);
        expect(completed).toHaveAttribute("aria-selected", "true");
        expect(waiting).not.toBeInTheDocument();
        expect(resultData.has(empty!.id)).toBe(false);
      } finally {
        await act(async () => {
          if (getQueryTab(id).run?.status === "running") await actions.run("query.cancel");
          await running;
        });
        streaming.mockRestore();
      }
    },
  );

  it("does not summarize the hidden result's rows after canceling while an earlier pin is selected", async () => {
    const { id, run } = setup();
    await run("select id from users limit 2");
    fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
    let running!: Promise<boolean>;
    act(() => {
      const view = getEditorView(id)!;
      view.dispatch({
        changes: {
          from: 0,
          to: view.state.doc.length,
          insert: "select id from posts limit 3; select pg_sleep(20);",
        },
      });
      running = actions.run("query.run");
    });

    try {
      const currentResult = await screen.findByRole("tab", { name: /^Result 1\b/ });
      const pin = screen.getByRole("tab", { name: /Pinned.*Result 1/ });
      fireEvent.click(pin);
      expect(getQueryTab(id).run?.status).toBe("running");
      const bar = within(screen.getByRole("toolbar", { name: "Query" }));
      fireEvent.click(bar.getByRole("button", { name: "Cancel" }));
      await act(async () => {
        await running;
        flushResultVersions();
      });

      expect(getQueryTab(id).run?.status).toBe("cancelled");
      expect(pin).toHaveAttribute("aria-selected", "true");
      expect(within(footer()).getByText("2 rows")).toBeInTheDocument();
      expect(bar.getByText(/^Canceled ·/)).not.toHaveTextContent("3 rows");

      fireEvent.click(currentResult);
      expect(bar.getByText(/^Canceled · 3 rows ·/)).toBeInTheDocument();
      expect(within(footer()).getByText("3 rows", { exact: false })).toBeInTheDocument();
    } finally {
      await act(async () => {
        if (getQueryTab(id).run?.status === "running") await actions.run("query.cancel");
        await running;
      });
    }
  });

  it("marks the interrupted result and its pinned copy as partial", async () => {
    const { id, run } = setup();
    const dispatch = ipc.query.run;
    const streaming = vi
      .spyOn(ipc.query, "run")
      .mockImplementationOnce((connectionId, queryId, sql, options, onEvent, databaseTarget) =>
        dispatch(
          connectionId,
          queryId,
          sql,
          options,
          (event) => {
            onEvent(event);
            if (event.event !== "started" || event.data.index !== 1) return;
            onEvent({
              event: "columns",
              data: {
                index: 1,
                set: 0,
                columns: [
                  { name: "streamed", dataType: "int", kind: "int", nullable: null, table: null },
                ],
              },
            });
            onEvent({
              event: "rows",
              data: { index: 1, set: 0, rows: [[{ t: "int", v: 42 }]] },
            });
          },
          databaseTarget,
        ),
      );
    let running!: Promise<boolean>;
    act(() => {
      getEditorView(id)!.dispatch({
        changes: { from: 0, insert: "select id from posts limit 3; select pg_sleep(20);" },
      });
      running = actions.run("query.run");
    });

    try {
      const completed = await screen.findByRole("tab", { name: /^Result 1\b/ });
      const partial = await screen.findByRole("tab", { name: /^Result 2\b/ });
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await act(async () => {
        await running;
        flushResultVersions();
      });

      fireEvent.click(completed);
      expect(within(footer()).getByText("3 rows")).toBeInTheDocument();
      expect(within(footer()).queryByText("Partial result")).not.toBeInTheDocument();
      fireEvent.click(partial);
      expect(within(footer()).getByText("1 row")).toBeInTheDocument();
      expect(within(footer()).getByText("Partial result")).toBeInTheDocument();
      fireEvent.click(within(footer()).getByRole("button", { name: "Pin Result" }));

      await run("select id from users limit 2");
      const pin = screen.getByRole("tab", { name: /Pinned.*Result 2/ });
      fireEvent.click(pin);
      expect(within(footer()).getByText("1 row")).toBeInTheDocument();
      expect(within(footer()).getByText("Partial result")).toBeInTheDocument();
    } finally {
      await act(async () => {
        if (getQueryTab(id).run?.status === "running") await actions.run("query.cancel");
        await running;
      });
      streaming.mockRestore();
    }
  });

  it("enables Pin Result when its stream finishes even if a later statement is running", async () => {
    const { id } = setup();
    const dispatch = ipc.query.run;
    let finishFirst: (() => void) | undefined;
    const delayed = vi
      .spyOn(ipc.query, "run")
      .mockImplementationOnce((connectionId, queryId, sql, options, onEvent, databaseTarget) =>
        dispatch(
          connectionId,
          queryId,
          sql,
          options,
          (event) => {
            if (event.event === "finished" && event.data.index === 0) {
              finishFirst = () => onEvent(event);
            } else onEvent(event);
          },
          databaseTarget,
        ),
      );
    let running!: Promise<boolean>;
    act(() => {
      const view = getEditorView(id)!;
      view.dispatch({ changes: { from: 0, insert: "select 41; select pg_sleep(20);" } });
      running = actions.run("query.run");
    });

    try {
      const pin = await screen.findByRole("button", { name: "Pin Result" });
      expect(getQueryTab(id).run?.results[0]?.done).toBe(false);
      expect(pin).toBeDisabled();
      fireEvent.click(pin);
      expect(useResultsStore.getState().pins[id] ?? []).toEqual([]);

      await waitFor(() => expect(finishFirst).toBeDefined());
      act(() => finishFirst!());
      await waitFor(() => expect(pin).toBeEnabled());
      expect(getQueryTab(id).run?.status).toBe("running");

      fireEvent.click(pin);
      const pinned = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
      expect(pinned).toHaveAttribute("aria-selected", "true");
      expect(useResultsStore.getState().pins[id]).toHaveLength(1);
    } finally {
      await act(async () => {
        if (getQueryTab(id).run?.status === "running") await actions.run("query.cancel");
        await running;
      });
      delayed.mockRestore();
    }
  });

  it("Ctrl+Shift+E exports the selected pin even after the editor runs a different query", async () => {
    const { id, run } = setup({ keyboard: true });
    const pinnedSql = "select id, email from users limit 2";
    await run(pinnedSql);
    fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
    const pin = useResultsStore.getState().pins[id]![0]!;
    const buffer = resultData.get(pin.id)!;
    await run("select id from posts limit 3");
    const tab = await screen.findByRole("tab", { name: /Pinned.*Result 1 · 2 rows/ });
    fireEvent.click(tab);
    expect(tab).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(tab, {
      key: "E",
      code: "KeyE",
      shiftKey: true,
      ctrlKey: !isMac,
      metaKey: isMac,
    });

    const source = useExportStore.getState().target?.source;
    expect(source).toMatchObject({
      kind: "rows",
      label: "Result 1 (pinned)",
      table: "users",
      sql: pinnedSql,
      columns: buffer.columns,
      rows: buffer.rows,
    });
    if (source?.kind !== "rows") throw new Error("Expected exported rows");
    expect(source.rows).not.toBe(buffer.rows);
    expect(source.rows[0]).not.toBe(buffer.rows[0]);
  });

  it("exports the loaded rows of a truncated pin after its database changes", async () => {
    const { id, run } = setup({ exportDialog: true });
    act(() => useQueryTabsStore.getState().update(id, { rowLimit: 100 }));
    await run("select * from events_big");
    fireEvent.click(within(footer()).getByRole("button", { name: "Pin Result" }));
    await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
    const pin = pinsOf(useResultsStore.getState(), id)[0]!;

    act(() => useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "other_db" }));
    fireEvent.click(within(footer()).getByRole("button", { name: "Export…" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).queryByRole("radio", { name: "All rows" })).not.toBeInTheDocument();
    expect(within(dialog).getByText("The 100 rows shown")).toBeInTheDocument();

    const pick = vi.spyOn(destination, "pickExportDestination").mockResolvedValue("C:/qa/pin.csv");
    const exportRows = vi.spyOn(ipc.exports, "run");
    try {
      fireEvent.click(within(dialog).getByRole("button", { name: /^Export…/ }));
      await waitFor(() => expect(exportRows).toHaveBeenCalledOnce());
      expect(exportRows.mock.calls[0]![1].source).toMatchObject({
        kind: "rows",
        rows: resultData.get(pin.id)!.rows,
      });
    } finally {
      pick.mockRestore();
      exportRows.mockRestore();
    }
  });

  it.each(["the file picker", "query approval"])(
    "stops an all-rows pin export when the target changes while waiting for %s",
    async (stage) => {
      const { id, run } = setup({ exportDialog: true });
      act(() => useQueryTabsStore.getState().update(id, { rowLimit: 100 }));
      await run("select * from events_big");
      fireEvent.click(within(footer()).getByRole("button", { name: "Pin Result" }));
      await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
      fireEvent.click(within(footer()).getByRole("button", { name: "Export…" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("radio", { name: "All rows" }));

      let resumeExport: (() => void) | undefined;
      const path = "C:/qa/pin.csv";
      const pick = vi.spyOn(destination, "pickExportDestination");
      const guard = vi.spyOn(safety, "guardExecution");
      if (stage === "the file picker") {
        pick.mockImplementationOnce(
          () => new Promise((resolve) => (resumeExport = () => resolve(path))),
        );
      } else {
        pick.mockResolvedValueOnce(path);
        guard.mockImplementationOnce(
          () => new Promise((resolve) => (resumeExport = () => resolve(true))),
        );
      }
      const exportRows = vi.spyOn(ipc.exports, "run");
      try {
        fireEvent.click(within(dialog).getByRole("button", { name: /^Export…/ }));
        await waitFor(() => expect(resumeExport).toBeDefined());
        await act(async () => {
          useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "other_db" });
          resumeExport!();
        });

        expect(exportRows).not.toHaveBeenCalled();
        expect(within(dialog).queryByRole("radio", { name: "All rows" })).not.toBeInTheDocument();
        expect(within(dialog).getByText("The 100 rows shown")).toBeInTheDocument();
        expect(within(dialog).getByText(/result's source changed/)).toBeInTheDocument();
      } finally {
        pick.mockRestore();
        guard.mockRestore();
        exportRows.mockRestore();
      }
    },
  );

  it.each(["current result", "pinned result"])(
    "exports all rows of the %s in its original PostgreSQL schema",
    async (source) => {
      const { id, run } = setup({ exportDialog: true });
      const sql = "select * from events_big";
      act(() => {
        useQueryTabsStore.getState().update(id, { rowLimit: 100 });
        useConnectionsStore.getState().setCurrentSchema(info.connectionId, "inventory");
      });
      await run(sql);
      const scope = getQueryTab(id).run!.scope!;
      expect(scope.schema).toBe("inventory");
      if (source === "pinned result") {
        fireEvent.click(within(footer()).getByRole("button", { name: "Pin Result" }));
        const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
        await run("select id from users limit 2");
        fireEvent.click(pin);
      }
      fireEvent.click(within(footer()).getByRole("button", { name: "Export…" }));
      const dialog = await screen.findByRole("dialog");
      fireEvent.click(within(dialog).getByRole("radio", { name: "All rows" }));

      const path = "C:/qa/pin-all.csv";
      const pick = vi.spyOn(destination, "pickExportDestination").mockResolvedValue(path);
      const exportRows = vi.spyOn(ipc.exports, "run").mockResolvedValue({
        rows: 101,
        bytes: 1000,
        durationMs: 1,
        path,
      });
      try {
        fireEvent.click(within(dialog).getByRole("button", { name: /^Export…/ }));
        await waitFor(() => expect(exportRows).toHaveBeenCalledOnce());
        expect(exportRows.mock.calls[0]![1].source).toEqual({
          kind: "sql",
          sql,
          schema: "inventory",
          databaseTarget: scope.databaseTarget,
        });
      } finally {
        pick.mockRestore();
        exportRows.mockRestore();
      }
    },
  );

  it.each(["current result", "pinned result", "unavailable"] as const)(
    "uses the captured search path after SET search_path for the %s",
    async (source) => {
      const { id, run } = setup({ exportDialog: true });
      const path = ["reporting", "fallback"];
      const sql = "select * from events_big";
      act(() => {
        useQueryTabsStore.getState().update(id, { rowLimit: 100 });
        useConnectionsStore.getState().setCurrentSchema(info.connectionId, "inventory");
      });
      const dispatch = ipc.query.run;
      const editor = vi.spyOn(ipc.query, "run").mockImplementationOnce((c, q, text, opts, on, db) =>
        dispatch(
          c,
          q,
          text,
          opts,
          (event) => {
            if (event.event !== "started" || event.data.index !== 1) {
              on(event);
              return;
            }
            const annotated = {
              ...event,
              data: {
                ...event.data,
                postgresReplayPath:
                  source === "unavailable"
                    ? { kind: "unavailable" as const }
                    : { kind: "resolved" as const, schemas: path },
              },
            };
            on(annotated);
          },
          db,
        ),
      );
      try {
        await run(`set search_path to reporting, fallback; ${sql}`);
      } finally {
        editor.mockRestore();
      }
      const original = getQueryTab(id).run!;
      expect(original.results[0]?.statementIndex).toBe(1);
      if (source === "pinned result") {
        fireEvent.click(within(footer()).getByRole("button", { name: "Pin Result" }));
        const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
        await run("select id from users limit 2");
        fireEvent.click(pin);
      }
      fireEvent.click(within(footer()).getByRole("button", { name: "Export…" }));
      const dialog = await screen.findByRole("dialog");
      if (source === "unavailable") {
        expect(within(dialog).queryByRole("radio", { name: "All rows" })).not.toBeInTheDocument();
        expect(within(dialog).getByText("The 100 rows shown")).toBeInTheDocument();
        return;
      }
      fireEvent.click(within(dialog).getByRole("radio", { name: "All rows" }));
      const dest = "/qa/scoped.csv";
      const pick = vi.spyOn(destination, "pickExportDestination").mockResolvedValue(dest);
      const exportRows = vi.spyOn(ipc.exports, "run").mockResolvedValue({
        rows: 101,
        bytes: 1000,
        durationMs: 1,
        path: dest,
      });
      try {
        fireEvent.click(within(dialog).getByRole("button", { name: /^Export…/ }));
        await waitFor(() => expect(exportRows).toHaveBeenCalledOnce());
        expect(exportRows.mock.calls[0]![1].source).toEqual({
          kind: "sql",
          sql,
          searchPath: path,
          databaseTarget: original.scope!.databaseTarget,
        });
      } finally {
        pick.mockRestore();
        exportRows.mockRestore();
      }
    },
  );

  it.each(["tabs", "append"] as const)(
    "exports the visible result after Unpin with the %s result layout",
    async (mode) => {
      setPref("resultViewMode", mode);
      const { id, run } = setup({ keyboard: true });
      await run("select id from users limit 2");
      fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
      await run("select id from posts limit 3; select id from users limit 4;");
      const pin = await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
      fireEvent.click(pin);
      fireEvent.click(within(footer()).getByRole("button", { name: "Unpin Result" }));
      await waitFor(() => expect(pin).not.toBeInTheDocument());
      const visible = await screen.findByRole("tab", {
        name: mode === "append" ? /^Results/ : /^Result 1/,
        selected: true,
      });
      const editor = getEditorView(id)!;
      act(() => {
        editor.dispatch({
          changes: { from: 0, to: editor.state.doc.length, insert: "select 123" },
          selection: { anchor: 5 },
        });
      });
      fireEvent.keyDown(visible, {
        key: "E",
        code: "KeyE",
        shiftKey: true,
        ctrlKey: !isMac,
        metaKey: isMac,
      });

      const buffer = resultData.get(getQueryTab(id).run!.results[0]!.id)!;
      expect(useExportStore.getState().target?.source).toMatchObject({
        kind: "rows",
        label: "Result 1",
        table: "posts",
        rows: buffer.rows,
      });
    },
  );

  describe("right-click Export Result…", () => {
    const rightClick = (el: Element) => {
      fireEvent.pointerDown(el, { button: 2 });
      fireEvent.contextMenu(el);
    };
    const cellOf = (root: ParentNode, r: number, c: number) =>
      root.querySelector<HTMLElement>(`[data-cell][data-r="${r}"][data-c="${c}"]`)!;
    const exported = () => {
      const { open, target } = useExportStore.getState();
      return open && target?.source.kind === "rows" ? target.source : null;
    };

    it("a result cell's menu opens the export dialog on that result", async () => {
      const { run } = setup();
      await run("select id, email from users limit 5");
      const cell = await waitFor(() => cellOf(document.body, 0, 1));
      rightClick(cell);
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Export result/ }));
      await waitFor(() => expect(exported()).not.toBeNull());
      expect(exported()).toMatchObject({ kind: "rows", label: "Result 1" });
      expect(exported()!.rows).toHaveLength(5);
      expect(useExportStore.getState().target?.connectionId).toBe(info.connectionId);
      // It is the result menu: no per-page export of a table's grid.
      expect(
        screen.queryByRole("menuitem", { name: /Export current page/ }),
      ).not.toBeInTheDocument();
    });

    it("in a stacked tab it exports the result that was clicked, and selects it", async () => {
      setPref("resultViewMode", "append");
      const { id, run } = setup();
      await run("select id from users limit 2; select id from posts limit 3;");
      const second = await screen.findByRole("region", { name: "Result 2" });
      await waitFor(() => expect(cellOf(second, 0, 0)).toBeTruthy());
      rightClick(cellOf(second, 0, 0));
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Export result/ }));
      await waitFor(() => expect(exported()).not.toBeNull());
      expect(exported()).toMatchObject({ label: "Result 2" });
      expect(exported()!.rows).toHaveLength(3);
      expect(getQueryTab(id).pane).toBe(getQueryTab(id).run!.results[1]!.id);
    });

    it("a pinned result exports its own rows", async () => {
      const { run } = setup();
      await run("select id from users limit 2");
      fireEvent.click(await within(footer()).findByRole("button", { name: "Pin Result" }));
      await screen.findByRole("tab", { name: /Pinned.*Result 1/ });
      await run("select id from posts limit 3");
      // Back to the pinned result, then its grid's menu.
      fireEvent.click(screen.getByRole("tab", { name: /Pinned.*Result 1 · 2 rows/ }));
      const cell = await waitFor(() => cellOf(document.body, 0, 0));
      rightClick(cell);
      fireEvent.click(await screen.findByRole("menuitem", { name: /^Export result/ }));
      await waitFor(() => expect(exported()).not.toBeNull());
      expect(exported()!.rows).toHaveLength(2);
      expect(exported()!.label).toMatch(/Result 1/);
    });
  });

  it("cancels a statement past the query time out", async () => {
    setPref("queryTimeout", 1);
    const { id, run } = setup();
    await run("select pg_sleep(5)");
    const st = getQueryTab(id).run!.statements[0]!;
    expect(st.status).toBe("error");
    expect(st.error?.message).toBe("Query timed out after 1 s");
  }, 10_000);
});
