import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { resetLockForTests, useLockStore } from "@/features/lock/store";
import { actions } from "@/features/palette/actions";
import { forgetQuitRequest, handleQuitRequest } from "@/hooks/useUnsavedGuard";
import { ipc, type ConnectionInfo, type TableSummary } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { mockEmit, mockListen } from "@/lib/ipc/mock/transport";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import { ExportWindow } from "./ExportWindow";
import * as destination from "./destination";
import type { ChildMessage, ExportSnapshot } from "./nativeWindow";
import { loadExportNamePattern, saveLastDir } from "./options";
import * as patternWindow from "./patternWindow";
import { resetExportStore, useExportStore } from "./store";

const LABEL = "export-abc";

const win = vi.hoisted(() => {
  const state = {
    closeRequested: null as null | ((event: { preventDefault: () => void }) => Promise<void>),
  };
  return {
    state,
    show: vi.fn(async () => {}),
    setFocus: vi.fn(async () => {}),
    destroy: vi.fn(async () => {}),
    onCloseRequested: vi.fn(async (handler: NonNullable<typeof state.closeRequested>) => {
      state.closeRequested = handler;
      return () => {};
    }),
  };
});
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => win }));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  windowsChrome: true,
}));

const table = (name: string): TableSummary => ({
  name,
  schema: "public",
  kind: "table",
  rowEstimate: null,
  sizeBytes: null,
  comment: null,
});

let info: ConnectionInfo;
let connection: OpenConnection;
let sent: MockInstance<typeof ipc.windows.exportMessage>;

const snapshot = (over: Partial<ExportSnapshot> = {}): ExportSnapshot => ({
  type: "snapshot",
  sequence: 1,
  session: 7,
  target: {
    connectionId: info.connectionId,
    source: { kind: "tables", schema: "public", tables: [{ schema: "public", name: "users" }] },
  },
  connection,
  tablesDraft: null,
  run: null,
  error: null,
  errorRevision: 0,
  ...over,
});
const fromOwner = (message: unknown, child = LABEL) =>
  act(() => mockEmit("export:message", { child, message }));
const messages = () => sent.mock.calls.map(([, message]) => message);

function renderWindow() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={qc}>
      <KeyboardProvider>
        <ExportWindow />
      </KeyboardProvider>
    </QueryClientProvider>,
  );
}

async function open() {
  const mounted = renderWindow();
  // It listens first, then says so.
  await waitFor(() => expect(messages()).toContainEqual({ type: "ready" }));
  return mounted;
}

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(async () => {
  (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ = {
    metadata: { currentWindow: { label: LABEL } },
  };
  localStorage.clear();
  resetPrefsForTests({ ...DEFAULT_PREFS });
  resetExportStore();
  info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  connection = useConnectionsStore.getState().byId[info.connectionId]!;
  // The child starts with no connection of its own: the snapshot brings it.
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  vi.spyOn(ipc.exports, "databaseTables").mockResolvedValue([table("users"), table("orders")]);
  sent = vi.spyOn(ipc.windows, "exportMessage").mockResolvedValue(undefined);
  win.state.closeRequested = null;
  resetLockForTests();
});

afterEach(() => {
  cleanup();
  delete (globalThis as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__;
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("ExportWindow", () => {
  it("ignores owner snapshots after unmount while the snapshot listener is registering", async () => {
    let installed!: () => void;
    let finishRegistration!: () => void;
    const listening = new Promise<void>((resolve) => (installed = resolve));
    const pending = new Promise<void>((resolve) => (finishRegistration = resolve));
    const oldUnlisten = vi.fn();
    const listen = events.listenWindowEvent;
    let delayed = false;
    vi.spyOn(events, "listenWindowEvent").mockImplementation(async (name, handler) => {
      const unlisten = await listen(name, handler);
      if (name !== "export:message" || delayed) return unlisten;
      delayed = true;
      installed();
      await pending;
      return () => {
        oldUnlisten();
        unlisten();
      };
    });
    const view = renderWindow();

    try {
      await listening;
      view.unmount();
      fromOwner(snapshot());
      expect(useExportStore.getState()).toMatchObject({ open: false, target: null, session: 0 });
      expect(useConnectionsStore.getState().byId).toEqual({});

      await open();
      fromOwner(snapshot());
      expect(win.show).toHaveBeenCalledOnce();
      expect(await screen.findByRole("button", { name: /Export…/ })).toBeInTheDocument();
    } finally {
      await act(async () => finishRegistration());
    }
    expect(oldUnlisten).toHaveBeenCalledOnce();
  });

  it("stays hidden until the workspace sends the export, then shows its form", async () => {
    await open();
    expect(win.show).not.toHaveBeenCalled();
    expect(screen.queryByText("Export")).not.toBeInTheDocument();

    // Another window's snapshot is not this one's.
    fromOwner(snapshot(), "export-other");
    expect(win.show).not.toHaveBeenCalled();

    fromOwner(snapshot());
    await waitFor(() => expect(win.show).toHaveBeenCalledOnce());
    expect(await screen.findByRole("button", { name: /Export…/ })).toBeInTheDocument();
    expect(useExportStore.getState()).toMatchObject({ open: true, session: 7 });
    expect(useConnectionsStore.getState().activeId).toBe(info.connectionId);
  });

  it("keeps a reloaded window that receives a snapshot during close-handler setup", async () => {
    let registering!: () => void;
    let finishRegistration!: (unlisten: () => void) => void;
    const handlerStarted = new Promise<void>((resolve) => (registering = resolve));
    const handlerReady = new Promise<() => void>((resolve) => (finishRegistration = resolve));
    win.onCloseRequested.mockImplementationOnce(() => {
      registering();
      return handlerReady;
    });
    vi.useFakeTimers();
    try {
      renderWindow();
      await act(async () => handlerStarted);
      await act(async () => mockEmit("export:message", { child: LABEL, message: snapshot() }));
      expect(messages()).toContainEqual({ type: "shown" });
      expect(messages()).not.toContainEqual({ type: "ready" });

      await act(async () => finishRegistration(() => {}));
      expect(messages()).toContainEqual({ type: "ready" });
      await act(async () => vi.advanceTimersByTimeAsync(5000));
      expect(win.destroy).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("ignores a snapshot older than the one it shows", async () => {
    await open();
    fromOwner(snapshot({ sequence: 5, error: "new" }));
    fromOwner(snapshot({ sequence: 4, error: "old" }));
    expect(useExportStore.getState().error).toBe("new");
  });

  it("copies every recovery path from the native table export's failure snapshot", async () => {
    const user = userEvent.setup();
    const message = [
      "Could not publish the export",
      String.raw`Original file: "D:\Exports With Spaces\users.csv.tabler-export-recovery".`,
      String.raw`Original file: "D:\Exports With Spaces\orders.csv.tabler-export-recovery".`,
    ].join("\n");
    await open();
    fromOwner(snapshot({ error: message }));

    const copy = await screen.findByRole("button", { name: "Copy error details" });
    await user.click(copy);
    await expect(navigator.clipboard.readText()).resolves.toBe(message);
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
  });

  it("reports user input from the visible Export form to the workspace", async () => {
    await open();
    fireEvent.mouseMove(document.body);
    expect(messages()).not.toContainEqual({ type: "activity", session: 7 });
    fromOwner(snapshot());
    const search = await screen.findByPlaceholderText(/Search tables/);
    fireEvent.keyDown(search, { key: "u" });
    fireEvent.mouseMove(search);
    expect(messages().filter((m) => (m as { type: string }).type === "activity")).toEqual([
      { type: "activity", session: 7 },
    ]);
  });

  it("restores selected tables, format and per-table SQL options in a newly opened child", async () => {
    await open();
    fromOwner(snapshot());
    const orders = await screen.findByRole("checkbox", { name: "orders" });
    fireEvent.click(orders);
    fireEvent.click(screen.getByRole("radio", { name: "SQL" }));
    const orderData = screen.getByRole("checkbox", { name: "Data of orders" });
    fireEvent.click(orderData);
    expect(orderData).not.toBeChecked();
    const saved = (messages() as ChildMessage[]).reverse().find((m) => m.type === "draft")?.draft;
    expect(saved).toBeDefined();

    cleanup();
    resetExportStore();
    sent.mockClear();
    await open();
    fromOwner(snapshot({ tablesDraft: saved! }));
    expect(await screen.findByRole("checkbox", { name: "orders" })).toBeChecked();
    expect(screen.getByRole("radio", { name: "SQL" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Data of orders" })).not.toBeChecked();
    expect(screen.getByRole("checkbox", { name: "Data of users" })).toBeChecked();
  });

  it("destroys an Export window that cannot show so the workspace can fall back", async () => {
    await open();
    win.show.mockRejectedValueOnce(new Error("cannot show"));
    fromOwner(snapshot());
    await waitFor(() => expect(win.destroy).toHaveBeenCalledOnce());
    expect(win.setFocus).not.toHaveBeenCalled();
  });

  it("Cancel and Escape ask the workspace to close the export", async () => {
    await open();
    fromOwner(snapshot());
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await act(async () => fireEvent.click(cancel));
    expect(messages()).toContainEqual({ type: "close", session: 7 });

    sent.mockClear();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(messages()).toContainEqual({ type: "close", session: 7 });
  });

  it("File ▸ Close (the tab.close action) closes this window's export", async () => {
    await open();
    fromOwner(snapshot());
    await screen.findByRole("button", { name: "Cancel" });
    sent.mockClear();
    await act(async () => void actions.run("tab.close"));
    expect(messages()).toContainEqual({ type: "close", session: 7 });
  });

  it("Ctrl+, asks the workspace to open Settings from a focused field", async () => {
    await open();
    fromOwner(snapshot());
    const field = await screen.findByPlaceholderText(/Search tables/);
    fireEvent.keyDown(field, { key: ",", code: "Comma", ctrlKey: true });
    expect(messages()).toContainEqual({ type: "settings", session: 7 });
    sent.mockClear();
    act(() => useLockStore.setState({ status: "locked" }));
    fireEvent.keyDown(document.body, { key: ",", code: "Comma", ctrlKey: true });
    expect(messages()).not.toContainEqual({ type: "settings", session: 7 });
  });

  it("Ctrl+Q sends the guarded quit request to the workspace windows", async () => {
    await open();
    fromOwner(snapshot());
    const discard = registerWindowWork(() => [{ id: "query", title: "Untitled query", count: 1 }]);
    const quit = vi.fn().mockResolvedValue(undefined);
    const requested = vi.fn((attempt: unknown) => {
      if (typeof attempt === "string")
        handleQuitRequest(
          attempt,
          undefined,
          quit,
          async () => undefined,
          async () => undefined,
        );
    });
    const off = mockListen("app:quit-requested", requested);
    try {
      fireEvent.keyDown(document.body, { key: "q", code: "KeyQ", ctrlKey: true });
      await waitFor(() => expect(requested).toHaveBeenCalledExactlyOnceWith(expect.any(String)));
      await waitFor(() =>
        expect(useTabsStore.getState().closeRequest).toMatchObject({ kind: "window" }),
      );
      expect(quit).not.toHaveBeenCalled();
      expect(win.destroy).not.toHaveBeenCalled();
    } finally {
      off();
      discard();
      forgetQuitRequest();
      const attempt = requested.mock.calls[0]?.[0];
      if (typeof attempt === "string") await ipc.windows.cancelQuit(attempt);
      useTabsStore.setState({ closeRequest: null });
    }
  });

  it("Mod+Enter submits the form with the focus outside it", async () => {
    await open();
    fromOwner(snapshot());
    await screen.findByRole("button", { name: /Export…/ });
    const form = document.querySelector("form")!;
    const submitted = vi.fn((event: Event) => event.preventDefault());
    form.addEventListener("submit", submitted, { capture: true });
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    expect(submitted).toHaveBeenCalledOnce();
    // From a field in the form, the form's own handler submits: the window's does not too.
    const requestSubmit = vi.spyOn(form, "requestSubmit");
    fireEvent.keyDown(within(form).getAllByRole("checkbox")[0]!, { key: "Enter", ctrlKey: true });
    expect(requestSubmit).not.toHaveBeenCalled();
  });

  it("comes to the front for a new export only, not on every update", async () => {
    await open();
    fromOwner(snapshot());
    await waitFor(() => expect(win.setFocus).toHaveBeenCalledOnce());
    fromOwner(snapshot({ sequence: 2, error: "x" }));
    fromOwner(snapshot({ sequence: 3 }));
    await act(async () => {});
    expect(win.show).toHaveBeenCalledOnce();
    expect(win.setFocus).toHaveBeenCalledOnce();
    // Export Tables again in the workspace: a new session.
    fromOwner(snapshot({ sequence: 4, session: 8 }));
    await waitFor(() => expect(win.setFocus).toHaveBeenCalledTimes(2));
  });

  it.each(["resolves", "rejects"] as const)(
    "keeps the replacement Export window visible when the earlier show request %s late",
    async (outcome) => {
      let show!: () => void;
      let refuse!: (error: Error) => void;
      const firstShow = new Promise<void>((resolve, reject) => {
        show = resolve;
        refuse = reject;
      });
      win.show.mockReturnValueOnce(firstShow);
      await open();
      fromOwner(snapshot());
      expect(win.show).toHaveBeenCalledOnce();

      fromOwner(snapshot({ sequence: 2, session: 8 }));
      await waitFor(() => expect(win.setFocus).toHaveBeenCalledOnce());
      expect(win.show).toHaveBeenCalledTimes(2);
      expect(useExportStore.getState().session).toBe(8);

      await act(async () => {
        if (outcome === "resolves") show();
        else refuse(new Error("Earlier window show was rejected"));
      });

      expect(win.destroy).not.toHaveBeenCalled();
      expect(win.setFocus).toHaveBeenCalledOnce();
      expect(messages().filter((message) => (message as ChildMessage).type === "shown")).toEqual([
        { type: "shown" },
      ]);
    },
  );

  it("tells the workspace when it has the focus", async () => {
    await open();
    sent.mockClear();
    vi.spyOn(document, "hasFocus").mockReturnValue(true);
    fireEvent.focus(window);
    expect(messages()).toContainEqual({ type: "focus", focused: true });
    vi.spyOn(document, "hasFocus").mockReturnValue(false);
    fireEvent.blur(window);
    expect(messages()).toContainEqual({ type: "focus", focused: false });
  });

  it("does nothing on Escape or Mod+Enter while locked", async () => {
    await open();
    fromOwner(snapshot());
    await screen.findByRole("button", { name: /Export…/ });
    const form = document.querySelector("form")!;
    const requestSubmit = vi.spyOn(form, "requestSubmit");
    act(() => useLockStore.setState({ status: "locked" }));
    sent.mockClear();
    fireEvent.keyDown(document.body, { key: "Escape" });
    fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
    expect(sent).not.toHaveBeenCalled();
    expect(requestSubmit).not.toHaveBeenCalled();
  });

  it("starts and retries an owned export from the focused footer", async () => {
    const user = userEvent.setup();
    vi.spyOn(destination, "pickExportFolder").mockResolvedValue("/tmp/out");
    vi.spyOn(destination, "pickExportPath").mockResolvedValue("/tmp/out.sql");
    await open();
    fromOwner(snapshot());
    const exportButton = await screen.findByRole("button", { name: /Export…/ });
    await waitFor(() => expect(screen.getByText(/· 1 of [0-9]+ tables/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "CSV" }));
    exportButton.focus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(messages()).toContainEqual(
        expect.objectContaining({ type: "run", session: 7, connectionId: info.connectionId }),
      ),
    );
    expect(useExportStore.getState().run).not.toBeNull();
    const cancel = screen.getByRole("button", { name: "Cancel Export" });
    expect(cancel).toHaveFocus();
    expect(fireEvent.keyDown(cancel, { key: "Enter", repeat: true })).toBe(false);
    // A response about another request leaves this one's progress in place.
    fromOwner(snapshot({ sequence: 2, declinedExportId: "another-export" }));
    expect(useExportStore.getState().run).not.toBeNull();
    const pendingId = useExportStore.getState().run!.exportId;
    fromOwner(snapshot({ sequence: 3, declinedExportId: pendingId }));
    expect(useExportStore.getState().run).toBeNull();
    expect(useExportStore.getState().error).toContain("The workspace is busy");
    expect(await screen.findByRole("button", { name: /Export…/ })).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(useExportStore.getState().run?.exportId).toBeDefined());
    expect(useExportStore.getState().run!.exportId).not.toBe(pendingId);
    // The owner moved to another export without running this one: the progress goes.
    fromOwner(snapshot({ sequence: 4, session: 8 }));
    expect(useExportStore.getState().run).toBeNull();
  });

  it("returns to Export when the owner confirms cancellation before reporting progress", async () => {
    const user = userEvent.setup();
    const pick = vi.spyOn(destination, "pickExportFolder").mockResolvedValue("C:/QA/Exports");
    const requests = () =>
      (messages() as ChildMessage[]).filter((message) => message.type === "run");
    await open();
    fromOwner(snapshot());
    const exportButton = () => screen.getByRole("button", { name: /Export…/ });
    const users = await screen.findByRole("checkbox", { name: "users" });
    const orders = screen.getByRole("checkbox", { name: "orders" });
    const format = screen.getByRole("radio", { name: "JSON" });
    await user.click(orders);
    await user.click(format);
    await waitFor(() => expect(exportButton()).toBeEnabled());
    exportButton().focus();
    await user.keyboard("{Enter}");

    const [first] = requests();
    expect(first?.reqs).toHaveLength(1);
    const exportId = first!.reqs[0]!.exportId;
    const optimistic = useExportStore.getState().run;
    expect(optimistic?.exportId).toBe(exportId);
    const cancel = screen.getByRole("button", { name: "Cancel Export" });
    expect(cancel).toHaveFocus();
    await user.click(cancel);
    expect(messages()).toContainEqual({
      type: "cancel",
      session: 7,
      jobId: exportId,
      beforeAcceptance: true,
    });

    fromOwner({ ...snapshot({ sequence: 2 }), settledExportId: "another-export" });
    expect(useExportStore.getState().run?.exportId).toBe(exportId);
    expect(cancel).toBeInTheDocument();
    const accepted = snapshot({ sequence: 3, run: optimistic });
    fromOwner({ ...snapshot({ sequence: 4 }), settledExportId: exportId });

    expect(useExportStore.getState().run).toBeNull();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(exportButton()).toHaveFocus();
    expect(format).toBeChecked();
    expect(users).toBeChecked();
    expect(orders).toBeChecked();
    fromOwner(accepted);
    expect(useExportStore.getState().run).toBeNull();
    expect(exportButton()).toHaveFocus();

    expect(fireEvent.keyDown(exportButton(), { key: "Enter", repeat: true })).toBe(false);
    expect(pick).toHaveBeenCalledOnce();
    expect(requests()).toHaveLength(1);
    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenCalledTimes(2);
    const retry = requests()[1]?.reqs[0];
    expect(retry).toMatchObject({
      exportId: expect.any(String),
      tables: expect.arrayContaining([
        expect.objectContaining({ name: "users" }),
        expect.objectContaining({ name: "orders" }),
      ]),
      format: { format: "json" },
    });
    expect(retry?.exportId).not.toBe(exportId);
  });

  it("asks the owner to retry its remaining database groups through the focused footer", async () => {
    const user = userEvent.setup();
    const pick = vi.spyOn(destination, "pickExportFolder").mockResolvedValue("/QA/Exports");
    vi.spyOn(ipc.schema, "databases").mockResolvedValue([
      { name: "tabler_dev", owner: null, encoding: null, isCurrent: true },
      { name: "reports", owner: null, encoding: null, isCurrent: false },
    ]);
    await open();
    fromOwner(snapshot());
    await user.click(await screen.findByRole("checkbox", { name: "Select all tables of reports" }));
    await user.click(screen.getByRole("radio", { name: "SQL" }));
    const exportButton = screen.getByRole("button", { name: /Export…/ });
    await waitFor(() => expect(exportButton).toBeEnabled());
    await user.click(exportButton);
    await waitFor(() =>
      expect(messages()).toContainEqual(
        expect.objectContaining({
          type: "run",
          review: expect.any(String),
          reqs: [
            expect.objectContaining({ database: null }),
            expect.objectContaining({ database: "reports" }),
          ],
        }),
      ),
    );
    const [initial] = (messages() as ChildMessage[]).filter((message) => message.type === "run");
    const recovery = {
      id: "partial-export",
      review: initial!.review,
      paths: [initial!.reqs[0]!.target],
    };
    fromOwner(snapshot({ sequence: 2, run: useExportStore.getState().run }));
    fromOwner({
      ...snapshot({ sequence: 3, error: "Reports could not be exported." }),
      tablesRecovery: recovery,
    });
    const retry = await screen.findByRole("button", { name: "Retry remaining" });
    expect(screen.getByText(recovery.paths[0]!.split("/").at(-1)!)).toBeVisible();
    retry.focus();
    await user.keyboard("{Enter}");

    const retryId = useExportStore.getState().run?.exportId;
    expect(retryId).toEqual(expect.any(String));
    expect(retryId).not.toBe(initial!.reqs[0]!.exportId);
    expect(messages()).toContainEqual({
      type: "retry",
      session: 7,
      recoveryId: recovery.id,
      exportId: retryId,
    });
    expect(pick).toHaveBeenCalledOnce();

    fromOwner({
      ...snapshot({ sequence: 4, declinedExportId: "another-export" }),
      tablesRecovery: recovery,
    });
    expect(useExportStore.getState().run?.exportId).toBe(retryId);
    fromOwner({
      ...snapshot({ sequence: 5, declinedExportId: retryId }),
      tablesRecovery: recovery,
    });
    expect(useExportStore.getState().run).toBeNull();
    expect(await screen.findByRole("button", { name: "Retry remaining" })).toBeEnabled();
  });

  it("suggests the chosen filename when retrying or reopening a one-file table export", async () => {
    const user = userEvent.setup();
    const path = "C:\\QA\\Quarterly sales.v2.SQL";
    const pick = vi
      .spyOn(destination, "pickExportPath")
      .mockResolvedValueOnce(path)
      .mockResolvedValue(null);
    const mounted = await open();
    fromOwner(snapshot());
    await user.click(await screen.findByRole("radio", { name: "SQL" }));
    const exportButton = () => screen.getByRole("button", { name: /Export…/ });
    await waitFor(() => expect(exportButton()).toBeEnabled());

    await user.click(exportButton());
    await waitFor(() =>
      expect(messages()).toContainEqual(
        expect.objectContaining({
          type: "run",
          reqs: [expect.objectContaining({ target: path, layout: "singleFile" })],
        }),
      ),
    );
    fromOwner(snapshot({ sequence: 2, run: useExportStore.getState().run }));
    fromOwner(snapshot({ sequence: 3, error: "The chosen destination changed." }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The chosen destination changed.");

    await user.click(exportButton());
    expect(pick).toHaveBeenLastCalledWith(
      "Quarterly sales.v2.SQL",
      { name: "SQL", extensions: ["sql"] },
      "C:\\QA",
    );
    await user.click(exportButton());
    expect(pick.mock.lastCall?.[0]).toBe("Quarterly sales.v2.SQL");

    const draft = (messages() as ChildMessage[])
      .filter((message) => message.type === "draft")
      .at(-1)?.draft;
    expect(draft?.fileDestination?.path).toBe(path);
    mounted.unmount();
    sent.mockClear();
    resetExportStore();
    await open();
    fromOwner(snapshot({ tablesDraft: draft ?? null, error: "The chosen destination changed." }));
    await waitFor(() => expect(exportButton()).toBeEnabled());
    await user.click(exportButton());
    expect(pick.mock.lastCall?.[0]).toBe("Quarterly sales.v2.SQL");

    await user.click(screen.getByRole("radio", { name: "Excel" }));
    await user.click(exportButton());
    expect(pick.mock.lastCall?.[0]).toMatch(/\.xlsx$/);
    await user.click(screen.getByRole("radio", { name: "SQL" }));
    await user.click(exportButton());
    expect(pick.mock.lastCall?.[0]).toMatch(/^tabler_dev_.+\.sql$/);
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
  });

  it("dismisses an Excel failure when choosing JSON without hiding the next export error", async () => {
    const user = userEvent.setup();
    const excelPath = "C:/QA/combined.xlsx";
    const jsonFolder = "C:/QA/json";
    const error = "Could not write to the selected destination.";
    const saveFile = vi.spyOn(destination, "pickExportPath").mockResolvedValue(excelPath);
    let cancelFolder!: (path: null) => void;
    const canceled = new Promise<null>((resolve) => (cancelFolder = resolve));
    const selectFolder = vi
      .spyOn(destination, "pickExportFolder")
      .mockReturnValueOnce(canceled)
      .mockResolvedValueOnce(jsonFolder);
    const runs = () => (messages() as ChildMessage[]).filter((message) => message.type === "run");

    await open();
    fromOwner(snapshot());
    const users = await screen.findByRole("checkbox", { name: "users" });
    const orders = screen.getByRole("checkbox", { name: "orders" });
    const excel = screen.getByRole("radio", { name: "Excel" });
    await user.click(orders);
    await user.click(excel);
    const submit = () => screen.getByRole("button", { name: /Export…/ });
    await waitFor(() => expect(submit()).toBeEnabled());
    await user.click(submit());
    expect(saveFile).toHaveBeenCalledOnce();
    expect(runs()).toMatchObject([
      { reqs: [{ target: excelPath, layout: "singleFile", format: { format: "xlsx" } }] },
    ]);
    fromOwner(snapshot({ sequence: 2, run: useExportStore.getState().run }));
    fromOwner(snapshot({ sequence: 3, error, errorRevision: 2 }));
    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    await user.click(excel);
    expect(screen.getByRole("alert")).toHaveTextContent(error);
    const dismiss = { type: "dismissError", session: 7, error, errorRevision: 2 };
    expect(messages()).not.toContainEqual(dismiss);

    const json = screen.getByRole("radio", { name: "JSON" });
    await user.click(json);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(messages()).toContainEqual(dismiss);
    fromOwner(snapshot({ sequence: 4, error, errorRevision: 2 }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    await user.click(submit());
    expect(selectFolder).toHaveBeenCalledOnce();
    submit().blur();
    await act(async () => cancelFolder(null));
    expect(json).toBeChecked();
    expect(users).toBeChecked();
    expect(orders).toBeChecked();
    expect(submit()).toHaveFocus();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(runs()).toHaveLength(1);

    await user.keyboard("{Enter}");
    expect(selectFolder).toHaveBeenCalledTimes(2);
    expect(saveFile).toHaveBeenCalledOnce();
    expect(runs()).toHaveLength(2);
    const retry = runs().at(-1)!;
    expect(retry.reqs).toMatchObject([
      { target: jsonFolder, layout: "filePerTable", format: { format: "json" } },
    ]);
    expect(retry.reqs[0]?.tables).toHaveLength(2);
    expect(retry.reqs[0]?.tables).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ name: "users" }),
        expect.objectContaining({ name: "orders" }),
      ]),
    );
    const accepted = snapshot({
      sequence: 5,
      run: useExportStore.getState().run,
      errorRevision: 3,
    });
    fromOwner({
      ...snapshot({ sequence: 6, error, errorRevision: 4 }),
      settledExportId: retry.reqs[0]!.exportId,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    fromOwner(accepted);
    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    expect(submit()).toBeEnabled();
  });

  it("restores Export focus after the destination folder picker releases it", async () => {
    const user = userEvent.setup();
    let finish!: (path: string | null) => void;
    const pending = new Promise<string | null>((resolve) => (finish = resolve));
    const folder = vi
      .spyOn(destination, "pickExportFolder")
      .mockReturnValueOnce(pending)
      .mockResolvedValue(null);
    const file = vi.spyOn(destination, "pickExportPath").mockResolvedValue(null);
    await open();
    fromOwner(snapshot());
    const csv = await screen.findByRole("radio", { name: "CSV" });
    await user.click(csv);
    const exportButton = screen.getByRole("button", { name: /Export…/ });
    await waitFor(() => expect(exportButton).toBeEnabled());

    await user.click(exportButton);
    expect(folder).toHaveBeenCalledOnce();
    expect(exportButton).toHaveFocus();
    expect(exportButton).toBeEnabled();
    expect(exportButton).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(folder).toHaveBeenCalledOnce();

    exportButton.blur();
    expect(document.activeElement).toBe(document.body);
    await act(async () => finish(null));
    expect(csv).toHaveAttribute("aria-checked", "true");
    expect(exportButton).not.toHaveAttribute("aria-disabled", "true");
    expect(exportButton).toHaveFocus();
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
    await user.keyboard("{Enter}");
    expect(folder).toHaveBeenCalledTimes(2);
    expect(file).not.toHaveBeenCalled();
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
  });

  it("keeps the tables folder for retry when another export changes the last folder", async () => {
    const user = userEvent.setup();
    const folder = "C:\\QA\\Table Extracts";
    const otherFolder = "D:\\Another Export";
    const pick = vi
      .spyOn(destination, "pickExportFolder")
      .mockResolvedValueOnce(folder)
      .mockResolvedValue(null);
    const mounted = await open();
    fromOwner(snapshot());
    await user.click(await screen.findByRole("radio", { name: "CSV" }));
    const exportButton = () => screen.getByRole("button", { name: /Export…/ });
    await waitFor(() => expect(exportButton()).toBeEnabled());
    await user.click(exportButton());
    await waitFor(() =>
      expect(messages()).toContainEqual(
        expect.objectContaining({
          type: "run",
          reqs: [expect.objectContaining({ target: folder, layout: "filePerTable" })],
        }),
      ),
    );
    const error = "Could not create one of the table files.";
    fromOwner(snapshot({ sequence: 2, run: useExportStore.getState().run }));
    fromOwner(snapshot({ sequence: 3, error }));
    expect(await screen.findByRole("alert")).toHaveTextContent(error);
    saveLastDir(otherFolder);

    expect(exportButton()).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenLastCalledWith(folder);
    expect(exportButton()).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(pick).toHaveBeenLastCalledWith(folder);
    expect(messages().filter((message) => (message as ChildMessage).type === "run")).toHaveLength(
      1,
    );

    const draft = (messages() as ChildMessage[])
      .filter((message) => message.type === "draft")
      .at(-1)?.draft;
    mounted.unmount();
    sent.mockClear();
    resetExportStore();
    await open();
    fromOwner(snapshot({ tablesDraft: draft ?? null, error }));
    await waitFor(() => expect(exportButton()).toBeEnabled());
    expect(screen.getByRole("radio", { name: "CSV" })).toBeChecked();
    expect(screen.getByRole("checkbox", { name: "users" })).toBeChecked();
    await user.click(exportButton());
    expect(pick).toHaveBeenLastCalledWith(folder);

    await user.click(screen.getByRole("checkbox", { name: "orders" }));
    await user.click(exportButton());
    expect(pick).toHaveBeenLastCalledWith(otherFolder);
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
  });

  it.each(["cancels", "fails"] as const)(
    "focuses Export when the folder picker opened from Ctrl+Enter on the page %s",
    async (outcome) => {
      const user = userEvent.setup();
      const failure = new Error("The folder picker could not open");
      let finish!: () => void;
      const pending = new Promise<string | null>((resolve, reject) => {
        finish = () => (outcome === "cancels" ? resolve(null) : reject(failure));
      });
      const folder = vi
        .spyOn(destination, "pickExportFolder")
        .mockReturnValueOnce(pending)
        .mockResolvedValue(null);
      const error = vi.spyOn(toast, "error").mockReturnValue("export-picker-error");
      await open();
      fromOwner(snapshot());
      const csv = await screen.findByRole("radio", { name: "CSV" });
      fireEvent.click(csv);
      const exportButton = screen.getByRole("button", { name: /Export…/ });
      await waitFor(() => expect(exportButton).toBeEnabled());

      if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
      expect(document.activeElement).toBe(document.body);
      fireEvent.keyDown(document.body, { key: "Enter", ctrlKey: true });
      expect(folder).toHaveBeenCalledOnce();
      await act(async () => finish());

      if (outcome === "fails")
        expect(error).toHaveBeenCalledExactlyOnceWith("Could not open the dialog", {
          description: failure.message,
        });
      expect(csv).toHaveAttribute("aria-checked", "true");
      expect(exportButton).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(folder).toHaveBeenCalledTimes(2);
      expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
    },
  );

  it("leaves focus on a different control when the folder picker returns", async () => {
    const user = userEvent.setup();
    await open();
    fromOwner(snapshot());
    const search = await screen.findByPlaceholderText(/Search tables/);
    await user.click(screen.getByRole("radio", { name: "CSV" }));
    const folder = vi.spyOn(destination, "pickExportFolder").mockImplementationOnce(async () => {
      search.focus();
      return null;
    });
    const exportButton = screen.getByRole("button", { name: /Export…/ });
    await waitFor(() => expect(exportButton).toBeEnabled());
    await user.click(exportButton);

    expect(folder).toHaveBeenCalledOnce();
    expect(search).toHaveFocus();
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
  });

  it.each(["tables", "CSV options"] as const)(
    "requires a fresh destination when the %s change while picking a folder",
    async (change) => {
      const user = userEvent.setup();
      let finish!: (value: string) => void;
      const pending = new Promise<string>((resolve) => (finish = resolve));
      const picker = vi
        .spyOn(destination, "pickExportFolder")
        .mockReturnValueOnce(pending)
        .mockResolvedValueOnce("/tmp/reviewed-export");
      await open();
      fromOwner(snapshot());
      await user.click(await screen.findByRole("radio", { name: "CSV" }));
      const submit = screen.getByRole("button", { name: /Export…/ });
      await waitFor(() => expect(submit).toBeEnabled());
      await user.click(submit);
      expect(picker).toHaveBeenCalledOnce();

      const changedTables = change === "tables";
      if (changedTables) {
        const users = screen.getByRole("checkbox", { name: "users" });
        const orders = screen.getByRole("checkbox", { name: "orders" });
        await user.click(orders);
        await user.click(users);
        expect(orders).toBeChecked();
        expect(users).not.toBeChecked();
      } else {
        const header = screen.getByRole("checkbox", { name: "Put field names in the first row" });
        expect(header).toBeChecked();
        await user.click(header);
        expect(header).not.toBeChecked();
      }
      await act(async () => finish("/tmp/earlier-users"));
      expect((messages() as ChildMessage[]).filter((message) => message.type === "run")).toEqual(
        [],
      );
      expect(useExportStore.getState().run).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent(
        "The export changed while choosing a destination",
      );

      await user.click(submit);
      expect(picker).toHaveBeenCalledTimes(2);
      expect(picker).toHaveBeenLastCalledWith(...picker.mock.calls[0]!);
      expect(messages()).toContainEqual(
        expect.objectContaining({
          type: "run",
          reqs: [
            expect.objectContaining({
              target: "/tmp/reviewed-export",
              tables: [expect.objectContaining({ name: changedTables ? "orders" : "users" })],
              format: expect.objectContaining({ format: "csv", header: changedTables }),
            }),
          ],
        }),
      );
    },
  );

  it.each([false, true])(
    "retries a failed table list with focus moved to Search: %s",
    async (moveFocus) => {
      const user = userEvent.setup();
      let finishTables!: (tables: TableSummary[]) => void;
      const loading = new Promise<TableSummary[]>((resolve) => (finishTables = resolve));
      const inventory = vi
        .mocked(ipc.exports.databaseTables)
        .mockRejectedValueOnce(new Error("Could not list database tables"))
        .mockReturnValueOnce(loading);
      const picker = vi.spyOn(destination, "pickExportFolder").mockResolvedValue("/tmp/out");

      try {
        await open();
        fromOwner(snapshot());
        const csv = await screen.findByRole("radio", { name: "CSV" });
        fireEvent.click(csv);
        const exportButton = screen.getByRole("button", { name: /Export…/ });
        expect(await screen.findByText("Could not list database tables")).toBeVisible();
        expect(exportButton).toBeDisabled();
        expect(picker).not.toHaveBeenCalled();

        const retry = screen.getByRole("button", { name: /Retry tables/ });
        const search = screen.getByRole("textbox", { name: "Search tables" });
        retry.focus();
        await user.keyboard("{Enter}");
        await waitFor(() => expect(inventory).toHaveBeenCalledTimes(2));
        expect(retry).toHaveFocus();
        expect(retry).toHaveAttribute("aria-disabled", "true");
        await user.keyboard("{Enter}");
        expect(inventory.mock.calls).toEqual([
          [info.connectionId, info.currentDatabase],
          [info.connectionId, info.currentDatabase],
        ]);
        expect(exportButton).toBeDisabled();
        if (moveFocus) search.focus();
        await act(async () => finishTables([table("users"), table("orders")]));

        expect(await screen.findByRole("checkbox", { name: "users" })).toBeChecked();
        expect(screen.getByRole("checkbox", { name: "orders" })).not.toBeChecked();
        expect(csv).toHaveAttribute("aria-checked", "true");
        await waitFor(() => expect(exportButton).toBeEnabled());
        expect(moveFocus ? search : exportButton).toHaveFocus();
        if (moveFocus) exportButton.focus();
        await user.keyboard("{Enter}");
        await waitFor(() =>
          expect(messages()).toContainEqual(
            expect.objectContaining({
              type: "run",
              session: 7,
              reqs: [
                expect.objectContaining({
                  target: "/tmp/out",
                  tables: [{ schema: "public", name: "users" }],
                }),
              ],
            }),
          ),
        );
        expect(picker).toHaveBeenCalledOnce();
      } finally {
        await act(async () => finishTables([]));
      }
    },
  );

  it("keeps Retry tables focused after another failed lookup", async () => {
    const user = userEvent.setup();
    const inventory = vi
      .mocked(ipc.exports.databaseTables)
      .mockRejectedValueOnce(new Error("Could not list database tables"))
      .mockRejectedValueOnce(new Error("Table list still unavailable"))
      .mockResolvedValueOnce([table("users")]);

    await open();
    fromOwner(snapshot());
    const retry = await screen.findByRole("button", { name: /Retry tables/ });
    retry.focus();
    await user.keyboard("{Enter}");
    expect(await screen.findByText("Table list still unavailable")).toBeVisible();
    expect(retry).toHaveFocus();
    expect(retry).not.toHaveAttribute("aria-disabled");

    await user.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("button", { name: /Export…/ })).toHaveFocus());
    expect(inventory).toHaveBeenCalledTimes(3);
  });

  it("ignores a save dialog result when the app locked and unlocked while it was open", async () => {
    let pick!: (path: string) => void;
    const selection = new Promise<string>((resolve) => {
      pick = resolve;
    });
    const file = vi.spyOn(destination, "pickExportPath").mockReturnValue(selection);
    const folder = vi.spyOn(destination, "pickExportFolder").mockReturnValue(selection);
    await open();
    fromOwner(snapshot());
    const exportButton = await screen.findByRole("button", { name: /Export…/ });
    await waitFor(() => expect(screen.getByText(/· 1 of [0-9]+ tables/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "CSV" }));
    fireEvent.click(exportButton);
    expect(file.mock.calls.length + folder.mock.calls.length).toBe(1);
    act(() => useLockStore.setState({ status: "locked", lockCount: 1 }));
    act(() => useLockStore.setState({ status: "unlocked" }));
    await act(async () => pick("/tmp/out.csv"));
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "run" }));
    expect(useExportStore.getState().run).toBeNull();
  });

  it("only remembers a filename pattern from the current Export session", async () => {
    const original = loadExportNamePattern();
    let finish!: (result: patternWindow.PatternEditorResult) => void;
    const pending = new Promise<patternWindow.PatternEditorResult>((resolve) => {
      finish = resolve;
    });
    const edit = vi
      .spyOn(patternWindow, "editExportNamePattern")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ kind: "applied", pattern: "current" });
    const customize = async () => {
      fireEvent.click(await screen.findByRole("radio", { name: "CSV" }));
      fireEvent.click(screen.getByRole("button", { name: "Customize" }));
    };

    await open();
    fromOwner(snapshot());
    await customize();
    expect(edit).toHaveBeenCalledTimes(1);

    fromOwner(snapshot({ sequence: 2, session: 8 }));
    await act(async () => finish({ kind: "applied", pattern: "stale" }));
    expect(loadExportNamePattern()).toBe(original);

    await customize();
    await waitFor(() => expect(loadExportNamePattern()).toBe("current"));
    expect(screen.getByRole("textbox", { name: "File name preview" })).toHaveValue("current.csv");
  });

  it("keeps Customize focused while the native filename window opens and closes", async () => {
    const user = userEvent.setup();
    let finish!: (result: patternWindow.PatternEditorResult) => void;
    const pending = new Promise<patternWindow.PatternEditorResult>((resolve) => {
      finish = resolve;
    });
    const edit = vi
      .spyOn(patternWindow, "editExportNamePattern")
      .mockReturnValueOnce(pending)
      .mockResolvedValueOnce({ kind: "applied", pattern: "reopened" });
    await open();
    fromOwner(snapshot());
    await user.click(await screen.findByRole("radio", { name: "CSV" }));

    const customize = screen.getByRole("button", { name: "Customize" });
    await user.click(customize);
    expect(customize).toHaveFocus();
    expect(customize).toBeEnabled();
    expect(customize).toHaveAttribute("aria-disabled", "true");
    await user.keyboard("{Enter}");
    expect(edit).toHaveBeenCalledOnce();

    await act(async () => finish({ kind: "cancelled" }));
    expect(customize).toHaveFocus();
    expect(customize).not.toHaveAttribute("aria-disabled");
    await user.keyboard("{Enter}");
    expect(edit).toHaveBeenCalledTimes(2);
    expect(screen.getByRole("textbox", { name: "File name preview" })).toHaveValue("reopened.csv");
    expect(customize).toHaveFocus();
  });

  it("returns focus to Customize after closing its fallback in a native Export window", async () => {
    const user = userEvent.setup();
    const original = loadExportNamePattern();
    vi.spyOn(patternWindow, "editExportNamePattern").mockResolvedValue({ kind: "unavailable" });
    await open();
    fromOwner(snapshot());
    await user.click(await screen.findByRole("radio", { name: "CSV" }));
    const customizeButton = screen.getByRole("button", { name: "Customize" });
    await user.click(customizeButton);
    const customize = await screen.findByRole("dialog", { name: "Customize file name" });
    const pattern = within(customize).getByRole("textbox", { name: "Patterns" });
    await user.clear(pattern);
    await user.type(pattern, "draft-name");

    await user.keyboard("{Escape}");
    await waitFor(() => expect(customizeButton).toHaveFocus());
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "close" }));
    await user.keyboard("{Enter}");
    const reopened = await screen.findByRole("dialog", { name: "Customize file name" });
    expect(within(reopened).getByRole("textbox", { name: "Patterns" })).toHaveValue(original);
  });

  it("a run the workspace cannot be told about shows its error, and keeps it", async () => {
    vi.spyOn(destination, "pickExportFolder").mockResolvedValue("/tmp/out");
    vi.spyOn(destination, "pickExportPath").mockResolvedValue("/tmp/out.sql");
    sent.mockImplementation(async (_label, message) => {
      if ((message as { type: string }).type === "run") throw new Error("owner gone");
    });
    await open();
    fromOwner(snapshot());
    const exportButton = await screen.findByRole("button", { name: /Export…/ });
    await waitFor(() => expect(screen.getByText(/· 1 of [0-9]+ tables/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "CSV" }));
    fireEvent.click(exportButton);
    await waitFor(() => expect(useExportStore.getState().error).toContain("owner gone"));
    expect(useExportStore.getState().run).toBeNull();
    // An unrelated update from the owner does not wipe it.
    fromOwner(snapshot({ sequence: 2 }));
    expect(useExportStore.getState().error).toContain("owner gone");
    // The owner's own error replaces it.
    fromOwner(snapshot({ sequence: 3, error: "disk full" }));
    expect(useExportStore.getState().error).toBe("disk full");
  });

  it("ignores a late run error after a newer export starts in the same window", async () => {
    vi.spyOn(destination, "pickExportFolder").mockResolvedValue("/tmp/out");
    vi.spyOn(destination, "pickExportPath").mockResolvedValue("/tmp/out.csv");
    let rejectFirst!: (error: Error) => void;
    const firstReply = new Promise<void>((_, reject) => {
      rejectFirst = reject;
    });
    sent.mockImplementation(async (_label, message) => {
      const request = message as ChildMessage;
      if (request.type === "run" && request.session === 7) await firstReply;
    });
    const start = async (session: number) => {
      const button = await screen.findByRole("button", { name: /Export…/ });
      await waitFor(() => expect(screen.getByText(/· 1 of [0-9]+ tables/)).toBeInTheDocument());
      fireEvent.click(screen.getByRole("radio", { name: "CSV" }));
      fireEvent.click(button);
      await waitFor(() =>
        expect(messages()).toContainEqual(expect.objectContaining({ type: "run", session })),
      );
    };
    await open();
    fromOwner(snapshot());
    await start(7);
    fromOwner(snapshot({ sequence: 2, session: 8 }));
    await start(8);
    const current = useExportStore.getState().run;
    expect(current).not.toBeNull();

    await act(async () => rejectFirst(new Error("old export request failed")));

    expect(useExportStore.getState()).toMatchObject({ session: 8, run: current, error: null });
  });

  it("Export Single Table… goes to the workspace", async () => {
    await open();
    fromOwner(snapshot());
    fireEvent.click(await screen.findByRole("button", { name: /Export Single Table/ }));
    expect(messages()).toContainEqual({
      type: "single",
      session: 7,
      connectionId: info.connectionId,
      table: { schema: "public", name: "users" },
    });
  });

  it("Escape leaves a running export alone, and Cancel Export goes to the workspace", async () => {
    await open();
    fromOwner(
      snapshot({
        run: {
          exportId: "e1",
          connectionId: info.connectionId,
          path: "/tmp/out",
          startedAt: Date.now(),
          expectedRows: null,
          rows: 0,
          bytes: 0,
          cancelling: false,
        },
      }),
    );
    sent.mockClear();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(messages()).not.toContainEqual({ type: "close", session: 7 });
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Export" }));
    expect(messages()).toContainEqual({ type: "cancel", session: 7, jobId: "e1" });
  });

  it("keeps the replacement export when the earlier title bar close finishes", async () => {
    let finish!: () => void;
    const pendingClose = new Promise<void>((resolve) => {
      finish = resolve;
    });
    sent.mockImplementation(async (_label, message) => {
      if ((message as ChildMessage).type === "close") await pendingClose;
    });
    await open();
    fromOwner(snapshot());

    let closing!: Promise<void>;
    act(() => {
      closing = win.state.closeRequested!({ preventDefault: vi.fn() });
    });
    expect(messages()).toContainEqual({ type: "close", session: 7 });
    fromOwner(snapshot({ sequence: 2, session: 8 }));
    await act(async () => {
      finish();
      await closing;
    });

    expect(win.destroy).not.toHaveBeenCalled();
    expect(await screen.findByRole("button", { name: /Export…/ })).toBeInTheDocument();
  });

  it.each(["title bar", "Cancel", "Escape", "File Close"] as const)(
    "keeps the form open and allows another %s close when delivery fails",
    async (method) => {
      const error = vi.spyOn(toast, "error").mockReturnValue("close-error");
      let attempts = 0;
      sent.mockImplementation(async (_label, message) => {
        if ((message as ChildMessage).type === "close" && ++attempts === 1)
          throw new Error("bridge unavailable");
      });
      await open();
      fromOwner(snapshot());
      const cancel = await screen.findByRole("button", { name: "Cancel" });
      const requestClose = async () => {
        if (method === "title bar") await win.state.closeRequested!({ preventDefault: vi.fn() });
        else if (method === "Cancel") fireEvent.click(cancel);
        else if (method === "Escape") fireEvent.keyDown(document.body, { key: "Escape" });
        else await actions.run("tab.close");
      };
      await act(requestClose);

      expect(win.destroy).not.toHaveBeenCalled();
      expect(cancel).toBeEnabled();
      expect(error).toHaveBeenCalledWith("Could not close the export window", {
        description: "bridge unavailable",
      });

      await act(requestClose);
      expect(attempts).toBe(2);
      expect(messages()).toContainEqual({ type: "close", session: 7 });
      expect(win.destroy).not.toHaveBeenCalled();
    },
  );

  it("sends one close request while Cancel and other close actions overlap", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => (finish = resolve));
    sent.mockImplementation(async (_label, message) => {
      if ((message as ChildMessage).type === "close") await pending;
    });
    await open();
    fromOwner(snapshot());
    const cancel = await screen.findByRole("button", { name: "Cancel" });

    await act(async () => {
      fireEvent.click(cancel);
      fireEvent.keyDown(document.body, { key: "Escape" });
      void win.state.closeRequested!({ preventDefault: vi.fn() });
      void actions.run("tab.close");
      finish();
    });

    expect(messages().filter((message) => (message as ChildMessage).type === "close")).toEqual([
      { type: "close", session: 7 },
    ]);
  });

  it.each(["idle", "exporting"] as const)(
    "delegates title bar close to the workspace while %s",
    async (state) => {
      await open();
      const run =
        state === "exporting"
          ? {
              exportId: "second-worker",
              jobId: "batch",
              connectionId: info.connectionId,
              path: "/tmp/out",
              startedAt: Date.now(),
              expectedRows: null,
              rows: 0,
              bytes: 0,
              cancelling: false,
            }
          : null;
      fromOwner(snapshot({ run }));
      await waitFor(() => expect(win.state.closeRequested).not.toBeNull());
      const preventDefault = vi.fn();
      await act(() => win.state.closeRequested!({ preventDefault }));
      expect(preventDefault).toHaveBeenCalled();
      expect(messages()).toContainEqual({
        type: "close",
        session: 7,
        ...(run && { jobId: run.jobId }),
      });
      expect(win.destroy).not.toHaveBeenCalled();
    },
  );

  it("closes an export window before it receives its first snapshot", async () => {
    await open();
    await act(() => win.state.closeRequested!({ preventDefault: vi.fn() }));
    expect(messages()).not.toContainEqual(expect.objectContaining({ type: "close" }));
    expect(win.destroy).toHaveBeenCalledOnce();
  });
});
