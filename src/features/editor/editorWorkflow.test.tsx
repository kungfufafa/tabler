import { forEachDiagnostic } from "@codemirror/lint";
import { EditorSelection } from "@codemirror/state";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as workspaceCommit from "@/features/commit/workspace";
import {
  openNativePrompt,
  supportsNativePromptWindows,
  type NativePromptResult,
} from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import { closeSavedQueryDialog, useSavedQueryDialogStore } from "@/features/queries/dialogStore";
import { bufferKey } from "@/features/results/changes";
import { answerRerunConfirm, useRerunConfirmStore } from "@/features/results/rerunConfirm";
import { discardResultEdits, setResultStaging } from "@/features/results/store";
import { guardExecution } from "@/features/safety/guard";
import { setCell } from "@/features/staging/model";
import { TabContent } from "@/features/tabs/TabContent";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { resetMockQueryState } from "@/lib/ipc/mock/query";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { getQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { resultData } from "@/stores/resultData";
import { restoreWorkspaceTabs } from "@/stores/sessionRestore";
import { hasUnsaved, useTabsStore, type Tab } from "@/stores/tabs";
import { selectAllOccurrences } from "./cmExtensions";
import { getEditorState, getEditorView, seedEditor } from "./editorStates";
import { useParamsPromptStore } from "./paramsPrompt";
import { QueryTab } from "./QueryTab";
import { activeEditorKey, isSplitOpen, splitKey, useSplitStore } from "./split";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
vi.mock("@/features/safety/guard", () => ({ guardExecution: vi.fn(async () => true) }));
vi.mock("@/features/dialogs/nativePrompt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/dialogs/nativePrompt")>()),
  openNativePrompt: vi.fn(),
  supportsNativePromptWindows: vi.fn(),
}));
const guard = vi.mocked(guardExecution);

beforeAll(() => {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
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
  vi.mocked(openNativePrompt).mockReset();
  vi.mocked(supportsNativePromptWindows).mockReturnValue(false);
  resetMockQueryState({ emptyHistory: true });
  resetPrefsForTests();
  closeSavedQueryDialog();
  useParamsPromptStore.setState({ request: null });
  useSplitStore.setState({ open: {}, focused: {}, drafts: {} });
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
  guard.mockReset();
  guard.mockResolvedValue(true);
});

afterEach(() => {
  Object.values(toast).forEach((fn) => fn.mockReset());
  vi.restoreAllMocks();
});

function setup(id = useTabsStore.getState().newQuery(info.connectionId)) {
  const tab = useTabsStore.getState().tabs.find((t) => t.id === id) as Extract<
    Tab,
    { kind: "query" }
  >;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        <QueryTab tab={tab} />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  const view = (key = id) => {
    const v = getEditorView(key);
    if (!v) throw new Error("editor not mounted");
    return v;
  };
  const type = (text: string, cursor = text.length, key = id) =>
    act(() => {
      const v = view(key);
      v.dispatch({
        changes: { from: 0, to: v.state.doc.length, insert: text },
        selection: { anchor: cursor },
      });
    });
  return { id, view, type };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

describe("safe mode guard", () => {
  it("asks before every run with the statements about to run", async () => {
    const { id, type } = setup();
    type("select 1;\nselect 2;");
    await act(() => actions.run("query.run"));
    expect(guard).toHaveBeenCalledWith(
      info.connectionId,
      { kind: "query", statements: ["select 1", "select 2"] },
      expect.any(AbortSignal),
    );
    expect(getQueryTab(id).run?.status).toBe("done");
  });

  it("does not run, and says nothing, when the guard declines", async () => {
    guard.mockResolvedValue(false);
    const run = vi.spyOn(ipc.query, "run");
    const { id, type } = setup();
    type("delete from users");
    await act(() => actions.run("query.run"));
    expect(run).not.toHaveBeenCalled();
    expect(getQueryTab(id).run).toBeNull();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it("guards an explain as the EXPLAIN statement", async () => {
    guard.mockResolvedValue(false);
    const explain = vi.spyOn(ipc.query, "explain");
    const { type } = setup();
    type("select * from users");
    await act(() => actions.run("query.explain"));
    expect(guard).toHaveBeenCalledWith(
      info.connectionId,
      { kind: "query", statements: ["EXPLAIN select * from users"] },
      expect.any(AbortSignal),
    );
    expect(explain).not.toHaveBeenCalled();
  });

  it.each([
    ["query.run", "query.run-current"],
    ["query.explain", "query.run"],
  ] as const)("uses one Safe Mode approval when %s is followed by %s", async (first, second) => {
    const { type } = setup();
    type("select 42");
    const run = vi.spyOn(ipc.query, "run");
    const explain = vi.spyOn(ipc.query, "explain");
    let allowFirst!: (allowed: boolean) => void;
    let allowSecond!: (allowed: boolean) => void;
    guard.mockReturnValueOnce(new Promise((resolve) => (allowFirst = resolve)));
    guard.mockReturnValueOnce(new Promise((resolve) => (allowSecond = resolve)));
    const started = first === "query.run" ? run : explain;
    const other = first === "query.run" ? explain : run;

    let execution!: Promise<boolean>;
    let repeated: Promise<boolean> | undefined;
    act(() => {
      execution = actions.run(first);
    });
    try {
      await waitFor(() => expect(guard).toHaveBeenCalledOnce());
      await act(async () => {
        repeated = actions.run(second);
      });
      await act(async () => {
        allowFirst(true);
        await execution;
        allowSecond(true);
        await repeated;
      });

      expect(guard).toHaveBeenCalledOnce();
      expect(started).toHaveBeenCalledOnce();
      expect(other).not.toHaveBeenCalled();

      await act(() => actions.run(first));
      expect(guard).toHaveBeenCalledTimes(2);
      expect(started).toHaveBeenCalledTimes(2);
    } finally {
      await act(async () => {
        allowFirst(false);
        allowSecond(false);
        await execution;
        await repeated;
      });
    }
  });

  it("keeps the first Run while the workspace is still checking its database", async () => {
    const { id, type } = setup();
    act(() => useConnectionsStore.getState().setInfo({ ...info, currentDatabase: null }));
    const list = ipc.connections.list;
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const first = new Promise<void>((resolve) => (releaseFirst = resolve));
    const second = new Promise<void>((resolve) => (releaseSecond = resolve));
    const databases = vi
      .spyOn(ipc.connections, "list")
      .mockImplementationOnce(async () => {
        await first;
        return list();
      })
      .mockImplementationOnce(async () => {
        await second;
        return list();
      });
    const run = vi.spyOn(ipc.query, "run");
    type("select 1");
    let requested!: Promise<boolean>;
    let repeated: Promise<boolean> | undefined;
    act(() => {
      requested = actions.run("query.run");
    });
    try {
      await waitFor(() => expect(databases).toHaveBeenCalledOnce());
      type("select 2");
      act(() => {
        repeated = actions.run("query.run-current");
      });
      await act(async () => {
        releaseFirst();
        await requested;
        releaseSecond();
        await repeated;
      });
      expect(run).toHaveBeenCalledOnce();
      expect(getQueryTab(id).run?.sql).toBe("select 1");

      await act(() => actions.run("query.run-current"));
      expect(run).toHaveBeenCalledTimes(2);
      expect(getQueryTab(id).run?.sql).toBe("select 2");
    } finally {
      await act(async () => {
        releaseFirst();
        releaseSecond();
        await requested;
        await repeated;
      });
    }
  });

  it("allows a reopened tab to run again before its original database check returns", async () => {
    const { id, type } = setup();
    const tabs = useTabsStore.getState();
    act(() => useConnectionsStore.getState().setInfo({ ...info, currentDatabase: null }));
    const previous = deferred<ConnectionInfo[]>();
    const current = deferred<ConnectionInfo[]>();
    const databases = vi
      .spyOn(ipc.connections, "list")
      .mockReturnValueOnce(previous.promise)
      .mockReturnValueOnce(current.promise);
    const run = vi.spyOn(ipc.query, "run");
    type("select 1");
    let first!: Promise<boolean>;
    let second: Promise<boolean> | undefined;
    act(() => {
      first = actions.run("query.run");
    });
    try {
      await waitFor(() => expect(databases).toHaveBeenCalledOnce());
      act(() => {
        tabs.close(id);
        tabs.confirmClose();
      });
      expect(useTabsStore.getState().closed).toMatchObject([{ id }]);
      act(() => {
        tabs.reopenClosed();
      });
      expect(useTabsStore.getState().activeId).toBe(id);
      type("select 2");
      act(() => {
        second = actions.run("query.run");
      });
      await waitFor(() => expect(databases).toHaveBeenCalledTimes(2));
      await act(async () => {
        previous.resolve([info]);
        await first;
      });
      expect(run).not.toHaveBeenCalled();
      await act(() => actions.run("query.run-current"));
      expect(databases).toHaveBeenCalledTimes(2);

      await act(async () => {
        current.resolve([info]);
        await second;
      });
      expect(run).toHaveBeenCalledOnce();
      expect(getQueryTab(id).run).toMatchObject({ sql: "select 2", status: "done" });
    } finally {
      await act(async () => {
        previous.resolve([info]);
        current.resolve([info]);
        await first;
        await second;
      });
    }
  });

  it.each(["run", "explain"] as const)(
    "ignores an old %s approval after closing and reopening the same tab",
    async (kind) => {
      const { id, type } = setup();
      const tabs = useTabsStore.getState();
      const pending = deferred<boolean>();
      guard.mockReturnValueOnce(pending.promise);
      const dispatch = vi.spyOn(ipc.query, kind);
      type("select 1");
      const action = kind === "run" ? "query.run" : "query.explain";
      let execution!: Promise<boolean>;
      act(() => {
        execution = actions.run(action);
      });
      try {
        await waitFor(() => expect(guard).toHaveBeenCalledOnce());
        act(() => {
          tabs.close(id);
          tabs.confirmClose();
        });
        expect(useTabsStore.getState().closed).toMatchObject([{ id }]);
        act(() => {
          tabs.reopenClosed();
        });
        expect(useTabsStore.getState().activeId).toBe(id);
        await act(async () => {
          pending.resolve(true);
          await execution;
        });
        expect(dispatch).not.toHaveBeenCalled();
        expect(guard.mock.calls[0]?.[2]?.aborted).toBe(true);
        expect(getEditorState(id)?.doc.toString()).toBe("select 1");

        await act(() => actions.run(action));
        expect(dispatch).toHaveBeenCalledOnce();
      } finally {
        await act(async () => {
          pending.resolve(false);
          await execution;
        });
      }
    },
  );

  it.each(["run", "explain"] as const)(
    "keeps the draft and requires a new %s after the schema changes during approval",
    async (kind) => {
      const { id, type, view } = setup();
      const sql = "select * from posts";
      type(sql);
      const setSchema = useConnectionsStore.getState().setCurrentSchema;
      act(() => setSchema(info.connectionId, "public"));
      const run = vi.spyOn(ipc.query, "run");
      const explain = vi.spyOn(ipc.query, "explain");
      let allow!: (allowed: boolean) => void;
      guard.mockReturnValueOnce(new Promise((resolve) => (allow = resolve)));
      const action = kind === "run" ? "query.run" : "query.explain";
      let execution!: Promise<boolean>;
      act(() => {
        execution = actions.run(action);
      });
      try {
        await waitFor(() => expect(guard).toHaveBeenCalledOnce());
        await act(async () => {
          setSchema(info.connectionId, "sales");
          allow(true);
          await execution;
        });
        expect(run).not.toHaveBeenCalled();
        expect(explain).not.toHaveBeenCalled();
        expect(getQueryTab(id)).toMatchObject({ run: null, plan: null });
        expect(view().state.doc.toString()).toBe(sql);
        expect(toast.error).toHaveBeenCalledWith(
          "The query target changed",
          expect.objectContaining({ description: expect.stringContaining("then run again") }),
        );

        await act(() => actions.run(action));
        if (kind === "run") expect(run.mock.calls[0]?.[3].schema).toBe("sales");
        else expect(explain.mock.calls[0]?.[4]).toBe("sales");
      } finally {
        await act(async () => {
          allow(false);
          await execution;
        });
      }
    },
  );
});

describe("Commit and Run from the query editor", () => {
  it.each([
    {
      name: "keeps the requested main statement after a caret move",
      split: false,
      change: "caret",
    },
    {
      name: "keeps the split statement and diagnostic after a caret move",
      split: true,
      change: "caret",
    },
    { name: "asks for a fresh Run after the editor changes", split: false, change: "text" },
    { name: "asks for a fresh Run after the focused pane changes", split: true, change: "pane" },
  ] as const)("$name", async ({ split, change }) => {
    const { id, type, view } = setup();
    type("select 0");
    await act(() => actions.run("query.run"));
    const result = getQueryTab(id).run!.results[0]!;
    const row = resultData.get(result.id)!.rows[0]!;
    act(() => {
      setResultStaging(id, result.id, (s) => setCell(s, bufferKey(0), 0, { t: "int", v: 5 }, row));
    });
    const key = split ? splitKey(id) : id;
    if (split) {
      await act(() => actions.run("query.split"));
      await waitFor(() => expect(getEditorView(key)).not.toBeNull());
      act(() => fireEvent.focus(view(key).contentDOM));
    }
    const run = vi.spyOn(ipc.query, "run");
    const commit = vi.spyOn(workspaceCommit, "commitWorkspace").mockResolvedValue(false);
    const statement = split ? "select * from nope" : "select 1";
    const sql = split ? `select 1;\n${statement};` : `${statement};\nselect 2;`;
    type(sql, sql.indexOf(statement) + 4, key);
    let requested!: Promise<boolean>;
    act(() => {
      requested = actions.run("query.run-current");
    });
    await waitFor(() => expect(useRerunConfirmStore.getState().request?.tabId).toBe(id));
    await act(async () => {
      answerRerunConfirm("commit");
      await requested;
    });
    expect(commit).toHaveBeenCalledOnce();
    expect(run).not.toHaveBeenCalled();

    if (change === "caret")
      act(() => view(key).dispatch({ selection: { anchor: split ? 4 : sql.length - 2 } }));
    else if (change === "pane") act(() => fireEvent.focus(view(id).contentDOM));
    else type("select 3;\nselect 2;", 4, key);
    await act(async () => {
      discardResultEdits(result.id);
      commit.mock.calls[0]![1]!.onCommitted!();
    });

    if (change === "caret") {
      await waitFor(() => expect(run).toHaveBeenCalledOnce());
      expect(run.mock.calls[0]![2]).toBe(statement);
      if (split) {
        await waitFor(() => {
          expect(getQueryTab(id).run?.baseOffset).toBe(sql.indexOf(statement));
          const editor = view(key).state;
          const diagnosticTexts: string[] = [];
          forEachDiagnostic(editor, (_diagnostic, from, to) => {
            diagnosticTexts.push(editor.sliceDoc(from, to));
          });
          expect(diagnosticTexts).toEqual(["nope"]);
        });
      }
    } else {
      expect(run).not.toHaveBeenCalled();
      expect(toast.message).toHaveBeenCalledWith("The query changed while committing", {
        description: "Review the editor and run again.",
      });
    }
  });
});

describe("Return on Error", () => {
  it("stops at the first error by default, and carries on when it is off", async () => {
    const run = vi.spyOn(ipc.query, "run");
    const { id, type } = setup();
    type("select * from nope;\nselect 1;");
    await act(() => actions.run("query.run"));
    expect(run.mock.calls.at(-1)?.[3]).toMatchObject({ stopOnError: true });
    expect(getQueryTab(id).run?.statements).toHaveLength(1);

    setPref("editorStopOnError", false);
    await act(() => actions.run("query.run"));
    expect(run.mock.calls.at(-1)?.[3]).toMatchObject({ stopOnError: false });
    expect(getQueryTab(id).run?.statements.map((s) => s.status)).toEqual(["error", "ok"]);
  });
});

describe("query parameters", () => {
  function holdNativeParams() {
    let finish!: (result: NativePromptResult | null) => void;
    const result = new Promise<NativePromptResult | null>((resolve) => {
      finish = resolve;
    });
    vi.mocked(supportsNativePromptWindows).mockReturnValue(true);
    vi.mocked(openNativePrompt).mockReturnValueOnce(result);
    return finish;
  }

  it.each(["inline", "native"] as const)(
    "cancels abandoned %s parameters when their query tab leaves the screen",
    async (kind) => {
      setPref("editorQueryParams", true);
      const tabs = useTabsStore.getState();
      const first = tabs.newQuery(info.connectionId);
      const second = tabs.newQuery(info.connectionId);
      seedEditor(first, "select :value;");
      seedEditor(second, "select 2;");
      tabs.activate(first);
      const lateReply = kind === "native" ? holdNativeParams() : null;
      const run = vi.spyOn(ipc.query, "run");
      const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
      render(
        <QueryClientProvider client={client}>
          <TooltipProvider>
            <TabContent />
          </TooltipProvider>
        </QueryClientProvider>,
      );

      let execution: Promise<boolean> | undefined;
      try {
        act(() => {
          execution = actions.run("query.run");
        });
        await waitFor(() => expect(useParamsPromptStore.getState().request?.tabId).toBe(first));
        if (lateReply) await waitFor(() => expect(openNativePrompt).toHaveBeenCalledOnce());
        else expect(screen.getByRole("dialog", { name: "Query Parameters" })).toBeVisible();
        const abandoned = useParamsPromptStore.getState().request!;

        await act(async () => tabs.activate(second));
        expect(useParamsPromptStore.getState().request).toBeNull();
        await act(async () => {
          lateReply?.({ buttonId: "run", values: { "param-0": "7" } });
          await execution;
        });
        expect(guard).not.toHaveBeenCalled();
        expect(run).not.toHaveBeenCalled();

        act(() => tabs.activate(first));
        expect(screen.queryByRole("dialog", { name: "Query Parameters" })).toBeNull();
        const reply = kind === "native" ? holdNativeParams() : null;
        act(() => {
          execution = actions.run("query.run");
        });
        await waitFor(() => expect(useParamsPromptStore.getState().request?.tabId).toBe(first));
        const fresh = useParamsPromptStore.getState().request!;
        expect(fresh.id).not.toBe(abandoned.id);
        expect(fresh.initial[":value"]).toBeUndefined();
        if (reply) await waitFor(() => expect(openNativePrompt).toHaveBeenCalledTimes(2));
        await act(async () => {
          if (reply) reply({ buttonId: "run", values: { "param-0": "9" } });
          else {
            fireEvent.change(screen.getByRole("textbox", { name: ":value" }), {
              target: { value: "9" },
            });
            fireEvent.click(screen.getByRole("button", { name: /^Run/ }));
          }
          await execution;
        });
        expect(run).toHaveBeenCalledOnce();
        expect(run.mock.calls[0]?.[2]).toBe("select 9;");
      } finally {
        await act(async () => {
          useParamsPromptStore.getState().request?.resolve(null);
          await execution;
        });
        client.clear();
      }
    },
  );

  it("does not ask Safe Mode to approve parameters for a newly selected schema", async () => {
    setPref("editorQueryParams", true);
    const { type, view } = setup();
    const sql = "select :id";
    type(sql);
    const setSchema = useConnectionsStore.getState().setCurrentSchema;
    act(() => setSchema(info.connectionId, "public"));
    const run = vi.spyOn(ipc.query, "run");
    let execution!: Promise<boolean>;
    act(() => {
      execution = actions.run("query.run");
    });
    try {
      await waitFor(() => expect(useParamsPromptStore.getState().request).not.toBeNull());
      await act(async () => {
        setSchema(info.connectionId, "sales");
        useParamsPromptStore.getState().request?.resolve({ ":id": "7" });
        await execution;
      });
      expect(guard).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(view().state.doc.toString()).toBe(sql);
    } finally {
      await act(async () => {
        useParamsPromptStore.getState().request?.resolve(null);
        await execution;
      });
    }
  });

  it("returns keyboard focus to the originating split editor after Escape", async () => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { id, type, view } = setup();
    await act(() => actions.run("query.split"));
    const second = splitKey(id);
    type("select :value", 13, second);
    act(() => view(second).focus());
    expect(view(second).contentDOM).toHaveFocus();

    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
    const field = within(dialog).getByRole("textbox");
    expect(field).toHaveFocus();
    fireEvent.keyDown(field, { key: "Escape", code: "Escape" });
    await act(async () => {
      await done;
    });
    expect(screen.queryByRole("dialog", { name: "Query Parameters" })).toBeNull();
    await waitFor(() => expect(document.activeElement === view(second).contentDOM).toBe(true));
    expect(run).not.toHaveBeenCalled();
  });

  it.each([
    ["Enter", { key: "Enter", code: "Enter" }],
    ["Ctrl+Enter", { key: "Enter", code: "Enter", ctrlKey: true }],
    ["Escape", { key: "Escape", code: "Escape" }],
  ])("keeps the parameter prompt open on composing %s", async (_, key) => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { id, type, view } = setup();
    type("select :value");
    let done!: Promise<boolean>;
    act(() => {
      done = actions.run("query.run");
    });
    try {
      const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
      const field = within(dialog).getByRole("textbox");
      fireEvent.change(field, { target: { value: "'編集中'" } });
      fireEvent.keyDown(field, { ...key, isComposing: true });
      expect(dialog).toBeInTheDocument();
      expect(field).toHaveFocus();
      expect(field).toHaveValue("'編集中'");
      expect(run).not.toHaveBeenCalled();

      fireEvent.change(field, { target: { value: "'確定'" } });
      fireEvent.keyDown(field, { key: "Enter", code: "Enter" });
      await act(async () => {
        await done;
      });
      expect(run.mock.calls[0]?.[2]).toBe("select '確定'");
      expect(view().state.doc.toString()).toBe("select :value");
      expect(getQueryTab(id).run?.status).toBe("done");
    } finally {
      await act(async () => {
        useParamsPromptStore.getState().request?.resolve(null);
        await done;
      });
    }
  });

  it("waits for a new Enter press after moving to the final parameter in the split editor", async () => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { id, type, view } = setup();
    await act(() => actions.run("query.split"));
    const second = splitKey(id);
    type("select :first, :second", 22, second);
    act(() => view(second).focus());
    let done!: Promise<boolean>;
    act(() => {
      done = actions.run("query.run");
    });
    try {
      const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
      const [first, last] = within(dialog).getAllByRole("textbox");
      fireEvent.change(first!, { target: { value: "7" } });
      fireEvent.keyDown(first!, { key: "Enter", code: "Enter" });
      expect(last).toHaveFocus();
      fireEvent.keyDown(last!, { key: "Enter", code: "Enter", repeat: true });
      expect(dialog).toBeInTheDocument();
      expect(last).toHaveFocus();
      expect(run).not.toHaveBeenCalled();

      fireEvent.change(last!, { target: { value: "8" } });
      fireEvent.keyDown(last!, { key: "Enter", code: "Enter" });
      await act(async () => {
        await done;
      });
      expect(run.mock.calls[0]?.[2]).toBe("select 7, 8");
      await waitFor(() => expect(view(second).contentDOM).toHaveFocus());
    } finally {
      await act(async () => {
        useParamsPromptStore.getState().request?.resolve(null);
        await done;
      });
    }
  });

  it.each([
    ["Shift+Enter", "{Shift>}{Enter}{/Shift}"],
    ["Ctrl+Shift+Enter", "{Control>}{Shift>}{Enter}{/Shift}{/Control}"],
    ["Ctrl+Alt+Enter", "{Control>}{Alt>}{Enter}{/Alt}{/Control}"],
  ])("keeps a single-parameter draft open on %s in the inline dialog", async (_, keys) => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { type } = setup();
    type("select :value");
    const user = userEvent.setup();
    let done!: Promise<boolean>;
    act(() => {
      done = actions.run("query.run");
    });
    try {
      const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
      const field = within(dialog).getByRole("textbox");
      await user.type(field, "17");
      await user.keyboard(keys);
      expect(run).not.toHaveBeenCalled();
      expect(field).toHaveFocus();
      expect(field).toHaveValue("17");

      await user.keyboard("{Control>}{Enter}{/Control}");
      await act(async () => {
        await done;
      });
      expect(run.mock.calls[0]?.[2]).toBe("select 17");
      expect(run).toHaveBeenCalledOnce();
    } finally {
      await act(async () => {
        useParamsPromptStore.getState().request?.resolve(null);
        await done;
      });
    }
  });

  it("restores editor focus after accepting values in the native parameter prompt", async () => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { type, view } = setup();
    type("select :value");
    act(() => view().focus());
    const finish = holdNativeParams();
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    await waitFor(() => expect(openNativePrompt).toHaveBeenCalledOnce());
    act(() => view().contentDOM.blur());
    await act(async () => {
      finish({ buttonId: "run", values: { "param-0": "7" } });
      await done;
    });
    expect(run.mock.calls[0]?.[2]).toBe("select 7");
    await waitFor(() => expect(document.activeElement === view().contentDOM).toBe(true));
  });

  it("keeps newer owner focus when the native parameter prompt is canceled", async () => {
    setPref("editorQueryParams", true);
    const { type, view } = setup();
    type("select :value");
    act(() => view().focus());
    const next = document.createElement("button");
    document.body.appendChild(next);
    try {
      const finish = holdNativeParams();
      let done: Promise<boolean> | undefined;
      act(() => {
        done = actions.run("query.run");
      });
      await waitFor(() => expect(openNativePrompt).toHaveBeenCalledOnce());
      next.focus();
      await act(async () => {
        finish(null);
        await done;
      });
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 0));
      });
      expect(next).toHaveFocus();
    } finally {
      next.remove();
    }
  });

  it("does not revive an unfinished parameter prompt on reopening the tab", async () => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const tabs = useTabsStore.getState();
    const id = tabs.newQuery(info.connectionId);
    seedEditor(id, "select :value");
    function ActiveEditor() {
      const tab = useTabsStore((s) => s.tabs.find((candidate) => candidate.id === s.activeId));
      return tab?.kind === "query" ? <QueryTab key={tab.id} tab={tab} /> : null;
    }
    render(
      <QueryClientProvider
        client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}
      >
        <TooltipProvider>
          <ActiveEditor />
        </TooltipProvider>
      </QueryClientProvider>,
    );

    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    await screen.findByRole("dialog", { name: "Query Parameters" });
    const previous = useParamsPromptStore.getState().request!;
    try {
      act(() => tabs.close(id));
      expect(useTabsStore.getState().closed).toMatchObject([{ id }]);
      act(() => tabs.reopenClosed());
      expect(useTabsStore.getState().activeId).toBe(id);
      expect(screen.queryByRole("dialog", { name: "Query Parameters" })).toBeNull();
      expect(getEditorState(id)?.doc.toString()).toBe("select :value");
      await act(async () => {
        previous.resolve({ [previous.fields[0]!.key]: "7" });
        await done;
      });
      expect(run).not.toHaveBeenCalled();
    } finally {
      await act(async () => {
        previous.resolve(null);
        await done;
      });
    }
  });

  it("asks for each variable, runs the substituted SQL and remembers the values", async () => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { id, type } = setup();
    type("select * from users where id = :id or id = :id + :step");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
    const inputs = within(dialog).getAllByRole("textbox");
    expect(
      inputs.map((i) => i.id && dialog.querySelector(`label[for="${i.id}"]`)?.textContent),
    ).toEqual([":id", ":step"]);
    fireEvent.change(inputs[0]!, { target: { value: "7" } });
    fireEvent.change(inputs[1]!, { target: { value: "1" } });
    // ⌘↩ applies.
    fireEvent.keyDown(inputs[1]!, { key: "Enter", metaKey: true });
    await act(async () => {
      await done;
    });
    expect(run.mock.calls.at(-1)?.[2]).toBe("select * from users where id = 7 or id = 7 + 1");
    expect(guard).toHaveBeenLastCalledWith(
      info.connectionId,
      { kind: "query", statements: ["select * from users where id = 7 or id = 7 + 1"] },
      expect.any(AbortSignal),
    );
    expect(getQueryTab(id).run?.sql).toBe("select * from users where id = 7 or id = 7 + 1");

    // The next run starts from the values used last.
    act(() => {
      done = actions.run("query.run");
    });
    const again = await screen.findByRole("dialog", { name: "Query Parameters" });
    expect(
      within(again)
        .getAllByRole("textbox")
        .map((i) => (i as HTMLInputElement).value),
    ).toEqual(["7", "1"]);
    // Cancel: nothing runs.
    fireEvent.click(within(again).getByRole("button", { name: "Cancel" }));
    await act(async () => {
      await done;
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("leaves SQL without variables (or with params off) alone", async () => {
    const run = vi.spyOn(ipc.query, "run");
    const { type } = setup();
    type("select ':nope', 1 -- :neither");
    setPref("editorQueryParams", true);
    await act(() => actions.run("query.run"));
    expect(screen.queryByRole("dialog")).toBeNull();
    setPref("editorQueryParams", false);
    type("select :x");
    await act(() => actions.run("query.run"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(run.mock.calls.map((c) => c[2])).toEqual(["select ':nope', 1 -- :neither", "select :x"]);
  });

  it("keeps the previous results when substituted parameters leave nothing to run", async () => {
    setPref("editorQueryParams", true);
    const run = vi.spyOn(ipc.query, "run");
    const { id, type } = setup();
    type("select 1");
    await act(() => actions.run("query.run"));
    const previous = getQueryTab(id).run;
    expect(previous).toMatchObject({ status: "done", sql: "select 1" });
    guard.mockClear();
    type(":statement");

    const submit = async (value: string) => {
      let done!: Promise<boolean>;
      act(() => {
        done = actions.run("query.run");
      });
      const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
      fireEvent.change(within(dialog).getByRole("textbox"), { target: { value } });
      fireEvent.click(within(dialog).getByRole("button", { name: /^Run/ }));
      await act(async () => {
        await done;
      });
    };

    for (const value of ["", "-- no statement"]) {
      await submit(value);
      expect(run).toHaveBeenCalledOnce();
      expect(getQueryTab(id).run).toBe(previous);
      expect(guard).not.toHaveBeenCalled();
    }
    expect(toast.message).toHaveBeenCalledWith("Nothing to run");

    await submit("select 42");
    expect(run.mock.calls.map(([, , sql]) => sql)).toEqual(["select 1", "select 42"]);
    expect(getQueryTab(id).run).toMatchObject({ status: "done", sql: "select 42" });
  });

  it("offers Explain and keeps the previous plan when the substituted statement is empty", async () => {
    setPref("editorQueryParams", true);
    const explain = vi.spyOn(ipc.query, "explain");
    const { id, type } = setup();
    type("select 1");
    await act(() => actions.run("query.explain"));
    const previous = getQueryTab(id).plan;
    expect(previous).toMatchObject({ status: "done", sql: "select 1" });
    guard.mockClear();
    type(":statement");

    let done!: Promise<boolean>;
    act(() => {
      done = actions.run("query.explain");
    });
    const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
    fireEvent.change(within(dialog).getByRole("textbox"), { target: { value: "-- no statement" } });
    fireEvent.click(within(dialog).getByRole("button", { name: /^Explain/ }));
    await act(async () => {
      await done;
    });
    expect(explain).toHaveBeenCalledOnce();
    expect(guard).not.toHaveBeenCalled();
    expect(getQueryTab(id).plan).toBe(previous);
    expect(toast.message).toHaveBeenCalledWith("No statement to explain");
  });

  it("maps an error after a substituted variable back to the editor text", async () => {
    setPref("editorQueryParams", true);
    const { id, type } = setup();
    type("select :v, * from nope;");
    let done: Promise<boolean> | undefined;
    act(() => {
      done = actions.run("query.run");
    });
    const dialog = await screen.findByRole("dialog", { name: "Query Parameters" });
    const input = within(dialog).getByRole("textbox");
    fireEvent.change(input, { target: { value: "123456" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await act(async () => {
      await done;
    });
    const found: Array<[number, number]> = [];
    forEachDiagnostic(getEditorState(id)!, (_d, from, to) => found.push([from, to]));
    const at = "select :v, * from ".length;
    expect(found).toEqual([[at, at + 4]]);
  });
});

describe("editor bar", () => {
  it("has the ⚙ settings and the Run menu's save commands", async () => {
    setup();
    fireEvent.keyDown(screen.getByRole("button", { name: "Editor settings" }), { key: "Enter" });
    const menu = await screen.findByRole("menu");
    for (const label of [
      "Font Size",
      "Wrap Lines to Editor Width",
      "Highlight Current Query",
      "Show Invisible Characters",
      "Autocomplete Options",
      "Query Params Options",
      "Return on Error",
    ])
      expect(within(menu).getByText(label)).toBeInTheDocument();
    expect(
      within(menu).getByRole("menuitemcheckbox", { name: "Highlight Current Query" }),
    ).toBeChecked();
    expect(within(menu).getByRole("menuitemcheckbox", { name: "Return on Error" })).toBeChecked();
    fireEvent.click(
      within(menu).getByRole("menuitemcheckbox", { name: "Show Invisible Characters" }),
    );
    expect(getPrefs().editorShowInvisibles).toBe(true);
    fireEvent.click(
      within(menu).getByRole("menuitemcheckbox", { name: "Highlight Current Query" }),
    );
    expect(getPrefs().editorHighlightCurrentQuery).toBe(false);
    fireEvent.keyDown(menu, { key: "Escape" });

    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
    fireEvent.keyDown(screen.getByRole("button", { name: "Run options" }), { key: "Enter" });
    const run = await screen.findByRole("menu");
    expect(within(run).getByRole("menuitem", { name: /Add to Queries…/ })).toBeInTheDocument();
    expect(within(run).getByRole("menuitem", { name: "Save SQL As…" })).toBeInTheDocument();
    expect(
      within(run).getByRole("menuitem", { name: /Save Selected SQL Statements As…/ }),
    ).toBeInTheDocument();
  });

  it("applies the editor settings to the open editor", async () => {
    const { view, type } = setup();
    type("select 1;\nselect  2;", 3);
    expect(view().dom.querySelector(".cm-current-statement")).not.toBeNull();
    act(() => setPref("editorHighlightCurrentQuery", false));
    expect(view().dom.querySelector(".cm-current-statement")).toBeNull();
    act(() => setPref("editorShowInvisibles", true));
    expect(view().dom.querySelector(".cm-highlightSpace")).not.toBeNull();
    expect(view().dom.querySelector(".cm-eol-marker")).not.toBeNull();
  });

  it("changes the font size with ⌘+ / ⌘−", async () => {
    setup();
    const before = getPrefs().editorFontSize;
    await act(() => actions.run("query.font-bigger"));
    expect(getPrefs().editorFontSize).toBe(before + 1);
    await act(() => actions.run("query.font-smaller"));
    await act(() => actions.run("query.font-smaller"));
    expect(getPrefs().editorFontSize).toBe(before - 1);
  });

  it("opens Add to Queries… (⌥⌘S) with the selection or the current statement", async () => {
    const { type, view } = setup();
    const sql = "select 1;\nselect * from users;";
    type(sql, sql.length - 3);
    await act(() => actions.run("query.add-to-queries"));
    expect(useSavedQueryDialogStore.getState().request?.draft).toMatchObject({
      sql: "select * from users",
      name: "select * from users",
    });
    expect(useSavedQueryDialogStore.getState().request?.connection).toEqual({
      profileId: "p-local-pg",
      name: info.name,
    });
    act(() => view().dispatch({ selection: EditorSelection.single(0, 8) }));
    await act(() => actions.run("query.add-to-queries"));
    expect(useSavedQueryDialogStore.getState().request?.draft.sql).toBe("select 1");
  });

  it("saves the selected statements to a new file (⇧⌘S) without changing the tab", async () => {
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("/tmp/picked.sql");
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    const { id, type, view } = setup();
    type("select 1;\nselect 2;");
    act(() => view().dispatch({ selection: EditorSelection.single(10, 19) }));
    await act(() => actions.run("query.save-selection"));
    expect(prompt).toHaveBeenCalled();
    expect(write).toHaveBeenCalledWith("/tmp/picked.sql", "select 2;\n", null);
    expect(getQueryTab(id).filePath).toBeNull();
  });

  it("opens a late SQL file in the background when the user is editing another query tab", async () => {
    const path = "/tmp/open-after-switch.sql";
    const fileSql = "select 42;";
    await ipc.sqlFiles.write(path, fileSql);
    vi.spyOn(window, "prompt").mockReturnValue(path);
    const readHead = ipc.sqlFiles.readHead;
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => (release = resolve));
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await waiting;
      return readHead(...args);
    });
    const origin = setup();
    origin.type("select 'keep origin';");
    let opening!: Promise<boolean>;
    act(() => {
      opening = actions.run("query.open");
    });

    try {
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      let otherTab!: string;
      act(() => {
        otherTab = useTabsStore.getState().newQuery(info.connectionId);
      });
      const current = setup(otherTab);
      current.type("select 'continue here';");
      const editor = current.view().contentDOM;
      act(() => editor.focus());
      const history = useTabsStore.getState().history;

      await act(async () => {
        release();
        await opening;
      });

      const tabs = useTabsStore.getState();
      const file = tabs.tabs.find((tab) => getQueryTab(tab.id).filePath === path)!;
      expect(file).toMatchObject({
        title: "open-after-switch.sql",
        connectionId: info.connectionId,
      });
      expect(getEditorState(file.id)?.doc.toString()).toBe(fileSql);
      expect(tabs.activeId).toBe(otherTab);
      expect(tabs.history).toEqual(history);
      expect(editor).toHaveFocus();
      expect(current.view().state.doc.toString()).toBe("select 'continue here';");
      expect(origin.view().state.doc.toString()).toBe("select 'keep origin';");
    } finally {
      await act(async () => {
        release();
        await opening;
      });
    }
  });
});

describe("multiple carets", () => {
  it("selects every occurrence of the word under the caret (⌃⌘G)", () => {
    const { view, type } = setup();
    type("select id, name from t where id > 1 and id < 9", 8);
    act(() => void selectAllOccurrences(view()));
    const ranges = view().state.selection.ranges.map((r) => [r.from, r.to]);
    expect(ranges).toEqual([
      [7, 9],
      [29, 31],
      [40, 42],
    ]);
  });

  it("binds TablePlus's caret and comment keys", () => {
    const { view, type } = setup();
    type("select 1\nselect 2\nselect 3", 3);
    const key = (init: KeyboardEventInit) =>
      act(
        () =>
          void view().contentDOM.dispatchEvent(
            new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init }),
          ),
      );
    // ⌃⇧↓ adds a caret below; Esc goes back to one.
    key({ key: "ArrowDown", code: "ArrowDown", ctrlKey: true, shiftKey: true });
    expect(view().state.selection.ranges).toHaveLength(2);
    key({ key: "Escape", code: "Escape" });
    expect(view().state.selection.ranges).toHaveLength(1);
    // ⌥⌘/ (Ctrl+Alt+/ off macOS) toggles a block comment around the caret's line, ⌘/ a line
    // comment.
    act(() => view().dispatch({ selection: { anchor: 3 } }));
    key({ key: "/", code: "Slash", ctrlKey: true, altKey: true });
    expect(view().state.doc.line(1).text).toBe("/* select 1 */");
    key({ key: "/", code: "Slash", ctrlKey: true, altKey: true });
    expect(view().state.doc.line(1).text).toBe("select 1");
    key({ key: "/", code: "Slash", ctrlKey: true });
    expect(view().state.doc.line(1).text).toBe("-- select 1");
  });
});

describe("split pane", () => {
  it.each([false, true])(
    "focuses the pane last used before session restore (split: %s)",
    async (focused) => {
      await restoreWorkspaceTabs(
        new QueryClient(),
        info.connectionId,
        {
          profileId: info.profileId,
          database: info.currentDatabase,
          schema: null,
          open: true,
          activeTab: 0,
          tabs: [
            {
              kind: "query",
              title: "Draft",
              sql: "select 1;",
              filePath: null,
              cursor: 3,
              split: { sql: "select 2;", cursor: 6, focused },
            },
          ],
        },
        { tables: false },
      );
      const { id } = useTabsStore.getState().tabs[0]!;
      const key = splitKey(id);
      const { view } = setup(id);

      expect(view().state.selection.main.head).toBe(3);
      expect(view(key).state.selection.main.head).toBe(6);
      expect(activeEditorKey(id)).toBe(focused ? key : id);
      expect(view(focused ? key : id).contentDOM).toHaveFocus();
    },
  );

  it("opens a second editor (⇧⌘D) and runs from the pane used last", async () => {
    const run = vi.spyOn(ipc.query, "run");
    const { id, type, view } = setup();
    const dirty = () => {
      const tab = useTabsStore.getState().tabs.find((t) => t.id === id);
      return tab?.kind === "query" && tab.dirty === true;
    };
    await act(() => actions.run("query.split"));
    expect(isSplitOpen(id)).toBe(true);
    const second = splitKey(id);
    await waitFor(() => expect(getEditorView(second)).not.toBeNull());
    type("select 2", 8, second);
    // SQL in the second pane is separate from the main editor's dirty flag.
    expect(dirty()).toBe(false);
    act(() => fireEvent.focus(view(second).contentDOM));
    await act(() => actions.run("query.run"));
    expect(run.mock.calls.at(-1)?.[2]).toBe("select 2");
    type("select 1");
    expect(dirty()).toBe(true);
    act(() => fireEvent.focus(view(id).contentDOM));
    await act(() => actions.run("query.run"));
    expect(run.mock.calls.at(-1)?.[2]).toBe("select 1");

    fireEvent.click(screen.getByRole("button", { name: "Close split pane" }));
    const question = within(screen.getByRole("alertdialog"));
    expect(question.getByText(/SQL in the split pane/)).toBeVisible();
    fireEvent.click(question.getByRole("button", { name: "Keep Editing" }));
    expect(isSplitOpen(id)).toBe(true);
    expect(getEditorState(second)?.doc.toString()).toBe("select 2");

    fireEvent.click(screen.getByRole("button", { name: "Close split pane" }));
    fireEvent.click(
      within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard" }),
    );
    expect(isSplitOpen(id)).toBe(false);
    expect(getEditorState(second)).toBeNull();
    expect(view(id).state.doc.toString()).toBe("select 1");
  });

  it.each([
    { native: false, moveFocus: false },
    { native: true, moveFocus: false },
    { native: true, moveFocus: true },
  ])(
    "resumes the split draft after Keep Editing (native: $native, moved: $moveFocus)",
    async ({ native, moveFocus }) => {
      const { id, view, type } = setup();
      const user = userEvent.setup();
      await act(() => actions.run("query.split"));
      const second = splitKey(id);
      const split = await waitFor(() => {
        expect(getEditorView(second)).not.toBeNull();
        return view(second);
      });
      const sql = "select 'continue editing';";
      type(sql, 9, second);
      act(() => split.focus());

      let finish!: (result: NativePromptResult | null) => void;
      if (native) {
        vi.mocked(supportsNativePromptWindows).mockReturnValue(true);
        vi.mocked(openNativePrompt).mockReturnValueOnce(
          new Promise((resolve) => (finish = resolve)),
        );
      }
      const close = screen.getByRole("button", { name: "Close split pane" });
      await user.click(close);
      if (native) {
        await waitFor(() => expect(openNativePrompt).toHaveBeenCalledOnce());
        if (moveFocus) view().focus();
        else close.blur();
        await act(async () => finish({ buttonId: "keep", values: {} }));
      } else {
        const confirm = await screen.findByRole("alertdialog");
        await user.click(within(confirm).getByRole("button", { name: "Keep Editing" }));
        expect(confirm).not.toBeInTheDocument();
      }

      await waitFor(() =>
        expect(document.activeElement === (moveFocus ? view() : split).contentDOM).toBe(true),
      );
      expect(isSplitOpen(id)).toBe(true);
      expect(split.state.doc.toString()).toBe(sql);
      expect(split.state.selection.main.head).toBe(9);
    },
  );

  it("guards the window when the split pane is the only unsaved SQL", async () => {
    const { id, type } = setup();
    await act(() => actions.run("query.split"));
    await waitFor(() => expect(getEditorView(splitKey(id))).not.toBeNull());
    expect(hasUnsaved()).toBe(false);
    type("select 'scratch';", undefined, splitKey(id));

    expect(hasUnsaved()).toBe(true);
    expect(useTabsStore.getState().requestWindowClose()).toBe(false);
    expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id, count: 1 }]);
  });
});
