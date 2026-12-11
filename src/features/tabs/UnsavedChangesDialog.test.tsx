import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { closeWorkspaceSheet, useCommitStore } from "@/features/commit/store";
import { closeConnectionTabs } from "@/features/connections/closeGuard";
import { profileKeys } from "@/features/connections/useConnections";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import {
  applyToEditor,
  dropEditor,
  getEditorState,
  getEditorView,
  seedEditor,
} from "@/features/editor/editorStates";
import {
  FILE_AUTOSAVE_DELAY_MS,
  installFileAutoSave,
  resetFileAutoSaveForTests,
} from "@/features/editor/fileAutoSave";
import { SqlEditor } from "@/features/editor/SqlEditor";
import { dropSplit, openSplit, splitKey, type EditorPane } from "@/features/editor/split";
import { installPendingOps } from "@/features/objects/pendingActions";
import {
  pendingObjectOps,
  resetPendingObjectOps,
  stageObjectOp,
  unstageObjectOp,
} from "@/features/objects/pendingOps";
import {
  installResultsLifecycle,
  setResultStaging,
  useResultsStore,
} from "@/features/results/store";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { emptyStaging, insertRow, setCell } from "@/features/staging/model";
import * as unsavedGuard from "@/hooks/useUnsavedGuard";
import { handleQuitCancelled, handleQuitRequest } from "@/hooks/useUnsavedGuard";
import { ipc, type ConnectionInfo, type Value } from "@/lib/ipc";
import { profile } from "@/lib/ipc/mock/fixtures";
import { isMac } from "@/lib/keys/combo";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { installQueryTabLifecycle } from "@/features/editor/lifecycle";
import { updateQueryTab } from "@/stores/queryTabs";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { onConfirmedClose, unsavedCount, useTabsStore } from "@/stores/tabs";
import { UnsavedChangesDialog } from "./UnsavedChangesDialog";

vi.mock("@tauri-apps/api/window", async (original) => {
  const windowApi = await original<typeof import("@tauri-apps/api/window")>();
  return { ...windowApi, getCurrentWindow: vi.fn(windowApi.getCurrentWindow) };
});

const info = (connectionId: string, name: string, database: string): ConnectionInfo => ({
  connectionId,
  profileId: `p-${connectionId}`,
  name,
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: database,
  currentUser: "me",
  tunnel: null,
  readOnly: false,
});

beforeAll(() => {
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null }) as DOMRectList;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  installPendingOps();
  installResultsLifecycle();
});

beforeEach(() => {
  resetPrefsForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  useResultsStore.setState({ edits: {}, editability: {}, pins: {} });
  resetPendingObjectOps();
});

afterEach(() => {
  vi.restoreAllMocks();
  resetPrefsForTests();
});

function NativeCloseGuard() {
  unsavedGuard.useUnsavedGuard();
  return null;
}

function renderSqlDraftWithCloseDialog(guardWindow = false, pane: EditorPane = "main") {
  const connections = useConnectionsStore.getState();
  connections.add(info("c1", "Staging PG", "app"));
  connections.setActive("c1");
  const tabId = useTabsStore.getState().newQuery("c1");
  const editorKey = pane === "split" ? splitKey(tabId) : tabId;
  if (pane === "split") openSplit(tabId);
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const { unmount } = render(
    <QueryClientProvider client={qc}>
      <SqlEditor tabId={editorKey} connectionId="c1" dialect="postgres" currentDatabase="app" />
      {guardWindow && <NativeCloseGuard />}
      <UnsavedChangesDialog />
    </QueryClientProvider>,
  );
  const editor = getEditorView(editorKey)!;
  const sql = "select 42;";
  act(() => {
    editor.dispatch({ changes: { from: 0, insert: sql }, selection: { anchor: 7, head: 9 } });
    editor.focus();
  });
  return {
    tabId,
    editor,
    sql,
    cleanup: () => {
      unmount();
      dropEditor(editorKey);
      if (pane === "split") dropSplit(tabId);
    },
  };
}

describe("UnsavedChangesDialog", () => {
  it.each(["tab", "window"] as const)(
    "describes each SQL pane when closing a %s with both panes edited",
    (scope) => {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
      const closeWindow = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      const { tabId, sql, editor, cleanup } = renderSqlDraftWithCloseDialog();
      const key = splitKey(tabId);
      const savedSplit = "select 'checkpoint';";
      const tabs = useTabsStore.getState();
      try {
        act(() => {
          openSplit(tabId);
          seedEditor(key, savedSplit);
          if (scope === "tab") tabs.close(tabId);
          else {
            updateQueryTab(tabId, { filePath: "/tmp/linked-main.sql" });
            tabs.requestWindowClose(
              new Map([
                [tabId, { split: () => getEditorState(key)?.doc.toString() === savedSplit }],
              ]),
            );
          }
        });

        if (scope === "tab") {
          const dialog = screen.getByRole("alertdialog", { name: "Discard 2 pending changes?" });
          expect(dialog).toHaveTextContent("Both SQL panes have unsaved changes.");
        } else {
          const dialog = screen.getByRole("alertdialog", { name: "Discard 1 pending change?" });
          expect(dialog).toHaveTextContent("The split SQL pane was saved with the workspace.");
          expect(dialog).toHaveTextContent("Close without saving the pending SQL to a file.");
          act(() => {
            applyToEditor(key, (state) => ({
              changes: { from: state.doc.length, insert: " select 2;" },
            }));
          });
          fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
          expect(
            screen.getByRole("alertdialog", { name: "Discard 2 pending changes?" }),
          ).toHaveTextContent("Both SQL panes have unsaved changes.");
          expect(screen.queryByText(/was saved with the workspace/)).not.toBeInTheDocument();
        }
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(closeWindow).not.toHaveBeenCalled();
        expect(useTabsStore.getState().activeId).toBe(tabId);
        expect(editor.state.doc.toString()).toBe(sql);
        expect(getEditorState(key)?.doc.toString()).toBe(
          scope === "tab" ? savedSplit : `${savedSplit} select 2;`,
        );
      } finally {
        cleanup();
        dropEditor(key);
        dropSplit(tabId);
      }
    },
  );

  it("keeps the linked SQL file unchanged while Discard is offered and after closing its workspace", async () => {
    const path = "/tmp/close-workspace-during-autosave.sql";
    const original = "select 1;";
    await ipc.sqlFiles.write(path, original);
    const { revision } = await ipc.sqlFiles.readHead(path, null);
    vi.useFakeTimers();
    installFileAutoSave();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    const { tabId, editor, sql, cleanup } = renderSqlDraftWithCloseDialog();
    const proceed = vi.fn();
    let closing: Promise<boolean> | undefined;

    try {
      act(() => updateQueryTab(tabId, { filePath: path, fileRevision: revision }));
      act(() => {
        closing = closeConnectionTabs("c1", proceed);
      });
      expect(screen.getByRole("alertdialog", { name: "Discard 1 pending change?" })).toBeVisible();
      expect(proceed).not.toHaveBeenCalled();
      await act(() => vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1));
      expect(write).not.toHaveBeenCalled();
      expect(await ipc.sqlFiles.read(path)).toBe(original);
      expect(editor.state.doc.toString()).toBe(sql);

      fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
      await expect(closing).resolves.toBe(true);
      expect(proceed).toHaveBeenCalledOnce();
      expect(useTabsStore.getState().tabs.some((tab) => tab.id === tabId)).toBe(false);
      await act(() => vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1));
      expect(write).not.toHaveBeenCalled();
      expect(await ipc.sqlFiles.read(path)).toBe(original);
    } finally {
      act(() => useTabsStore.getState().cancelClose());
      await closing;
      cleanup();
      resetFileAutoSaveForTests();
      vi.useRealTimers();
    }
  });

  it("keeps a discarded file draft out of autosave through close preparation and pagehide", async () => {
    const path = "/tmp/close-window-during-autosave.sql";
    const original = "select 1;";
    await ipc.sqlFiles.write(path, original);
    const { revision } = await ipc.sqlFiles.readHead(path, null);
    const tauri = await import("@tauri-apps/api/window");
    let requestClose: ((event: { preventDefault: () => void }) => void) | undefined;
    const nativeWindow = {
      onCloseRequested: vi.fn(async (handler: NonNullable<typeof requestClose>) => {
        requestClose = handler;
        return () => {
          requestClose = undefined;
        };
      }),
      destroy: vi.fn(async () => void window.dispatchEvent(new Event("pagehide"))),
    };
    let acknowledgeClose!: () => void;
    const preparation = new Promise<void>((resolve) => {
      acknowledgeClose = resolve;
    });
    const prepareClose = vi.spyOn(ipc.windows, "saveCloseState").mockReturnValue(preparation);
    const getCurrentWindow = vi.mocked(tauri.getCurrentWindow);
    getCurrentWindow.mockReturnValue(
      nativeWindow as unknown as ReturnType<typeof tauri.getCurrentWindow>,
    );
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    vi.stubGlobal("__TAURI_INTERNALS__", {});
    vi.useFakeTimers();
    installFileAutoSave();
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    const { tabId, cleanup } = renderSqlDraftWithCloseDialog(true);

    try {
      act(() => updateQueryTab(tabId, { filePath: path, fileRevision: revision }));
      await act(() => vi.advanceTimersByTimeAsync(0));
      expect(requestClose).toBeDefined();
      const preventDefault = vi.fn();
      act(() => requestClose?.({ preventDefault }));
      expect(preventDefault).toHaveBeenCalledOnce();
      fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));

      await act(() => vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1));
      expect(prepareClose).toHaveBeenCalledOnce();
      expect(nativeWindow.destroy).not.toHaveBeenCalled();
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect(write).not.toHaveBeenCalled();

      await act(async () => acknowledgeClose());
      expect(nativeWindow.destroy).toHaveBeenCalledOnce();
      expect(write).not.toHaveBeenCalled();
      expect(await ipc.sqlFiles.read(path)).toBe(original);
    } finally {
      cleanup();
      resetFileAutoSaveForTests();
      vi.useRealTimers();
      vi.unstubAllGlobals();
      getCurrentWindow.mockReset();
    }
  });

  it.each([
    { flow: "inline Disconnect", native: false, keepTabs: false },
    { flow: "inline Switch Database", native: false, keepTabs: true },
    { flow: "native Disconnect", native: true, keepTabs: false },
    { flow: "native Switch Database", native: true, keepTabs: true },
  ])("returns Cancel focus to the same SQL editor during $flow", async ({ native, keepTabs }) => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(native);
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal) =>
        new Promise((resolve) => {
          finish = resolve;
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    const { tabId, editor, sql, cleanup } = renderSqlDraftWithCloseDialog();
    const proceed = vi.fn();
    try {
      expect(editor.contentDOM).toHaveFocus();
      let closing!: Promise<boolean>;
      act(() => {
        closing = closeConnectionTabs("c1", proceed, { keepTabs });
      });
      if (native) {
        await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
        expect(prompt.mock.calls[0]?.[0].buttons.map((button) => button.id)).toEqual([
          "cancel",
          "discard",
        ]);
        editor.contentDOM.blur();
        expect(document.body).toHaveFocus();
        await act(async () => finish({ buttonId: "cancel", values: {} }));
      } else {
        const cancel = await screen.findByRole("button", { name: "Cancel" });
        expect(screen.queryByRole("button", { name: "Review…" })).not.toBeInTheDocument();
        expect(cancel).toHaveFocus();
        fireEvent.click(cancel);
      }

      await expect(closing).resolves.toBe(false);
      expect(proceed).not.toHaveBeenCalled();
      expect(useTabsStore.getState().activeId).toBe(tabId);
      expect(editor.state.doc.toString()).toBe(sql);
      expect(editor.state.selection.main).toMatchObject({ anchor: 7, head: 9 });
      await waitFor(() => expect(editor.contentDOM).toHaveFocus());
    } finally {
      cleanup();
    }
  });

  it.each(["inline", "native"] as const)(
    "opens workspace Preview for staged query result edits when switching databases (%s)",
    async (transport) => {
      const native = transport === "native";
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(native);
      let finish!: (result: nativePrompt.NativePromptResult | null) => void;
      const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (_spec, signal) =>
          new Promise((resolve) => {
            finish = resolve;
            signal?.addEventListener("abort", () => resolve(null), { once: true });
          }),
      );
      const switchTarget = vi.spyOn(ipc.connections, "switchDatabase");
      const apply = vi.spyOn(ipc.workspace, "apply");
      const qc = new QueryClient();
      const connectionId = "c1";
      const original = [{ t: "text", v: "Original" }] satisfies Value[];
      const patch = { t: "text", v: "Edited" } satisfies Value;
      useConnectionsStore.getState().add(info(connectionId, "Staging PG", "app"));
      const tabId = useTabsStore.getState().newQuery(connectionId);
      const resultId = "run:0:0";
      setResultStaging(tabId, resultId, (staging) => setCell(staging, "row:0", 0, patch, original));
      render(<UnsavedChangesDialog />);

      let switching!: Promise<boolean>;
      try {
        act(() => {
          switching = switchDatabase(qc, connectionId, "archive");
        });
        expect(useTabsStore.getState().closeRequest?.resultEdits.has(tabId)).toBe(true);
        if (native) {
          await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
          expect(prompt.mock.calls[0]?.[0].buttons).toContainEqual(
            expect.objectContaining({ id: "review", label: "Review…" }),
          );
          await act(async () => finish({ buttonId: "review", values: {} }));
        } else {
          fireEvent.click(screen.getByRole("button", { name: "Review…" }));
        }

        await expect(switching).resolves.toBe(false);
        expect(useCommitStore.getState().sheet).toEqual({ connectionId, onCommitted: null });
        expect(useTabsStore.getState().closeRequest).toBeNull();
        expect(useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase).toBe("app");
        expect(
          useResultsStore.getState().edits[resultId]?.staging.changes.get("row:0")?.patch.get(0),
        ).toEqual(patch);
        expect(switchTarget).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
      } finally {
        act(() => {
          useTabsStore.getState().cancelClose();
          closeWorkspaceSheet();
        });
        await switching;
      }
    },
  );

  it("does not return focus to an editor in a tab that became inactive during native confirmation", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let finish!: (result: nativePrompt.NativePromptResult | null) => void;
    const prompt = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal) =>
        new Promise((resolve) => {
          finish = resolve;
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    const { editor, cleanup } = renderSqlDraftWithCloseDialog();
    const proceed = vi.fn();
    try {
      act(() => void closeConnectionTabs("c1", proceed));
      await waitFor(() => expect(prompt).toHaveBeenCalledOnce());
      editor.contentDOM.blur();
      let next!: string;
      act(() => {
        next = useTabsStore.getState().newQuery("c1");
      });
      expect(editor.contentDOM.isConnected).toBe(true);
      await act(async () => finish({ buttonId: "cancel", values: {} }));

      expect(useTabsStore.getState().activeId).toBe(next);
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect(document.body).toHaveFocus();
      expect(proceed).not.toHaveBeenCalled();
    } finally {
      cleanup();
    }
  });

  it("tells equal titles apart by connection, database and environment tag", () => {
    const conns = useConnectionsStore.getState();
    conns.add(info("c1", "Staging PG", "app"));
    conns.add(info("c2", "Prod PG", "billing"));
    const qc = new QueryClient();
    qc.setQueryData(profileKeys.all, [
      profile({ id: "p-c2", name: "Prod PG", driver: "postgres" }, "production"),
    ]);
    const tabs = useTabsStore.getState();
    for (const c of ["c1", "c2"]) {
      const id = tabs.openTable(c, { schema: "public", name: "users" });
      useTableTabsStore.getState().update(id, { staging: insertRow(emptyStaging(), "n", []) });
    }
    render(
      <QueryClientProvider client={qc}>
        <UnsavedChangesDialog />
      </QueryClientProvider>,
    );
    act(
      () =>
        void useTabsStore.getState().requestClose(useTabsStore.getState().tabs.map((t) => t.id)),
    );
    const owners = [...document.querySelectorAll('[data-slot="dirty-owner"]')].map(
      (el) => el.textContent,
    );
    expect(owners[0]).toContain("Staging PG · app");
    expect(owners[1]).toContain("Prod PG · billing");
    expect(owners[1]?.toLowerCase()).toContain("production");
    expect(screen.getAllByText("users")).toHaveLength(2);
  });

  it("asks before closing a tab whose query is still running, and labels it so", () => {
    installQueryTabLifecycle();
    const q = useTabsStore.getState().newQuery("c1");
    updateQueryTab(q, { plan: { status: "running" } as never });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <UnsavedChangesDialog />
      </QueryClientProvider>,
    );
    act(() => void useTabsStore.getState().requestClose([q]));
    expect(screen.getByText("Stop 1 running query?")).toBeInTheDocument();
    expect(screen.getByText(/is still running.*The running queries will stop/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Stop Query/ })).toBeInTheDocument();
    // Finishing the run clears it: the same close now goes through.
    act(() => useTabsStore.getState().cancelClose());
    act(() => updateQueryTab(q, { plan: null }));
    expect(unsavedCount(useTabsStore.getState().tabs[0]!)).toBe(0);
  });

  it.each([
    ["en-US", "Stop 2 running queries?", "2 tabs are running queries.", "Stop Queries"],
    ["id", "Hentikan 2 query yang berjalan?", "2 tab sedang menjalankan query.", "Hentikan Query"],
  ] as const)(
    "identifies running queries and their owners in the %s native prompt",
    async (locale, title, description, button) => {
      resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: locale });
      installQueryTabLifecycle();
      const conns = useConnectionsStore.getState();
      conns.add(info("c1", "Staging PG", "app"));
      conns.add(info("c2", "Prod PG", "billing"));
      const qc = new QueryClient();
      qc.setQueryData(profileKeys.all, [
        profile({ id: "p-c2", name: "Prod PG", driver: "postgres" }, "production"),
      ]);
      const tabs = useTabsStore.getState();
      const ids = [tabs.newQuery("c1"), tabs.newQuery("c2")];
      for (const id of ids) {
        tabs.rename(id, "Weekly report");
        updateQueryTab(id, { plan: { status: "running" } as never });
      }
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      const open = vi
        .spyOn(nativePrompt, "openNativePrompt")
        .mockImplementation(
          (_spec, signal) =>
            new Promise((resolve) =>
              signal?.addEventListener("abort", () => resolve(null), { once: true }),
            ),
        );
      render(
        <QueryClientProvider client={qc}>
          <UnsavedChangesDialog />
        </QueryClientProvider>,
      );

      act(() => void tabs.requestClose(ids));
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const spec = open.mock.calls[0]![0];
      expect(spec.title).toBe(title);
      expect(spec.message).toContain(description);
      expect(spec.message).toContain("Staging PG · app");
      expect(spec.message).toContain("Prod PG · billing · production");
      expect(spec.buttons).toContainEqual({
        id: "discard",
        label: button,
        variant: "destructive",
      });
    },
  );

  it("shows an Indonesian close decision while a query runs with an unsaved draft", () => {
    resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" });
    installQueryTabLifecycle();
    const tabs = useTabsStore.getState();
    const id = tabs.newQuery("c1");
    tabs.rename(id, "Laporan {count}");
    tabs.setDirty(id, true);
    updateQueryTab(id, { plan: { status: "running" } as never });
    render(<UnsavedChangesDialog />);

    act(() => void tabs.requestClose([id]));
    expect(screen.getByRole("alertdialog", { name: "Buang 1 perubahan tertunda?" })).toBeVisible();
    expect(screen.getByText(/Laporan \{count\}.*perubahan yang belum disimpan/)).toBeVisible();
    expect(screen.getByText(/Query yang berjalan akan dihentikan/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Batal" })).toBeVisible();
    expect(screen.getByRole("button", { name: /^Buang/ })).toBeVisible();
  });

  it.each([{ repeat: true }, { isComposing: true }])(
    "keeps the inline discard confirmation open for %o",
    (keyState) => {
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
      const tabs = useTabsStore.getState();
      const id = tabs.newQuery("c1");
      tabs.setDirty(id, true);
      render(<UnsavedChangesDialog />);
      act(() => void tabs.requestClose([id]));

      const cancel = screen.getByRole("button", { name: "Cancel" });
      const shortcut = { key: "d", code: "KeyD", ctrlKey: !isMac, metaKey: isMac };
      expect(cancel).toHaveFocus();
      fireEvent.keyDown(cancel, { ...shortcut, ...keyState });
      expect(screen.getByRole("alertdialog", { name: "Discard 1 pending change?" })).toBeVisible();
      expect(useTabsStore.getState().tabs).toMatchObject([{ id, dirty: true }]);

      fireEvent.keyDown(cancel, shortcut);
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect(useTabsStore.getState().tabs).toEqual([]);
    },
  );

  it.each(["native", "inline"] as const)(
    "requires a fresh %s Discard when a second tab gets unsaved work",
    async (surface) => {
      const native = surface === "native";
      const prompts: {
        spec: nativePrompt.NativePromptSpec;
        finish: (result: nativePrompt.NativePromptResult | null) => void;
      }[] = [];
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(native);
      vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (spec, signal) =>
          new Promise((finish) => {
            prompts.push({ spec, finish });
            signal?.addEventListener("abort", () => finish(null), { once: true });
          }),
      );
      const tabs = useTabsStore.getState();
      const first = tabs.newQuery("c1");
      const second = tabs.newQuery("c1");
      tabs.rename(first, "First draft");
      tabs.rename(second, "New draft");
      tabs.setDirty(first, true);
      render(<UnsavedChangesDialog />);

      const expectPrompt = async (promptIndex: number, title: string) => {
        if (native) await waitFor(() => expect(prompts[promptIndex]?.spec.title).toBe(title));
        else expect(await screen.findByRole("alertdialog", { name: title })).toBeVisible();
      };
      const discard = (promptIndex: number) =>
        act(async () => {
          if (native) prompts[promptIndex]!.finish({ buttonId: "discard", values: {} });
          else screen.getByRole("button", { name: /^Discard/ }).click();
        });

      act(() => void tabs.requestClose([first, second]));
      await expectPrompt(0, "Discard 1 pending change?");
      act(() => tabs.setDirty(second, true));
      await discard(0);

      expect(useTabsStore.getState().tabs).toMatchObject([
        { id: first, dirty: true },
        { id: second, dirty: true },
      ]);
      await expectPrompt(1, "Discard 2 pending changes?");
      if (native) expect(prompts[1]?.spec.message).toContain("New draft");
      else expect(screen.getByText("New draft")).toBeVisible();

      await discard(1);
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect(useTabsStore.getState().tabs).toEqual([]);
    },
  );

  it.each(["retry action", "rebroadcast"] as const)(
    "keeps the draft and retries a failed Quit cancellation from the %s",
    async (retry) => {
      const prior = `failed-cancellation-${retry}`;
      const next = `fresh-quit-${retry}`;
      const cancel = vi
        .spyOn(ipc.windows, "cancelQuit")
        .mockRejectedValueOnce(new Error("Temporary close transport error"))
        .mockResolvedValue(undefined);
      const error = vi.spyOn(toast, "error").mockReturnValue("cancel-error");
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
      const tabs = useTabsStore.getState();
      const draft = tabs.newQuery("c1");
      tabs.setDirty(draft, true);
      const quit = vi.fn(async () => undefined);
      const request = (id: string) =>
        handleQuitRequest(
          id,
          tabs.requestWindowClose,
          quit,
          async () => {},
          async () => {},
        );
      render(<UnsavedChangesDialog />);

      try {
        act(() => request(prior));
        await act(async () => screen.getByRole("button", { name: "Cancel" }).click());
        expect(cancel).toHaveBeenCalledExactlyOnceWith(prior);
        expect(useTabsStore.getState().closeRequest).toBeNull();

        if (retry === "rebroadcast") {
          await act(async () => request(prior));
        } else {
          const action = error.mock.calls[0]?.[1]?.action as { onClick: () => void } | undefined;
          expect(action).toBeDefined();
          await act(async () => action!.onClick());
        }
        expect(cancel.mock.calls).toEqual([[prior], [prior]]);
        expect(useTabsStore.getState().closeRequest).toBeNull();
        expect(useTabsStore.getState().tabs).toMatchObject([{ id: draft, dirty: true }]);
        expect(quit).not.toHaveBeenCalled();

        act(() => request(next));
        expect(screen.getByRole("alertdialog")).toBeVisible();
        await act(async () => screen.getByRole("button", { name: "Cancel" }).click());
        expect(cancel).toHaveBeenLastCalledWith(next);
      } finally {
        act(() => {
          handleQuitCancelled(prior);
          handleQuitCancelled(next);
        });
      }
    },
  );

  it("asks again when new work arrives after Discard and before the native close", async () => {
    const destroy = vi.fn();
    const discardWork = vi.fn();
    const remove = onConfirmedClose(discardWork);
    const nativeCloseEvents: (() => void)[] = [];
    vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(
      (canDestroy) =>
        new Promise((resolve) => {
          nativeCloseEvents.push(() => {
            if (canDestroy?.() !== false) destroy();
            resolve();
          });
        }),
    );
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const tabs = useTabsStore.getState();
    const first = tabs.newQuery("c1");
    const second = tabs.newQuery("c2");
    tabs.rename(second, "Late draft");
    tabs.setDirty(first, true);
    render(<UnsavedChangesDialog />);

    try {
      act(() => void tabs.requestWindowClose());
      act(() => screen.getByRole("button", { name: /^Discard/ }).click());
      expect(nativeCloseEvents).toHaveLength(1);
      expect(useTabsStore.getState().closeRequest).toBeNull();

      await act(async () => {
        tabs.setDirty(second, true);
        nativeCloseEvents[0]!();
      });
      expect(destroy).not.toHaveBeenCalled();
      expect(discardWork).not.toHaveBeenCalled();
      expect(screen.getByRole("alertdialog", { name: "Discard 2 pending changes?" })).toBeVisible();
      expect(screen.getByText("Late draft")).toBeVisible();

      act(() => screen.getByRole("button", { name: /^Discard/ }).click());
      expect(nativeCloseEvents).toHaveLength(2);
      await act(async () => nativeCloseEvents[1]!());
      expect(destroy).toHaveBeenCalledOnce();
      expect(discardWork).toHaveBeenCalledOnce();
    } finally {
      remove();
    }
  });

  it("keeps an updated staged cell when the user cancels a renewed window close", async () => {
    let nativeClose!: () => boolean | undefined;
    vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (canDestroy) => {
      nativeClose = () => canDestroy?.();
    });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const tabs = useTabsStore.getState();
    const tab = tabs.openTable("c1", { schema: "public", name: "users" });
    const original: Value[] = [{ t: "text", v: "Original" }];
    const staged = setCell(emptyStaging(), "user:1", 0, { t: "text", v: "First draft" }, original);
    useTableTabsStore.getState().update(tab, { staging: staged });
    render(<UnsavedChangesDialog />);

    act(() => void tabs.requestWindowClose());
    act(() => screen.getByRole("button", { name: /^Discard/ }).click());
    const revised = setCell(staged, "user:1", 0, { t: "text", v: "Later draft" }, original);
    act(() => {
      useTableTabsStore.getState().update(tab, { staging: revised });
      expect(nativeClose()).toBe(false);
    });
    expect(screen.getByRole("alertdialog", { name: "Discard 1 pending change?" })).toBeVisible();
    expect(screen.getByText(/Pending work changed\. Confirm again to close\./)).toBeVisible();

    act(() => screen.getByRole("button", { name: "Cancel" }).click());
    expect(useTabsStore.getState().closeRequest).toBeNull();
    expect(useTabsStore.getState().activeId).toBe(tab);
    expect(useTableTabsStore.getState().slices[tab]?.staging).toBe(revised);
  });

  it.each(["main", "split"] as const)(
    "keeps revised %s SQL when the native close was only approved for the earlier draft",
    async (pane) => {
      let nativeClose!: () => boolean | undefined;
      vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (canDestroy) => {
        nativeClose = () => canDestroy?.();
      });
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
      const { tabId, editor, cleanup } = renderSqlDraftWithCloseDialog(false, pane);
      const discardWork = vi.fn();
      const remove = onConfirmedClose(discardWork);
      const revised = "select 43;";
      try {
        act(() => void useTabsStore.getState().requestWindowClose());
        fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));

        act(() => {
          editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: revised } });
          expect(nativeClose()).toBe(false);
        });
        expect(discardWork).not.toHaveBeenCalled();
        expect(
          screen.getByRole("alertdialog", { name: "Discard 1 pending change?" }),
        ).toBeVisible();
        expect(screen.getByText(/Pending work changed\. Confirm again to close\./)).toBeVisible();
        fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
        expect(useTabsStore.getState().activeId).toBe(tabId);
        expect(editor.state.doc.toString()).toBe(revised);
      } finally {
        remove();
        cleanup();
      }
    },
  );

  it.each(["tab", "window"] as const)(
    "asks again when a staged result cell changes before closing the %s",
    (scope) => {
      let nativeClose!: () => boolean | undefined;
      vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (canDestroy) => {
        nativeClose = () => canDestroy?.();
      });
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
      const tabs = useTabsStore.getState();
      const tabId = tabs.newQuery("c1");
      const resultId = "run:0:0";
      const original = [{ t: "text", v: "Original" }] satisfies Value[];
      const stage = (value: string) =>
        act(() => {
          setResultStaging(tabId, resultId, (state) =>
            setCell(state, "row:0", 0, { t: "text", v: value }, original),
          );
        });
      stage("First edit");
      render(<UnsavedChangesDialog />);

      if (scope === "window") {
        act(() => void tabs.requestWindowClose());
        fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
        stage("Revised edit");
        act(() => expect(nativeClose()).toBe(false));
      } else {
        act(() => tabs.close(tabId));
        stage("Revised edit");
        fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
      }

      expect(screen.getByText(/Pending work changed\. Confirm again to close\./)).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
      expect(useTabsStore.getState().activeId).toBe(tabId);
      expect(
        useResultsStore.getState().edits[resultId]?.staging.changes.get("row:0")?.patch.get(0),
      ).toEqual({ t: "text", v: "Revised edit" });
    },
  );

  it("keeps close approval when a staged result edit has been undone", () => {
    let nativeClose!: () => boolean | undefined;
    vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (canDestroy) => {
      nativeClose = () => canDestroy?.();
    });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const tabs = useTabsStore.getState();
    const tabId = tabs.newQuery("c1");
    const original = [{ t: "text", v: "Original" }] satisfies Value[];
    const first = setCell(emptyStaging(), "row:0", 0, { t: "text", v: "First" }, original);
    setResultStaging(tabId, "run:0:0", () =>
      setCell(first, "row:1", 0, { t: "text", v: "Second" }, original),
    );
    render(<UnsavedChangesDialog />);

    act(() => void tabs.requestWindowClose());
    fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
    act(() => setResultStaging(tabId, "run:0:0", () => first));
    expect(nativeClose()).toBe(true);
  });

  it("asks again when a staged sidebar operation is replaced before disconnecting", () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const disconnect = vi.fn();
    const stageTruncate = (name: string) =>
      stageObjectOp(
        "c1",
        {
          op: "truncateTables",
          tables: [{ schema: "public", name }],
          cascade: false,
          restartIdentity: false,
          ignoreForeignKeys: false,
        },
        [],
        "app",
      );
    const first = stageTruncate("users");
    render(<UnsavedChangesDialog />);

    act(() => {
      useTabsStore.getState().requestCloseConnection("c1", { onConfirm: disconnect });
    });
    act(() => {
      unstageObjectOp("c1", first.id);
      stageTruncate("orders");
    });
    fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));

    expect(disconnect).not.toHaveBeenCalled();
    expect(screen.getByText(/Pending work changed\. Confirm again to close\./)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(pendingObjectOps("c1").map(({ op }) => op)).toMatchObject([
      { tables: [{ name: "orders" }] },
    ]);
  });

  it("keeps close approval when only the SQL caret changes", () => {
    let nativeClose!: () => boolean | undefined;
    vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (canDestroy) => {
      nativeClose = () => canDestroy?.();
    });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const { editor, cleanup } = renderSqlDraftWithCloseDialog();
    try {
      act(() => void useTabsStore.getState().requestWindowClose());
      fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
      act(() => editor.dispatch({ selection: { anchor: 3 } }));
      expect(nativeClose()).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("keeps close approval when the approved split draft is gone", () => {
    let nativeClose!: () => boolean | undefined;
    vi.spyOn(unsavedGuard, "closeWindowNow").mockImplementation(async (canDestroy) => {
      nativeClose = () => canDestroy?.();
    });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const { tabId, cleanup } = renderSqlDraftWithCloseDialog(false, "split");
    try {
      act(() => void useTabsStore.getState().requestWindowClose());
      fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
      act(() => dropSplit(tabId));
      expect(nativeClose()).toBe(true);
    } finally {
      cleanup();
    }
  });

  it("closes only the approved tab when another tab's SQL changes", () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(false);
    const { tabId, cleanup } = renderSqlDraftWithCloseDialog();
    const tabs = useTabsStore.getState();
    let other!: string;
    try {
      act(() => {
        other = tabs.newQuery("c1");
        seedEditor(other, "select 1;");
        tabs.close(tabId);
        applyToEditor(other, (state) => ({
          changes: { from: 0, to: state.doc.length, insert: "select 2;" },
        }));
      });
      fireEvent.click(screen.getByRole("button", { name: /^Discard/ }));
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([other]);
      expect(getEditorState(other)?.doc.toString()).toBe("select 2;");
    } finally {
      if (other) dropEditor(other);
      cleanup();
    }
  });

  it.each(["discard", "cancel"] as const)(
    "ignores a late native %s from the tab prompt after a window close replaces it",
    async (buttonId) => {
      const prompts: {
        spec: nativePrompt.NativePromptSpec;
        finish: (result: nativePrompt.NativePromptResult | null) => void;
      }[] = [];
      vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
      vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
        (spec, signal) =>
          new Promise((finish) => {
            prompts.push({ spec, finish });
            signal?.addEventListener("abort", () => finish(null), { once: true });
          }),
      );
      const tabs = useTabsStore.getState();
      const first = tabs.newQuery("c1");
      const second = tabs.newQuery("c1");
      tabs.setDirty(first, true);
      tabs.setDirty(second, true);
      render(<UnsavedChangesDialog />);
      act(() => void tabs.requestClose([first]));
      await waitFor(() => expect(prompts[0]?.spec.title).toBe("Discard 1 pending change?"));

      let windowRequest = useTabsStore.getState().closeRequest;
      await act(async () => {
        // Queue the reply before React has a chance to replace the prompt.
        prompts[0]!.finish({ buttonId, values: {} });
        tabs.requestWindowClose();
        windowRequest = useTabsStore.getState().closeRequest;
      });
      expect(windowRequest).toMatchObject({ kind: "window", total: 2 });
      expect(useTabsStore.getState().closeRequest).toBe(windowRequest);
      expect(prompts[1]?.spec.title).toBe("Discard 2 pending changes?");

      await act(async () => prompts[1]!.finish({ buttonId: "cancel", values: {} }));
      expect(useTabsStore.getState().closeRequest).toBeNull();
      expect(useTabsStore.getState().tabs.map((tab) => tab.id)).toEqual([first, second]);
    },
  );
});
