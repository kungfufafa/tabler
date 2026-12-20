import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { TooltipProvider } from "@/components/ui/tooltip";
import { resetCommitStore, setCommitting } from "@/features/commit/store";
import { CellEditor } from "@/features/datagrid/CellEditor";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import {
  applyToEditor,
  dropEditor,
  getEditorState,
  seedEditor,
} from "@/features/editor/editorStates";
import { actions } from "@/features/palette/actions";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { handleQuitRequest, pendingQuitRequest, useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { BASE_CAPS } from "@/lib/caps";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { mockMenuPopups } from "@/lib/ipc/mock/menu";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests, setPref } from "@/stores/prefs";
import { SESSION_KEY } from "@/stores/session";
import { installSessionPersistence, resetSessionForTests } from "@/stores/sessionPersist";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { AppMenuButton, WindowControls } from "./WindowControls";

const nativeWindow = vi.hoisted(() => ({
  isMaximized: vi.fn(async () => false),
  minimize: vi.fn(async () => undefined),
  toggleMaximize: vi.fn(async () => undefined),
  onResized: vi.fn<(handler: () => void) => Promise<() => void>>(async () => () => undefined),
  onCloseRequested: vi.fn(),
  destroy: vi.fn(async () => undefined),
}));

vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => nativeWindow }));
vi.mock("@/lib/ipc/events", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/ipc/events")>()),
  listenForQuitRequests: () => () => undefined,
}));
vi.mock("@/features/dialogs/nativePrompt", async (importActual) => ({
  ...(await importActual<typeof import("@/features/dialogs/nativePrompt")>()),
  supportsNativePromptWindows: () => false,
}));

function nativeCloseRegistration() {
  type Handler = (event: { preventDefault: () => void }) => void;
  let listener: Handler | undefined;
  let register!: () => void;
  let fail!: (error: Error) => void;
  const pending = new Promise<void>((resolve, reject) => {
    register = resolve;
    fail = reject;
  });
  const listen = async (handler: Handler) => {
    listener = handler;
    return () => {
      if (listener === handler) listener = undefined;
    };
  };
  nativeWindow.onCloseRequested
    .mockImplementationOnce(async (handler: Handler) => {
      await pending;
      return listen(handler);
    })
    .mockImplementation(listen);
  const emitClose = async () => {
    const preventDefault = vi.fn();
    listener?.({ preventDefault });
    if (!preventDefault.mock.calls.length) await nativeWindow.destroy();
  };
  return { register, fail, emitClose };
}

function holdClosePreparation() {
  let finish!: () => void;
  vi.mocked(ipc.windows.saveCloseState).mockReturnValueOnce(
    new Promise<void>((resolve) => (finish = resolve)),
  );
  return finish;
}

function WindowWithCellDraft({
  tabId,
  onCommit,
  initiallyDirty,
}: {
  tabId: string;
  onCommit: () => void;
  initiallyDirty: boolean;
}) {
  useUnsavedGuard();
  return (
    <TooltipProvider>
      <WindowControls />
      <CellDraftTabContext.Provider value={tabId}>
        <CellEditor
          col={{
            id: "email",
            name: "email",
            kind: "text",
            dataType: "text",
            nullable: true,
            isPk: false,
            hasDefault: false,
            isAutoInc: false,
            editable: true,
            align: "left",
          }}
          previous={{ t: "text", v: "before" }}
          initialText={initiallyDirty ? "a cell draft" : "before"}
          typed={initiallyDirty}
          left={0}
          top={0}
          width={120}
          height={28}
          onCommit={onCommit}
          onCancel={() => undefined}
        />
      </CellDraftTabContext.Provider>
      <UnsavedChangesDialog />
    </TooltipProvider>
  );
}

function renderDraft(initiallyDirty = true) {
  const tabId = useTabsStore.getState().openTable("c1", { schema: "public", name: "users" });
  const commit = vi.fn();
  render(<WindowWithCellDraft tabId={tabId} onCommit={commit} initiallyDirty={initiallyDirty} />);
  return { commit, editor: screen.getByRole("textbox", { name: "Edit email" }) };
}

beforeEach(() => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.spyOn(ipc.app, "setUnsaved").mockResolvedValue(undefined);
  vi.spyOn(ipc.windows, "saveCloseState").mockResolvedValue(undefined);
  nativeWindow.isMaximized.mockReset().mockResolvedValue(false);
  nativeWindow.minimize.mockClear();
  nativeWindow.toggleMaximize.mockClear();
  nativeWindow.onResized.mockReset().mockResolvedValue(() => undefined);
  nativeWindow.onCloseRequested.mockReset();
  nativeWindow.destroy.mockClear();
  useTabsStore.setState({ tabs: [], activeId: null, closeRequest: null, transferring: null });
  resetPrefsForTests();
});

afterEach(() => {
  cleanup();
  resetCommitStore();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("opens the keyboard app menu below its button after revealing it in a scrolled toolbar", async () => {
  const popup = vi.spyOn(ipc.menu, "popup").mockResolvedValue(undefined);
  setPref("uiLanguage", "en-US");
  render(
    <TooltipProvider>
      <AppMenuButton />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: "Menu" });
  let x = -308;
  vi.spyOn(button, "getBoundingClientRect").mockImplementation(() => new DOMRect(x, 6, 32, 30));
  Object.defineProperty(button, "scrollIntoView", {
    value: vi.fn(() => {
      x = 8;
    }),
  });

  await act(() => actions.run("ui.app-menu"));

  expect(popup).toHaveBeenCalledExactlyOnceWith(8, 38, undefined, [], false);
});

it("uses the current UI language for both the app menu button and keyboard shortcut", async () => {
  const popup = vi.spyOn(ipc.menu, "popup").mockResolvedValue(undefined);
  render(
    <TooltipProvider>
      <AppMenuButton />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: "Menu" });
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 6, 32, 30));

  act(() => setPref("uiLanguage", "id"));
  fireEvent.click(button);
  expect(popup).toHaveBeenLastCalledWith(
    8,
    38,
    expect.objectContaining({ Help: "Bantuan", "Check for Updates…": "Periksa pembaruan…" }),
    [],
    false,
  );

  act(() => setPref("uiLanguage", "fr"));
  await act(() => actions.run("ui.app-menu"));
  expect(popup).toHaveBeenLastCalledWith(
    8,
    38,
    expect.objectContaining({
      File: "Fichier",
      Help: "Aide",
      "Open Recent": "Ouvrir un élément récent",
      "Check for Updates…": "Rechercher des mises à jour…",
    }),
    [],
    false,
  );

  act(() => setPref("uiLanguage", "en-US"));
  fireEvent.click(button);
  expect(popup).toHaveBeenLastCalledWith(8, 38, undefined, [], false);
});

it("sends current import formats and export availability for every popup", async () => {
  const previousView = useUiStore.getState().view;
  const connections = useConnectionsStore.getState();
  const previousActive = connections.activeId;
  const sqlite: ConnectionInfo = {
    connectionId: "popup-import-sqlite",
    profileId: "popup-sqlite-profile",
    name: "SQLite fixture",
    color: null,
    driver: "sqlite",
    serverVersion: "3.51.3",
    currentDatabase: null,
    currentUser: null,
    tunnel: null,
    readOnly: false,
    capabilities: { ...BASE_CAPS.sqlite, features: ["importCsv", "importSqlDump", "exportTables"] },
  };
  const duckdb: ConnectionInfo = {
    ...sqlite,
    connectionId: "popup-import-duckdb",
    profileId: "popup-duckdb-profile",
    name: "DuckDB fixture",
    driver: "duckdb",
    capabilities: BASE_CAPS.duckdb,
  };
  const start = mockMenuPopups.length;
  setPref("uiLanguage", "en-US");
  render(
    <TooltipProvider>
      <AppMenuButton />
    </TooltipProvider>,
  );
  const button = screen.getByRole("button", { name: "Menu" });
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue(new DOMRect(8, 6, 32, 30));

  try {
    connections.add(sqlite);
    connections.add(duckdb);
    connections.setActive(sqlite.connectionId);
    useUiStore.setState({ view: "launcher" });
    fireEvent.click(button);

    useUiStore.setState({ view: "workspace" });
    await act(() => actions.run("ui.app-menu"));

    connections.setActive(duckdb.connectionId);
    fireEvent.click(button);

    connections.setActive(sqlite.connectionId);
    connections.setInfo({ ...sqlite, readOnly: true });
    fireEvent.click(button);

    connections.setInfo(sqlite);
    connections.setSwitchingDatabase(sqlite.connectionId, true);
    fireEvent.click(button);

    await waitFor(() =>
      expect(mockMenuPopups.slice(start)).toEqual(
        [
          { importFeatures: [], exportAvailable: false },
          { importFeatures: ["importCsv", "importSqlDump"], exportAvailable: true },
          { importFeatures: [], exportAvailable: false },
          { importFeatures: [], exportAvailable: true },
          { importFeatures: [], exportAvailable: false },
        ].map((state) => ({ x: 8, y: 38, ...state })),
      ),
    );
  } finally {
    connections.remove(sqlite.connectionId);
    connections.remove(duckdb.connectionId);
    connections.setActive(previousActive);
    useUiStore.setState({ view: previousView });
  }
});

it.each(["caption", "OS"])(
  "keeps the %s close protected during commit settlement",
  async (source) => {
    const { register, emitClose } = nativeCloseRegistration();
    const message = vi.spyOn(toast, "message").mockReturnValue("wait-for-commit");
    const user = userEvent.setup();
    setCommitting("background-workspace", true);
    renderDraft(false);
    await act(async () => register());

    const close = screen.getByRole("button", { name: "Close" });
    if (source === "caption") await user.click(close);
    else await act(() => emitClose());
    expect(nativeWindow.destroy).not.toHaveBeenCalled();
    expect(ipc.app.setUnsaved).toHaveBeenLastCalledWith(true);
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(message).toHaveBeenCalledWith("Wait for the commit to finish", expect.anything());

    act(() => setCommitting("background-workspace", false));
    expect(ipc.app.setUnsaved).toHaveBeenLastCalledWith(false);
    await user.click(close);
    await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
  },
);

it("cancels a window's ready Quit vote when a commit begins", async () => {
  const { register } = nativeCloseRegistration();
  const quit = vi.fn(async () => {});
  const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
  renderDraft(false);

  handleQuitRequest("ready-before-commit", undefined, quit);
  await waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("ready-before-commit"));
  act(() => setCommitting("c1", true));
  await act(async () => register());

  expect(cancel).toHaveBeenCalledExactlyOnceWith("ready-before-commit");
  expect(pendingQuitRequest()).toBeNull();
  expect(ipc.app.setUnsaved).toHaveBeenLastCalledWith(true);
  expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
});

it("vetoes an approved Quit if a commit starts during close preparation", async () => {
  const { register } = nativeCloseRegistration();
  const finishPreparation = holdClosePreparation();
  const cancel = vi.spyOn(ipc.windows, "cancelQuit").mockResolvedValue(undefined);
  const user = userEvent.setup();
  const { editor } = renderDraft();
  await act(async () => register());

  act(() => handleQuitRequest("approved-quit-before-commit"));
  await user.click(screen.getByRole("button", { name: /^Discard/ }));
  await waitFor(() => expect(ipc.windows.saveCloseState).toHaveBeenCalledOnce());

  act(() => setCommitting("c1", true));
  await act(async () => finishPreparation());
  expect(cancel).toHaveBeenCalledExactlyOnceWith("approved-quit-before-commit");
  expect(pendingQuitRequest()).toBeNull();
  expect(nativeWindow.destroy).not.toHaveBeenCalled();
  expect(editor).toHaveValue("a cell draft");

  act(() => setCommitting("c1", false));
  await user.click(screen.getByRole("button", { name: "Close" }));
  await user.click(await screen.findByRole("button", { name: /^Discard/ }));
  await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
});

it.each([
  ["Minimize", "minimize", false],
  ["Maximize", "toggleMaximize", false],
  ["Restore Down", "toggleMaximize", true],
] as const)(
  "preserves the active cell draft when clicking %s",
  async (name, command, maximized) => {
    const { register } = nativeCloseRegistration();
    nativeWindow.isMaximized.mockResolvedValue(maximized);
    const { commit, editor } = renderDraft();
    const input = editor as HTMLInputElement;
    input.setSelectionRange(3, 3);
    await act(async () => register());

    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name }));
    await waitFor(() => expect(nativeWindow[command]).toHaveBeenCalledOnce());
    expect(commit).not.toHaveBeenCalled();
    expect(editor).toHaveFocus();
    expect(editor).toHaveValue("a cell draft");
    expect(input.selectionStart).toBe(3);
    expect(input.selectionEnd).toBe(3);

    await user.keyboard("{Enter}");
    expect(commit).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "a cell draft" }, "enter");
  },
);

it("keeps a newly opened cell editor focused when minimizing", async () => {
  const { commit, editor } = renderDraft(false);
  await userEvent.click(screen.getByRole("button", { name: "Minimize" }));
  await waitFor(() => expect(nativeWindow.minimize).toHaveBeenCalledOnce());
  expect(editor).toHaveFocus();
  expect(commit).not.toHaveBeenCalled();
});

it("keeps a cell draft focused and waits for the native listener when the window X is clicked", async () => {
  const { register } = nativeCloseRegistration();
  const { commit, editor } = renderDraft();
  const user = userEvent.setup();
  await waitFor(() => expect(nativeWindow.onCloseRequested).toHaveBeenCalledOnce());

  await user.click(screen.getByRole("button", { name: "Close" }));
  expect(ipc.windows.saveCloseState).not.toHaveBeenCalled();
  expect(commit).not.toHaveBeenCalled();
  expect(editor).toHaveFocus();

  await act(async () => register());
  expect(ipc.windows.saveCloseState).toHaveBeenCalledOnce();
  expect(nativeWindow.destroy).not.toHaveBeenCalled();
  expect(screen.getByRole("alertdialog", { name: "Discard 1 pending change?" })).toBeVisible();
  expect(commit).not.toHaveBeenCalled();

  await user.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(editor).toHaveFocus());
  expect(editor).toHaveValue("a cell draft");
});

it("keeps the window open after a rejected guard registration and allows a retry", async () => {
  const { fail } = nativeCloseRegistration();
  const { commit, editor } = renderDraft();
  const error = vi.spyOn(toast, "error").mockReturnValue("window-close-error");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  await waitFor(() => expect(nativeWindow.onCloseRequested).toHaveBeenCalledOnce());

  const close = screen.getByRole("button", { name: "Close" });
  const user = userEvent.setup();
  await user.click(close);
  expect(ipc.windows.saveCloseState).not.toHaveBeenCalled();
  await act(async () => fail(new Error("Listener registration unavailable")));
  expect(ipc.windows.saveCloseState).not.toHaveBeenCalled();
  expect(nativeWindow.destroy).not.toHaveBeenCalled();
  expect(error).toHaveBeenCalledExactlyOnceWith("Could not close the window");
  expect(editor).toHaveValue("a cell draft");
  expect(commit).not.toHaveBeenCalled();

  await user.click(close);
  await waitFor(() => expect(screen.getByRole("alertdialog")).toBeVisible());
  expect(nativeWindow.onCloseRequested).toHaveBeenCalledTimes(2);
  expect(ipc.windows.saveCloseState).toHaveBeenCalledOnce();
  expect(nativeWindow.destroy).not.toHaveBeenCalled();
});

it("protects a draft that appears while a clean window is preparing to close", async () => {
  const { register } = nativeCloseRegistration();
  const finishPreparation = holdClosePreparation();
  const { commit, editor } = renderDraft(false);
  expect(nativeWindow.onCloseRequested).not.toHaveBeenCalled();

  fireEvent.click(screen.getByRole("button", { name: "Close" }));
  await waitFor(() => expect(nativeWindow.onCloseRequested).toHaveBeenCalledOnce());
  expect(ipc.windows.saveCloseState).not.toHaveBeenCalled();
  await act(async () => register());
  expect(ipc.windows.saveCloseState).toHaveBeenCalledOnce();

  fireEvent.change(editor, { target: { value: "typed while closing" } });
  await act(async () => finishPreparation());
  expect(nativeWindow.destroy).not.toHaveBeenCalled();
  expect(screen.getByRole("alertdialog", { name: "Discard 1 pending change?" })).toBeVisible();
  expect(commit).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(editor).toHaveFocus());
  expect(editor).toHaveValue("typed while closing");
});

it("reports a native close deadline after saving the draft and allows another click", async () => {
  resetMockSettings();
  const info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  const query = useTabsStore.getState().newQuery(info.connectionId);
  seedEditor(query, "");
  const sql = "select 'my saved draft';";
  applyToEditor(query, () => ({ changes: { from: 0, insert: sql } }));
  installSessionPersistence();
  const { register } = nativeCloseRegistration();
  vi.mocked(ipc.windows.saveCloseState).mockResolvedValueOnce(undefined);
  const finishPreparation = holdClosePreparation();
  const error = vi.spyOn(toast, "error").mockReturnValue("window-close-error");
  vi.spyOn(console, "warn").mockImplementation(() => undefined);

  try {
    renderDraft(false);
    const close = screen.getByRole("button", { name: "Close" });
    fireEvent.click(close);
    await waitFor(() => expect(nativeWindow.onCloseRequested).toHaveBeenCalledOnce());
    await act(async () => register());
    await waitFor(() => expect(ipc.windows.saveCloseState).toHaveBeenCalledTimes(2));
    expect((await ipc.settings.get())[SESSION_KEY]).toMatchObject({
      workspaces: [{ tabs: [{ kind: "query", sql }] }],
    });

    await waitFor(() => expect(error).toHaveBeenCalledWith("Could not close the window"), {
      timeout: 3_000,
    });
    expect(nativeWindow.destroy).not.toHaveBeenCalled();
    expect(getEditorState(query)?.doc.toString()).toBe(sql);
    expect(screen.queryByRole("alertdialog")).toBeNull();

    fireEvent.click(close);
    await waitFor(() => expect(nativeWindow.destroy).toHaveBeenCalledOnce());
    expect(ipc.windows.saveCloseState).toHaveBeenCalledTimes(4);
    await act(async () => finishPreparation());
    expect(nativeWindow.destroy).toHaveBeenCalledOnce();
    expect(error).toHaveBeenCalledExactlyOnceWith("Could not close the window");
  } finally {
    cleanup();
    resetSessionForTests();
    resetMockSettings();
    dropEditor(query);
    useConnectionsStore.getState().remove(info.connectionId);
    await ipc.connections.disconnect(info.connectionId);
  }
});

it.each([true, false])(
  "fills the toolbar with caption buttons when maximizable is %s",
  (maximizable) => {
    render(
      <TooltipProvider>
        <WindowControls maximizable={maximizable} />
      </TooltipProvider>,
    );
    for (const name of ["Minimize", "Maximize", "Close"]) {
      expect(screen.getByRole("button", { name })).toHaveClass("h-full", "items-center");
    }
    expect(screen.getByRole("button", { name: "Maximize" }).parentElement).toHaveClass("h-full");
  },
);

it("reconciles maximize after the resize listener finishes registering", async () => {
  let finishRegistration!: (unlisten: () => void) => void;
  let maximized = false;
  const unlisten = vi.fn();
  nativeWindow.isMaximized.mockImplementation(async () => maximized);
  nativeWindow.onResized.mockImplementationOnce(
    () => new Promise((resolve) => (finishRegistration = resolve)),
  );
  const { unmount } = render(
    <TooltipProvider>
      <WindowControls />
    </TooltipProvider>,
  );
  await waitFor(() => expect(nativeWindow.onResized).toHaveBeenCalledOnce());
  expect(screen.getByRole("button", { name: "Maximize" })).toBeVisible();

  // The native state changes before any resize listener is available to deliver the event.
  maximized = true;
  await act(async () => finishRegistration(unlisten));
  expect(screen.getByRole("button", { name: "Restore Down" })).toBeVisible();
  unmount();
  expect(unlisten).toHaveBeenCalledOnce();
});

it("keeps the latest caption state when an older maximize read finishes after Restore Down", async () => {
  let resize!: () => void;
  let finishOlder!: (maximized: boolean) => void;
  nativeWindow.onResized.mockImplementationOnce(async (handler) => {
    resize = handler;
    return () => undefined;
  });
  render(
    <TooltipProvider>
      <WindowControls />
    </TooltipProvider>,
  );
  await waitFor(() => expect(nativeWindow.onResized).toHaveBeenCalledOnce());
  await waitFor(() => expect(nativeWindow.isMaximized).toHaveBeenCalledOnce());
  nativeWindow.isMaximized
    .mockImplementationOnce(() => new Promise((resolve) => (finishOlder = resolve)))
    .mockResolvedValueOnce(false);

  await act(async () => resize());
  await act(async () => resize());
  expect(screen.getByRole("button", { name: "Maximize" })).toBeVisible();
  await act(async () => finishOlder(true));
  expect(screen.getByRole("button", { name: "Maximize" })).toBeVisible();
});

it("detaches a resize listener that finishes registering after the controls unmount", async () => {
  let finishRegistration!: (unlisten: () => void) => void;
  const unlisten = vi.fn();
  nativeWindow.onResized.mockImplementationOnce(
    () => new Promise((resolve) => (finishRegistration = resolve)),
  );
  const { unmount } = render(
    <TooltipProvider>
      <WindowControls />
    </TooltipProvider>,
  );
  await waitFor(() => expect(nativeWindow.onResized).toHaveBeenCalledOnce());
  const callsBeforeUnmount = nativeWindow.isMaximized.mock.calls.length;

  unmount();
  await act(async () => finishRegistration(unlisten));
  expect(unlisten).toHaveBeenCalledOnce();
  expect(nativeWindow.isMaximized).toHaveBeenCalledTimes(callsBeforeUnmount);
});
