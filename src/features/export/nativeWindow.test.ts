import { QueryClient } from "@tanstack/react-query";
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

beforeEach(async () => {
  resetLockForTests();
  closeSettings();
  resetExportStore();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  native.mockReset();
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
    await Promise.resolve();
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
    { change: "host", keepsDraft: false },
    { change: "unverified source", keepsDraft: false },
    { change: "Safe Mode", keepsDraft: true },
  ])(
    "retains draft: $keepsDraft when reconnecting after $change",
    async ({ change, keepsDraft }) => {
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
        ).toBe("reconnected");
        const replacement =
          useConnectionsStore.getState().byId[useConnectionsStore.getState().activeId!]!.info;
        expect(replacement).toMatchObject({
          profileId: old.profileId,
          currentDatabase: old.currentDatabase,
        });
        expect(replacement.connectionId).not.toBe(old.connectionId);
        expect(useExportStore.getState()).toMatchObject(
          keepsDraft
            ? { open: true, target: { connectionId: replacement.connectionId }, tablesDraft: draft }
            : { open: false, tablesDraft: null },
        );
        expect(pickerIsCurrent()).toBe(false);
        await ipc.connections.disconnect(replacement.connectionId);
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
    fromChild({ type: "cancel", session: session() - 1 });
    expect(cancel).not.toHaveBeenCalled();
    fromChild({ type: "cancel", session: session() });
    expect(cancel).toHaveBeenCalledWith("e1");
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
    expect(native).toHaveBeenLastCalledWith(false);
  });

  it("closes the export when the child asks, and shows the dialog if the child dies", async () => {
    await start();
    openExportTables(info.connectionId, [users]);
    await flush();
    fromChild({ type: "ready" });
    fromChild({ type: "close", session: session() });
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
