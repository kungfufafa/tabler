import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { isCommitting, resetCommitStore } from "@/features/commit/store";
import { ipc } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import * as windowKind from "@/lib/windowKind";
import type { GridColumn } from "../types";
import { QuickLookWindow } from "./QuickLookWindow";
import type { QuickLookSnapshot, QuickLookWindowMessage } from "./windowContext";

vi.mock("@/features/appearance", () => ({ AppearanceHost: () => null }));
vi.mock("@/features/lock/LockHost", () => ({ LockHost: () => null }));
vi.mock("@/features/tabs/UnsavedChangesDialog", () => ({ UnsavedChangesDialog: () => null }));
vi.mock("@/features/settings/crossWindow", () => ({
  useUiStoreFollowsOtherWindows: () => undefined,
}));
vi.mock("@/hooks/useUnsavedGuard", () => ({
  requestWindowClose: vi.fn(),
  useUnsavedGuard: () => undefined,
}));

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
};

const snapshot: QuickLookSnapshot = {
  id: "current-context",
  context: {
    tabId: "workspace-tab",
    connectionId: "reports",
    database: "reports",
    table: { schema: "public", name: "records" },
    rowKey: "pk:1",
    backendKey: null,
    rowNumber: 1,
    columnIndex: 0,
    columns: [column],
    column,
    value: { t: "text", v: "current value" },
    rowCells: [{ t: "text", v: "current value" }],
    original: null,
    editable: true,
  },
};

afterEach(() => {
  cleanup();
  resetCommitStore();
  vi.restoreAllMocks();
});

it("listens for release before requesting its context and cannot revive a released Restore hold", async () => {
  const child = "quick-look-main-restore";
  vi.spyOn(windowKind, "currentWindowLabel").mockReturnValue(child);
  let release!: (event: { reservationId: string }) => void;
  let start!: () => void;
  const releaseReady = new Promise<events.Unlisten>((resolve) => {
    start = () => resolve(() => undefined);
  });
  const releaseListen = vi.spyOn(events, "listenEvent").mockImplementation((_, handler) => {
    release = handler as typeof release;
    return releaseReady;
  });
  let receive!: (event: { child: string; message: unknown }) => void;
  const windowListen = vi
    .spyOn(events, "listenWindowEvent")
    .mockImplementation(async (_, handler) => {
      receive = handler as typeof receive;
      return () => undefined;
    });
  const send = vi.spyOn(ipc.windows, "quickLookMessage").mockResolvedValue();
  render(<QuickLookWindow />);
  expect(releaseListen).toHaveBeenCalledExactlyOnceWith(
    "restore:reservation-released",
    expect.any(Function),
  );
  expect(windowListen).not.toHaveBeenCalled();
  expect(send).not.toHaveBeenCalled();

  release({ reservationId: "released-before-check" });
  await act(() => start());
  await waitFor(() =>
    expect(send).toHaveBeenCalledWith(child, expect.objectContaining({ type: "context-request" })),
  );

  const request = send.mock.calls[0]![1] as Extract<
    QuickLookWindowMessage,
    { type: "context-request" }
  >;
  const { rendererId } = request;
  const deliver = (message: QuickLookWindowMessage) => receive({ child, message });
  const check = (reservationId: string) => {
    deliver({
      type: "restore-check",
      rendererId,
      contextId: snapshot.id,
      requestId: reservationId,
      reservationId,
    });
  };

  act(() => {
    deliver({ type: "context", rendererId, requestId: null, snapshot });
    expect(send).not.toHaveBeenCalledWith(child, expect.objectContaining({ type: "ready" }));
    check("before-mount");
  });
  expect(send).toHaveBeenCalledWith(
    child,
    expect.objectContaining({
      type: "restore-check-result",
      reservationId: "before-mount",
      status: "unavailable",
    }),
  );
  await screen.findByRole("textbox", { name: "Value of value" });
  expect(send).toHaveBeenCalledWith(child, { type: "ready", rendererId, contextId: snapshot.id });

  act(() => check("released-before-check"));
  expect(send).toHaveBeenLastCalledWith(
    child,
    expect.objectContaining({
      type: "restore-check-result",
      reservationId: "released-before-check",
      status: "unavailable",
    }),
  );
  expect(isCommitting("reports")).toBe(false);

  act(() => check("live-reservation"));
  expect(send).toHaveBeenLastCalledWith(
    child,
    expect.objectContaining({
      type: "restore-check-result",
      reservationId: "live-reservation",
      status: "clean",
    }),
  );
  expect(isCommitting("reports")).toBe(true);
  act(() => release({ reservationId: "live-reservation" }));
  expect(isCommitting("reports")).toBe(false);
});
