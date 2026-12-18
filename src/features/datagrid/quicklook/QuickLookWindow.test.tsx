import { useEffect, useImperativeHandle } from "react";
import { EditorView } from "@codemirror/view";
import { QueryClient } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { pendingRestoreEdits } from "@/features/backup/restoreWorkspaceState";
import { resetRowContexts, setRowContext } from "@/features/commit/rowContext";
import { holdRestoreEdits, releaseRestoreEdits } from "@/features/commit/store";
import { switchDatabase } from "@/features/sidebar/switchDatabase";
import { deleteRows, setCell, undo } from "@/features/staging/model";
import { filterMemoryKey } from "@/features/table-tab/filterMemory";
import {
  rememberColumnLayout,
  resetTableViewMemoryForTests,
} from "@/features/table-tab/tableViewMemory";
import * as unsavedGuard from "@/hooks/useUnsavedGuard";
import { ipc, type ConnectionInfo, type Value } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import * as windowKind from "@/lib/windowKind";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore, windowWork } from "@/stores/tabs";
import type { GridColumn } from "../types";
import type { QuickLookProps } from "./QuickLook";
import * as restoreCell from "./restoreCell";
import { QuickLookWindow } from "./QuickLookWindow";
import {
  checkQuickLookRestoreEdits,
  openQuickLookWindow,
  QuickLookWindowHost,
  trackQuickLookRows,
} from "./QuickLookWindowHost";
import {
  hasEditableQuickLook,
  quickLookContexts,
  type QuickLookWindowContext,
  type QuickLookWindowMessage,
} from "./windowContext";

const approve = vi.hoisted(() =>
  vi.fn<(requestId: string, finish: (id: string, ok: boolean) => void) => void>(),
);
const onCloseRequested = vi.hoisted(() => vi.fn(async () => () => undefined));
const preview = vi.hoisted(() =>
  vi.fn<(loads: Pick<QuickLookProps, "loadFull" | "loadReferenced">) => void>(),
);
const realEditor = vi.hoisted(() => ({ enabled: false }));

vi.mock("@/features/appearance", () => ({ AppearanceHost: () => null }));
vi.mock("@/features/lock/LockHost", () => ({ LockHost: () => null }));
vi.mock("@/features/tabs/UnsavedChangesDialog", () => ({ UnsavedChangesDialog: () => null }));
vi.mock("@/features/settings/crossWindow", () => ({
  useUiStoreFollowsOtherWindows: () => undefined,
}));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  windowsChrome: true,
}));
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({ onCloseRequested }),
}));
vi.mock("./QuickLook", async (importOriginal) => {
  const { QuickLook } = await importOriginal<typeof import("./QuickLook")>();
  function Stub(props: QuickLookProps) {
    const {
      value,
      onSave,
      replacementRequestId,
      onReplacementReady,
      loadFull,
      loadReferenced,
      restoreStatusRef,
    } = props;
    preview({ loadFull, loadReferenced });
    useImperativeHandle(restoreStatusRef, () => () => "clean" as const, []);
    useEffect(() => {
      if (replacementRequestId && onReplacementReady)
        approve(replacementRequestId, onReplacementReady);
    }, [replacementRequestId, onReplacementReady]);
    return (
      <>
        <output>{value.t === "text" ? value.v : ""}</output>
        {onSave && (
          <button onClick={() => void onSave({ t: "text", v: "Staged edit" })}>Save cell</button>
        )}
      </>
    );
  }
  return {
    QuickLook: (props: QuickLookProps) =>
      realEditor.enabled ? <QuickLook {...props} /> : <Stub {...props} />,
  };
});

// CodeMirror measures the native draft selection even when the host's message is asynchronous.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const column: GridColumn = {
  id: "value",
  name: "value",
  kind: "text",
  dataType: "text",
  nullable: true,
  isPk: false,
  hasDefault: false,
  isAutoInc: false,
  editable: true,
  align: "left",
  fk: { schema: null, table: "reference", column: "value" },
};
const table = { schema: "main", name: "items" };
const connectionId = "quick-look-test-connection";
const connection: ConnectionInfo = {
  connectionId,
  profileId: "quick-look-profile",
  name: "Quick Look",
  color: null,
  driver: "postgres",
  serverVersion: "PostgreSQL 17",
  currentDatabase: "app",
  currentUser: "test",
  tunnel: null,
  readOnly: false,
};
const text = (v: string): Value => ({ t: "text", v });
const listeners = new Set<(event: { child: string; message: unknown }) => void>();
const messages: QuickLookWindowMessage[] = [];
let child: string;
let tabId: string;

function deliver(message: QuickLookWindowMessage) {
  listeners.forEach((listener) => listener({ child, message }));
}

function cell(rowNumber: number, value: string): QuickLookWindowContext {
  return {
    tabId,
    connectionId,
    database: connection.currentDatabase,
    table,
    rowKey: `row-${rowNumber}`,
    rowNumber,
    backendKey: null,
    columnIndex: 0,
    columns: [column],
    column,
    value: text(value),
    rowCells: [text(value)],
    original: [text(value)],
    editable: true,
  };
}

function refreshedCell(source: QuickLookWindowContext, value: string): QuickLookWindowContext {
  const current = text(value);
  return { ...source, value: current, rowCells: [current], original: [current] };
}

function holdNativeOpen() {
  const label = child;
  let finish!: () => void;
  vi.mocked(ipc.windows.openQuickLook).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ child: label, reused: false });
      }),
  );
  return () => finish();
}

function beginReplacement(next: QuickLookWindowContext) {
  let result!: ReturnType<typeof openQuickLookWindow>;
  act(() => {
    result = openQuickLookWindow(next);
  });
  return result;
}

beforeEach(() => {
  child = `quick-look-main-${crypto.randomUUID()}`;
  realEditor.enabled = false;
  onCloseRequested.mockClear();
  messages.length = 0;
  preview.mockClear();
  approve.mockReset();
  approve.mockImplementation((id, finish) => finish(id, true));
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useConnectionsStore.getState().add(connection);
  useTableTabsStore.setState({ slices: {} });
  tabId = useTabsStore.getState().openTable(connectionId, table, "table");
  setRowContext(tabId, {
    table,
    columns: [],
    signature: column.name,
    identity: "pk",
    keys: new Map(),
  });
  useTableTabsStore.getState().ensure(tabId);
  vi.spyOn(windowKind, "currentWindowLabel").mockReturnValue(child);
  vi.spyOn(events, "listenWindowEvent").mockImplementation(async (_name, handler) => {
    const listener = handler as (event: { child: string; message: unknown }) => void;
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  });
  vi.spyOn(ipc.windows, "openQuickLook").mockResolvedValue({ child, reused: true });
  vi.spyOn(ipc.windows, "takeQuickLook").mockResolvedValue(cell(1, "First cell"));
  vi.spyOn(ipc.windows, "quickLookMessage").mockImplementation(async (_child, message) => {
    const event = message as QuickLookWindowMessage;
    messages.push(event);
    queueMicrotask(() => deliver(event));
  });
});

afterEach(() => {
  act(() => deliver({ type: "destroyed" }));
  cleanup();
  listeners.clear();
  quickLookContexts.clear();
  resetRowContexts();
  resetTableViewMemoryForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("native Quick Look ownership", () => {
  it("keeps absent document fields typed correctly in the native editor", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const documentColumn = { ...column, kind: "other" as const, fk: undefined };
    const missing: Value = { t: "other", v: { ty: "missing", text: "" } };
    const source = {
      ...cell(1, ""),
      column: documentColumn,
      columns: [documentColumn],
      value: missing,
      rowCells: [missing],
      original: [missing],
      lacksFields: true,
    };
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    const field = await screen.findByRole("textbox", { name: "Value of value" });
    expect(screen.getByText("Missing field")).toBeInTheDocument();
    const view = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "draft" } }));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() =>
      expect(messages.find((event) => event.type === "stage")).toMatchObject({
        value: { t: "other", v: { ty: "other", text: "draft" } },
      }),
    );
  });

  it("asks the current child before Restore even when its dirty notification is delayed", async () => {
    realEditor.enabled = true;
    const dirtyReservation = crypto.randomUUID();
    const cleanReservation = crypto.randomUUID();
    vi.mocked(ipc.windows.quickLookMessage).mockImplementation(async (_child, message) => {
      const event = message as QuickLookWindowMessage;
      messages.push(event);
      if (event.type !== "dirty") queueMicrotask(() => deliver(event));
    });
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const plain = { ...column, fk: undefined };
    const source = { ...cell(1, "First cell"), column: plain, columns: [plain] };
    const reload = vi
      .spyOn(restoreCell, "reloadQuickLookRestoreCell")
      .mockImplementation(async (context) => refreshedCell(context, "Restored value"));
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByRole("textbox", { name: "Value of value" });
    const editor = () =>
      EditorView.findFromDOM(
        screen.getByRole("textbox", { name: "Value of value" }).closest<HTMLElement>(".cm-editor")!,
      )!;
    const type = (value: string) => {
      const current = editor();
      act(() =>
        current.dispatch({ changes: { from: 0, to: current.state.doc.length, insert: value } }),
      );
    };
    const matches = (context: QuickLookWindowContext) => context.database === source.database;
    const release = (reservationId: string) =>
      act(async () => {
        await events.broadcastEvent("restore:reservation-released", { reservationId });
        releaseRestoreEdits(reservationId);
      });

    try {
      type("Draft that has not arrived at the workspace");
      expect(messages).toContainEqual(expect.objectContaining({ type: "dirty", dirty: true }));
      expect(windowWork().some(({ id }) => id === `window:quick-look:${child}`)).toBe(false);
      act(() => void holdRestoreEdits(dirtyReservation, [connectionId]));
      await expect(checkQuickLookRestoreEdits(dirtyReservation, matches)).resolves.toEqual([
        table.name,
      ]);
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "restore-check-result",
          reservationId: dirtyReservation,
          status: "dirty",
        }),
      );
      await release(dirtyReservation);
      expect(reload).not.toHaveBeenCalled();

      fireEvent.click(screen.getByRole("button", { name: "Discard" }));
      act(() => void holdRestoreEdits(cleanReservation, [connectionId]));
      await expect(checkQuickLookRestoreEdits(cleanReservation, matches)).resolves.toEqual([]);
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "restore-check-result",
          reservationId: cleanReservation,
          status: "clean",
        }),
      );
      type("Edit during Restore");
      expect(editor().state.doc.toString()).toBe("First cell");
      expect(screen.getByRole("button", { name: /^Save/ })).toBeDisabled();
      await release(cleanReservation);
      await waitFor(() => expect(editor().state.doc.toString()).toBe("Restored value"));
      expect(reload).toHaveBeenCalledExactlyOnceWith(source, expect.any(AbortSignal));
      type("Edit after Restore");
      expect(editor().state.doc.toString()).toBe("Edit after Restore");
      expect(screen.getByRole("button", { name: /^Save/ })).toBeEnabled();
    } finally {
      await release(dirtyReservation);
      await release(cleanReservation);
    }
  });

  it("keeps a native Quick Look read-only if its open overlaps a Restore hold", async () => {
    render(<QuickLookWindowHost />);
    const source = cell(1, "First cell");
    const reload = vi
      .spyOn(restoreCell, "reloadQuickLookRestoreCell")
      .mockImplementation(async (context) => refreshedCell(context, "Restored first cell"));
    const completeOpen = holdNativeOpen();
    const opening = openQuickLookWindow(source);
    const reservation = crypto.randomUUID();
    act(() => void holdRestoreEdits(reservation, [connectionId]));
    try {
      await expect(
        checkQuickLookRestoreEdits(reservation, (context) => context.database === source.database),
      ).rejects.toThrow("Quick Look");

      completeOpen();
      await expect(opening).resolves.toBe("opened");
      render(<QuickLookWindow />);
      await screen.findByText("First cell");
      expect(screen.queryByRole("button", { name: "Save cell" })).not.toBeInTheDocument();
      expect(quickLookContexts.get(child)?.context.editable).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      act(() => releaseRestoreEdits(reservation));
    }

    await screen.findByText("Restored first cell");
    expect(reload).toHaveBeenCalledExactlyOnceWith(source, expect.any(AbortSignal));
    expect(screen.getByRole("button", { name: "Save cell" })).toBeEnabled();
  });

  it("restarts the cell read after another Restore hold and ignores the earlier result", async () => {
    render(<QuickLookWindowHost />);
    const source = cell(1, "Before Restore");
    const first = crypto.randomUUID();
    const second = crypto.randomUUID();
    const reads: Array<{
      signal?: AbortSignal;
      finish: (context: QuickLookWindowContext) => void;
    }> = [];
    const reload = vi
      .spyOn(restoreCell, "reloadQuickLookRestoreCell")
      .mockImplementation(
        (_context, signal) => new Promise((finish) => reads.push({ signal, finish })),
      );
    act(() => void holdRestoreEdits(first, [connectionId]));
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("Before Restore");

    try {
      act(() => releaseRestoreEdits(first));
      await waitFor(() => expect(reload).toHaveBeenCalledOnce());
      act(() => void holdRestoreEdits(second, [connectionId]));
      expect(reads[0]!.signal?.aborted).toBe(true);
      expect(screen.queryByRole("button", { name: "Save cell" })).not.toBeInTheDocument();
      act(() => releaseRestoreEdits(second));
      await waitFor(() => expect(reload).toHaveBeenCalledTimes(2));
      await act(async () => reads[1]!.finish(refreshedCell(source, "Second Restore value")));
      expect(await screen.findByText("Second Restore value")).toBeInTheDocument();

      await act(async () => reads[0]!.finish(refreshedCell(source, "Superseded read")));
      expect(screen.queryByText("Superseded read")).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: "Save cell" })).toBeEnabled();
      expect(messages.filter((event) => event.type === "restore-refresh")).toHaveLength(1);
    } finally {
      act(() => {
        releaseRestoreEdits(first);
        releaseRestoreEdits(second);
      });
    }
  });

  it.each([false, true])(
    "rechecks a recovered original before Save when the grid still has stale rows (changed: %s)",
    async (changed) => {
      realEditor.enabled = true;
      render(<QuickLookWindowHost />);
      const plain = { ...column, fk: undefined };
      const source = { ...cell(1, "Before Restore"), column: plain, columns: [plain] };
      const fresh = refreshedCell(source, "Restored value");
      setRowContext(tabId, {
        table,
        columns: [],
        identity: "pk",
        signature: column.name,
        keys: new Map(),
        originals: new Map([[source.rowKey, source.rowCells]]),
      });
      const reload = vi
        .spyOn(restoreCell, "reloadQuickLookRestoreCell")
        .mockResolvedValueOnce(fresh)
        .mockResolvedValueOnce(changed ? refreshedCell(source, "Changed again") : fresh);
      const reservationId = crypto.randomUUID();
      act(() => void holdRestoreEdits(reservationId, [connectionId]));
      vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
      await openQuickLookWindow(source);
      render(<QuickLookWindow />);
      await screen.findByRole("textbox", { name: "Value of value" });
      act(() => releaseRestoreEdits(reservationId));
      await screen.findByText("Restored value");

      const field = screen.getByRole("textbox", { name: "Value of value" });
      const editor = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
      act(() =>
        editor.dispatch({
          changes: { from: 0, to: editor.state.doc.length, insert: "Staged edit" },
        }),
      );
      fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
      await waitFor(() =>
        expect(messages.some((event) => event.type === "stage-result")).toBe(true),
      );
      if (changed) {
        expect(await screen.findByRole("alert")).toHaveTextContent("The workspace value changed");
        expect(editor.state.doc.toString()).toBe("Staged edit");
      }
      expect(reload).toHaveBeenCalledTimes(2);
      const staged = useTableTabsStore.getState().slices[tabId]?.staging.changes.get(source.rowKey);
      expect(staged?.patch.get(0)).toEqual(changed ? undefined : text("Staged edit"));
      expect(messages).toContainEqual(
        expect.objectContaining({
          type: "stage-result",
          ok: !changed,
          ...(changed ? { cellChanged: true } : {}),
        }),
      );
    },
  );

  it("rejects an interrupted Restore check and keeps its reloaded child read-only", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const source = cell(1, "First cell");
    const reload = vi.spyOn(restoreCell, "reloadQuickLookRestoreCell").mockResolvedValue(null);
    await openQuickLookWindow(source);
    const first = render(<QuickLookWindow />);
    await screen.findByText("First cell");

    const reservationId = crypto.randomUUID();
    act(() => void holdRestoreEdits(reservationId, [connectionId]));
    // Hold the check so the old child can finish only after the owner tests the reply identity.
    vi.mocked(ipc.windows.quickLookMessage).mockImplementation(async (_child, message) => {
      const event = message as QuickLookWindowMessage;
      messages.push(event);
      if (event.type !== "restore-check") queueMicrotask(() => deliver(event));
    });

    try {
      const checking = checkQuickLookRestoreEdits(reservationId, () => true);
      const result = expect(checking).rejects.toThrow("Quick Look");
      const request = messages.find((event) => event.type === "restore-check")!;
      const clean = { ...request, type: "restore-check-result", status: "clean" } as const;
      act(() => {
        deliver({ ...clean, reservationId: "different-reservation" });
        deliver({ ...clean, requestId: "previous-check" });
        deliver({ ...clean, contextId: "previous-cell" });
      });
      first.unmount();
      render(<QuickLookWindow />);
      await screen.findByText("First cell");
      act(() => deliver(clean));
      await result;
      expect(screen.queryByRole("button", { name: "Save cell" })).not.toBeInTheDocument();
      expect(quickLookContexts.get(child)?.context.editable).toBe(false);
    } finally {
      act(() => releaseRestoreEdits(reservationId));
    }

    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(messages).toContainEqual(
        expect.objectContaining({ type: "restore-refresh", snapshot: null }),
      ),
    );
    expect(quickLookContexts.get(child)?.context.editable).toBe(false);
    expect(screen.queryByRole("button", { name: "Save cell" })).not.toBeInTheDocument();
    await expect(openQuickLookWindow(cell(2, "Second cell"))).resolves.toBe("opened");
    await screen.findByText("Second cell");
    expect(screen.getByRole("button", { name: "Save cell" })).toBeEnabled();
  });

  it("keeps the previous cell when an accepted replacement overlaps a Restore hold", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const source = cell(1, "First cell");
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    approve.mockImplementation(() => undefined);
    const replacement = beginReplacement(cell(2, "Second cell"));
    await waitFor(() => expect(approve).toHaveBeenCalledOnce());

    const reservationId = crypto.randomUUID();
    act(() => void holdRestoreEdits(reservationId, [connectionId]));
    try {
      await expect(checkQuickLookRestoreEdits(reservationId, () => true)).rejects.toThrow(
        "Quick Look",
      );
      const [requestId, finish] = approve.mock.calls[0]!;
      act(() => finish(requestId, true));
      await expect(replacement).resolves.toBe("blocked");
      expect(screen.getByText("First cell")).toBeInTheDocument();
      expect(screen.queryByText("Second cell")).not.toBeInTheDocument();
    } finally {
      act(() => releaseRestoreEdits(reservationId));
    }
  });

  it("blocks Restore on the originating table while a detached editor has an unstaged draft", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const plain = { ...column, fk: undefined };
    await openQuickLookWindow({ ...cell(1, "First cell"), column: plain, columns: [plain] });
    const detached = render(<QuickLookWindow />);
    const field = await screen.findByRole("textbox", { name: "Value of value" });
    const editor = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
    const type = (value: string) =>
      act(() =>
        editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } }),
      );
    const pending = (database = connection.currentDatabase!) =>
      pendingRestoreEdits({ connectionIds: [connectionId] }, database);
    const ownerDraft = () => windowWork().find(({ id }) => id === `window:quick-look:${child}`);

    expect(pending()).toEqual([]);
    type("Draft from separate Quick Look");
    await waitFor(() => expect(ownerDraft()).toMatchObject({ title: "Edit of value", count: 1 }));
    expect(useTableTabsStore.getState().slices[tabId]?.staging.changes.size).toBe(0);
    expect(pending()).toEqual([table.name]);
    expect(pending("other_database")).toEqual([]);

    const dirty = messages.find((event) => event.type === "dirty" && event.dirty)!;
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(ownerDraft()).toBeUndefined());
    expect(pending()).toEqual([]);
    act(() => deliver(dirty));
    expect(pending()).toEqual([]);

    const clean = messages.filter((event) => event.type === "dirty" && !event.dirty).at(-1)!;
    type("New draft");
    await waitFor(() => expect(pending()).toEqual([table.name]));
    act(() => deliver(clean));
    expect(pending()).toEqual([table.name]);
    detached.unmount();
    act(() => deliver({ type: "destroyed" }));
    expect(pending()).toEqual([]);
  });

  it("updates the row label without replacing a draft, and ignores obsolete positions", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const plain = { ...column, fk: undefined };
    const source = { ...cell(1, "First cell"), column: plain, columns: [plain] };
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    const field = await screen.findByRole("textbox", { name: "Value of value" });
    const editor = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
    expect(screen.getByText("text · row 1")).toBeInTheDocument();
    const draft = "Draft of the first record";
    act(() =>
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: draft },
        selection: { anchor: 2, head: 5 },
      }),
    );
    let stop = () => {};
    const rows = (...keys: string[]) =>
      act(async () => {
        stop();
        stop = trackQuickLookRows(
          source,
          keys.map((key) => ({ key })),
        );
      });
    try {
      await rows("row-2", "row-3", "row-4", source.rowKey);
      expect(await screen.findByText("text · row 4")).toBeInTheDocument();
      const earlier = messages.find((event) => event.type === "row-position")!;
      await rows("row-2", "row-3", "row-4");
      expect(screen.queryByText(/text · row /)).not.toBeInTheDocument();

      act(() => {
        deliver(earlier);
        deliver({
          ...earlier,
          rendererId: "obsolete-renderer",
          position: { rowNumber: 10, revision: 3 },
        });
        deliver({
          ...earlier,
          contextId: "replaced-cell",
          position: { rowNumber: 20, revision: 3 },
        });
      });
      expect(screen.queryByText(/text · row /)).not.toBeInTheDocument();
      await rows("row-3", source.rowKey, "row-4");
      expect(await screen.findByText("text · row 2")).toBeInTheDocument();

      expect(screen.getByRole("textbox", { name: "Value of value" })).toBe(field);
      expect(editor.state.doc.toString()).toBe(draft);
      expect(editor.state.selection.main).toMatchObject({ from: 2, to: 5 });
      expect(messages.filter((event) => event.type === "context")).toHaveLength(1);
      fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
      await waitFor(() =>
        expect(
          useTableTabsStore
            .getState()
            .slices[tabId]?.staging.changes.get(source.rowKey)
            ?.patch.get(0),
        ).toEqual(text(draft)),
      );
    } finally {
      stop();
    }
  });

  it("supplies the latest position when the page changes during the native open handshake", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    const source = { ...cell(1, "First cell"), editable: false };
    const finishOpen = holdNativeOpen();
    const opening = openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await waitFor(() =>
      expect(messages.some((event) => event.type === "context-request")).toBe(true),
    );
    const stop = trackQuickLookRows(source, [{ key: "row-2" }, { key: source.rowKey }]);
    try {
      finishOpen();
      await expect(opening).resolves.toBe("opened");
      expect(await screen.findByText("text · row 2")).toBeInTheDocument();
      expect(screen.queryByText("text · row 1")).not.toBeInTheDocument();
    } finally {
      stop();
    }
  });

  it("does not take a matching row's position from a replacement connection", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const plain = { ...column, fk: undefined };
    const source = { ...cell(1, "Original value"), column: plain, columns: [plain] };
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    const field = await screen.findByRole("textbox", { name: "Value of value" });
    const editor = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
    expect(screen.getByText("text · row 1")).toBeInTheDocument();
    const replacement = "replacement-quick-look-connection";
    let stop: (() => void) | undefined;
    try {
      await act(async () => {
        useConnectionsStore.getState().add({ ...connection, connectionId: replacement });
        useTabsStore.getState().retargetConnection(connectionId, replacement);
        stop = trackQuickLookRows({ ...source, connectionId: replacement }, [
          { key: "row-2" },
          { key: source.rowKey },
        ]);
      });
      expect(screen.queryByText(/text · row /)).not.toBeInTheDocument();
      expect(editor.state.doc.toString()).toBe("Original value");
      expect(quickLookContexts.get(child)?.context).toBe(source);
    } finally {
      stop?.();
    }
  });

  it("routes Escape through the close guard when the native window body has focus", () => {
    const requestClose = vi.spyOn(unsavedGuard, "requestWindowClose").mockResolvedValue(true);
    render(<QuickLookWindow />);

    fireEvent.keyDown(document.body, { key: "Escape", isComposing: true });
    fireEvent.keyDown(document.body, { key: "Escape", repeat: true });
    expect(requestClose).not.toHaveBeenCalled();

    expect(fireEvent.keyDown(document.body, { key: "Escape" })).toBe(false);
    expect(requestClose).toHaveBeenCalledExactlyOnceWith();
  });

  it.each([false, true])(
    "requests quit once on Windows Ctrl+Q with dirty state %s",
    async (dirty) => {
      vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label: child } } });
      const requestQuit = vi.spyOn(ipc.app, "requestQuit").mockResolvedValue(undefined);
      vi.spyOn(events, "listenEvent").mockResolvedValue(() => undefined);
      const reportUnsaved = vi.spyOn(ipc.app, "setUnsaved").mockResolvedValue(undefined);
      if (dirty) {
        const queryId = useTabsStore.getState().newQuery(connectionId);
        useTabsStore.getState().setDirty(queryId, true);
      }
      const view = render(<QuickLookWindow />);
      await waitFor(() => expect(reportUnsaved).toHaveBeenCalledWith(dirty));
      if (dirty) await waitFor(() => expect(onCloseRequested).toHaveBeenCalledOnce());

      const key = { code: "KeyQ", key: "q", ctrlKey: true };
      expect(fireEvent.keyDown(document.body, key)).toBe(false);
      expect(requestQuit).toHaveBeenCalledExactlyOnceWith();

      view.unmount();
      expect(fireEvent.keyDown(document.body, key)).toBe(true);
      expect(requestQuit).toHaveBeenCalledOnce();
    },
  );

  it("restores the accepted cell after reload and rejects stale stage and FK messages", async () => {
    render(<QuickLookWindowHost />);
    const finishOpen = holdNativeOpen();
    const opening = openQuickLookWindow(cell(1, "First cell"));
    const first = render(<QuickLookWindow />);
    await waitFor(() =>
      expect(messages.some((event) => event.type === "context-request")).toBe(true),
    );
    expect(screen.queryByText("First cell")).not.toBeInTheDocument();
    finishOpen();
    await expect(opening).resolves.toBe("opened");
    await screen.findByText("First cell");
    const firstReady = messages.find((event) => event.type === "ready")!;

    const replacing = beginReplacement(cell(2, "Second cell"));
    await screen.findByText("Second cell");
    await expect(replacing).resolves.toBe("opened");
    first.unmount();
    const second = render(<QuickLookWindow />);
    await screen.findByText("Second cell");
    const currentReady = messages.filter((event) => event.type === "ready").at(-1)!;
    const staleContext = { rendererId: currentReady.rendererId, contextId: firstReady.contextId };
    const staleMount = { rendererId: firstReady.rendererId, contextId: currentReady.contextId };
    const staging = () => useTableTabsStore.getState().slices[tabId]?.staging.changes;
    act(() => {
      deliver({ type: "context-request", rendererId: firstReady.rendererId });
      for (const [index, target] of [staleContext, staleMount].entries()) {
        deliver({
          type: "stage",
          ...target,
          requestId: `stale-${index}`,
          value: text("Wrong row"),
        });
        deliver({ type: "open-referenced", ...target, value: text("Wrong target") });
      }
    });
    expect(staging()?.size).toBe(0);
    expect(useTabsStore.getState().tabs).toHaveLength(1);

    fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
    await waitFor(() => expect(staging()?.get("row-2")?.patch.get(0)).toEqual(text("Staged edit")));
    expect(staging()?.has("row-1")).toBe(false);
    second.unmount();
    render(<QuickLookWindow />);
    await screen.findByText("Staged edit");
  });

  it.each(["cell", "column"] as const)(
    "opens a read-only %s for viewing and restores Save when the same window opens an editable cell",
    async (readOnly) => {
      render(<QuickLookWindowHost />);
      vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
      const first = cell(1, "Read-only value");
      if (readOnly === "cell") first.editable = false;
      else {
        first.column = { ...first.column, editable: false };
        first.columns = [first.column];
      }
      await expect(openQuickLookWindow(first)).resolves.toBe("opened");
      render(<QuickLookWindow />);
      await screen.findByText("Read-only value");
      expect(screen.queryByRole("button", { name: "Save cell" })).not.toBeInTheDocument();

      const replacing = beginReplacement(cell(2, "Writable value"));
      await screen.findByText("Writable value");
      await expect(replacing).resolves.toBe("opened");
      fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
      const changes = () => useTableTabsStore.getState().slices[tabId]!.staging.changes;
      await waitFor(() =>
        expect(changes().get("row-2")?.patch.get(0)).toEqual(text("Staged edit")),
      );
      expect(changes().has("row-1")).toBe(false);
    },
  );

  it.each(["closed", "reconnected"] as const)(
    "keeps Quick Look from opening a reference after its source tab was %s",
    async (sourceChange) => {
      render(<QuickLookWindowHost />);
      vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
      await openQuickLookWindow(cell(1, "First cell"));
      render(<QuickLookWindow />);
      await screen.findByText("First cell");
      const ready = messages.find((event) => event.type === "ready")!;
      const openReference = () =>
        act(() =>
          deliver({
            type: "open-referenced",
            rendererId: ready.rendererId,
            contextId: ready.contextId,
            value: text("Reference key"),
          }),
        );
      openReference();
      expect(useTabsStore.getState().tabs).toMatchObject([
        { id: tabId, connectionId },
        { kind: "table", connectionId, table: { schema: "main", name: "reference" } },
      ]);

      act(() => {
        if (sourceChange === "closed") useTabsStore.getState().forceClose([tabId]);
        else useTabsStore.getState().retargetConnection(connectionId, "reconnected");
      });
      const surviving = useTabsStore.getState().tabs;
      const slices = useTableTabsStore.getState().slices;
      openReference();
      expect(useTabsStore.getState().tabs).toEqual(surviving);
      expect(useTableTabsStore.getState().slices).toBe(slices);
    },
  );

  it("opens a native Quick Look reference with the target table's saved layout", async () => {
    const target = { schema: "main", name: "reference" };
    const key = filterMemoryKey(connection.profileId, connection.currentDatabase, target);
    const layout = { widths: { value: 240 }, order: ["value", "id"], hidden: ["notes"] };
    rememberColumnLayout(key, layout);
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await openQuickLookWindow(cell(1, "First cell"));
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const ready = messages.find((event) => event.type === "ready")!;

    act(() =>
      deliver({
        type: "open-referenced",
        rendererId: ready.rendererId,
        contextId: ready.contextId,
        value: text("Reference key"),
      }),
    );
    const { tabs, activeId } = useTabsStore.getState();
    expect(tabs.find((tab) => tab.id === activeId)).toMatchObject({
      kind: "table",
      connectionId,
      table: target,
    });
    expect(useTableTabsStore.getState().slices[activeId!]).toMatchObject({
      columnState: layout,
      filters: [{ column: "value", op: "eq", value: "Reference key", enabled: true }],
      conjunction: "and",
      filtersVisible: true,
      offset: 0,
    });
  });

  it("refuses a detached edit while the owner has marked its row deleted", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const source = cell(1, "First cell");
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const staging = () => useTableTabsStore.getState().slices[tabId]!.staging;
    act(() =>
      useTableTabsStore.getState().update(tabId, (state) => ({
        staging: deleteRows(state.staging, [
          { rowKey: source.rowKey, original: source.original ?? undefined },
        ]),
      })),
    );
    const deleted = staging();
    expect(deleted.changes.get(source.rowKey)?.status).toBe("deleted");

    fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
    await waitFor(() => expect(messages.some((event) => event.type === "stage-result")).toBe(true));
    expect(messages.find((event) => event.type === "stage-result")).toMatchObject({ ok: false });
    expect(staging()).toBe(deleted);
    expect(quickLookContexts.get(child)?.context.value).toEqual(source.value);

    act(() =>
      useTableTabsStore.getState().update(tabId, (state) => ({ staging: undo(state.staging) })),
    );
    fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
    await waitFor(() =>
      expect(staging().changes.get(source.rowKey)?.patch.get(0)).toEqual(text("Staged edit")),
    );
    expect(messages.filter((event) => event.type === "stage-result").at(-1)).toMatchObject({
      ok: true,
    });
  });

  it("preserves the detached draft when Save conflicts with a newer edit in the owner", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const plain = { ...column, fk: undefined };
    const source = { ...cell(1, "First cell"), column: plain, columns: [plain] };
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    const field = await screen.findByRole("textbox", { name: "Value of value" });
    const editor = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
    const draft = "Detached draft";
    act(() =>
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: draft } }),
    );

    const store = useTableTabsStore.getState();
    const newer = text("Newer grid edit");
    act(() =>
      store.update(tabId, (s) => ({
        staging: setCell(s.staging, source.rowKey, source.columnIndex, newer, source.rowCells),
      })),
    );
    const current = () => useTableTabsStore.getState().slices[tabId]!.staging;
    const ownerStaging = current();

    const save = screen.getByRole("button", { name: /^Save/ });
    fireEvent.click(save);
    await waitFor(() => expect(messages.some((event) => event.type === "stage-result")).toBe(true));
    expect(messages.find((event) => event.type === "stage-result")).toMatchObject({
      ok: false,
      cellChanged: true,
    });
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "The workspace value changed. Copy your draft before reopening Quick Look.",
    );
    expect(editor.state.doc.toString()).toBe(draft);
    expect(save).toBeEnabled();
    expect(current()).toBe(ownerStaging);
    expect(current().changes.get(source.rowKey)?.patch.get(source.columnIndex)).toEqual(newer);
    expect(quickLookContexts.get(child)?.context.value).toEqual(source.value);
  });

  it.each([
    ["stages a new value", "First cell", "Draft from the window"],
    ["restores the original value", "Prior staged value", "First cell"],
  ])(
    "reopens the same cell with the acknowledged value when native reuse %s",
    async (_action, shown, draft) => {
      realEditor.enabled = true;
      render(<QuickLookWindowHost />);
      vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
      const plain = { ...column, fk: undefined };
      const original = [text("First cell")];
      const source = { ...cell(1, shown), column: plain, columns: [plain], original };
      const priorPatch = shown === "First cell" ? undefined : text(shown);
      if (priorPatch)
        useTableTabsStore.getState().update(tabId, (s) => ({
          staging: setCell(s.staging, source.rowKey, 0, priorPatch, original),
        }));
      await openQuickLookWindow(source);
      render(<QuickLookWindow />);
      const editor = () => {
        const field = screen.getByRole("textbox", { name: "Value of value" });
        return EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
      };
      await screen.findByRole("textbox", { name: "Value of value" });
      const edit = (insert: string) => {
        const view = editor();
        act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert } }));
      };
      const stagedValue = () =>
        useTableTabsStore
          .getState()
          .slices[tabId]?.staging.changes.get(source.rowKey)
          ?.patch.get(0);
      edit(draft);

      // The owner still shows the previous value when the new Open in Window request starts.
      expect(stagedValue()).toEqual(priorPatch);
      const replacing = beginReplacement({ ...source });
      await waitFor(() =>
        expect(messages.filter((event) => event.type === "ready")).toHaveLength(2),
      );
      await expect(replacing).resolves.toBe("opened");
      expect(stagedValue()).toEqual(priorPatch ? undefined : text(draft));
      await screen.findByRole("textbox", { name: "Value of value" });
      expect(editor().state.doc.toString()).toBe(draft);

      edit("Second draft from the window");
      fireEvent.click(screen.getByRole("button", { name: /^Save/ }));
      await waitFor(() => expect(stagedValue()).toEqual(text("Second draft from the window")));
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    },
  );

  it("rejects a detached edit after the refreshed cell leaves the loaded page", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const source = cell(1, "First cell");
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    await waitFor(() => expect(messages.some((event) => event.type === "ready")).toBe(true));
    const { rendererId, contextId } = messages.find((event) => event.type === "ready")!;

    const refreshed = {
      table,
      columns: [],
      signature: column.name,
      identity: "pk" as const,
      keys: new Map(),
      originals: new Map([[source.rowKey, [text("Newer stored value")]]]),
    };
    setRowContext(tabId, refreshed);
    setRowContext(tabId, { ...refreshed, originals: new Map() }, new Set([source.rowKey]));
    const current = () => useTableTabsStore.getState().slices[tabId]!.staging;
    const ownerStaging = current();
    const requestId = crypto.randomUUID();
    act(() =>
      deliver({ type: "stage", rendererId, contextId, requestId, value: text("Staged edit") }),
    );

    expect(
      messages.find((event) => event.type === "stage-result" && event.requestId === requestId),
    ).toMatchObject({ ok: false, cellChanged: true });
    expect(current()).toBe(ownerStaging);
  });

  it("rejects a prior page shape and stages a fresh Quick Look edit without stale undo history", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const source = { ...cell(1, "First cell"), rowShape: "previous type" };
    const setContext = (shape: string) =>
      setRowContext(tabId, {
        connectionId,
        table,
        columns: [],
        signature: column.name,
        shape,
        identity: "pk",
        keys: new Map(),
      });
    setContext(source.rowShape);
    const store = useTableTabsStore.getState();
    const slice = () => useTableTabsStore.getState().slices[tabId]!;
    act(() =>
      store.update(tabId, ({ staging }) => ({
        staging: setCell(
          setCell(staging, source.rowKey, 0, text("Old edit"), source.rowCells),
          source.rowKey,
          0,
          source.value,
          source.rowCells,
        ),
        stagedOn: column.name,
        stagedShape: source.rowShape,
      })),
    );
    expect(slice().staging.changes.size).toBe(0);
    expect(slice().staging.undo).toHaveLength(2);

    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    await waitFor(() => expect(messages.some((event) => event.type === "ready")).toBe(true));
    const { rendererId, contextId } = messages.find((event) => event.type === "ready")!;
    const newShape = "replacement type";
    setContext(newShape);
    const before = slice().staging;
    act(() =>
      deliver({
        type: "stage",
        requestId: "previous-page-save",
        rendererId,
        contextId,
        value: text("Staged edit"),
      }),
    );
    expect(messages.find((event) => event.type === "stage-result")).toMatchObject({
      ok: false,
      cellChanged: true,
    });
    expect(slice().staging).toBe(before);

    const replacing = beginReplacement({ ...source, rowShape: newShape });
    await waitFor(() => expect(quickLookContexts.get(child)?.context.rowShape).toBe(newShape));
    await expect(replacing).resolves.toBe("opened");
    fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
    await waitFor(() => expect(slice().stagedShape).toBe(newShape));
    expect(slice().staging.changes.get(source.rowKey)?.patch.get(0)).toEqual(text("Staged edit"));
    expect(slice().staging.undo).toHaveLength(1);
  });

  it("allows successive detached saves after the owner edits a different column of the same row", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const neighbor = { ...column, id: "note", name: "note" };
    const original = [text("First cell"), text("Original note")];
    const source = {
      ...cell(1, "First cell"),
      columns: [column, neighbor],
      rowCells: original,
      original,
    };
    setRowContext(tabId, {
      table,
      columns: [],
      signature: source.columns.map((item) => item.name).join("\u0000"),
      identity: "pk",
      keys: new Map(),
    });
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    await waitFor(() => expect(messages.some((event) => event.type === "ready")).toBe(true));
    const { rendererId, contextId } = messages.find((event) => event.type === "ready")!;

    const store = useTableTabsStore.getState();
    const other = text("Newer note");
    act(() =>
      store.update(tabId, (s) => ({
        staging: setCell(s.staging, source.rowKey, 1, other, original),
      })),
    );
    const save = (value: string) => {
      const requestId = crypto.randomUUID();
      act(() => deliver({ type: "stage", rendererId, contextId, requestId, value: text(value) }));
      expect(
        messages.find((event) => event.type === "stage-result" && event.requestId === requestId),
      ).toMatchObject({ ok: true });
      const staged = useTableTabsStore.getState().slices[tabId]!.staging.changes.get(source.rowKey);
      expect(staged?.patch).toEqual(
        new Map([
          [1, other],
          [0, text(value)],
        ]),
      );
      expect(quickLookContexts.get(child)?.context.value).toEqual(text(value));
    };
    save("First detached save");
    save("Second detached save");
  });

  it("keeps detached edits and reference navigation on hold during an in-place database switch", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const source = cell(1, "First cell");
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const ready = messages.find((event) => event.type === "ready")!;
    const openReference = () =>
      act(() =>
        deliver({
          type: "open-referenced",
          rendererId: ready.rendererId,
          contextId: ready.contextId,
          value: text("Reference key"),
        }),
      );
    const staging = () => useTableTabsStore.getState().slices[tabId]!.staging.changes;
    const stageReplies = () => messages.filter((event) => event.type === "stage-result");
    let fail!: (error: Error) => void;
    const held = new Promise<ConnectionInfo>((_, reject) => {
      fail = reject;
    });
    const swap = vi.spyOn(ipc.connections, "switchDatabase").mockReturnValueOnce(held);
    let switching!: Promise<boolean>;
    act(() => {
      switching = switchDatabase(new QueryClient(), connectionId, "shop");
    });
    try {
      await waitFor(() => expect(swap).toHaveBeenCalledExactlyOnceWith(connectionId, "shop"));
      expect(useConnectionsStore.getState().byId[connectionId]?.switchingDatabase).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
      openReference();
      await waitFor(() => expect(stageReplies()).toHaveLength(1));
      expect({
        acknowledged: stageReplies()[0]?.ok,
        stagedRows: staging().size,
        openTabs: useTabsStore.getState().tabs.length,
      }).toEqual({ acknowledged: false, stagedRows: 0, openTabs: 1 });
      expect(quickLookContexts.get(child)?.context.value).toEqual(source.value);
    } finally {
      await act(async () => {
        fail(new Error("Database unavailable"));
        await switching;
      });
    }
    await expect(switching).resolves.toBe(false);
    expect(useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase).toBe("app");
    fireEvent.click(screen.getByRole("button", { name: "Save cell" }));
    openReference();
    await waitFor(() => expect(stageReplies()).toHaveLength(2));
    expect(stageReplies()[1]).toMatchObject({ ok: true });
    expect(staging().get(source.rowKey)?.patch.get(0)).toEqual(text("Staged edit"));
    expect(useTabsStore.getState().tabs).toHaveLength(2);
  });

  it.each(["full value", "referenced row"] as const)(
    "keeps the %s read bound to the original database after switching the connection",
    async (kind) => {
      const requestedValue = (options?: { databaseTarget?: { database: string | null } }) => {
        const database = useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase;
        if (options?.databaseTarget && options.databaseTarget.database !== database)
          throw new Error("The database changed. Reopen Quick Look to load this value.");
        return text(database === "app" ? "Value on app" : "Different value on shop");
      };
      const fetchCell = vi
        .spyOn(ipc.browse, "cell")
        .mockImplementation(async (_connection, _table, _key, _column, opts) =>
          requestedValue(opts),
        );
      const browse = vi
        .spyOn(ipc.browse, "rows")
        .mockImplementation(async (_connection, req, opts) => ({
          columns: [],
          rows: [[requestedValue(opts)]],
          pkColumns: ["id"],
          identity: "pk",
          rowIds: null,
          offset: req.offset,
          limit: req.limit,
          sql: "",
          durationMs: 0,
        }));
      render(<QuickLookWindowHost />);
      vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
      const source = {
        ...cell(1, "First cell"),
        backendKey: { kind: "pk", value: { id: { t: "int", v: 1 } } } as const,
      };
      await openQuickLookWindow(source);
      render(<QuickLookWindow />);
      await screen.findByText("First cell");
      const loads = preview.mock.calls.at(-1)![0];
      const stagedKey = text("Staged key");
      const read = () =>
        kind === "full value"
          ? loads.loadFull!(new AbortController().signal)
          : loads.loadReferenced!(stagedKey).then((result) => result.rows[0]?.[0]);
      await expect(read()).resolves.toEqual(text("Value on app"));
      if (kind === "referenced row")
        expect(browse.mock.calls[0]?.[1].filter?.items).toEqual([
          { kind: "condition", column: "value", op: "eq", values: [stagedKey] },
        ]);

      vi.spyOn(ipc.connections, "switchDatabase").mockResolvedValueOnce({
        ...connection,
        currentDatabase: "shop",
      });
      await act(async () => {
        await expect(switchDatabase(new QueryClient(), connectionId, "shop")).resolves.toBe(true);
      });
      expect(useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase).toBe("shop");
      expect(screen.getByText("First cell")).toBeInTheDocument();
      await expect(read()).rejects.toThrow("The database changed");
      const callOptions =
        kind === "full value" ? fetchCell.mock.calls.at(-1)?.[4] : browse.mock.calls.at(-1)?.[2];
      expect(callOptions).toMatchObject({ databaseTarget: { database: "app" } });
    },
  );

  it("drops a full-value reply when Quick Look has already adopted a different cell", async () => {
    let finishRead!: (value: Value) => void;
    const held = new Promise<Value>((resolve) => {
      finishRead = resolve;
    });
    const fetch = vi.spyOn(ipc.browse, "cell").mockReturnValueOnce(held);
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await openQuickLookWindow({
      ...cell(1, "First cell"),
      backendKey: { kind: "pk", value: { id: { t: "int", v: 1 } } },
    });
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const old = preview.mock.calls.at(-1)![0];
    const reading = old.loadFull!(new AbortController().signal);
    const canceled = expect(reading).rejects.toMatchObject({ code: "CANCELLED" });
    await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const replacement = beginReplacement(cell(2, "Second cell"));
    await screen.findByText("Second cell");
    await expect(replacement).resolves.toBe("opened");

    finishRead(text("Full value of first cell"));
    await canceled;
    await expect(old.loadFull!(new AbortController().signal)).rejects.toMatchObject({
      code: "CANCELLED",
    });
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("can reopen after the child closes before the native open result arrives", async () => {
    render(<QuickLookWindowHost />);
    const finishOpen = holdNativeOpen();
    const opening = openQuickLookWindow(cell(1, "First cell"));
    const closedChild = child;
    act(() => {
      deliver({ type: "context-request", rendererId: "closing-renderer" });
      deliver({ type: "destroyed" });
    });
    expect(quickLookContexts.has(closedChild)).toBe(false);
    expect(hasEditableQuickLook(tabId)).toBe(false);

    child = `quick-look-main-${crypto.randomUUID()}`;
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await expect(openQuickLookWindow(cell(2, "Second cell"))).resolves.toBe("opened");
    finishOpen();
    await expect(opening).resolves.toBe("blocked");
    expect(quickLookContexts.get(child)?.context.value).toEqual(text("Second cell"));
    expect(quickLookContexts.has(closedChild)).toBe(false);
  });

  it("closes a canceled preview's new child before opening the next preview", async () => {
    render(<QuickLookWindowHost />);
    const finishOpen = holdNativeOpen();
    const canceledChild = child;
    let current = true;
    const first = openQuickLookWindow(cell(1, "Canceled cell"), () => current);
    current = false;
    child = `quick-look-main-${crypto.randomUUID()}`;
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    let finishClose!: () => void;
    const closing = new Promise<void>((resolve) => (finishClose = resolve));
    const close = vi.spyOn(ipc.windows, "closeQuickLook").mockReturnValue(closing);
    const second = openQuickLookWindow(cell(2, "Second cell"));
    try {
      expect(ipc.windows.openQuickLook).toHaveBeenCalledOnce();
      finishOpen();
      await waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(canceledChild));
      expect(ipc.windows.openQuickLook).toHaveBeenCalledOnce();
      expect(quickLookContexts.has(canceledChild)).toBe(false);

      finishClose();
      await expect(first).resolves.toBe("blocked");
      await expect(second).resolves.toBe("opened");
      expect(quickLookContexts.get(child)?.context.value).toEqual(text("Second cell"));
      expect(close).toHaveBeenCalledOnce();
    } finally {
      finishOpen();
      finishClose();
      await Promise.all([first, second]);
    }
  });

  it("leaves an existing child alone if its new source closes before native open returns", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await openQuickLookWindow(cell(1, "First cell"));
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const close = vi.spyOn(ipc.windows, "closeQuickLook").mockResolvedValue(undefined);
    let finishOpen!: () => void;
    vi.mocked(ipc.windows.openQuickLook).mockImplementationOnce(
      () => new Promise((resolve) => (finishOpen = () => resolve({ child, reused: true }))),
    );
    let current = true;
    const replacement = openQuickLookWindow(cell(2, "Canceled cell"), () => current);
    current = false;
    finishOpen();

    await expect(replacement).resolves.toBe("blocked");
    expect(messages.some((message) => message.type === "replace")).toBe(false);
    expect(close).not.toHaveBeenCalled();
    expect(screen.getByText("First cell")).toBeInTheDocument();
  });

  it("reports a blocked replacement and lets the same child retry after discarding its invalid draft", async () => {
    realEditor.enabled = true;
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    const integer: GridColumn = { ...column, kind: "int", dataType: "integer", fk: undefined };
    const value: Value = { t: "int", v: 41 };
    const source = {
      ...cell(1, "First cell"),
      column: integer,
      columns: [integer],
      value,
      original: [value],
      rowCells: [value],
    };
    await openQuickLookWindow(source);
    render(<QuickLookWindow />);
    const field = await screen.findByRole("textbox", { name: "Value of value" });
    const editor = EditorView.findFromDOM(field.closest<HTMLElement>(".cm-editor")!)!;
    const previous = quickLookContexts.get(child);
    const closeWindow = vi.spyOn(ipc.windows, "closeQuickLook").mockResolvedValue(undefined);
    act(() =>
      editor.dispatch({
        changes: { from: 0, to: editor.state.doc.length, insert: "oops" },
        selection: { anchor: 1, head: 3 },
      }),
    );

    const next = cell(2, "Second cell");
    const blocked = await beginReplacement(next);
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a whole number");
    expect(editor.state.doc.toString()).toBe("oops");
    expect(editor.state.selection.main).toMatchObject({ anchor: 1, head: 3 });
    expect(quickLookContexts.get(child)).toBe(previous);
    expect(messages).toContainEqual(expect.objectContaining({ type: "replace-result", ok: false }));

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    const retried = await beginReplacement(next);
    await waitFor(() => expect(quickLookContexts.get(child)?.context).toEqual(next));
    expect(closeWindow).not.toHaveBeenCalled();
    expect(messages.some((message) => message.type === "stage")).toBe(false);
    expect({ blocked, retried }).toEqual({ blocked: "blocked", retried: "opened" });
  });

  it("allows a floating fallback after a native open error only without a tracked child", async () => {
    render(<QuickLookWindowHost />);
    const open = vi.mocked(ipc.windows.openQuickLook);
    const error = new Error("Native open IPC failed");
    const first = cell(1, "First cell");
    vi.spyOn(console, "warn").mockImplementation(() => undefined);

    open.mockRejectedValueOnce(error);
    await expect(openQuickLookWindow(first)).resolves.toBe("unavailable");
    expect(quickLookContexts.has(child)).toBe(false);

    open.mockResolvedValueOnce({ child, reused: false });
    await expect(openQuickLookWindow(first)).resolves.toBe("opened");
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const previous = quickLookContexts.get(child);

    open.mockRejectedValueOnce(error);
    const replacement = await openQuickLookWindow(cell(2, "Second cell"));
    expect(quickLookContexts.get(child)).toBe(previous);
    expect(screen.getByText("First cell")).toBeVisible();
    expect(screen.queryByText("Second cell")).not.toBeInTheDocument();
    expect(replacement).toBe("blocked");
  });

  it("keeps an existing child when replacement approval arrives after its source closes", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await openQuickLookWindow(cell(1, "First cell"));
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    const close = vi.spyOn(ipc.windows, "closeQuickLook").mockResolvedValue(undefined);
    approve.mockImplementationOnce(() => undefined);
    let current = true;
    const replacement = openQuickLookWindow(cell(2, "Canceled cell"), () => current);
    await waitFor(() => expect(approve).toHaveBeenCalledOnce());
    current = false;
    const [requestId, finish] = approve.mock.calls[0]!;
    act(() => finish(requestId, true));

    await expect(replacement).resolves.toBe("blocked");
    expect(screen.getByText("First cell")).toBeInTheDocument();
    expect(quickLookContexts.get(child)?.context.value).toEqual(text("First cell"));
    expect(close).not.toHaveBeenCalled();
    await expect(beginReplacement(cell(3, "Next cell"))).resolves.toBe("opened");
    await screen.findByText("Next cell");
  });

  it("keeps the previous cell when its old renderer accepts a replacement after reload", async () => {
    render(<QuickLookWindowHost />);
    vi.mocked(ipc.windows.openQuickLook).mockResolvedValueOnce({ child, reused: false });
    await openQuickLookWindow(cell(1, "First cell"));
    const first = render(<QuickLookWindow />);
    await screen.findByText("First cell");
    approve.mockImplementation(() => undefined);

    const replacing = beginReplacement(cell(2, "Unapproved cell"));
    await waitFor(() => expect(approve).toHaveBeenCalledOnce());
    const request = messages.filter((event) => event.type === "replace").at(-1)!;
    first.unmount();
    render(<QuickLookWindow />);
    await screen.findByText("First cell");
    await expect(replacing).resolves.toBe("blocked");
    act(() => deliver({ ...request, type: "replace-result", ok: true }));
    expect(screen.queryByText("Unapproved cell")).not.toBeInTheDocument();
    expect(quickLookContexts.get(child)?.context.rowKey).toBe("row-1");
  });
});
