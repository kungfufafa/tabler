import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { runQuery } from "@/features/editor/controller";
import { dropEditor, seedEditor } from "@/features/editor/editorStates";
import { installQueryTabLifecycle } from "@/features/editor/lifecycle";
import type { RunState } from "@/features/editor/runModel";
import { setCell } from "@/features/staging/model";
import { ipc, type ConnectionInfo, type ResultColumn, type Value } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests } from "@/stores/prefs";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { dropResults, resultData } from "@/stores/resultData";
import { useTabsStore } from "@/stores/tabs";
import { bufferKey } from "./changes";
import { RerunConfirmDialog } from "./RerunConfirmDialog";
import {
  answerRerunConfirm,
  confirmRerunDiscard,
  useRerunConfirmStore,
  type RerunAnswer,
} from "./rerunConfirm";
import {
  discardResultEdits,
  installResultsLifecycle,
  pendingForRun,
  pendingForTab,
  pinResult,
  setResultStaging,
  useResultsStore,
} from "./store";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));
const guardExecution = vi.hoisted(() => vi.fn(async () => true));
vi.mock("@/features/safety/guard", () => ({ guardExecution }));
const commitWorkspace = vi.hoisted(() =>
  vi.fn(async (_connectionId: string, _opts?: { onCommitted?: () => void }) => false),
);
vi.mock("@/features/commit/workspace", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/commit/workspace")>()),
  commitWorkspace,
}));

const TAB = "q1";
const CONN = "c1";
const RESULT = "run1:0:0";
const text = (v: string): Value => ({ t: "text", v });
const columns: ResultColumn[] = [
  { name: "email", dataType: "text", kind: "text", nullable: null, table: null, origin: null },
];

function runState(): RunState {
  const sql = "select email from users";
  return {
    id: "run1",
    sql,
    baseOffset: 0,
    startedAt: 0,
    finishedAt: 1,
    totalMs: 1,
    status: "done",
    statements: [],
    results: [
      {
        id: RESULT,
        statementIndex: 0,
        set: 0,
        columns,
        done: true,
        truncated: false,
        durationMs: 1,
      },
    ],
    error: null,
    cancelling: false,
  };
}

const stageEdit = (value = "new@x") =>
  setResultStaging(TAB, RESULT, (s) =>
    setCell(s, bufferKey(0), 0, text(value), resultData.get(RESULT)!.rows[0]),
  );

const flush = () => new Promise((r) => setTimeout(r, 0));

beforeEach(() => {
  guardExecution.mockReset();
  guardExecution.mockResolvedValue(true);
  installResultsLifecycle();
  installQueryTabLifecycle();
  resetPrefsForTests();
  useRerunConfirmStore.setState({ request: null });
  useResultsStore.setState({ edits: {}, editability: {}, pins: {} });
  useConnectionsStore.setState({
    byId: { [CONN]: { info: { connectionId: CONN, driver: "postgres" } as ConnectionInfo } },
  } as never);
  useTabsStore.setState({
    tabs: [{ id: TAB, kind: "query", connectionId: CONN, title: "Query 1" }],
    activeId: TAB,
    closed: [],
    closeRequest: null,
  });
  useQueryTabsStore.setState({ slices: {} });
  seedEditor(TAB, "select email from users");
  updateQueryTab(TAB, { run: runState(), pane: RESULT });
  dropResults(() => true);
  resultData.setColumns(RESULT, columns);
  resultData.append(RESULT, [[text("old@x")]]);
  stageEdit();
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
  dropEditor(TAB);
});

describe("re-running a query whose results hold uncommitted edits", () => {
  it("counts the edits of the run, not the pinned ones", () => {
    const st = useResultsStore.getState();
    expect(pendingForRun(st, TAB, "run1")).toBe(1);
    expect(pendingForRun(st, TAB, "run0")).toBe(0);
    pinResult(TAB, runState().results[0]!, "Result 1", null);
    expect(pendingForRun(useResultsStore.getState(), TAB, "run1")).toBe(0);
    expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(1);
  });

  it("asks first; Cancel leaves the edits and runs nothing", async () => {
    const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
    const done = runQuery(TAB, "auto");
    await flush();
    expect(useRerunConfirmStore.getState().request).toMatchObject({ tabId: TAB, count: 1 });
    expect(run).not.toHaveBeenCalled();
    answerRerunConfirm(false);
    await done;
    expect(run).not.toHaveBeenCalled();
    expect(getQueryTab(TAB).run?.id).toBe("run1");
    expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(1);
  });

  it("aborts the native rerun question on Close and ignores its late answer after reopening", async () => {
    const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let reply!: (result: nativePrompt.NativePromptResult | null) => void;
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockReturnValue(new Promise((resolve) => (reply = resolve)));
    render(<RerunConfirmDialog />);
    let oldRun!: Promise<void>;

    try {
      await act(async () => {
        oldRun = runQuery(TAB, { sql: "select 'old request'", baseOffset: 0 });
        await flush();
      });
      expect(open).toHaveBeenCalledOnce();
      expect(useRerunConfirmStore.getState().request).toMatchObject({ tabId: TAB, count: 1 });
      expect(run).not.toHaveBeenCalled();

      const tabs = useTabsStore.getState();
      act(() => {
        tabs.close(TAB);
        expect(tabs.confirmClose()?.dirty).toMatchObject([{ id: TAB, count: 1 }]);
        tabs.reopenClosed();
      });
      expect(useTabsStore.getState().activeId).toBe(TAB);
      expect(useRerunConfirmStore.getState().request).toBeNull();
      expect(open.mock.calls[0]?.[1]?.aborted).toBe(true);

      await act(() => runQuery(TAB, { sql: "select 'fresh request'", baseOffset: 0 }));
      expect(run.mock.calls.map(([, , sql]) => sql)).toEqual(["select 'fresh request'"]);
      const fresh = getQueryTab(TAB).run;

      await act(async () => {
        reply({ buttonId: "discard", values: {} });
        await oldRun;
      });
      expect(run).toHaveBeenCalledOnce();
      expect(getQueryTab(TAB).run).toBe(fresh);
      expect(useRerunConfirmStore.getState().request).toBeNull();
    } finally {
      await act(async () => {
        answerRerunConfirm(false);
        reply(null);
        await oldRun;
      });
    }
  });

  it("Discard and Run drops the edits quietly and runs", async () => {
    const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
    const done = runQuery(TAB, "current");
    await flush();
    answerRerunConfirm("discard");
    await done;
    expect(run).toHaveBeenCalledOnce();
    expect(getQueryTab(TAB).run?.id).not.toBe("run1");
    expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(0);
    // Agreed to: no "were discarded" toast on top.
    expect(toast.message).not.toHaveBeenCalledWith(
      expect.stringContaining("discarded"),
      expect.anything(),
    );
  });

  it("Commit and Run commits through the Preview sheet first, then runs", async () => {
    const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
    commitWorkspace.mockClear();
    const done = runQuery(TAB, "current");
    await flush();
    answerRerunConfirm("commit");
    await done;
    // Nothing runs, and nothing is dropped, until the commit went through.
    expect(run).not.toHaveBeenCalled();
    expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(1);
    expect(commitWorkspace).toHaveBeenCalledWith(CONN, { onCommitted: expect.any(Function) });
    // The sheet committed: the edits are gone, and the run follows without asking again.
    useResultsStore.setState({ edits: {} });
    commitWorkspace.mock.calls[0]![1]!.onCommitted!();
    await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
    expect(useRerunConfirmStore.getState().request).toBeNull();
  });

  it("ignores a Commit and Run continuation belonging to results of the closed tab", async () => {
    const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
    commitWorkspace.mockClear();
    const pending = runQuery(TAB, { sql: "select 'old request'", baseOffset: 0 });
    await vi.waitFor(() => expect(useRerunConfirmStore.getState().request?.tabId).toBe(TAB));
    answerRerunConfirm("commit");
    await pending;
    expect(commitWorkspace).toHaveBeenCalledExactlyOnceWith(CONN, {
      onCommitted: expect.any(Function),
    });
    const afterCommit = commitWorkspace.mock.calls[0]![1]!.onCommitted!;
    expect(run).not.toHaveBeenCalled();

    const tabs = useTabsStore.getState();
    tabs.close(TAB);
    expect(tabs.confirmClose()?.dirty).toMatchObject([{ id: TAB, count: 1 }]);
    tabs.reopenClosed();
    expect(useTabsStore.getState().activeId).toBe(TAB);
    await runQuery(TAB, { sql: "select 'fresh request'", baseOffset: 0 });
    const fresh = getQueryTab(TAB).run;
    expect(fresh?.sql).toBe("select 'fresh request'");

    afterCommit();
    await flush();
    expect(run.mock.calls.map(([, , sql]) => sql)).toEqual(["select 'fresh request'"]);
    expect(getQueryTab(TAB).run).toBe(fresh);
    expect(useRerunConfirmStore.getState().request).toBeNull();
  });

  it.each(["clean", "already approved"] as const)(
    "keeps result edits made while Safe Mode waits when the original result was %s",
    async (initial) => {
      const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
      let allow!: (allowed: boolean) => void;
      guardExecution.mockImplementationOnce(() => new Promise((resolve) => (allow = resolve)));
      if (initial === "clean") discardResultEdits(RESULT);
      const done = runQuery(TAB, "auto");
      if (initial === "already approved") {
        await vi.waitFor(() =>
          expect(useRerunConfirmStore.getState().request).toMatchObject({ tabId: TAB, count: 1 }),
        );
        answerRerunConfirm("discard");
      }
      await vi.waitFor(() => expect(allow).toBeDefined());
      stageEdit("newer@x");
      const newer = useResultsStore.getState().edits[RESULT];
      allow(true);
      await done;

      expect(run).not.toHaveBeenCalled();
      expect(getQueryTab(TAB).run?.id).toBe("run1");
      expect(useResultsStore.getState().edits[RESULT]).toBe(newer);
      expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(1);
      expect(toast.message).toHaveBeenCalledWith("Result edits changed while preparing the query", {
        description: "Run again to review the current edits.",
      });

      const retry = runQuery(TAB, "auto");
      await vi.waitFor(() =>
        expect(useRerunConfirmStore.getState().request).toMatchObject({ tabId: TAB, count: 1 }),
      );
      answerRerunConfirm("discard");
      await retry;
      expect(run).toHaveBeenCalledOnce();
      expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(0);
    },
  );

  it("runs without another confirmation when the results are clean", async () => {
    const run = vi.spyOn(ipc.query, "run").mockResolvedValue([]);
    discardResultEdits(RESULT);
    await runQuery(TAB, { sql: "select email from users", baseOffset: 0 });
    expect(useRerunConfirmStore.getState().request).toBeNull();
    expect(run).toHaveBeenCalledOnce();
  });
});

describe("RerunConfirmDialog", () => {
  const mod = isMac ? { metaKey: true } : { ctrlKey: true };

  it("requires a fresh ⌘↩ to discard the counted edits", async () => {
    render(<RerunConfirmDialog />);
    let answer: Promise<RerunAnswer> = Promise.resolve(false);
    act(() => void (answer = confirmRerunDiscard(TAB, 3)));
    const dialog = await screen.findByRole("alertdialog");
    expect(dialog).toHaveTextContent("Discard 3 uncommitted result changes and run?");
    fireEvent.keyDown(dialog, { key: "Enter", code: "Enter", repeat: true, ...mod });
    expect(useRerunConfirmStore.getState().request?.count).toBe(3);
    expect(dialog).toBeVisible();
    fireEvent.keyDown(dialog, { key: "Enter", code: "Enter", ...mod });
    await expect(answer).resolves.toBe("discard");
    expect(useRerunConfirmStore.getState().request).toBeNull();
  });

  it("offers Commit and Run", async () => {
    render(<RerunConfirmDialog />);
    let answer: Promise<RerunAnswer> = Promise.resolve(false);
    act(() => void (answer = confirmRerunDiscard(TAB, 1)));
    fireEvent.click(await screen.findByRole("button", { name: "Commit and Run…" }));
    await expect(answer).resolves.toBe("commit");
  });

  it("Cancel (or a newer question) answers no", async () => {
    render(<RerunConfirmDialog />);
    let first: Promise<RerunAnswer> = Promise.resolve("discard");
    let second: Promise<RerunAnswer> = Promise.resolve("discard");
    act(() => void (first = confirmRerunDiscard(TAB, 1)));
    act(() => void (second = confirmRerunDiscard(TAB, 2)));
    await expect(first).resolves.toBe(false);
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    await expect(second).resolves.toBe(false);
  });

  it("does not accept a native Discard response from an opening just replaced in the store", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const replies: ((result: nativePrompt.NativePromptResult) => void)[] = [];
    const open = vi
      .spyOn(nativePrompt, "openNativePrompt")
      .mockImplementation(() => new Promise((resolve) => replies.push(resolve)));
    render(<RerunConfirmDialog />);
    let first!: Promise<RerunAnswer>;
    let second!: Promise<RerunAnswer>;
    act(() => void (first = confirmRerunDiscard(TAB, 1)));
    expect(open).toHaveBeenCalledOnce();

    await act(async () => {
      replies[0]!({ buttonId: "discard", values: {} });
      second = confirmRerunDiscard("q2", 2);
      expect(open.mock.calls[0]?.[1]?.aborted).toBe(false);
      await Promise.resolve();
      expect(useRerunConfirmStore.getState().request).toMatchObject({ tabId: "q2", count: 2 });
    });

    await expect(first).resolves.toBe(false);
    expect(useRerunConfirmStore.getState().request).toMatchObject({ tabId: "q2", count: 2 });
    expect(open).toHaveBeenCalledTimes(2);
    expect(open.mock.calls[0]?.[1]?.aborted).toBe(true);
    await act(async () => replies[1]!({ buttonId: "commit", values: {} }));
    await expect(second).resolves.toBe("commit");
  });

  it("does not apply an inline click from the previous opening to a replacement", async () => {
    render(<RerunConfirmDialog />);
    let first!: Promise<RerunAnswer>;
    let second!: Promise<RerunAnswer>;
    act(() => void (first = confirmRerunDiscard(TAB, 1)));
    const oldButton = screen.getByRole("button", { name: /Discard and Run/ });

    act(() => {
      second = confirmRerunDiscard(TAB, 2);
      oldButton.click();
    });

    await expect(first).resolves.toBe(false);
    expect(screen.getByRole("alertdialog")).toHaveTextContent(
      "Discard 2 uncommitted result changes and run?",
    );
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(second).resolves.toBe(false);
  });
});
