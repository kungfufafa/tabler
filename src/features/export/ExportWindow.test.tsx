import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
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
import { ipc, type ConnectionInfo, type TableSummary } from "@/lib/ipc";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { ExportWindow } from "./ExportWindow";
import * as destination from "./destination";
import type { ExportSnapshot } from "./nativeWindow";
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
  run: null,
  error: null,
  ...over,
});
const fromOwner = (message: unknown, child = LABEL) =>
  act(() => mockEmit("export:message", { child, message }));
const messages = () => sent.mock.calls.map(([, message]) => message);

async function open() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={qc}>
      <ExportWindow />
    </QueryClientProvider>,
  );
  // It listens first, then says so.
  await waitFor(() => expect(messages()).toContainEqual({ type: "ready" }));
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

  it("ignores a snapshot older than the one it shows", async () => {
    await open();
    fromOwner(snapshot({ sequence: 5, error: "new" }));
    fromOwner(snapshot({ sequence: 4, error: "old" }));
    expect(useExportStore.getState().error).toBe("new");
  });

  it("Cancel and Escape ask the workspace to close the export", async () => {
    await open();
    fromOwner(snapshot());
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(messages()).toContainEqual({ type: "close", session: 7 });

    sent.mockClear();
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(messages()).toEqual([{ type: "close", session: 7 }]);
  });

  it("File ▸ Close (the tab.close action) closes this window's export", async () => {
    await open();
    fromOwner(snapshot());
    await screen.findByRole("button", { name: "Cancel" });
    sent.mockClear();
    await act(async () => void actions.run("tab.close"));
    expect(messages()).toEqual([{ type: "close", session: 7 }]);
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

  it("Export… asks the workspace to run it, showing progress at once", async () => {
    vi.spyOn(destination, "pickExportFolder").mockResolvedValue("/tmp/out");
    vi.spyOn(destination, "pickExportPath").mockResolvedValue("/tmp/out.sql");
    await open();
    fromOwner(snapshot());
    const exportButton = await screen.findByRole("button", { name: /Export…/ });
    await waitFor(() => expect(screen.getByText(/· 1 of [0-9]+ tables/)).toBeInTheDocument());
    fireEvent.click(screen.getByRole("radio", { name: "CSV" }));
    fireEvent.click(exportButton);
    await waitFor(() =>
      expect(messages()).toContainEqual(
        expect.objectContaining({ type: "run", session: 7, connectionId: info.connectionId }),
      ),
    );
    expect(useExportStore.getState().run).not.toBeNull();
    // An update before the owner's run starts keeps the progress up.
    fromOwner(snapshot({ sequence: 2 }));
    expect(useExportStore.getState().run).not.toBeNull();
    // The owner moved to another export without running this one: the progress goes.
    fromOwner(snapshot({ sequence: 3, session: 8 }));
    expect(useExportStore.getState().run).toBeNull();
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
    expect(sent).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Cancel Export" }));
    expect(messages()).toEqual([{ type: "cancel", session: 7 }]);
  });

  it("the title bar's close button closes the export in the workspace, then the window", async () => {
    await open();
    fromOwner(snapshot());
    await waitFor(() => expect(win.state.closeRequested).not.toBeNull());
    const preventDefault = vi.fn();
    await act(() => win.state.closeRequested!({ preventDefault }));
    expect(preventDefault).toHaveBeenCalled();
    expect(messages()).toContainEqual({ type: "close", session: 7 });
    expect(win.destroy).toHaveBeenCalledOnce();
  });
});
