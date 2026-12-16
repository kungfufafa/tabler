import { undo } from "@codemirror/commands";
import { forEachDiagnostic } from "@codemirror/lint";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { applyEncoding } from "@/features/connections/encoding";
import { resetExportStore, useExportStore } from "@/features/export/store";
import { actions } from "@/features/palette/actions";
import * as safety from "@/features/safety/guard";
import { dispatchMenuAction } from "@/hooks/useNativeMenu";
import { BASE_CAPS } from "@/lib/caps";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { flavorCaps } from "@/lib/ipc/mock/drivers/pg-flavors/caps";
import { isMac } from "@/lib/keys/combo";
import { applyKeymapOverrides } from "@/lib/keys/keymap";
import { EMPTY_OVERRIDES } from "@/lib/keys/overrides";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { resetMockQueryState } from "@/lib/ipc/mock/query";
import { useAppInfoStore } from "@/stores/appInfo";
import { useConnectionsStore } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { flushResultVersions, resultData } from "@/stores/resultData";
import { useTabsStore, type Tab } from "@/stores/tabs";
import {
  explainQuery,
  formatQuery,
  minifyQuery,
  NO_LIMIT_MAX_ROWS,
  openQueryFile,
  runQuery,
} from "./controller";
import { getEditorState, getEditorView } from "./editorStates";
import * as files from "./files";
import { answerLargeFile, useLargeFileStore } from "./largeFile";
import { QueryTab } from "./QueryTab";
import { RUN_BUTTON_KEY, useRunButtonStore } from "./runButton";
import { activeEditorKey, splitKey } from "./split";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

// jsdom has no layout: CodeMirror measures through these.
beforeAll(() => {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
  // Radix Select (the row limit) needs these.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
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
  resetExportStore();
  localStorage.removeItem(RUN_BUTTON_KEY);
  useRunButtonStore.setState({ mode: "current" });
});

afterEach(() => {
  Object.values(toast).forEach((fn) => fn.mockReset());
});

function setup(opts: { keyboard?: boolean } = {}) {
  const id = useTabsStore.getState().newQuery(info.connectionId);
  const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
    Tab,
    { kind: "query" }
  >;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const content = (
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <QueryTab tab={tab} />
      </TooltipProvider>
    </QueryClientProvider>
  );
  const utils = render(opts.keyboard ? <KeyboardProvider>{content}</KeyboardProvider> : content);
  const view = () => {
    const v = getEditorView(id);
    if (!v) throw new Error("editor not mounted");
    return v;
  };
  /** Replaces the document (what typing would do) and puts the cursor at `cursor` (default: end). */
  const type = (text: string, cursor = text.length) =>
    act(() => {
      const v = view();
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: text },
        selection: { anchor: cursor },
      });
    });
  return { id, qc, view, type, ...utils };
}

describe("QueryTab", () => {
  it("mounts an empty, focused editor and registers the query actions", async () => {
    const { id, view } = setup();
    expect(view().state.doc.toString()).toBe("");
    expect(view().hasFocus).toBe(true);
    await waitFor(() => expect(actions.has("query.run")).toBe(true));
    expect(actions.has("query.cancel")).toBe(false);
    expect(screen.getByText("Run a query")).toBeInTheDocument();
    expect(useTabsStore.getState().tabs.find((t) => t.id === id)?.title).toBe("Query 1");
  });

  it.each(["cancel", "error"] as const)(
    "lets Ctrl+O retry from the same query after a picker %s",
    async (outcome) => {
      const { view, type } = setup({ keyboard: true });
      const draft = "select 42;";
      type(draft, 4);
      const editor = view().contentDOM;
      const shortcut = { key: "o", code: "KeyO", ctrlKey: !isMac, metaKey: isMac };
      const picker = vi.spyOn(files, "pickOpenPath").mockImplementationOnce(async () => {
        editor.blur();
        if (outcome === "error") throw new Error("Picker unavailable");
        return null;
      });
      picker.mockResolvedValue(null);
      try {
        await act(async () => fireEvent.keyDown(editor, shortcut));
        expect(editor).toHaveFocus();
        expect(view().state.doc.toString()).toBe(draft);
        expect(view().state.selection.main.head).toBe(4);
        if (outcome === "error") {
          expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not open the file dialog", {
            description: "Picker unavailable",
          });
        }

        await act(async () => {
          expect(fireEvent.keyDown(editor, { ...shortcut, repeat: true })).toBe(false);
        });
        expect(picker).toHaveBeenCalledOnce();
        await act(async () => fireEvent.keyDown(editor, shortcut));
        expect(picker).toHaveBeenCalledTimes(2);
      } finally {
        picker.mockRestore();
      }
    },
  );

  it("coalesces Open picker requests and keeps focus if the user moves elsewhere", async () => {
    const { id, view } = setup({ keyboard: true });
    let cancel!: (path: string | null) => void;
    const pending = new Promise<string | null>((resolve) => (cancel = resolve));
    const picker = vi.spyOn(files, "pickOpenPath").mockReturnValue(pending);
    const editor = view().contentDOM;
    const settings = screen.getByRole("button", { name: "Editor settings" });
    const shortcut = { key: "o", code: "KeyO", ctrlKey: !isMac, metaKey: isMac };
    try {
      const fromKeyboard = fireEvent.keyDown(editor, shortcut);
      const fromMenu = dispatchMenuAction("query.open");
      expect(fromKeyboard).toBe(false);
      expect(picker).toHaveBeenCalledOnce();

      await act(async () => {
        settings.focus();
        cancel(null);
        await fromMenu;
      });
      expect(settings).toHaveFocus();
      expect(getQueryTab(id).filePath).toBeNull();
    } finally {
      await act(async () => cancel(null));
      picker.mockRestore();
    }
  });

  it.each([
    ["query.save", "cancel"],
    ["query.save-as", "error"],
    ["query.save-selection", "cancel"],
  ] as const)(
    "restores the editor when %s returns without a path (%s)",
    async (action, outcome) => {
      const { id, view, type } = setup({ keyboard: true });
      const draft = "select 42;";
      type(draft, 7);
      const editor = view().contentDOM;
      const picker = vi.spyOn(files, "pickSavePath").mockImplementationOnce(async () => {
        editor.blur();
        if (outcome === "error") throw new Error("Picker unavailable");
        return null;
      });
      const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
      try {
        expect(editor).toHaveFocus();
        if (action === "query.save") {
          await act(async () => {
            fireEvent.keyDown(editor, { key: "s", code: "KeyS", ctrlKey: !isMac, metaKey: isMac });
          });
        } else await act(() => dispatchMenuAction(action));
        expect(picker).toHaveBeenCalledOnce();
        expect(editor).toHaveFocus();
        expect(view().state.doc.toString()).toBe(draft);
        expect(view().state.selection.main.head).toBe(7);
        expect(getQueryTab(id).filePath).toBeNull();
        expect(write).not.toHaveBeenCalled();
        if (outcome === "error") {
          expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not save the file", {
            description: "Picker unavailable",
          });
        }
      } finally {
        picker.mockRestore();
        write.mockRestore();
      }
    },
  );

  it("keeps a control focused if the user moves away while Save As is open", async () => {
    const { view, type } = setup();
    type("select 42;");
    let cancel!: (path: string | null) => void;
    const pending = new Promise<string | null>((resolve) => (cancel = resolve));
    const editor = view().contentDOM;
    const picker = vi.spyOn(files, "pickSavePath").mockImplementationOnce(() => {
      editor.blur();
      return pending;
    });
    try {
      await act(() => dispatchMenuAction("query.save-as"));
      expect(picker).toHaveBeenCalledOnce();
      const settings = screen.getByRole("button", { name: "Editor settings" });
      await act(async () => {
        settings.focus();
        cancel(null);
      });
      expect(settings).toHaveFocus();
      expect(view().state.doc.toString()).toBe("select 42;");
    } finally {
      await act(async () => cancel(null));
      picker.mockRestore();
    }
  });

  it("opens one Save Selection picker while the shortcut is held and allows a fresh press after Cancel", async () => {
    const { id, view, type } = setup({ keyboard: true });
    const selection = "select 22;";
    const draft = `select 11;\n${selection}`;
    type(draft);
    act(() =>
      view().dispatch({
        selection: { anchor: draft.length - selection.length, head: draft.length },
      }),
    );

    let cancel!: (path: string | null) => void;
    const pending = new Promise<string | null>((resolve) => (cancel = resolve));
    const picker = vi.spyOn(files, "pickSavePath").mockReturnValue(pending);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    const shortcut = { key: "S", code: "KeyS", ctrlKey: !isMac, metaKey: isMac, shiftKey: true };
    try {
      const editor = view().contentDOM;
      expect(fireEvent.keyDown(editor, shortcut)).toBe(false);
      expect(fireEvent.keyDown(editor, { ...shortcut, repeat: true })).toBe(false);
      expect(fireEvent.keyDown(editor, { ...shortcut, repeat: true })).toBe(false);
      expect(picker).toHaveBeenCalledOnce();

      // The native menu can deliver another activation without a repeat flag.
      await act(() => dispatchMenuAction("query.save-selection"));
      expect(picker).toHaveBeenCalledOnce();

      await act(async () => cancel(null));
      expect(write).not.toHaveBeenCalled();
      expect(view().state.doc.toString()).toBe(draft);
      expect(view().state.selection.main).toMatchObject({
        from: draft.length - selection.length,
        to: draft.length,
      });

      const path = "/tmp/qa-save-selection-retry.sql";
      picker.mockResolvedValue(path);
      expect(fireEvent.keyDown(editor, shortcut)).toBe(false);
      await waitFor(() =>
        expect(toast.success).toHaveBeenCalledWith("Saved qa-save-selection-retry.sql"),
      );
      expect(picker).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenCalledExactlyOnceWith(path, `${selection}\n`, null);
      expect(await ipc.sqlFiles.read(path)).toBe(`${selection}\n`);
      expect(getQueryTab(id).filePath).toBeNull();
      expect(useTabsStore.getState().tabs.find((tab) => tab.id === id)).toMatchObject({
        dirty: true,
      });

      picker.mockResolvedValue(null);
      await act(() => dispatchMenuAction("query.save-selection"));
      expect(picker).toHaveBeenCalledTimes(3);
      expect(write).toHaveBeenCalledOnce();
    } finally {
      await act(async () => cancel(null));
      picker.mockRestore();
      write.mockRestore();
    }
  });

  it("runs the editor text and shows the rows", async () => {
    const { id, type } = setup();
    type("select id, email from users limit 5");
    await act(() => actions.run("query.run"));
    act(() => flushResultVersions());
    const run = getQueryTab(id).run!;
    expect(run.status).toBe("done");
    expect(run.scope).toMatchObject({
      connection: { info },
      schema: null,
      databaseTarget: { database: info.currentDatabase },
    });
    expect(resultData.rowCount(run.results[0]!.id)).toBe(5);
    const tab = await screen.findByRole("tab", { name: "Result 1" });
    expect(tab).toHaveAttribute("aria-selected", "true");
    // One result: its rows and time are said once, in its footer (the tab's tooltip has them too).
    expect(tab).toHaveAttribute("title", expect.stringMatching(/^Result 1 · 5 rows · \d+ ms$/));
    expect(screen.queryByText(/^1 statement · /)).not.toBeInTheDocument();
    // Collapsed results: the bar says it.
    act(() => updateQueryTab(id, { resultsCollapsed: true }));
    expect(screen.getByText(/^1 statement · 5 rows · \d+ ms$/)).toBeInTheDocument();
  });

  it("checks the original Re-run database when the sidebar has no database selection", async () => {
    const { id } = setup();
    act(() => useConnectionsStore.getState().setInfo({ ...info, currentDatabase: null }));
    const list = vi
      .spyOn(ipc.connections, "list")
      .mockResolvedValueOnce([{ ...info, currentDatabase: "current-maintenance" }]);
    const run = vi.spyOn(ipc.query, "run");
    try {
      await act(() =>
        runQuery(id, {
          sql: "select id from users",
          baseOffset: 0,
          databaseTarget: { database: "previous-maintenance" },
        }),
      );
      expect(list).toHaveBeenCalledOnce();
      expect(run).not.toHaveBeenCalled();
      expect(toast.error).toHaveBeenCalledWith("The query target changed", expect.anything());
    } finally {
      list.mockRestore();
      run.mockRestore();
    }
  });

  it.each(["run", "explain"] as const)(
    "rechecks encoding before dispatching a prepared %s",
    async (kind) => {
      const { id, qc, type } = setup();
      type("select 42");
      const submit = () => (kind === "run" ? runQuery(id) : explainQuery(id, "plan"));
      let approve!: (accepted: boolean) => void;
      const approval = new Promise<boolean>((resolve) => (approve = resolve));
      const guard = vi.spyOn(safety, "guardExecution").mockReturnValueOnce(approval);
      const dispatch = vi.spyOn(ipc.query, kind);
      let finishEncoding!: (value: ConnectionInfo) => void;
      const pending = new Promise<ConnectionInfo>((resolve) => (finishEncoding = resolve));
      const setEncoding = vi.spyOn(ipc.connections, "setEncoding").mockReturnValueOnce(pending);
      let preparing!: Promise<void>;
      let change: Promise<boolean> | undefined;
      act(() => {
        preparing = submit();
      });
      try {
        await waitFor(() => expect(guard).toHaveBeenCalledOnce());
        act(() => {
          change = applyEncoding(qc, info.connectionId, "latin1");
        });
        expect(setEncoding).toHaveBeenCalledExactlyOnceWith(info.connectionId, "latin1");
        await act(async () => {
          approve(true);
          await preparing;
        });
        expect(dispatch).not.toHaveBeenCalled();
        expect(toast.error).toHaveBeenCalledWith(
          "Wait for the encoding change to finish.",
          expect.anything(),
        );

        await act(async () => {
          finishEncoding({ ...info, readOnly: true });
          await change;
          await submit();
        });
        expect(dispatch).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          approve(false);
          await preparing;
          finishEncoding(info);
          await change;
        });
        guard.mockRestore();
        dispatch.mockRestore();
        setEncoding.mockRestore();
      }
    },
  );

  it("keeps a newer toolbar focus after Run Current schedules an editor handoff", async () => {
    const { id, type } = setup();
    type("select 42");
    const run = screen.getByRole("button", { name: "Run Current" });
    const limit = screen.getByRole("combobox", { name: "Row limit" });
    act(() => run.focus());
    fireEvent.click(run);

    act(() => limit.focus());
    expect(limit).toHaveFocus();
    await act(() => new Promise<void>((resolve) => requestAnimationFrame(() => resolve())));

    expect(limit).toHaveFocus();
    await waitFor(() => expect(getQueryTab(id).run?.status).toBe("done"));
  });

  it("does not start a run for comments only", async () => {
    const { id, type } = setup();
    type("-- nothing here\n/* still nothing */");
    await act(() => actions.run("query.run"));
    expect(getQueryTab(id).run).toBeNull();
    expect(toast.message).toHaveBeenCalledWith("Nothing to run");
  });

  it("runs only the statement under the cursor", async () => {
    const { id, type } = setup();
    const sql = "select 1;\nselect * from tags;\nselect 3;";
    type(sql, sql.indexOf("tags"));
    await act(() => actions.run("query.run-current"));
    const run = getQueryTab(id).run!;
    expect(run.sql).toBe("select * from tags");
    expect(run.baseOffset).toBe(10);
    expect(run.statements).toHaveLength(1);
    expect(await screen.findByRole("tab", { name: "Result 1" })).toHaveAttribute(
      "title",
      expect.stringMatching(/^Result 1 · 15 rows/),
    );
  });

  it("maps an error in a selection to a diagnostic at the right offset", async () => {
    const { id, type, view } = setup();
    const sql = "select 1;\nselect * from nope;";
    type(sql);
    // Select the second statement only.
    act(() => view().dispatch({ selection: { anchor: 10, head: sql.length } }));
    await act(() => actions.run("query.run"));
    const run = getQueryTab(id).run!;
    expect(run.baseOffset).toBe(10);
    expect(run.statements[0]?.status).toBe("error");
    const diagnostics: Array<{ from: number; to: number; message: string }> = [];
    forEachDiagnostic(getEditorState(id)!, (d, from, to) =>
      diagnostics.push({ from, to, message: d.message }),
    );
    // The error position is relative to the submitted selection; "nope" is at 10 + 14 in the doc.
    expect(diagnostics).toEqual([{ from: 24, to: 28, message: 'relation "nope" does not exist' }]);
    expect(await screen.findByRole("tab", { name: /Messages/ })).toHaveAttribute(
      "aria-selected",
      "true",
    );
    expect(screen.getByText('relation "nope" does not exist')).toBeInTheDocument();
    expect(screen.getByText("Line 2, column 15 · SQLSTATE 42P01")).toBeInTheDocument();
    // Editing clears the squiggles.
    act(() => view().dispatch({ changes: { from: 0, insert: " " } }));
    await waitFor(() => {
      let n = 0;
      forEachDiagnostic(getEditorState(id)!, () => n++);
      expect(n).toBe(0);
    });
  });

  it("removes the stale gutter marker and its tooltip on a successful rerun", async () => {
    const { id, type, view } = setup();
    const sql = "select * from nope;";
    type(sql);
    await act(() => runQuery(id));
    const marker = () => view().dom.querySelector(".cm-gutter-lint .cm-lint-marker-error");
    expect(marker()).toHaveAttribute("title", 'relation "nope" does not exist');

    act(() => view().dispatch({ changes: { from: 0, to: sql.length, insert: "select 1;" } }));
    expect(marker()).toBeNull();
    await act(() => runQuery(id));
    expect(getQueryTab(id).run?.statements[0]?.status).toBe("ok");
    expect(marker()).toBeNull();
  });

  it("cancels a long-running statement with Stop", async () => {
    const { id, type, view } = setup();
    type("select pg_sleep(10)");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    await waitFor(() => expect(getQueryTab(id).run?.statements).toHaveLength(1));
    await waitFor(() => expect(actions.has("query.cancel")).toBe(true));
    // Cancel takes the Run button's place while the statement runs.
    expect(screen.queryByRole("button", { name: "Run Current" })).toBeNull();
    const busy = within(screen.getByRole("toolbar", { name: "Query" })).getByText("Running…");
    // Screen readers only at first; after a second the bar shows it with the time it has taken.
    expect(busy.parentElement).toHaveClass("sr-only");
    await waitFor(() => expect(busy.parentElement).not.toHaveClass("sr-only"), { timeout: 3000 });
    expect(busy.parentElement).toHaveTextContent(/^Running…\d/);
    // A mouse click leaves focus with the editor, though the Cancel button goes away.
    act(() => view().contentDOM.blur());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => {
      await done;
    });
    await waitFor(() => expect(view().hasFocus).toBe(true));
    const run = getQueryTab(id).run!;
    expect(run.status).toBe("cancelled");
    expect(run.statements[0]?.status).toBe("cancelled");
    expect(screen.getByText(/^Canceled · /)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.getByRole("button", { name: "Run Current" })).toBeEnabled();
    expect(screen.getByText("canceling statement due to user request")).toBeInTheDocument();
  });

  it.each(["run", "explain"] as const)("stops %s before the backend registers it", async (kind) => {
    const { id, type } = setup();
    const run = ipc.query.run;
    const explain = ipc.query.explain;
    let release!: () => void;
    const beforeDispatch = new Promise<void>((resolve) => {
      release = resolve;
    });
    const execution =
      kind === "run"
        ? vi.spyOn(ipc.query, "run").mockImplementationOnce(async (...args) => {
            await beforeDispatch;
            return run(...args);
          })
        : vi.spyOn(ipc.query, "explain").mockImplementationOnce(async (...args) => {
            await beforeDispatch;
            return explain(...args);
          });
    const cancel = vi.spyOn(ipc.query, "cancel");
    const executionState = () => {
      const query = getQueryTab(id);
      return kind === "run" ? query.run : query.plan;
    };
    type("select 42");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run(kind === "run" ? "query.run" : "query.explain");
    });
    try {
      await waitFor(() => expect(execution).toHaveBeenCalledTimes(1));
      expect(executionState()?.status).toBe("running");
      await act(() => actions.run("query.cancel"));
      expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled();

      await act(async () => {
        release();
        await done;
      });
      expect(executionState()).toMatchObject({ status: "cancelled", cancelling: false });
      expect(cancel).toHaveBeenCalledExactlyOnceWith(info.connectionId, executionState()?.id, true);
      expect(getQueryTab(id).run?.results ?? []).toEqual([]);
    } finally {
      await act(async () => {
        release();
        await done;
      });
      execution.mockRestore();
      cancel.mockRestore();
    }
  });

  it.each(["run", "explain"] as const)(
    "reports a changed database when %s reaches the backend after session replacement",
    async (kind) => {
      const { id, type, view } = setup();
      const originalRun = ipc.query.run;
      const originalExplain = ipc.query.explain;
      let release!: () => void;
      const beforeDispatch = new Promise<void>((resolve) => (release = resolve));
      const execution =
        kind === "run"
          ? vi.spyOn(ipc.query, "run").mockImplementationOnce(async (...args) => {
              await beforeDispatch;
              return originalRun(...args);
            })
          : vi.spyOn(ipc.query, "explain").mockImplementationOnce(async (...args) => {
              await beforeDispatch;
              return originalExplain(...args);
            });
      const sql = "select 42";
      type(sql);
      let done!: Promise<boolean>;
      act(() => {
        done = actions.run(kind === "run" ? "query.run" : "query.explain");
      });
      try {
        await waitFor(() => expect(execution).toHaveBeenCalledTimes(1));
        expect(execution.mock.calls[0]?.[5]).toEqual({ database: info.currentDatabase });
        // Backend replacement can happen before new connection info reaches the renderer.
        await ipc.connections.switchDatabase(info.connectionId, "analytics");
        expect(useConnectionsStore.getState().byId[info.connectionId]?.info.currentDatabase).toBe(
          info.currentDatabase,
        );
        await act(async () => {
          release();
          await done;
        });

        const query = getQueryTab(id);
        expect(kind === "run" ? query.run : query.plan).toMatchObject({
          status: "error",
          error: {
            code: "INVALID_INPUT",
            message: expect.stringContaining("The database changed"),
          },
        });
        expect(query.run?.statements ?? []).toEqual([]);
        expect(view().state.doc.toString()).toBe(sql);
      } finally {
        await act(async () => {
          release();
          await done;
        });
        await ipc.connections.switchDatabase(info.connectionId, info.currentDatabase!);
        execution.mockRestore();
      }
    },
  );

  it("uses a PostgreSQL maintenance database when the workspace has no selected database", async () => {
    const { id, type } = setup();
    expect(info.currentDatabase).not.toBeNull();
    act(() => useConnectionsStore.getState().setInfo({ ...info, currentDatabase: null }));
    const list = vi.spyOn(ipc.connections, "list");
    const run = vi.spyOn(ipc.query, "run");
    const explain = vi.spyOn(ipc.query, "explain");
    try {
      type("select 1");
      await act(() => actions.run("query.run"));
      await act(() => actions.run("query.explain"));
      expect(list).toHaveBeenCalledTimes(2);
      expect(run.mock.calls[0]?.[5]).toEqual({ database: info.currentDatabase });
      expect(explain.mock.calls[0]?.[5]).toEqual({ database: info.currentDatabase });
      expect(getQueryTab(id).run?.status).toBe("done");
      expect(getQueryTab(id).plan?.status).toBe("done");
    } finally {
      list.mockRestore();
      run.mockRestore();
      explain.mockRestore();
    }
  });

  it("lets the user try Cancel again after the cancellation request fails", async () => {
    const { id, type } = setup();
    const sendCancel = ipc.query.cancel;
    const cancel = vi.spyOn(ipc.query, "cancel").mockRejectedValueOnce(new Error("Network busy"));
    type("select pg_sleep(10)");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    try {
      await waitFor(() => expect(getQueryTab(id).run?.statements).toHaveLength(1));
      const queryId = getQueryTab(id).run!.id;
      await act(() => actions.run("query.cancel"));

      expect(toast.error).toHaveBeenCalledWith("Could not cancel the query", {
        description: "Network busy",
      });
      expect(getQueryTab(id).run?.status).toBe("running");
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      await act(async () => void (await done));
      expect(cancel.mock.calls).toEqual([
        [info.connectionId, queryId, true],
        [info.connectionId, queryId, true],
      ]);
      expect(getQueryTab(id).run?.status).toBe("cancelled");
    } finally {
      const run = getQueryTab(id).run;
      if (run?.status === "running") {
        await act(async () => {
          await sendCancel(info.connectionId, run.id);
          await done;
        });
      }
      cancel.mockRestore();
    }
  });

  it("coalesces repeated Cancel and ignores a late failure from the previous run", async () => {
    const { id, type } = setup();
    const sendCancel = ipc.query.cancel;
    const runs = vi.spyOn(ipc.query, "run");
    let rejectCancel!: (error: Error) => void;
    const response = new Promise<void>((_, reject) => {
      rejectCancel = reject;
    });
    const cancel = vi.spyOn(ipc.query, "cancel").mockReturnValueOnce(response);
    let done: Promise<boolean> | undefined;
    let stopping: Promise<boolean> | undefined;
    type("select pg_sleep(10)");
    act(() => {
      done = actions.run("query.run");
    });
    try {
      await waitFor(() => expect(getQueryTab(id).run?.statements).toHaveLength(1));
      const previous = getQueryTab(id).run!.id;
      act(() => {
        stopping = actions.run("query.cancel");
      });
      expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled();
      await act(() => actions.run("query.cancel"));
      expect(cancel).toHaveBeenCalledExactlyOnceWith(info.connectionId, previous, true);

      // The old statement can finish before the cancel IPC returns to the renderer.
      await act(async () => {
        await sendCancel(info.connectionId, previous);
        await done;
      });
      type("select pg_sleep(10); select 2");
      act(() => {
        done = actions.run("query.run");
      });
      await waitFor(() => expect(getQueryTab(id).run?.id).not.toBe(previous));
      const current = getQueryTab(id).run!.id;
      await act(async () => {
        runs.mock.calls[0]?.[4]?.({
          event: "rows",
          data: { index: 0, set: 0, rows: [[{ t: "int", v: 42 }]] },
        });
        rejectCancel(new Error("Late response"));
        await stopping;
      });
      expect(resultData.get(`${previous}:0:0`)).toBeUndefined();
      expect(getQueryTab(id).run).toMatchObject({
        id: current,
        status: "running",
        cancelling: false,
      });
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        if (stopping) rejectCancel(new Error("Cleanup"));
        await stopping;
        const run = getQueryTab(id).run;
        if (run?.status === "running") await sendCancel(info.connectionId, run.id);
        await done;
      });
      runs.mockRestore();
      cancel.mockRestore();
    }
  });

  it("marks the tab dirty on edit and saves to a file", async () => {
    const { id, type } = setup();
    type("select 42;");
    expect(useTabsStore.getState().tabs.find((t) => t.id === id)).toMatchObject({ dirty: true });
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("/tmp/report");
    await act(() => actions.run("query.save"));
    expect(prompt).toHaveBeenCalledOnce();
    expect(await ipc.files.readText("/tmp/report.sql")).toBe("select 42;");
    const tab = useTabsStore.getState().tabs.find((t) => t.id === id);
    expect(tab).toMatchObject({ title: "report.sql", dirty: false });
    // A second save writes to the same file without asking.
    type("select 43;");
    await act(() => actions.run("query.save"));
    expect(prompt).toHaveBeenCalledOnce();
    expect(await ipc.files.readText("/tmp/report.sql")).toBe("select 43;");
    prompt.mockRestore();
  });

  it("formats the SQL", async () => {
    const { type, view } = setup();
    type("select id,name from users where id=1");
    await act(() => actions.run("query.format"));
    expect(view().state.doc.toString()).toBe(
      "SELECT\n    id,\n    name\nFROM\n    users\nWHERE\n    id = 1",
    );
  });

  it.each([
    ["Beautify", formatQuery, false],
    ["Beautify", formatQuery, true],
    ["Uglify", minifyQuery, false],
    ["Uglify", minifyQuery, true],
  ] as const)(
    "does not apply pending %s after the tab closes (reopened: %s)",
    async (_label, format, reopen) => {
      const { id, type } = setup();
      const sql = "SELECT\n  id,\n  name\nFROM users;";
      type(sql);
      await act(async () => {
        const rewrite = format(id);
        useTabsStore.getState().forceClose([id]);
        if (reopen) useTabsStore.getState().reopenClosed();
        await rewrite;
      });
      expect(getEditorState(id)?.doc.toString()).toBe(sql);
    },
  );

  it("finishes formatting an open background tab without changing the active tab", async () => {
    const { id, type } = setup();
    type("select id,name from users;");
    let other = "";
    await act(async () => {
      const formatting = formatQuery(id);
      other = useTabsStore.getState().newQuery(info.connectionId);
      await formatting;
    });
    expect(getEditorState(id)?.doc.toString()).toBe("SELECT\n    id,\n    name\nFROM\n    users;");
    expect(useTabsStore.getState().activeId).toBe(other);
  });

  it("preserves a newer selection while Beautify formats the original statement", async () => {
    const { type, view } = setup();
    const sql = "select id,name from users;\nselect 42;";
    const next = "select 42";
    const from = sql.indexOf(next);
    type(sql, 3);
    await act(async () => {
      const formatting = actions.run("query.format");
      view().dispatch({ selection: { anchor: from, head: from + next.length } });
      await formatting;
    });
    const { doc, selection } = view().state;
    expect(doc.toString()).toBe("SELECT\n    id,\n    name\nFROM\n    users;\nselect 42;");
    expect(doc.sliceString(selection.main.from, selection.main.to)).toBe(next);
  });

  it("does not take focus back from the split editor while Beautify finishes", async () => {
    const { id, type, view } = setup();
    type("select id,name from users;");
    await act(() => actions.run("query.split"));
    const second = splitKey(id);
    const split = getEditorView(second)!;
    act(() => view().focus());
    expect(activeEditorKey(id)).toBe(id);

    await act(async () => {
      const formatting = actions.run("query.format");
      split.focus();
      await formatting;
    });
    expect(view().state.doc.toString()).toBe("SELECT\n    id,\n    name\nFROM\n    users;");
    expect(split.contentDOM).toHaveFocus();
    expect(activeEditorKey(id)).toBe(second);
  });

  it("beautifies and uglifies the statement under the cursor, or the selection", async () => {
    const { type, view } = setup();
    const doc = () => view().state.doc.toString();
    const sql = "select 1;\nselect id,name -- who\nfrom users where id=1;\nselect 3;";
    type(sql, sql.indexOf("users"));
    await act(() => actions.run("query.format"));
    expect(doc()).toBe(
      "select 1;\nSELECT\n    id,\n    name -- who\nFROM\n    users\nWHERE\n    id = 1;\nselect 3;",
    );
    // The cursor stays in the statement it formatted.
    await act(() => actions.run("query.minify"));
    expect(doc()).toBe("select 1;\nSELECT id, name FROM users WHERE id = 1;\nselect 3;");
    // A selection is rewritten as it is, and stays selected.
    act(() => view().dispatch({ selection: { anchor: 0, head: view().state.doc.length } }));
    await act(() => actions.run("query.minify"));
    expect(doc()).toBe("select 1; SELECT id, name FROM users WHERE id = 1; select 3;");
    const sel = view().state.selection.main;
    expect([sel.from, sel.to]).toEqual([0, doc().length]);
  });

  it("runs the current statement from the Run button, or everything once chosen", async () => {
    const { id, type, view } = setup();
    const sql = "select 1;\nselect * from tags;\nselect 3;";
    type(sql, sql.indexOf("tags"));
    act(() => view().contentDOM.blur());
    fireEvent.click(screen.getByRole("button", { name: "Run Current" }));
    await waitFor(() => expect(getQueryTab(id).run?.status).toBe("done"));
    expect(getQueryTab(id).run?.sql).toBe("select * from tags");
    // Focus goes back to the editor, so typing and ⌘↩ work again (TablePlus does the same).
    await waitFor(() => expect(view().hasFocus).toBe(true));

    fireEvent.keyDown(screen.getByRole("button", { name: "Run options" }), { key: "Enter" });
    expect(await screen.findByRole("menuitem", { name: /Run Current/ })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "All statements" }));
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(useRunButtonStore.getState().mode).toBe("all");
    expect(localStorage.getItem(RUN_BUTTON_KEY)).toBe("all");

    fireEvent.click(screen.getByRole("button", { name: "Run All" }));
    await waitFor(() => expect(getQueryTab(id).run).toMatchObject({ sql, status: "done" }));
    expect(getQueryTab(id).run?.statements).toHaveLength(3);
  });

  it("binds the query keys in CodeMirror too (⌘↩, ⇧⌘↩, ⌘I, ⇧⌘I, ⌃`)", async () => {
    const { view } = setup();
    await waitFor(() => expect(actions.has("query.minify")).toBe(true));
    const ids = [
      "query.run-current",
      "query.run",
      "query.format",
      "query.minify",
      "query.toggle-results",
    ] as const;
    const calls: string[] = [];
    const off = ids.map((id) => actions.register(id, () => void calls.push(id)));
    try {
      const key = (init: KeyboardEventInit & { keyCode: number }) =>
        fireEvent.keyDown(view().contentDOM, init);
      // jsdom is not macOS: Mod is Ctrl.
      key({ key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true });
      key({ key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true, shiftKey: true });
      key({ key: "i", code: "KeyI", keyCode: 73, ctrlKey: true });
      key({ key: "I", code: "KeyI", keyCode: 73, ctrlKey: true, shiftKey: true });
      key({ key: "`", code: "Backquote", keyCode: 192, ctrlKey: true });
      await waitFor(() => expect(calls).toEqual(ids));
      expect(view().state.doc.toString()).toBe("");
    } finally {
      off.forEach((dispose) => dispose());
    }
  });

  it("collapses the result pane (⌃`) and shows it again for a new run", async () => {
    const { id, type } = setup();
    await waitFor(() => expect(actions.has("query.toggle-results")).toBe(true));
    const pane = screen.getByTestId("results");
    expect(pane).not.toHaveAttribute("inert");
    await act(() => actions.run("query.toggle-results"));
    expect(getQueryTab(id).resultsCollapsed).toBe(true);
    expect(pane).toHaveAttribute("inert");

    fireEvent.click(screen.getByRole("button", { name: "Show results" }));
    expect(getQueryTab(id).resultsCollapsed).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Hide results" }));
    expect(getQueryTab(id).resultsCollapsed).toBe(true);

    type("select 1");
    await act(() => actions.run("query.run"));
    expect(getQueryTab(id).resultsCollapsed).toBe(false);
    expect(pane).not.toHaveAttribute("inert");
    expect(screen.getByRole("button", { name: "Hide results" })).toBeInTheDocument();
  });

  it("keeps the document and undo history across remounts", async () => {
    const first = setup();
    first.type("select 'kept'");
    first.unmount();
    expect(getEditorView(first.id)).toBeNull();
    const tab = useTabsStore.getState().tabs.find((t) => t.id === first.id) as Extract<
      Tab,
      { kind: "query" }
    >;
    render(
      <QueryClientProvider client={first.qc}>
        <TooltipProvider>
          <QueryTab tab={tab} />
        </TooltipProvider>
      </QueryClientProvider>,
    );
    const view = getEditorView(first.id)!;
    expect(view.state.doc.toString()).toBe("select 'kept'");
    act(() => {
      undo(view);
    });
    expect(view.state.doc.toString()).toBe("");
  });

  it("opens a .sql file into the empty tab, or into a new tab when this one has work", async () => {
    const { id, type, view } = setup();
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("/Users/me/queries/sample.sql");
    await act(() => actions.run("query.open"));
    expect(view().state.doc.toString()).toContain("FROM posts p");
    expect(useTabsStore.getState().tabs.find((t) => t.id === id)).toMatchObject({
      title: "sample.sql",
      dirty: false,
    });
    expect(getQueryTab(id).filePath).toBe("/Users/me/queries/sample.sql");

    // The same file again just focuses the tab that shows it.
    await act(() => actions.run("query.open"));
    expect(useTabsStore.getState().tabs).toHaveLength(1);

    await ipc.files.writeText("/tmp/other.sql", "select 'other';");
    prompt.mockReturnValue("/tmp/other.sql");
    type("select 'mine';");
    await act(() => actions.run("query.open"));
    const tabs = useTabsStore.getState().tabs;
    expect(tabs.map((t) => t.title)).toEqual(["sample.sql", "other.sql"]);
    expect(getEditorState(tabs[1]!.id)?.doc.toString()).toBe("select 'other';");
    expect(view().state.doc.toString()).toBe("select 'mine';");
    prompt.mockRestore();
  });

  it("keeps an empty linked SQL file open when opening another script", async () => {
    const { id } = setup();
    const first = "/tmp/empty linked.sql";
    const second = "/tmp/next linked.sql";
    await ipc.files.writeText(first, "");
    await ipc.files.writeText(second, "select 'next';");
    const prompt = vi.spyOn(window, "prompt").mockReturnValue(first);

    await act(() => actions.run("query.open"));
    expect(getQueryTab(id).filePath).toBe(first);
    expect(getEditorState(id)?.doc.toString()).toBe("");
    prompt.mockReturnValue(second);
    await act(() => actions.run("query.open"));

    const tabs = useTabsStore.getState();
    expect(tabs.tabs.map((tab) => tab.title)).toEqual(["empty linked.sql", "next linked.sql"]);
    expect(getQueryTab(id).filePath).toBe(first);
    expect(getEditorState(id)?.doc.toString()).toBe("");
    expect(getQueryTab(tabs.activeId!).filePath).toBe(second);

    prompt.mockReturnValue(first);
    await act(() => openQueryFile(tabs.activeId!));
    expect(useTabsStore.getState().activeId).toBe(id);
    expect(useTabsStore.getState().tabs).toHaveLength(2);
  });

  it("opens a gzip SQL file in its own tab when the split pane holds the only draft", async () => {
    const { id, view } = setup();
    const draft = "select 'split draft';";
    const path = "/tmp/Windows script Ω.sql.gz";
    const sql = "select 'from disk Ω';";
    const picker = vi.spyOn(files, "pickOpenPath").mockResolvedValue(path);
    const size = vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes: 80, compressed: true });
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValue({
      text: sql,
      totalBytes: 80,
      truncated: false,
      compressed: true,
      encoding: "UTF-16 LE",
      revision: "qa-gzip-revision",
    });
    try {
      await act(() => actions.run("query.split"));
      const split = getEditorView(splitKey(id))!;
      act(() => {
        split.focus();
        split.dispatch({ changes: { from: 0, insert: draft }, selection: { anchor: 7 } });
      });
      expect(activeEditorKey(id)).toBe(splitKey(id));
      expect(view().state.doc.toString()).toBe("");
      expect(useTabsStore.getState().tabs[0]).not.toHaveProperty("dirty", true);

      await act(() => dispatchMenuAction("query.open"));

      const { activeId, tabs } = useTabsStore.getState();
      expect(tabs.map((tab) => tab.title)).toEqual(["Query 1", "Windows script Ω.sql.gz"]);
      expect(activeId).toBe(tabs[1]?.id);
      expect(getQueryTab(activeId!)).toMatchObject({
        filePath: path,
        fileRevision: "qa-gzip-revision",
      });
      expect(getEditorState(activeId!)?.doc.toString()).toBe(sql);
      expect(getQueryTab(id).filePath).toBeNull();
      expect(view().state.doc.toString()).toBe("");
      expect(split.state.doc.toString()).toBe(draft);
      expect(split.state.selection.main.head).toBe(7);
    } finally {
      picker.mockRestore();
      size.mockRestore();
      read.mockRestore();
    }
  });

  it("says above the editor that a big file's first 5 MB is a copy, not the file", async () => {
    const { id, view } = setup();
    expect(screen.queryByTestId("head-notice")).toBeNull();
    const BIG = "/Users/me/dumps/huge-dump.sql";
    const MB = 1024 * 1024;
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes: 50 * MB, compressed: false });
    vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValue({
      text: "INSERT INTO t VALUES (1);\n",
      totalBytes: 50 * MB,
      truncated: true,
      compressed: false,
      encoding: null,
    });
    vi.spyOn(window, "prompt").mockReturnValue(BIG);
    const opened = openQueryFile(id);
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    answerLargeFile("head");
    await act(() => opened);

    const notice = await screen.findByTestId("head-notice");
    expect(notice).toHaveAttribute("role", "status");
    expect(notice).toHaveTextContent(
      "Showing the first 5 MB of huge-dump.sql. Saving this copy cannot overwrite the original.",
    );
    expect(view().state.doc.toString()).toBe("INSERT INTO t VALUES (1);\n");
    expect(getQueryTab(id).filePath).toBeNull();

    // Saving elsewhere makes it a file of its own: the notice goes.
    act(() => updateQueryTab(id, { headNotice: null }));
    expect(screen.queryByTestId("head-notice")).toBeNull();
  });

  it("explains the statement under the cursor into the Plan pane", async () => {
    const { id, type } = setup();
    const sql = "select 1;\nselect * from posts limit 5;";
    type(sql);
    await act(() => actions.run("query.explain"));
    const plan = getQueryTab(id).plan!;
    expect(plan).toMatchObject({
      status: "done",
      mode: "plan",
      sql: "select * from posts limit 5",
    });
    expect(screen.getByRole("tab", { name: "Plan" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByText(/Seq Scan on posts/)).toBeInTheDocument();
  });

  it("shows Explain is stopping and makes Cancel available again after a failure", async () => {
    const { id, type } = setup();
    let stopExplain!: () => void;
    const response = new Promise<never>((_, reject) => {
      stopExplain = () => reject({ code: "CANCELLED", message: "Explain cancelled" });
    });
    const explain = vi.spyOn(ipc.query, "explain").mockReturnValueOnce(response);
    let rejectCancel!: (error: Error) => void;
    const request = new Promise<void>((_, reject) => {
      rejectCancel = reject;
    });
    const cancel = vi.spyOn(ipc.query, "cancel").mockReturnValueOnce(request);
    cancel.mockImplementationOnce(async () => stopExplain());
    let done: Promise<boolean> | undefined;
    let stopping: Promise<boolean> | undefined;
    type("select 1");
    act(() => {
      done = actions.run("query.explain");
    });
    try {
      await waitFor(() => expect(getQueryTab(id).plan?.status).toBe("running"));
      act(() => {
        stopping = actions.run("query.cancel");
      });
      expect(screen.getByRole("button", { name: "Stopping…" })).toBeDisabled();
      await act(async () => {
        rejectCancel(new Error("Explain stop failed"));
        await stopping;
      });
      expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
      await act(() => actions.run("query.cancel"));
      await act(async () => void (await done));
      expect(getQueryTab(id).plan).toMatchObject({ status: "cancelled", cancelling: false });
    } finally {
      await act(async () => {
        if (stopping) rejectCancel(new Error("Cleanup"));
        if (explain.mock.calls.length > 0) stopExplain();
        await stopping;
        await done;
      });
      cancel.mockRestore();
      explain.mockRestore();
    }
  });

  it("passes the selected schema to the explain, like a run does", async () => {
    const { id, type } = setup();
    const explain = vi.spyOn(ipc.query, "explain");
    try {
      type("select * from posts");
      await act(() => explainQuery(id, "plan"));
      expect(explain.mock.calls.at(-1)).toEqual([
        info.connectionId,
        "select * from posts",
        "plan",
        expect.any(String),
        undefined,
        { database: info.currentDatabase },
      ]);
      act(() => useConnectionsStore.getState().setCurrentSchema(info.connectionId, "sales"));
      await act(() => explainQuery(id, "analyze"));
      expect(explain.mock.calls.at(-1)).toEqual([
        info.connectionId,
        "select * from posts",
        "analyze",
        expect.any(String),
        "sales",
        { database: info.currentDatabase },
      ]);
    } finally {
      explain.mockRestore();
    }
  });

  it("says that an Explain Analyze was rolled back", async () => {
    const { id, type } = setup();
    type("delete from posts where id = 1");
    await act(() => explainQuery(id, "analyze"));
    expect(getQueryTab(id).plan).toMatchObject({ status: "done", mode: "analyze" });
    expect(screen.getByText("EXPLAIN ANALYZE")).toBeInTheDocument();
    expect(
      screen.getByText(/Ran inside a transaction that was rolled back — no changes were kept/),
    ).toBeInTheDocument();
    // A plain EXPLAIN executes nothing: no note.
    await act(() => explainQuery(id, "plan"));
    expect(screen.queryByText(/Ran inside a transaction/)).toBeNull();
  });

  it("refreshes cached schema data after DDL runs in the editor", async () => {
    const { qc, type } = setup();
    // Queries nobody shows here (the sidebar's, a table tab's) stay marked stale.
    const seeded = [
      ["tables", info.connectionId, "public"],
      ["table", info.connectionId, "public", "users"],
      ["rows", info.connectionId, "public.users", {}, 0],
    ];
    const other = ["tables", "another-connection", "public"];
    for (const key of [...seeded, other]) qc.setQueryData(key, { seeded: true });
    const stale = (key: unknown[]) =>
      qc.getQueryCache().find({ queryKey: key, exact: true })?.state.isInvalidated;
    const invalidate = vi.spyOn(qc, "invalidateQueries");
    const completion = { queryKey: ["completion", info.connectionId] };

    type("select * from users limit 1");
    await act(() => actions.run("query.run"));
    expect(seeded.map(stale)).toEqual([false, false, false]);
    expect(invalidate).not.toHaveBeenCalledWith(completion);

    type("-- tidy up\nALTER TABLE users DROP COLUMN bio;");
    await act(() => actions.run("query.run"));
    expect(seeded.map(stale)).toEqual([true, true, true]);
    expect(stale(other)).toBe(false);
    // The editor's own completion refetches.
    expect(invalidate).toHaveBeenCalledWith(completion);
    invalidate.mockRestore();
  });

  it("inserts a history entry at the cursor from the history sheet", async () => {
    const { id, view } = setup();
    await act(() => actions.run("query.history"));
    expect(getQueryTab(id).historyOpen).toBe(true);
    // The mock history is empty in tests; run something first.
    act(() => useQueryTabsStore.getState().update(id, { historyOpen: false }));
    act(() => view().dispatch({ changes: { from: 0, insert: "select * from tags limit 3" } }));
    await act(() => actions.run("query.run"));
    act(() => view().dispatch({ changes: { from: 0, to: view().state.doc.length, insert: "" } }));
    await act(() => actions.run("query.history"));
    const entry = await screen.findByText("select * from tags limit 3", { selector: "pre" });
    const runId = getQueryTab(id).run?.id;
    // A click only selects the entry; the double-click inserts it (and never runs it).
    act(() => entry.click());
    expect(getQueryTab(id).historyOpen).toBe(true);
    expect(view().state.doc.toString()).toBe("");
    fireEvent.doubleClick(entry);
    await waitFor(() => expect(getQueryTab(id).historyOpen).toBe(false));
    await waitFor(() => expect(view().state.doc.toString()).toBe("select * from tags limit 3;"));
    // Inserted, not run again.
    expect(getQueryTab(id).run?.id).toBe(runId);
  });

  it.each(["Escape", "Enter"] as const)(
    "returns from history %s to the split SQL editor and keeps its cursor",
    async (key) => {
      const { id, type, view } = setup();
      type("select 42");
      await act(() => actions.run("query.run"));
      const mainText = "select 'main';";
      type(mainText);
      await act(() => actions.run("query.split"));
      const second = splitKey(id);
      const split = getEditorView(second)!;
      const splitText = "select 'left';\nselect 'right';";
      const insertion = splitText.indexOf("\n") + 1;
      act(() => {
        split.dispatch({
          changes: { from: 0, insert: splitText },
          selection: { anchor: insertion },
        });
        split.focus();
      });
      expect(activeEditorKey(id)).toBe(second);

      await act(() => actions.run("query.history"));
      const search = screen.getByRole("combobox", { name: "Search history" });
      await screen.findByRole("option", { name: /select 42/ });
      expect(search).toHaveFocus();
      fireEvent.keyDown(search, { key });
      await waitFor(() => expect(getQueryTab(id).historyOpen).toBe(false));
      await waitFor(() =>
        expect(screen.queryByRole("dialog", { name: "Query History" })).toBeNull(),
      );
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });

      const inserted = key === "Enter" ? "select 42;" : "";
      expect(split.state.doc.toString()).toBe(
        splitText.slice(0, insertion) +
          (inserted ? inserted + "\n" : "") +
          splitText.slice(insertion),
      );
      expect(split.state.selection.main.head).toBe(insertion + inserted.length);
      expect(view().state.doc.toString()).toBe(mainText);
      expect(split.contentDOM).toHaveFocus();
      expect(activeEditorKey(id)).toBe(second);
    },
  );

  it("keeps newer toolbar focus when the Query History sheet finishes closing", async () => {
    const { id } = setup();
    const limit = screen.getByRole("combobox", { name: "Row limit" });
    await act(() => actions.run("query.history"));
    const search = screen.getByRole("combobox", { name: "Search history" });
    expect(search).toHaveFocus();

    vi.useFakeTimers();
    try {
      fireEvent.keyDown(search, { key: "Escape" });
      expect(getQueryTab(id).historyOpen).toBe(false);
      act(() => limit.focus());
      expect(limit).toHaveFocus();

      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(limit).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps error locations on the right text when the document changes during a run", async () => {
    const { id, type, view } = setup();
    type("select pg_sleep(0.3);\nfoo bar;");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    await waitFor(() => expect(getQueryTab(id).run?.statements).toHaveLength(1));
    // Typed while the first statement sleeps.
    act(() => view().dispatch({ changes: { from: 0, insert: "-- note\n" } }));
    await act(async () => {
      await done;
    });
    const run = getQueryTab(id).run!;
    expect(run.statements.map((s) => s.status)).toEqual(["ok", "error"]);
    const marked: string[] = [];
    forEachDiagnostic(getEditorState(id)!, (_, from, to) =>
      marked.push(view().state.sliceDoc(from, to)),
    );
    expect(marked).toEqual(["foo"]);
    expect(screen.getByText(/^Line 3, column 1 · /)).toBeInTheDocument();
    // Later edits move the location along with the text.
    act(() => view().dispatch({ changes: { from: 0, insert: "\n" } }));
    expect(screen.getByText(/^Line 4, column 1 · /)).toBeInTheDocument();
    const selected = () => {
      const sel = view().state.selection.main;
      return view().state.sliceDoc(sel.from, sel.to);
    };
    act(() => screen.getByTitle("Show in editor").click());
    expect(selected()).toBe("foo");
    act(() => screen.getAllByTitle("Select this statement in the editor")[0]!.click());
    expect(selected()).toBe("select pg_sleep(0.3)");
  });

  it.each(["run", "explain"] as const)(
    "keeps the %s error location when the document shifts before the query database is ready",
    async (kind) => {
      const { type, view } = setup();
      type("foo bar;");
      act(() => useConnectionsStore.getState().setInfo({ ...info, currentDatabase: null }));
      let finishDatabase!: (connections: ConnectionInfo[]) => void;
      const waiting = new Promise<ConnectionInfo[]>((resolve) => (finishDatabase = resolve));
      const list = vi.spyOn(ipc.connections, "list").mockReturnValueOnce(waiting);
      const submit = kind === "run" ? "query.run" : "query.explain";
      let execution: Promise<boolean> | undefined;
      act(() => {
        execution = actions.run(submit);
      });

      try {
        await waitFor(() => expect(list).toHaveBeenCalledOnce());
        act(() => view().dispatch({ changes: { from: 0, insert: "-- note before execution\n" } }));
        await act(async () => {
          finishDatabase([info]);
          await execution;
        });

        const marked: string[] = [];
        forEachDiagnostic(view().state, (_, from, to) =>
          marked.push(view().state.sliceDoc(from, to)),
        );
        expect(marked).toEqual(["foo"]);
      } finally {
        await act(async () => {
          finishDatabase([info]);
          await execution;
        });
        list.mockRestore();
      }
    },
  );

  it("commits a long script's progress at most once per frame", async () => {
    const { id, type } = setup();
    const n = 250;
    type(
      Array.from(
        { length: n },
        (_, i) => `update users set email = email where id = ${i + 1};`,
      ).join("\n"),
    );
    let commits = 0;
    const unsubscribe = useQueryTabsStore.subscribe((s, prev) => {
      if (s.slices[id]?.run !== prev.slices[id]?.run) commits++;
    });
    try {
      await act(() => actions.run("query.run"));
    } finally {
      unsubscribe();
    }
    const run = getQueryTab(id).run!;
    expect(run.status).toBe("done");
    expect(run.statements).toHaveLength(n);
    expect(run.statements.every((s) => s.status === "ok")).toBe(true);
    // One store write per event used to be 2n + 2.
    expect(commits).toBeLessThan(n / 2);
    expect(screen.getByText(new RegExp(`^${n} statements · `))).toBeInTheDocument();
  });

  it("keeps ⌘R from reloading the page from the editor bar", () => {
    setup({ keyboard: true });
    const runButton = screen.getByRole("button", { name: "Run Current" });
    act(() => runButton.focus());
    expect(fireEvent.keyDown(runButton, { key: "r", code: "KeyR", ctrlKey: true })).toBe(false);
  });

  it("does not run the split editor's SQL when Ctrl+Enter is still composing", async () => {
    const { id } = setup({ keyboard: true });
    await act(() => actions.run("query.split"));
    const split = getEditorView(splitKey(id))!;
    act(() => {
      split.dispatch({ changes: { from: 0, insert: "select 42" } });
      split.focus();
    });
    const execute = vi.spyOn(ipc.query, "run");
    const shortcut = { key: "Enter", code: "Enter", keyCode: 13, ctrlKey: true };
    let allowedDefault = false;
    try {
      await act(async () => {
        fireEvent.compositionStart(split.contentDOM);
        allowedDefault = fireEvent.keyDown(split.contentDOM, { ...shortcut, isComposing: true });
      });
      expect(execute).not.toHaveBeenCalled();
      expect(allowedDefault).toBe(true);
      expect(getQueryTab(id).run).toBeNull();

      fireEvent.compositionEnd(split.contentDOM);
      fireEvent.keyDown(split.contentDOM, shortcut);
      await waitFor(() => expect(getQueryTab(id).run?.status).toBe("done"));
      expect(execute).toHaveBeenCalledOnce();
    } finally {
      execute.mockRestore();
    }
  });

  it("handles the query shortcuts while the result grid has focus", async () => {
    const { type } = setup({ keyboard: true });
    type("select id, email from users limit 5");
    await act(() => actions.run("query.run"));
    const grid = document.querySelector<HTMLElement>('[data-scope="grid"]')!;
    act(() => grid.focus());
    expect(document.activeElement).toBe(grid);
    const save = vi.fn();
    const run = vi.fn();
    const off = [actions.register("query.save", save), actions.register("query.run-current", run)];
    try {
      expect(fireEvent.keyDown(grid, { key: "s", code: "KeyS", ctrlKey: true })).toBe(false);
      expect(fireEvent.keyDown(grid, { key: "Enter", code: "Enter", ctrlKey: true })).toBe(false);
      expect(save).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
      // Keys without a query binding stay with the grid.
      expect(fireEvent.keyDown(grid, { key: "q", code: "KeyQ", ctrlKey: true })).toBe(true);
    } finally {
      off.forEach((dispose) => dispose());
    }
  });

  it("requires a fresh press for a remapped Save Query shortcut from the result grid", async () => {
    const { type } = setup({ keyboard: true });
    type("select id, email from users limit 5");
    await act(() => actions.run("query.run"));
    const grid = document.querySelector<HTMLElement>('[data-scope="grid"]')!;
    act(() => grid.focus());
    expect(document.activeElement).toBe(grid);
    const save = vi.fn();
    const off = actions.register("query.save", save);
    const shortcut = { key: "y", code: "KeyY", altKey: true, ctrlKey: !isMac, metaKey: isMac };
    try {
      act(() => applyKeymapOverrides({ "query.save": ["Mod+Alt+Y"] }));

      expect(fireEvent.keyDown(grid, shortcut)).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);
      expect(fireEvent.keyDown(grid, { ...shortcut, repeat: true })).toBe(false);
      expect(save).toHaveBeenCalledTimes(1);
      expect(fireEvent.keyDown(grid, shortcut)).toBe(false);
      expect(save).toHaveBeenCalledTimes(2);
    } finally {
      off();
      act(() => {
        resetPrefsForTests();
        applyKeymapOverrides(EMPTY_OVERRIDES);
      });
    }
  });
});

describe("Editor bar", () => {
  it("sits under the editor, with no toolbar above it", () => {
    setup();
    const bar = screen.getByRole("toolbar", { name: "Query" });
    const editor = screen.getByTestId("sql-editor");
    // The editor comes first in the document; the bar follows it.
    expect(editor.compareDocumentPosition(bar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getAllByRole("toolbar")).toHaveLength(1);
  });

  it("shows the cursor position (line, column, location) and how much is selected", () => {
    const { view, type } = setup();
    const position = screen.getByTestId("cursor-position");
    expect(position).toHaveTextContent("Line 1, Column 1, Location 1");
    type("select 1;\nselect 22", 19);
    expect(position).toHaveTextContent("Line 2, Column 10, Location 20");
    act(() => view().dispatch({ selection: { anchor: 0, head: 6 } }));
    expect(position).toHaveTextContent("Line 1, Column 7, Location 7 (6 characters selected)");
    act(() => view().dispatch({ selection: { anchor: 3, head: 4 } }));
    expect(position).toHaveTextContent("Line 1, Column 5, Location 5 (1 character selected)");
    act(() => view().dispatch({ selection: { anchor: 12 } }));
    expect(position).toHaveTextContent("Line 2, Column 3, Location 13");
    expect(position).not.toHaveTextContent("selected");
  });

  it("updates the cursor status when the UI language changes in an open editor", () => {
    const { view, type } = setup();
    const position = screen.getByTestId("cursor-position");
    try {
      type("select 1;\nselect 2;", 10);
      act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
      expect(position).toHaveTextContent("Baris 2, Kolom 1, Posisi 11");
      act(() => view().dispatch({ selection: { anchor: 0, head: 1 } }));
      expect(position).toHaveTextContent("Baris 1, Kolom 2, Posisi 2 (1 karakter dipilih)");
    } finally {
      act(() => resetPrefsForTests());
    }
  });

  it("summarizes rows changed and errors of the last run", async () => {
    const { type } = setup();
    type("update users set email = email where id = 1");
    await act(() => actions.run("query.run"));
    expect(screen.getByText(/^1 statement · \d+ rows? affected · \d+ ms$/)).toBeInTheDocument();

    type("select 1;\nselect * from nope;");
    await act(() => actions.run("query.run"));
    const summary = screen.getByText(/^2 statements · 1 error · \d+ ms$/);
    expect(summary).toHaveClass("text-error");
  });

  it("starts a new tab at No limit and offers 100, 300, 500, 1,000 and 10,000", async () => {
    const user = userEvent.setup();
    const { id, type } = setup();
    const run = vi.spyOn(ipc.query, "run");
    try {
      const limit = screen.getByRole("combobox", { name: "Row limit" });
      expect(getQueryTab(id).rowLimit).toBeNull();
      expect(limit).toHaveTextContent("No limit");
      type("select 1");
      await act(() => actions.run("query.run"));
      // "No limit" asks for the backend's highest cap (0 would mean its default).
      expect(run.mock.calls.at(-1)?.[3]).toEqual({ maxRows: NO_LIMIT_MAX_ROWS, stopOnError: true });

      act(() => limit.focus());
      await user.keyboard("{Enter}");
      const options = await screen.findAllByRole("option");
      expect(options.map((o) => o.textContent)).toEqual([
        "No limit",
        "100",
        "300",
        "500",
        "1,000",
        "10,000",
      ]);
    } finally {
      run.mockRestore();
    }
  });

  it("caps each run at the tab's row limit", async () => {
    const user = userEvent.setup();
    const { id, type } = setup();
    const run = vi.spyOn(ipc.query, "run");
    try {
      const limit = screen.getByRole("combobox", { name: "Row limit" });
      act(() => updateQueryTab(id, { rowLimit: 10_000 }));
      expect(limit).toHaveTextContent("Limit 10,000");
      type("select * from events_big");
      await act(() => actions.run("query.run"));
      expect(run.mock.calls.at(-1)?.[3]).toEqual({ maxRows: 10_000, stopOnError: true });

      act(() => limit.focus());
      await user.keyboard("{Enter}");
      await waitFor(() => expect(screen.getByRole("option", { name: "10,000" })).toHaveFocus());
      // 10,000 -> 1,000 -> 500 -> 300 -> 100
      await user.keyboard("{ArrowUp}{ArrowUp}{ArrowUp}{ArrowUp}{Enter}");
      await waitFor(() => expect(getQueryTab(id).rowLimit).toBe(100));
      expect(limit).toHaveTextContent("Limit 100");

      await act(() => actions.run("query.run"));
      act(() => flushResultVersions());
      expect(run.mock.calls.at(-1)?.[3]).toEqual({ maxRows: 100, stopOnError: true });
      expect(getQueryTab(id).run?.results[0]?.truncated).toBe(true);
      // The result's footer says the limit cut it; the bar does not repeat it.
      expect(await screen.findByText("100 rows (auto limited 100 rows)")).toBeInTheDocument();
      expect(screen.queryByText("Limit reached")).not.toBeInTheDocument();

      // Back to "No limit".
      act(() => updateQueryTab(id, { rowLimit: null }));
      expect(limit).toHaveTextContent("No limit");
      type("select 1");
      await act(() => actions.run("query.run"));
      expect(run.mock.calls.at(-1)?.[3]).toEqual({ maxRows: NO_LIMIT_MAX_ROWS, stopOnError: true });
    } finally {
      run.mockRestore();
    }
  });

  it("keeps the row limit per query tab", () => {
    const first = setup();
    act(() => updateQueryTab(first.id, { rowLimit: 1_000 }));
    first.unmount();
    const second = setup();
    expect(getQueryTab(second.id).rowLimit).toBeNull();
    expect(screen.getByRole("combobox", { name: "Row limit" })).toHaveTextContent("No limit");
    expect(getQueryTab(first.id).rowLimit).toBe(1_000);
  });

  it("shows the plan's outcome while the Plan pane is selected", async () => {
    const { type } = setup();
    type("select * from posts limit 5");
    await act(() => actions.run("query.explain"));
    expect(screen.getByText(/^Explain · \d+ ms$/)).toBeInTheDocument();
  });

  it("beautifies and uglifies from the Beautify button and its menu", async () => {
    const { type, view } = setup();
    type("select id,name from users");
    fireEvent.click(screen.getByRole("button", { name: "Beautify" }));
    await waitFor(() =>
      expect(view().state.doc.toString()).toBe("SELECT\n    id,\n    name\nFROM\n    users"),
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Format options" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /Uglify SQL/ }));
    await waitFor(() => expect(view().state.doc.toString()).toBe("SELECT id, name FROM users"));
  });
});

/** The editor bar's ⋯ menu ▸ Export Results…. */
async function exportFromMenu() {
  fireEvent.keyDown(screen.getByRole("button", { name: "More query actions" }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: /Export Results…/ }));
  await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
}

describe("Export results", () => {
  it("hides unsupported export actions and keeps buffered rows exportable on a non-core dialect", async () => {
    const previousAppInfo = useAppInfoStore.getState().info;
    const appInfo = await ipc.appInfo();
    useAppInfoStore.setState({
      info: { ...appInfo, kinds: [...(appInfo.kinds ?? []), "redshift", "duckdb"] },
    });
    const { type, id } = setup();
    try {
      type("select 1;");
      await act(() => actions.run("query.run"));
      act(() => flushResultVersions());
      expect(getQueryTab(id).run?.results[0]?.done).toBe(true);
      expect(screen.getByRole("button", { name: "Export…" })).toBeEnabled();

      act(() =>
        useConnectionsStore.getState().setInfo({ ...info, capabilities: flavorCaps("redshift") }),
      );
      await screen.findByRole("button", { name: "More query actions" });
      await exportFromMenu();
      expect(useExportStore.getState().target?.source).toMatchObject({ kind: "rows" });

      act(() => {
        resetExportStore();
        useConnectionsStore
          .getState()
          .setInfo({ ...info, driver: "duckdb", capabilities: BASE_CAPS.duckdb });
      });
      const more = await screen.findByRole("button", { name: "More query actions" });
      expect(screen.queryByRole("button", { name: "Export…" })).not.toBeInTheDocument();
      fireEvent.keyDown(more, { key: "Enter" });
      expect(await screen.findByRole("menuitem", { name: /History/ })).toBeInTheDocument();
      expect(screen.queryByRole("menuitem", { name: /Export Results…/ })).not.toBeInTheDocument();
    } finally {
      act(() => useAppInfoStore.setState({ info: previousAppInfo }));
    }
  });

  it("exports the statement under the cursor, overriding the app-wide ⌘⇧E default", async () => {
    // Stands in for <ExportHost/>, which the app shell mounts before any tab.
    const fallback = vi.fn();
    const off = actions.register("export.open", fallback);
    try {
      const { type } = setup();
      type("select 1;\n-- recent signups\nselect id, email from users;\n", 35);
      await waitFor(() => expect(actions.has("query.run")).toBe(true));
      await act(() => actions.run("export.open"));
      expect(fallback).not.toHaveBeenCalled();
      expect(useExportStore.getState()).toMatchObject({
        open: true,
        target: {
          connectionId: info.connectionId,
          source: { kind: "sql", sql: "select id, email from users" },
        },
      });
    } finally {
      off();
    }
  });

  it("exports the selection from the toolbar, but only a single statement", async () => {
    const { view, type } = setup();
    type("select 1;\nselect 2;");
    act(() => view().dispatch({ selection: { anchor: 0, head: view().state.doc.length } }));
    await exportFromMenu();
    expect(useExportStore.getState().open).toBe(false);
    expect(toast.message).toHaveBeenCalledWith(
      "Select a single statement to export",
      expect.anything(),
    );

    act(() => view().dispatch({ selection: { anchor: 10, head: view().state.doc.length } }));
    await exportFromMenu();
    expect(useExportStore.getState().target?.source).toEqual({ kind: "sql", sql: "select 2" });
  });

  it("exports the result the pane shows, as its rows (not the statement under the cursor)", async () => {
    const { id, type, view } = setup();
    type("select id, email from users limit 3;\nselect 1;");
    await act(() => actions.run("query.run"));
    act(() => flushResultVersions());
    const run = getQueryTab(id).run!;
    expect(run.results).toHaveLength(2);
    // The cursor sits in the second statement; the first result is shown.
    act(() => view().dispatch({ selection: { anchor: view().state.doc.length } }));
    act(() => updateQueryTab(id, { pane: run.results[0]!.id }));
    await exportFromMenu();
    const source = useExportStore.getState().target?.source;
    expect(source).toMatchObject({
      kind: "rows",
      label: "Result 1",
      table: "users",
      sql: "select id, email from users limit 3",
      truncated: false,
      stopped: null,
    });
    if (source?.kind !== "rows") throw new Error("not a rows source");
    expect(source.columns.map((c) => c.name)).toEqual(["id", "email"]);
    const buffer = resultData.get(run.results[0]!.id)!;
    expect(source.rows).toEqual(buffer.rows);
    // A copy: a later run cannot change what is being exported.
    expect(source.rows).not.toBe(buffer.rows);
    expect(source.rows[0]).not.toBe(buffer.rows[0]);

    act(() => updateQueryTab(id, { pane: run.results[1]!.id }));
    await act(() => actions.run("export.open"));
    expect(useExportStore.getState().target?.source).toMatchObject({
      kind: "rows",
      label: "Result 2",
      rows: [[{ t: "int", v: 1 }]],
    });

    // The messages pane shows no result: the statement under the cursor is exported.
    act(() => updateQueryTab(id, { pane: "messages" }));
    await act(() => actions.run("export.open"));
    expect(useExportStore.getState().target?.source).toEqual({ kind: "sql", sql: "select 1" });
  });

  it("exports a cancelled result as incomplete, so the dialog can say so", async () => {
    const { id, type } = setup();
    type("select * from events_big");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    // Some rows arrived; then Stop.
    await waitFor(() => {
      const first = getQueryTab(id).run?.results[0];
      expect(first && (resultData.get(first.id)?.rows.length ?? 0)).toBeGreaterThan(0);
    });
    await waitFor(() => expect(actions.has("query.cancel")).toBe(true));
    await act(() => actions.run("query.cancel"));
    await act(async () => {
      await done;
    });
    act(() => flushResultVersions());
    const run = getQueryTab(id).run!;
    expect(run.status).toBe("cancelled");
    act(() => updateQueryTab(id, { pane: run.results[0]!.id }));
    await act(() => actions.run("export.open"));
    const source = useExportStore.getState().target?.source;
    expect(source).toMatchObject({
      kind: "rows",
      label: "Result 1",
      sql: "select * from events_big",
      truncated: false,
      stopped: "cancelled",
    });
    if (source?.kind !== "rows") throw new Error("not a rows source");
    expect(source.rows.length).toBe(resultData.get(run.results[0]!.id)!.rows.length);
    expect(source.rows.length).toBeLessThan(10_000);
  });

  it("says so when there is nothing to export", async () => {
    setup();
    await exportFromMenu();
    expect(useExportStore.getState().open).toBe(false);
    expect(toast.message).toHaveBeenCalledWith("Nothing to export", expect.anything());
  });
});
