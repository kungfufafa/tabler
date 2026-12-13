import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetLockForTests, useLockStore } from "@/features/lock/store";
import { openExportCurrentPage } from "@/features/table-tab/gridActions";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { pickExportDestination } from "./destination";
import { DEFAULT_EXPORT_OPTIONS } from "./options";
import {
  closeExport,
  currentExportSelection,
  openExportTables,
  registerNativeExportModalCheck,
  resetExportStore,
  saveTablesExportDraft,
  useExportStore,
} from "./store";

vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isWindows: true,
}));
vi.mock("@/lib/ipc", async (original) => ({
  ...(await original<typeof import("@/lib/ipc")>()),
  isMock: false,
}));

let connection: ConnectionInfo;
const open = (name: string) =>
  openExportTables(connection.connectionId, [{ schema: "public", name }]);

beforeEach(async () => {
  resetExportStore();
  resetLockForTests();
  connection = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(connection);
});

afterEach(() => vi.restoreAllMocks());

it("keeps the current export when its filename editor handles a repeat request", async () => {
  const focus = vi.spyOn(ipc.windows, "focusExportPattern").mockResolvedValueOnce(true);
  open("users");
  expect(focus).not.toHaveBeenCalled();
  const original = useExportStore.getState();

  open("orders");
  await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
  expect(useExportStore.getState()).toBe(original);

  focus.mockResolvedValueOnce(false);
  open("orders");
  await vi.waitFor(() =>
    expect(useExportStore.getState()).toMatchObject({
      session: original.session + 1,
      target: { source: { tables: [{ name: "orders" }] } },
    }),
  );
});

function openUsersWithDraft() {
  open("users");
  saveTablesExportDraft(useExportStore.getState().session, {
    options: { ...DEFAULT_EXPORT_OPTIONS, format: "json" },
    rememberedEncoding: DEFAULT_EXPORT_OPTIONS.encoding,
    encodingTouched: false,
    batchText: String(DEFAULT_EXPORT_OPTIONS.sql.batchSize),
    search: "users",
    expanded: [],
    opened: [],
    checked: [],
    pending: [],
    namePattern: "custom-export",
  });
  return useExportStore.getState();
}

it("keeps its target and draft while the native Export child has a destination picker", async () => {
  vi.spyOn(ipc.windows, "focusExportPattern").mockResolvedValue(false);
  const original = openUsersWithDraft();
  const check = vi
    .fn<() => Promise<boolean>>()
    .mockResolvedValueOnce(true)
    .mockResolvedValue(false);
  const unregister = registerNativeExportModalCheck(check);
  try {
    open("orders");
    await vi.waitFor(() => expect(check).toHaveBeenCalledOnce());
    expect(useExportStore.getState()).toBe(original);
    expect(useExportStore.getState().tablesDraft).toMatchObject({ namePattern: "custom-export" });

    open("orders");
    await vi.waitFor(() =>
      expect(useExportStore.getState()).toMatchObject({
        session: original.session + 1,
        target: { source: { tables: [{ name: "orders" }] } },
        tablesDraft: null,
      }),
    );
    expect(check).toHaveBeenCalledTimes(2);
  } finally {
    unregister();
  }
});

it("keeps the same renderer's draft until the destination picker is cancelled", async () => {
  vi.spyOn(ipc.windows, "focusExportPattern").mockResolvedValue(false);
  const original = openUsersWithDraft();
  let finish!: (path: string | null) => void;
  const choosing = new Promise<string | null>((resolve) => (finish = resolve));
  const selection = pickExportDestination(() => choosing, currentExportSelection(), null);
  try {
    open("orders");
    expect(useExportStore.getState()).toBe(original);
    finish(null);
    await expect(selection).resolves.toBeNull();
    expect(useExportStore.getState()).toBe(original);

    open("orders");
    await vi.waitFor(() =>
      expect(useExportStore.getState()).toMatchObject({
        session: original.session + 1,
        target: { source: { tables: [{ name: "orders" }] } },
      }),
    );
  } finally {
    finish(null);
    await selection;
  }
});

it("uses the latest export request when two filename editor checks reply out of order", async () => {
  let answerFirst!: (handled: boolean) => void;
  const pending = new Promise<boolean>((resolve) => (answerFirst = resolve));
  vi.spyOn(ipc.windows, "focusExportPattern")
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(false);
  open("users");
  open("orders");
  open("invoices");
  await vi.waitFor(() =>
    expect(useExportStore.getState().target).toMatchObject({
      source: { tables: [{ name: "invoices" }] },
    }),
  );
  const selected = useExportStore.getState();
  answerFirst(false);
  await pending;
  expect(useExportStore.getState()).toBe(selected);
});

it("seeds current-page options only in the export session that opens", async () => {
  const focus = vi.spyOn(ipc.windows, "focusExportPattern").mockResolvedValueOnce(true);
  const requestPage = () =>
    openExportCurrentPage(connection.connectionId, { schema: "public", name: "users" }, "tab");
  open("users");
  const original = useExportStore.getState();

  requestPage();
  await vi.waitFor(() => expect(focus).toHaveBeenCalledOnce());
  expect(useExportStore.getState()).toBe(original);

  focus.mockResolvedValueOnce(false);
  requestPage();
  await vi.waitFor(() =>
    expect(useExportStore.getState()).toMatchObject({
      session: original.session + 1,
      target: { intent: "currentPage", source: { kind: "table", tabId: "tab" } },
      draft: { scope: "page", visibleOnly: true },
    }),
  );
});

it.each(["close", "lock"] as const)(
  "ignores a pending repeat request after an intervening %s",
  async (interruption) => {
    let answer!: (handled: boolean) => void;
    const pending = new Promise<boolean>((resolve) => (answer = resolve));
    vi.spyOn(ipc.windows, "focusExportPattern").mockReturnValueOnce(pending);
    open("users");
    open("orders");
    if (interruption === "close") closeExport();
    else useLockStore.setState(({ lockCount }) => ({ lockCount: lockCount + 1 }));
    const interrupted = useExportStore.getState();
    answer(false);
    await pending;
    expect(useExportStore.getState()).toBe(interrupted);
  },
);

it("keeps the current form if checking for its filename editor fails", async () => {
  vi.spyOn(ipc.windows, "focusExportPattern").mockRejectedValueOnce(new Error("Bridge error"));
  const error = vi.spyOn(toast, "error").mockImplementation(() => "toast");
  open("users");
  const original = useExportStore.getState();
  open("orders");
  await vi.waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(useExportStore.getState()).toBe(original);
});
