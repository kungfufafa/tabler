import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applyToEditor,
  dropEditor,
  getEditorState,
  seedEditor,
} from "@/features/editor/editorStates";
import * as unsavedGuard from "@/hooks/useUnsavedGuard";
import { ipc } from "@/lib/ipc";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import * as recovery from "./closedWindowSessions";
import { useConnectionsStore } from "./connections";
import { resetPrefsForTests, setPref } from "./prefs";
import { useQueryTabsStore } from "./queryTabs";
import { SESSION_KEY, SESSION_VERSION, type Session } from "./session";
import {
  flushSession,
  installSecondarySessionPersistence,
  installSessionPersistence,
  resetSessionForTests,
  SESSION_SAVE_DEBOUNCE_MS,
} from "./sessionPersist";
import { useTabsStore } from "./tabs";

const secondaryInstance = "workspace-for-test";
const primary: Session = {
  version: SESSION_VERSION,
  activeProfileId: "primary-only",
  activeDatabase: "main",
  workspaces: [
    {
      profileId: "primary-only",
      open: true,
      database: "main",
      schema: null,
      activeTab: 0,
      tabs: [
        { kind: "query", title: "Main window", sql: "select 'main';", cursor: 0, filePath: null },
      ],
    },
  ],
};

let stopSecondary: (() => void) | undefined;
let queryId: string | undefined;

function resetWorkspace() {
  if (queryId) dropEditor(queryId);
  queryId = undefined;
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useQueryTabsStore.setState({ slices: {} });
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    closeRequest: null,
    queryCounter: 0,
  });
}

beforeEach(async () => {
  resetSessionForTests();
  resetMockSettings();
  resetPrefsForTests();
  setPref("autoSaveQueryTabs", "all");
  resetWorkspace();
  await ipc.settings.set(SESSION_KEY, primary);
});

afterEach(() => {
  stopSecondary?.();
  stopSecondary = undefined;
  resetSessionForTests();
  resetWorkspace();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const draft = "select 'secondary';";
const changedDraft = "select 'edited after saving';";

function editDraft(tabId: string, sql: string) {
  applyToEditor(tabId, (state) => ({
    changes: { from: 0, to: state.doc.length, insert: sql },
  }));
}

async function scratchQuery(sql = draft): Promise<string> {
  const info = await ipc.connections.connect("p-local-pg");
  useConnectionsStore.getState().add(info);
  const id = useTabsStore.getState().newQuery(info.connectionId);
  queryId = id;
  seedEditor(id, "");
  editDraft(id, sql);
  expect(useTabsStore.getState().tabs.find((tab) => tab.id === id)).toMatchObject({
    dirty: true,
  });
  return id;
}

function workspaceContaining(sql: string) {
  return expect.objectContaining({
    profileId: "p-local-pg",
    tabs: [expect.objectContaining({ kind: "query", sql, filePath: null })],
  });
}

function snapshotContaining(sql: string) {
  return expect.objectContaining({ workspaces: [workspaceContaining(sql)] });
}

async function reloadSecondaryWithSavedDraft() {
  await scratchQuery();
  stopSecondary = installSecondarySessionPersistence(secondaryInstance);
  expect(await flushSession()).not.toBeNull();

  resetSessionForTests();
  resetWorkspace();
  stopSecondary = installSecondarySessionPersistence(secondaryInstance);
}

describe("secondary-window session persistence", () => {
  it("saves the dirty scratch query before closing without overwriting the primary session", async () => {
    const id = await scratchQuery();
    const write = vi.spyOn(recovery, "writeWindowRecovery").mockResolvedValue(true);
    const settingsWrite = vi.spyOn(ipc.settings, "set");
    let finishClose!: () => void;
    const closing = new Promise<void>((resolve) => (finishClose = resolve));
    const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockReturnValue(closing);
    stopSecondary = installSecondarySessionPersistence(secondaryInstance);

    try {
      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
      expect(useTabsStore.getState().closeRequest).toBeNull();
      await vi.waitFor(() => expect(close).toHaveBeenCalledExactlyOnceWith(expect.any(Function)));
      expect(write).toHaveBeenLastCalledWith(
        expect.any(String),
        secondaryInstance,
        snapshotContaining(draft),
      );
      expect(write.mock.lastCall?.[0]).not.toBe(secondaryInstance);
      expect(settingsWrite.mock.calls.map(([key]) => key)).not.toContain(SESSION_KEY);
      expect((await ipc.settings.get())[SESSION_KEY]).toEqual(primary);

      const revalidate = close.mock.calls[0]![0]!;
      expect(revalidate()).toBe(true);
      editDraft(id, changedDraft);
      expect(revalidate()).toBe(false);
      expect(useTabsStore.getState().closeRequest?.dirty).toMatchObject([{ id, count: 1 }]);
      expect(getEditorState(id)?.doc.toString()).toBe(changedDraft);
    } finally {
      finishClose();
      await closing;
    }
  });

  it("updates isolated recovery on edits and retires it after a durable primary save on promotion", async () => {
    const id = await scratchQuery();
    vi.useFakeTimers();
    const write = vi.spyOn(recovery, "writeWindowRecovery").mockResolvedValue(true);
    const clear = vi.spyOn(recovery, "clearWindowRecovery").mockResolvedValue(true);
    const settingsWrite = vi.spyOn(ipc.settings, "set");
    stopSecondary = installSecondarySessionPersistence(secondaryInstance);

    await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
    expect(write).toHaveBeenCalledExactlyOnceWith(
      expect.any(String),
      secondaryInstance,
      snapshotContaining(draft),
    );
    const recoveryId = write.mock.calls[0]![0];
    expect(recoveryId).not.toBe(secondaryInstance);
    editDraft(id, changedDraft);
    await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);
    expect(write).toHaveBeenCalledTimes(2);
    expect(write).toHaveBeenLastCalledWith(
      recoveryId,
      secondaryInstance,
      snapshotContaining(changedDraft),
    );
    expect(settingsWrite.mock.calls.map(([key]) => key)).not.toContain(SESSION_KEY);
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(primary);

    installSessionPersistence();
    settingsWrite.mockRejectedValueOnce(new Error("settings temporarily unavailable"));
    expect(await flushSession()).toBeNull();
    expect(clear).not.toHaveBeenCalled();
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(primary);

    expect(await flushSession()).not.toBeNull();
    expect(settingsWrite).toHaveBeenLastCalledWith(SESSION_KEY, snapshotContaining(changedDraft));
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(snapshotContaining(changedDraft));
    expect(clear).toHaveBeenCalledExactlyOnceWith(recoveryId);
    expect(write).toHaveBeenCalledTimes(2);
  });

  it("preserves the previous renderer's durable draft when an empty reload is promoted", async () => {
    await reloadSecondaryWithSavedDraft();
    await flushSession();
    installSessionPersistence();
    expect(await flushSession()).not.toBeNull();

    const recovered = await recovery.claimWindowRecovery(new Set(), "later-window");
    expect(recovered).toMatchObject({ workspace: workspaceContaining(draft) });
  });

  it("keeps the previous and new renderer's drafts independently recoverable after reload", async () => {
    await reloadSecondaryWithSavedDraft();
    await scratchQuery(changedDraft);
    expect(await flushSession()).not.toBeNull();
    expect((await ipc.settings.get())[SESSION_KEY]).toEqual(primary);

    const first = await recovery.claimWindowRecovery(new Set(), "later-window");
    const second = await recovery.claimWindowRecovery(new Set(), "later-window");
    expect([first, second]).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ workspace: workspaceContaining(draft) }),
        expect.objectContaining({ workspace: workspaceContaining(changedDraft) }),
      ]),
    );
    expect(first?.id).not.toBe(second?.id);
  });

  it.each(["failed", "stale"] as const)(
    "keeps the discard confirmation when the recovery write is %s",
    async (outcome) => {
      const id = await scratchQuery();
      let settle!: (saved: boolean) => void;
      const writing = new Promise<boolean>((resolve) => (settle = resolve));
      const write = vi.spyOn(recovery, "writeWindowRecovery").mockReturnValue(writing);
      const settingsWrite = vi.spyOn(ipc.settings, "set");
      const close = vi.spyOn(unsavedGuard, "closeWindowNow").mockResolvedValue();
      stopSecondary = installSecondarySessionPersistence(secondaryInstance);

      expect(useTabsStore.getState().requestWindowClose()).toBe(false);
      await vi.waitFor(() => expect(write).toHaveBeenCalled());
      try {
        expect(useTabsStore.getState().closeRequest).toBeNull();
        expect(close).not.toHaveBeenCalled();
        if (outcome === "stale") editDraft(id, changedDraft);
      } finally {
        settle(outcome === "stale");
      }

      await vi.waitFor(() => {
        expect(useTabsStore.getState().closeRequest).toMatchObject({
          kind: "window",
          dirty: [expect.objectContaining({ id, count: 1 })],
        });
      });
      expect(close).not.toHaveBeenCalled();
      expect(settingsWrite.mock.calls.map(([key]) => key)).not.toContain(SESSION_KEY);
      expect((await ipc.settings.get())[SESSION_KEY]).toEqual(primary);
      useTabsStore.getState().cancelClose();
      expect(getEditorState(id)?.doc.toString()).toBe(outcome === "stale" ? changedDraft : draft);
    },
  );
});
