import { QueryClient } from "@tanstack/react-query";
import { toast, type Action } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { reconnectConnection } from "@/hooks/useConnectionEvents";
import { ipc, type ConnectionInfo, type ExportTablesRequest } from "@/lib/ipc";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { appInBackground } from "@/features/notify/notify";
import { resetLockForTests, useLockStore } from "@/features/lock/store";
import { startIdleTimer } from "@/features/lock/idle";
import { changeSafeModeLevel } from "@/features/safety/setLevel";
import { closeSettings, useSettingsDialog } from "@/features/settings/store";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import {
  EXPORT_WINDOW_READY_MS,
  startExportWindowHost,
  type ChildMessage,
  type ExportSnapshot,
} from "./nativeWindow";
import * as store from "./store";
import { loadExportOptions } from "./options";
import type { TablesExportDraft } from "./TablesExportForm";
import {
  closeExport,
  openExport,
  openExportTables,
  resetExportStore,
  useExportStore,
} from "./store";

const CHILD = "export-abc";
const users = { schema: "public", name: "users" };

const windows = vi.hoisted(() => ({
  live: vi.fn<() => Promise<{ label: string }[]>>(),
  hide: vi.fn<() => Promise<void>>(),
  visible: vi.fn<() => Promise<boolean>>(),
  focus: vi.fn<() => Promise<void>>(),
}));
vi.mock("@tauri-apps/api/window", () => ({
  getAllWindows: windows.live,
  getCurrentWindow: () => ({ label: "workspace", setFocus: windows.focus }),
  Window: {
    getByLabel: async (label: string) =>
      (await windows.live()).some((window) => window.label === label)
        ? { hide: windows.hide, isVisible: windows.visible, setFocus: windows.focus }
        : null,
  },
}));

let info: ConnectionInfo;
let stop: (() => void) | undefined;
let open: MockInstance<typeof ipc.windows.openExport>;
let sent: MockInstance<typeof ipc.windows.exportMessage>;
let closed: MockInstance<typeof ipc.windows.closeExport>;
const native = vi.fn<(active: boolean) => void>();

/** What the child window (or the backend, for `destroyed`) sends to this workspace window. */
const fromChild = (message: ChildMessage | { type: "destroyed" }, child = CHILD) =>
  mockEmit("export:message", { child, message });
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const snapshots = () =>
  sent.mock.calls.map(([child, message]) => ({ child, message: message as ExportSnapshot }));
const session = () => useExportStore.getState().session;

function selectedTablesDraft(): TablesExportDraft {
  const options = loadExportOptions();
  return {
    options,
    rememberedEncoding: options.encoding,
    encodingTouched: false,
    batchText: "10",
    search: "users",
    expanded: [null],
    opened: [null],
    checked: ["users"],
    pending: [],
    namePattern: "{table}",
  };
}

async function start() {
  stop = await startExportWindowHost(native);
}

function askToCloseWindow() {
  const tabs = useTabsStore.getState();
  const query = tabs.newQuery(info.connectionId);
  tabs.setDirty(query, true);
  expect(tabs.requestWindowClose(new Map())).toBe(false);
  expect(useTabsStore.getState().closeRequest).toMatchObject({ kind: "window" });
  return { tabs, query };
}

beforeEach(async () => {
  resetLockForTests();
  closeSettings();
  resetExportStore();
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null, splits: {} });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
  info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  native.mockReset();
  windows.live.mockReset().mockResolvedValue([]);
  windows.hide.mockReset().mockResolvedValue(undefined);
  windows.visible.mockReset().mockResolvedValue(false);
  windows.focus.mockReset().mockResolvedValue(undefined);
  open = vi.spyOn(ipc.windows, "openExport").mockResolvedValue(CHILD);
  sent = vi.spyOn(ipc.windows, "exportMessage").mockResolvedValue(undefined);
  closed = vi.spyOn(ipc.windows, "closeExport").mockResolvedValue(undefined);
});

afterEach(() => {
  stop?.();
  stop = undefined;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("startExportWindowHost", () => {
  it("opens a window for Export Tables and hides the in-window dialog while it is built", async () => {
    await start();
    expect(open).not.toHaveBeenCalled();
    openExportTables(info.connectionId, [users]);
    expect(open).toHaveBeenCalledOnce();
    // Before the window exists: no flash of the dialog it replaces.
    expect(native).toHaveBeenLastCalledWith(true);
    await flush();
    // Nothing is sent before the child listens.
    expect(sent).not.toHaveBeenCalled();
    fromChild({ type: "ready" });
    expect(snapshots()).toHaveLength(1);
    expect(snapshots()[0]).toMatchObject({
      child: CHILD,
      message: {
        type: "snapshot",
        session: session(),
        target: { connectionId: info.connectionId, source: { kind: "tables" } },
        connection: { info: { connectionId: info.connectionId } },
        run: null,
        error: null,
      },
    });
    // A change of the export's state reaches the child, in order.
    useExportStore.setState({ error: "disk full" });
    expect(snapshots()).toHaveLength(2);
    expect(snapshots()[1]!.message.error).toBe("disk full");
    expect(snapshots()[1]!.message.sequence).toBeGreaterThan(snapshots()[0]!.message.sequence);
  });

  it("dismisses only the current child's matching error and preserves its draft and recovery", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const draft = selectedTablesDraft();
    const recovery = {
      id: "remaining-tables",
      review: "initial Excel export",
      paths: ["C:/QA/first.xlsx"],
    };
    const error = "Could not write the second workbook.";
    const run = {
      exportId: "running",
      connectionId: info.connectionId,
      path: "C:/QA/second.xlsx",
      startedAt: 0,
      expectedRows: null,
      rows: 0,
      bytes: 0,
      cancelling: false,
    };
    fromChild({ type: "draft", session: session(), draft });
    useExportStore.setState({ error, tablesRecovery: recovery });
    const dismiss = {
      type: "dismissError" as const,
      session: session(),
      error,
      errorRevision: snapshots().at(-1)!.message.errorRevision,
    };
    expect(dismiss.errorRevision).toEqual(expect.any(Number));

    fromChild(dismiss, "export-other");
    fromChild({ ...dismiss, session: dismiss.session - 1 });
    fromChild({ ...dismiss, error: "An older destination was unavailable." });
    expect(useExportStore.getState().error).toBe(error);

    useExportStore.setState({ run });
    fromChild(dismiss);
    expect(useExportStore.getState()).toMatchObject({ error, run });
    useExportStore.setState({ error: null });
    useExportStore.setState({ run: null, error });
    const errorRevision = snapshots().at(-1)!.message.errorRevision;
    expect(errorRevision).toBeGreaterThan(dismiss.errorRevision);
    fromChild(dismiss);
    expect(useExportStore.getState()).toMatchObject({ error, tablesRecovery: recovery });

    fromChild({ ...dismiss, errorRevision });

    expect(useExportStore.getState()).toMatchObject({
      open: true,
      error: null,
      tablesDraft: draft,
      tablesRecovery: recovery,
    });
    expect(snapshots().at(-1)?.message).toMatchObject({
      error: null,
      tablesDraft: draft,
      tablesRecovery: recovery,
    });
  });

  it("takes the child's ready that arrives before the open call answers", async () => {
    let answer!: (label: string) => void;
    open.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await start();
    openExportTables(info.connectionId, [users]);
    fromChild({ type: "ready" });
    expect(snapshots()).toHaveLength(1);
    answer(CHILD);
    await flush();
    expect(closed).not.toHaveBeenCalled();
    expect(native).toHaveBeenLastCalledWith(true);
  });

  it("closes the child without a snapshot if the workspace locks during startup", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    useLockStore.setState({ status: "locked", lockCount: 1, reason: "system" });
    fromChild({ type: "ready" });
    expect(snapshots()).toEqual([]);
    expect(closed).toHaveBeenCalledWith(CHILD);
  });

  it("does not adopt a window destroyed before its open command returned", async () => {
    let answer!: (label: string) => void;
    open.mockReturnValueOnce(new Promise((resolve) => (answer = resolve)));
    await start();
    openExportTables(info.connectionId, [users]);
    fromChild({ type: "ready" });
    fromChild({ type: "destroyed" });
    openExportTables(info.connectionId, [users]);
    answer(CHILD);
    await flush();
    expect(open).toHaveBeenCalledTimes(2);
    expect(native).toHaveBeenLastCalledWith(true);
  });

  it("leaves a single-result export to the in-window dialog", async () => {
    await start();
    openExport({ connectionId: info.connectionId, source: { kind: "table", table: users } });
    await flush();
    expect(open).not.toHaveBeenCalled();
    expect(native).not.toHaveBeenCalledWith(true);
  });

  it("falls back to the in-window dialog when the window cannot be opened", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    open.mockRejectedValue(new Error("no window"));
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    expect(native).toHaveBeenLastCalledWith(false);
    expect(warn).toHaveBeenCalled();
    // Not tried again for this export; the next one gets a new try.
    useExportStore.setState({ error: "x" });
    expect(open).toHaveBeenCalledOnce();
    closeExport();
    open.mockResolvedValue(CHILD);
    openExportTables(info.connectionId, [users]);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])("falls back when the window never shows (ready: %s)", async (ready) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await start();
    vi.useFakeTimers();
    openExportTables(info.connectionId, [users]);
    if (ready) fromChild({ type: "ready" });
    await vi.advanceTimersByTimeAsync(EXPORT_WINDOW_READY_MS - 1);
    expect(native).toHaveBeenLastCalledWith(true);
    await vi.advanceTimersByTimeAsync(1);
    expect(native).toHaveBeenLastCalledWith(false);
    expect(closed).toHaveBeenCalledWith(CHILD);
    expect(warn).toHaveBeenCalled();
    expect(useExportStore.getState().open).toBe(true);
  });

  it("stays native after the child confirms it is visible", async () => {
    await start();
    vi.useFakeTimers();
    openExportTables(info.connectionId, [users]);
    await vi.advanceTimersByTimeAsync(0);
    fromChild({ type: "ready" });
    fromChild({ type: "shown" });
    await vi.advanceTimersByTimeAsync(EXPORT_WINDOW_READY_MS);
    expect(closed).not.toHaveBeenCalled();
    expect(native).toHaveBeenLastCalledWith(true);
  });

  it("closes the window with the export, and one that was still being built", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    closeExport();
    expect(closed).toHaveBeenCalledWith(CHILD);
    await flush();
    expect(native).toHaveBeenLastCalledWith(false);

    closed.mockClear();
    let answer!: (label: string) => void;
    open.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    openExportTables(info.connectionId, [users]);
    closeExport();
    expect(native).toHaveBeenLastCalledWith(false);
    answer("export-late");
    await flush();
    expect(closed).toHaveBeenCalledWith("export-late");
    expect(sent).toHaveBeenCalledTimes(1);
  });

  it("closes the window when its connection goes away", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    await flush();
    expect(closed).toHaveBeenCalledWith(CHILD);
    expect(native).toHaveBeenLastCalledWith(false);
    // The export goes with its connection: no dialog for it comes up instead.
    expect(useExportStore.getState().open).toBe(false);
  });

  it("a connection lost mid-export closes the form; the progress toast carries on", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    useExportStore.setState({
      run: {
        exportId: "e1",
        connectionId: info.connectionId,
        path: "/tmp/out",
        startedAt: 0,
        expectedRows: null,
        rows: 0,
        bytes: 0,
        cancelling: false,
      },
    });
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
    expect(closed).toHaveBeenCalledWith(CHILD);
    // Closed, so the run's failure (if any) is reported in a toast, not in a hidden form.
    expect(useExportStore.getState().open).toBe(false);
    useExportStore.setState({ run: null });
  });

  it("reopened while the closed one is still being built: no dialog shows in between", async () => {
    let answer!: (label: string) => void;
    open.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    await start();
    openExportTables(info.connectionId, [users]);
    closeExport();
    expect(native).toHaveBeenLastCalledWith(false);
    openExportTables(info.connectionId, [users]);
    expect(native).toHaveBeenLastCalledWith(true);
    // The window being built is the one this export gets.
    expect(open).toHaveBeenCalledOnce();
    answer(CHILD);
    await flush();
    fromChild({ type: "ready" });
    expect(closed).not.toHaveBeenCalled();
    expect(snapshots()).toHaveLength(1);
    expect(native).toHaveBeenLastCalledWith(true);
  });

  it("counts its focused Export window as Tabler in front (no OS notification)", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    const blurred = { hasFocus: () => false, visibilityState: "visible" as const };
    // Another window's says nothing about this one.
    fromChild({ type: "focus", focused: true }, "export-other");
    expect(appInBackground(blurred)).toBe(true);
    fromChild({ type: "ready" });
    fromChild({ type: "focus", focused: true });
    expect(appInBackground(blurred)).toBe(false);
    fromChild({ type: "focus", focused: false });
    expect(appInBackground(blurred)).toBe(true);
    fromChild({ type: "focus", focused: true });
    // Gone with the window.
    closeExport();
    await flush();
    expect(appInBackground(blurred)).toBe(true);
  });

  it("checks foreground focus before a successful export closes its window", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "focus", focused: true });
    const hasFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    vi.spyOn(ipc.exports, "runTables").mockResolvedValue({
      tables: [],
      paths: ["/tmp/out.csv"],
      rows: 0,
      bytes: 0,
      durationMs: 0,
    });
    await store.runExportTables(info.connectionId, {
      exportId: "focused",
      target: "/tmp/out.csv",
      tables: [users],
    } as ExportTablesRequest);
    expect(closed).toHaveBeenCalledWith(CHILD);
    expect(hasFocus).not.toHaveBeenCalled();
  });

  it("opens Settings for its child only on the current, unlocked workspace", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "settings", session: session() - 1 });
    fromChild({ type: "settings", session: session() }, "export-other");
    useLockStore.setState({ status: "locked", lockCount: 1 });
    fromChild({ type: "settings", session: session() });
    expect(useSettingsDialog.getState().open).toBe(false);
    open.mockResolvedValueOnce("export-unlocked");
    useLockStore.setState({ status: "unlocked" });
    fromChild({ type: "settings", session: session() });
    expect(useSettingsDialog.getState().open).toBe(false);
    await flush();
    fromChild({ type: "ready" }, "export-unlocked");
    fromChild({ type: "settings", session: session() }, "export-unlocked");
    expect(useSettingsDialog.getState().open).toBe(true);
  });

  it("reports a declined Export request while a database switch waits for confirmation", async () => {
    const run = vi.spyOn(ipc.exports, "runTables");
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const endSwitch = store.beginExportDatabaseSwitch(info.connectionId)!;
    const reqs = [
      { exportId: "blocked-export", target: "/tmp/out", tables: [users] },
    ] as ExportTablesRequest[];

    try {
      fromChild({
        type: "run",
        session: session(),
        connectionId: info.connectionId,
        reqs,
        labels: [],
      });
      await flush();

      expect(run).not.toHaveBeenCalled();
      expect(snapshots().at(-1)).toMatchObject({
        child: CHILD,
        message: { session: session(), run: null, declinedExportId: "blocked-export" },
      });
      const declined = snapshots().at(-1)!.message;
      fromChild({ type: "ready" });
      expect(snapshots().at(-1)?.message.sequence).toBeGreaterThan(declined.sequence);
      expect(snapshots().at(-1)?.message).toMatchObject({
        session: session(),
        run: null,
        declinedExportId: "blocked-export",
      });
    } finally {
      endSwitch();
    }
  });

  it("drops delayed export requests from a visible child closed by a lock", async () => {
    const run = vi.spyOn(ipc.exports, "runTables");
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "shown" });
    useLockStore.setState({ status: "locked", lockCount: 1 });
    const connectionId = info.connectionId;
    const reqs = [
      { exportId: "late", target: "/tmp/out", tables: [users] },
    ] as ExportTablesRequest[];
    const delayed: ChildMessage = {
      type: "run",
      session: session(),
      connectionId,
      reqs,
      labels: [],
    };
    fromChild(delayed);
    fromChild({ type: "single", session: session(), connectionId, table: users });
    expect(useExportStore.getState().target?.source.kind).toBe("tables");
    open.mockResolvedValueOnce("export-unlocked");
    useLockStore.setState({ status: "unlocked" });
    await flush();
    fromChild(delayed);
    expect(run).not.toHaveBeenCalled();
    expect(closed).toHaveBeenCalledWith(CHILD);
  });

  it("restores only the current export draft to the new child after unlocking", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const options = loadExportOptions();
    const draft = {
      options,
      rememberedEncoding: options.encoding,
      encodingTouched: false,
      batchText: "10",
      search: "users",
      expanded: [null],
      opened: [null],
      checked: ["users"],
      pending: [],
      namePattern: "{table}",
    };
    fromChild({ type: "draft", session: session(), draft });
    expect(snapshots()).toHaveLength(1);
    useLockStore.setState({ status: "locked", lockCount: 1 });
    fromChild({ type: "draft", session: session(), draft: { ...draft, search: "stale" } });
    open.mockResolvedValueOnce("export-unlocked");
    useLockStore.setState({ status: "unlocked" });
    await flush();
    fromChild({ type: "ready" }, "export-unlocked");
    expect(snapshots().at(-1)?.message.tablesDraft).toEqual(draft);
    openExportTables(info.connectionId, [users]);
    expect(snapshots().at(-1)?.message.tablesDraft).toBeNull();
  });

  it.each([true, false])(
    "keeps the fallback draft through a reconnect (locked: %s)",
    async (locked) => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      open.mockRejectedValue(new Error("no window"));
      await start();
      openExportTables(info.connectionId, [users]);
      await flush();
      const draft = selectedTablesDraft();
      store.saveTablesExportDraft(session(), draft);
      const pickerIsCurrent = store.currentExportSelection();
      expect(pickerIsCurrent()).toBe(true);
      if (locked) useLockStore.setState({ status: "locked", lockCount: 1 });
      expect(await reconnectConnection(info.connectionId, new QueryClient(), { force: true })).toBe(
        "reconnected",
      );
      const connectionId = useConnectionsStore.getState().activeId!;
      expect(connectionId).not.toBe(info.connectionId);
      if (locked) useLockStore.setState({ status: "unlocked" });
      await flush();
      expect(useExportStore.getState()).toMatchObject({
        open: true,
        target: { connectionId },
        tablesDraft: draft,
      });
      expect(pickerIsCurrent()).toBe(false);
      useConnectionsStore.getState().remove(connectionId);
      await flush();
      expect(useExportStore.getState().open).toBe(false);
    },
  );

  it.each([
    { change: "host", reconnects: false },
    { change: "unverified source", reconnects: false },
    { change: "Safe Mode", reconnects: true },
  ])(
    "preserves the draft when reconnecting after $change (new session: $reconnects)",
    async ({ change, reconnects }) => {
      const profile = await ipc.profiles.duplicate(info.profileId);
      const old = await ipc.connections.connect(profile.id);
      try {
        useConnectionsStore.getState().add(old);
        await start();
        openExportTables(old.connectionId, [users]);
        const draft = selectedTablesDraft();
        store.saveTablesExportDraft(session(), draft);
        const pickerIsCurrent = store.currentExportSelection();
        expect(pickerIsCurrent()).toBe(true);

        if (change === "host") {
          await ipc.profiles.save({
            profile: { ...profile, host: "other-db.example.com" },
            password: null,
            sshPassword: null,
            sshPassphrase: null,
            clearPassword: false,
          });
        } else if (change === "Safe Mode") {
          const oldMode = profile.options.safeMode;
          const nextMode = oldMode === "alert" ? "alertNonSelect" : "alert";
          expect(await changeSafeModeLevel(old, nextMode)).toMatchObject({
            options: { safeMode: nextMode },
          });
        } else {
          vi.spyOn(ipc.connections, "sameSource").mockRejectedValueOnce(new Error("not found"));
        }
        expect(
          await reconnectConnection(old.connectionId, new QueryClient(), { force: true }),
        ).toBe(reconnects ? "reconnected" : "failed");
        const replacement =
          useConnectionsStore.getState().byId[useConnectionsStore.getState().activeId!]!.info;
        expect(replacement).toMatchObject({
          profileId: old.profileId,
          currentDatabase: old.currentDatabase,
        });
        expect(replacement.connectionId !== old.connectionId).toBe(reconnects);
        expect(useExportStore.getState()).toMatchObject({
          open: true,
          target: { connectionId: replacement.connectionId },
          tablesDraft: draft,
        });
        expect(pickerIsCurrent()).toBe(!reconnects);
        if (reconnects) await ipc.connections.disconnect(replacement.connectionId);
      } finally {
        await ipc.connections.disconnect(old.connectionId);
        await ipc.profiles.delete(profile.id);
      }
    },
  );

  it("extends the idle deadline only for the current visible Export child", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "shown" });
    vi.useFakeTimers();
    const onIdle = vi.fn();
    const timer = startIdleTimer({ idleMs: 1_000, onIdle });
    try {
      vi.advanceTimersByTime(800);
      fromChild({ type: "activity", session: session() });
      vi.advanceTimersByTime(900);
      expect(onIdle).not.toHaveBeenCalled();
      fromChild({ type: "activity", session: session() - 1 });
      fromChild({ type: "activity", session: session() }, "export-other");
      vi.advanceTimersByTime(100);
      expect(onIdle).toHaveBeenCalledOnce();
    } finally {
      timer.stop();
    }
  });

  it("gives way to the workspace's unsaved-changes prompt (close window, quit)", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    // Any prompt of the workspace (closing tabs, the window, quitting) is under the Export window.
    useTabsStore.setState({ closeRequest: { kind: "tabs", ids: [] } as never });
    expect(useExportStore.getState().open).toBe(false);
    expect(closed).toHaveBeenCalledWith(CHILD);
    useTabsStore.setState({ closeRequest: null });
    await flush();

    // Also while the window is still being built.
    closed.mockClear();
    let answer!: (label: string) => void;
    open.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    openExportTables(info.connectionId, [users]);
    useTabsStore.setState({ closeRequest: { kind: "window" } as never });
    expect(useExportStore.getState().open).toBe(false);
    answer("export-late");
    await flush();
    expect(closed).toHaveBeenCalledWith("export-late");
    useTabsStore.setState({ closeRequest: null });
  });

  it("restores the idle export draft after explicitly cancelling a workspace close", async () => {
    await start();
    open.mockResolvedValueOnce(CHILD).mockResolvedValueOnce("export-resumed");
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const originalSession = session();
    const draft = { ...selectedTablesDraft(), search: "qa_read_only" };
    fromChild({ type: "draft", session: originalSession, draft });

    const { tabs, query } = askToCloseWindow();
    expect(useExportStore.getState().open).toBe(false);
    expect(closed).toHaveBeenCalledExactlyOnceWith(CHILD);
    store.releaseExportTarget();
    fromChild({ type: "draft", session: originalSession, draft: { ...draft, search: "stale" } });

    tabs.cancelClose({ resumeOwnedDialogs: true });
    await flush();
    expect(open).toHaveBeenCalledTimes(2);
    fromChild({ type: "ready" }, "export-resumed");
    expect(snapshots().at(-1)).toMatchObject({
      child: "export-resumed",
      message: {
        session: originalSession,
        tablesDraft: draft,
        target: { connectionId: info.connectionId },
      },
    });
    expect(useTabsStore.getState().tabs).toContainEqual(
      expect.objectContaining({ id: query, dirty: true }),
    );
  });

  it("reopens Export promptly when the suspended child became ready before its open reply", async () => {
    let finishOpen!: (label: string) => void;
    open
      .mockReturnValueOnce(new Promise((resolve) => (finishOpen = resolve)))
      .mockResolvedValueOnce("export-resumed");
    await start();
    openExportTables(info.connectionId, [users]);
    const { tabs } = askToCloseWindow();

    fromChild({ type: "ready" });
    expect(sent).not.toHaveBeenCalled();
    tabs.cancelClose({ resumeOwnedDialogs: true });
    finishOpen(CHILD);
    await flush();

    expect(closed).toHaveBeenCalledExactlyOnceWith(CHILD);
    expect(open).toHaveBeenCalledTimes(2);
    fromChild({ type: "ready" }, "export-resumed");
    expect(snapshots().at(-1)?.child).toBe("export-resumed");
  });

  it.each(["Discard", "Review"] as const)(
    "leaves the idle Export closed when the workspace prompt selects %s",
    async (choice) => {
      await start();
      openExportTables(info.connectionId, [users]);
      await flush();
      fromChild({ type: "ready" });
      fromChild({ type: "draft", session: session(), draft: selectedTablesDraft() });
      const { tabs } = askToCloseWindow();

      if (choice === "Discard") {
        const approved = tabs.confirmClose();
        expect(approved?.kind).toBe("window");
        expect(tabs.completeWindowClose(approved!)).toBe(true);
      } else {
        tabs.cancelClose();
      }
      await flush();

      expect(open).toHaveBeenCalledOnce();
      expect(useExportStore.getState().open).toBe(false);
    },
  );

  it.each([
    [
      "another Export is opened",
      () => openExportTables(info.connectionId, [{ ...users, name: "posts" }]),
    ],
    [
      "the workspace locks and unlocks",
      () => {
        useLockStore.setState({ status: "locked", lockCount: 1 });
        useLockStore.setState({ status: "unlocked" });
      },
    ],
    [
      "the target connection is lost and reconnects",
      () => {
        const connections = useConnectionsStore.getState();
        connections.setStatus(info.connectionId, "lost");
        connections.setStatus(info.connectionId, "connected");
      },
    ],
  ] as const)("does not restore the suspended Export when %s", async (_description, change) => {
    await start();
    open.mockResolvedValueOnce(CHILD).mockResolvedValueOnce("export-new");
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "draft", session: session(), draft: selectedTablesDraft() });
    const { tabs } = askToCloseWindow();
    change();
    await flush();
    const latest = useExportStore.getState();
    const openCount = open.mock.calls.length;

    tabs.cancelClose({ resumeOwnedDialogs: true });
    await flush();

    expect(open).toHaveBeenCalledTimes(openCount);
    expect(useExportStore.getState()).toBe(latest);
  });

  it("leaves a running export in the background after cancelling a workspace close", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const run = {
      exportId: "running",
      connectionId: info.connectionId,
      path: "/tmp/out",
      startedAt: 0,
      expectedRows: null,
      rows: 0,
      bytes: 0,
      cancelling: false,
    };
    useExportStore.setState({ run });
    const { tabs } = askToCloseWindow();

    tabs.cancelClose({ resumeOwnedDialogs: true });
    await flush();

    expect(open).toHaveBeenCalledOnce();
    expect(useExportStore.getState()).toMatchObject({ open: false, run });
  });

  it("does what the child asks, for the current export only", async () => {
    const run = vi.spyOn(store, "runExportTables").mockResolvedValue(null);
    const cancel = vi.spyOn(ipc.exports, "cancel").mockResolvedValue(undefined);
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const reqs = [{ exportId: "e1", target: "/tmp/out", tables: [users] }] as ExportTablesRequest[];
    const labels = [{ database: null }];

    // Another window's child, an earlier export and another connection are ignored.
    fromChild({ type: "close", session: session() }, "export-other");
    fromChild({ type: "close", session: session() - 1 });
    fromChild({ type: "run", session: session(), connectionId: "other", reqs, labels });
    expect(useExportStore.getState().open).toBe(true);
    expect(run).not.toHaveBeenCalled();

    fromChild({ type: "run", session: session(), connectionId: info.connectionId, reqs, labels });
    expect(run).toHaveBeenCalledWith(info.connectionId, reqs, { labels });
    // Cancel Export: the running export of this session only.
    useExportStore.setState({
      run: {
        exportId: "e1",
        connectionId: info.connectionId,
        path: "/tmp/out",
        startedAt: 0,
        expectedRows: null,
        rows: 0,
        bytes: 0,
        cancelling: false,
      },
    });
    fromChild({ type: "cancel", session: session() - 1, jobId: "e1" });
    expect(cancel).not.toHaveBeenCalled();
    fromChild({ type: "cancel", session: session(), jobId: "e1" });
    expect(cancel).toHaveBeenCalledWith("e1", true);
    await flush();
    useExportStore.setState({ run: null });

    // "Export Single Table…": the in-window dialog takes over with that table.
    fromChild({
      type: "single",
      session: session(),
      connectionId: info.connectionId,
      table: users,
    });
    expect(useExportStore.getState().target?.source).toEqual({ kind: "table", table: users });
    expect(closed).toHaveBeenCalledWith(CHILD);
    await flush();
    expect(native).toHaveBeenLastCalledWith(false);
  });

  it("settles the canceled multi-database job and retains its identity for the current session", async () => {
    const cancel = vi.spyOn(ipc.exports, "cancel").mockResolvedValue(undefined);
    const result = { tables: [], paths: ["/tmp/out"], rows: 0, bytes: 0, durationMs: 0 };
    let finishGroup!: () => void;
    let cancelGroup!: () => void;
    const nextGroup = new Promise<typeof result>((resolve, reject) => {
      finishGroup = () => resolve(result);
      cancelGroup = () => reject({ code: "CANCELLED", message: "Export canceled" });
    });
    vi.spyOn(ipc.exports, "runTables").mockResolvedValueOnce(result).mockReturnValueOnce(nextGroup);
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const reqs = [
      { exportId: "current-job", target: "/tmp/out/a", tables: [users], database: "db_a" },
      { exportId: "current-group", target: "/tmp/out/b", tables: [users], database: "db_b" },
    ] as ExportTablesRequest[];
    const exportSession = session();
    fromChild({
      type: "run",
      session: exportSession,
      connectionId: info.connectionId,
      reqs,
      labels: [{ database: "db_a" }, { database: "db_b" }],
    });

    try {
      expect(snapshots().at(-1)?.message.run).toMatchObject({
        jobId: "current-job",
        exportId: "current-job",
      });
      await flush();
      expect(snapshots().at(-1)?.message.run).toMatchObject({
        jobId: "current-job",
        exportId: "current-group",
      });

      fromChild({ type: "cancel", session: exportSession, jobId: "previous-job" });
      expect(cancel).not.toHaveBeenCalled();
      fromChild({ type: "cancel", session: exportSession, jobId: "current-job" });
      expect(cancel).toHaveBeenCalledExactlyOnceWith("current-group", true);
      const canceling = snapshots().at(-1)!.message;
      expect(canceling.run).toMatchObject({ exportId: "current-group", cancelling: true });

      cancelGroup();
      await vi.waitFor(() => expect(useExportStore.getState().run).toBeNull());
      const settled = snapshots().at(-1)!.message;
      expect(settled).toMatchObject({
        session: exportSession,
        run: null,
        settledExportId: "current-job",
      });
      expect(settled.sequence).toBeGreaterThan(canceling.sequence);

      fromChild({
        type: "retry",
        session: exportSession,
        recoveryId: "unavailable-recovery",
        exportId: "unrelated-retry",
      });
      expect(snapshots().at(-1)?.message).toMatchObject({
        session: exportSession,
        run: null,
        settledExportId: "current-job",
        declinedExportId: "unrelated-retry",
      });
      fromChild({ type: "ready" });
      expect(snapshots().at(-1)?.message.sequence).toBeGreaterThan(settled.sequence);
      expect(snapshots().at(-1)?.message).toMatchObject({ settledExportId: "current-job" });

      fromChild({ type: "close", session: exportSession });
      openExportTables(info.connectionId, [users]);
      await flush();
      fromChild({ type: "ready" });
      const reopened = snapshots().at(-1)!.message;
      expect(reopened.session).toBeGreaterThan(exportSession);
      expect(reopened).not.toHaveProperty("settledExportId");
      expect(reopened).not.toHaveProperty("declinedExportId");
    } finally {
      finishGroup();
      await flush();
    }
  });

  it("settles a Cancel that arrives before its export request and lets the next job start", async () => {
    const result = { tables: [], paths: ["/tmp/out"], rows: 0, bytes: 0, durationMs: 0 };
    const run = vi.spyOn(ipc.exports, "runTables").mockResolvedValue(result);
    const cancel = vi.spyOn(ipc.exports, "cancel").mockResolvedValue(undefined);
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const exportSession = session();
    const request = {
      exportId: "optimistic-job",
      target: "/tmp/out",
      tables: [users],
    } as ExportTablesRequest;
    const delayedRun = {
      type: "run" as const,
      session: exportSession,
      connectionId: info.connectionId,
      reqs: [request],
      labels: [{ database: null }],
    };
    const earlyCancel = {
      type: "cancel" as const,
      session: exportSession,
      jobId: request.exportId,
      beforeAcceptance: true as const,
    };

    fromChild(earlyCancel);
    fromChild(delayedRun);
    expect(run).not.toHaveBeenCalled();
    expect(cancel).not.toHaveBeenCalled();
    expect(snapshots().at(-1)?.message).toMatchObject({
      session: exportSession,
      run: null,
      settledExportId: request.exportId,
    });

    const fresh = { ...request, exportId: "fresh-job" };
    fromChild({ ...delayedRun, reqs: [fresh] });
    expect(run).toHaveBeenCalledExactlyOnceWith(info.connectionId, fresh, expect.any(Function));
    expect(cancel).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(useExportStore.getState().open).toBe(false));
  });

  it("retries only the owner's remaining database and ignores stale or duplicate retry messages", async () => {
    const writtenPath = "C:/QA/Exports/first/users.json";
    const remainingPath = "C:/QA/Exports/second/users.json";
    const completed = { tables: [], paths: [writtenPath], rows: 1, bytes: 20, durationMs: 1 };
    let finish!: (result: typeof completed) => void;
    const inFlight = new Promise<typeof completed>((resolve) => {
      finish = resolve;
    });
    const run = vi
      .spyOn(ipc.exports, "runTables")
      .mockResolvedValueOnce(completed)
      .mockRejectedValueOnce(new Error("The second export destination is unavailable"))
      .mockReturnValueOnce(inFlight);
    const reqs: ExportTablesRequest[] = [
      {
        exportId: "initial-export",
        target: "C:/QA/Exports/first",
        database: null,
        tables: [users],
        format: { format: "json", ndjson: false, pretty: true },
        layout: "filePerTable",
        encoding: "utf8",
        createFolder: true,
      },
      {
        exportId: "failed-export",
        target: "C:/QA/Exports/second",
        database: "second",
        tables: [users],
        format: { format: "json", ndjson: false, pretty: true },
        layout: "filePerTable",
        encoding: "utf8",
        createFolder: true,
      },
    ];
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({
      type: "run",
      session: session(),
      connectionId: info.connectionId,
      reqs,
      labels: [{ database: "first" }, { database: "second" }],
      review: "original table export settings",
    });

    try {
      await vi.waitFor(() =>
        expect(snapshots().at(-1)?.message.tablesRecovery).toMatchObject({
          review: "original table export settings",
          paths: [writtenPath],
        }),
      );
      const recovery = snapshots().at(-1)!.message.tablesRecovery!;
      expect(recovery.id).toBeTruthy();
      expect(run).toHaveBeenCalledTimes(2);
      const retry = {
        type: "retry" as const,
        session: session(),
        recoveryId: recovery.id,
        exportId: "retry-export",
      };

      fromChild(retry, "export-other");
      fromChild({ ...retry, session: retry.session - 1 });
      fromChild({ ...retry, recoveryId: "stale-recovery" });
      await flush();
      expect(run).toHaveBeenCalledTimes(2);

      fromChild(retry);
      await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(3));
      expect(snapshots().at(-1)?.message).not.toHaveProperty("declinedExportId");
      expect(run.mock.calls[2]![0]).toBe(info.connectionId);
      const worker = run.mock.calls[2]![1];
      expect(worker).toEqual({ ...reqs[1], exportId: expect.any(String), preserveExisting: true });
      expect(worker.exportId).not.toBe(reqs[1]!.exportId);
      fromChild(retry);
      fromChild({ ...retry, exportId: "duplicate-export" });
      await flush();
      expect(run).toHaveBeenCalledTimes(3);

      finish({ ...completed, paths: [remainingPath] });
      await vi.waitFor(() => expect(useExportStore.getState().open).toBe(false));
      fromChild(retry);
      expect(run).toHaveBeenCalledTimes(3);
    } finally {
      finish({ ...completed, paths: [remainingPath] });
    }
  });

  it("closes the export when the child asks, and shows the dialog if the child dies", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "close", session: session() });
    await flush();
    expect(useExportStore.getState().open).toBe(false);

    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    // Destroyed without asking (its page crashed): the export is still open, in the dialog.
    fromChild({ type: "destroyed" });
    expect(native).toHaveBeenLastCalledWith(false);
    expect(useExportStore.getState().open).toBe(true);
    const opens = open.mock.calls.length;
    useExportStore.setState({ error: "x" });
    expect(open).toHaveBeenCalledTimes(opens);
  });

  it.each([
    "during close",
    "before close IPC arrives",
    "before close",
    "with a stale job ID",
    "with unsuccessful retirement",
  ] as const)("handles a partial table export failure %s", async (timing) => {
    const writtenPath = "C:/QA/Exports/first/users.json";
    const error = vi.spyOn(toast, "error").mockReturnValue("failure");
    const first: ExportTablesRequest = {
      exportId: "initial-export",
      target: "C:/QA/Exports/first",
      database: null,
      tables: [users],
      format: { format: "json", ndjson: false, pretty: true },
      layout: "filePerTable",
      encoding: "utf8",
      createFolder: true,
    };
    const second = {
      ...first,
      exportId: "remaining-export",
      target: "C:/QA/Exports/second",
      database: "second",
    };
    let failSecond!: (error: Error) => void;
    const inFlight = new Promise<never>((_resolve, reject) => (failSecond = reject));
    const completed = { tables: [], paths: [writtenPath], rows: 1, bytes: 20, durationMs: 1 };
    const run = vi
      .spyOn(ipc.exports, "runTables")
      .mockResolvedValueOnce(completed)
      .mockReturnValueOnce(inFlight);
    windows.live.mockResolvedValue([{ label: CHILD }]);
    let failClose: ((reason: Error) => void) | undefined;
    if (timing === "with unsuccessful retirement") {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      windows.hide.mockRejectedValue(new Error("hide failed"));
      windows.visible.mockResolvedValue(true);
      closed
        .mockReturnValueOnce(new Promise<void>((_resolve, reject) => (failClose = reject)))
        .mockRejectedValueOnce(new Error("retry failed"));
    }
    const reopened = "export-reopened";
    open.mockResolvedValueOnce(CHILD).mockResolvedValueOnce(reopened);
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "shown" });
    const exportSession = session();
    fromChild({
      type: "run",
      session: exportSession,
      connectionId: info.connectionId,
      reqs: [first, second],
      labels: [{ database: "first" }, { database: "second" }],
      review: "original table export settings",
    });
    await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(2));

    if (timing === "during close" || timing === "with unsuccessful retirement") {
      fromChild({ type: "close", session: exportSession });
      await flush();
      expect(closed).toHaveBeenCalledExactlyOnceWith(CHILD);
    }
    // Windows can finish the export before its child has gone away.
    failSecond(new Error("The second export destination is unavailable"));
    await flush();
    const recovery = useExportStore.getState().tablesRecovery;
    expect(useExportStore.getState()).toMatchObject({ open: true, run: null });
    expect(recovery?.paths).toEqual([writtenPath]);
    expect(error).not.toHaveBeenCalled();

    if (timing === "with unsuccessful retirement") {
      failClose?.(new Error("destroy dispatch failed"));
      await flush();
      expect(useExportStore.getState()).toMatchObject({ open: true, tablesRecovery: recovery });
      expect(error).not.toHaveBeenCalled();
    }
    if (
      timing === "before close" ||
      timing === "with a stale job ID" ||
      timing === "with unsuccessful retirement"
    ) {
      // Closing a failure the user can already see dismisses it.
      expect(snapshots().at(-1)?.message).toMatchObject({
        tablesRecovery: { paths: [writtenPath] },
      });
      fromChild({
        type: "close",
        session: exportSession,
        ...(timing === "with a stale job ID" && { jobId: "older-export" }),
      });
      fromChild({ type: "destroyed" });
      await flush();
      expect(useExportStore.getState()).toMatchObject({ open: false, tablesRecovery: null });
      expect(error).not.toHaveBeenCalled();
      return;
    }

    if (timing === "before close IPC arrives") {
      // The child last showed database two in progress when the user clicked Close.
      fromChild({ type: "close", session: exportSession, jobId: first.exportId });
      await flush();
      expect(closed).toHaveBeenCalledExactlyOnceWith(CHILD);
    }
    fromChild({ type: "destroyed" });
    await flush();
    expect(useExportStore.getState()).toMatchObject({ open: false, tablesRecovery: recovery });
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "Could not export",
      expect.objectContaining({
        id: recovery?.id,
        description: expect.stringContaining("The second export destination is unavailable"),
        action: expect.objectContaining({ label: "Show" }),
      }),
    );
    const { action } = error.mock.lastCall![1] as { action: Action };
    const preventDefault = vi.fn();
    const click = { preventDefault } as unknown as Parameters<Action["onClick"]>[0];
    action.onClick(click);
    expect(preventDefault).not.toHaveBeenCalled();
    await flush();
    fromChild({ type: "ready" }, reopened);
    expect(snapshots().at(-1)).toMatchObject({
      child: reopened,
      message: { session: exportSession, tablesRecovery: { paths: [writtenPath] } },
    });
    expect(run).toHaveBeenCalledTimes(2);
  });

  it("keeps a visible Export and its draft available when native close fails until the same child retries", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    windows.live.mockResolvedValue([{ label: CHILD }, { label: "export-other" }]);
    windows.hide.mockRejectedValue(new Error("hide failed"));
    windows.visible.mockResolvedValue(true);
    closed.mockRejectedValue(new Error("destroy dispatch failed"));
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "shown" });
    const currentSession = session();
    const draft = selectedTablesDraft();
    fromChild({ type: "draft", session: currentSession, draft });

    fromChild({ type: "close", session: currentSession });
    await flush();

    expect(useExportStore.getState()).toMatchObject({ open: true, tablesDraft: draft });
    expect(native).toHaveBeenLastCalledWith(true);
    expect(open).toHaveBeenCalledOnce();
    expect(closed.mock.calls).toEqual([[CHILD], [CHILD]]);

    const lastDraft = { ...draft, search: "updated" };
    fromChild({ type: "draft", session: currentSession, draft: lastDraft });
    closed.mockResolvedValue(undefined);
    fromChild({ type: "close", session: currentSession }, "export-other");
    expect(closed).toHaveBeenCalledTimes(2);
    fromChild({ type: "close", session: currentSession });
    fromChild({ type: "close", session: currentSession });
    await flush();

    expect(closed.mock.calls).toEqual([[CHILD], [CHILD], [CHILD]]);
    expect(useExportStore.getState()).toMatchObject({ open: true, tablesDraft: lastDraft });
    fromChild({ type: "destroyed" }, "export-other");
    expect(native).toHaveBeenLastCalledWith(true);
    fromChild({ type: "destroyed" });
    await flush();

    expect(useExportStore.getState().open).toBe(false);
    expect(native).toHaveBeenLastCalledWith(false);
    expect(windows.focus).not.toHaveBeenCalled();
  });

  it("keeps a newer Export request pending until the failed child can retire", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    windows.live.mockResolvedValue([{ label: CHILD }]);
    windows.hide.mockRejectedValue(new Error("hide failed"));
    windows.visible.mockResolvedValue(true);
    let failClose!: (error: Error) => void;
    closed
      .mockImplementationOnce(() => new Promise((_, reject) => (failClose = reject)))
      .mockRejectedValueOnce(new Error("retry failed"));
    const reopened = "export-reopened";
    open.mockResolvedValueOnce(CHILD).mockResolvedValueOnce(reopened);
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    const originalSession = session();
    fromChild({ type: "close", session: originalSession });
    await flush();

    openExportTables(info.connectionId, [{ ...users, name: "posts" }]);
    const newSession = session();
    expect(newSession).not.toBe(originalSession);
    expect(open).toHaveBeenCalledOnce();
    expect(native).toHaveBeenLastCalledWith(true);

    failClose(new Error("destroy dispatch failed"));
    await flush();
    expect(snapshots().at(-1)).toMatchObject({
      child: CHILD,
      message: { session: originalSession },
    });
    expect(open).toHaveBeenCalledOnce();

    fromChild({ type: "close", session: originalSession });
    fromChild({ type: "destroyed" });
    await flush();
    fromChild({ type: "ready" }, reopened);

    expect(open).toHaveBeenCalledTimes(2);
    expect(snapshots().at(-1)).toMatchObject({ child: reopened, message: { session: newSession } });
    expect(useExportStore.getState()).toMatchObject({ open: true, session: newSession });
  });

  it("stops: closes its window and no longer follows the store", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    stop?.();
    stop = undefined;
    expect(closed).toHaveBeenCalledWith(CHILD);
    sent.mockClear();
    useExportStore.setState({ error: "x" });
    fromChild({ type: "ready" });
    expect(sent).not.toHaveBeenCalled();
  });
});
