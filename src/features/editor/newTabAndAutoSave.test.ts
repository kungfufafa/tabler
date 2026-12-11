import { diagnosticCount } from "@codemirror/lint";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { resetMockQueryState } from "@/lib/ipc/mock/query";
import { useConnectionsStore } from "@/stores/connections";
import {
  DEFAULT_PREFS,
  fileAutoSaveIntentStorageKey,
  getPrefs,
  PREFS_KEY,
  resetPrefsForTests,
  setFileAutoSaveScope,
  setPref,
} from "@/stores/prefs";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { registerWindowWork, useTabsStore } from "@/stores/tabs";
import { applyToEditor, getEditorState, seedEditor } from "./editorStates";
import { explainQuery, runQuery, saveQuery, saveSelectionAs } from "./controller";
import {
  autoSaveFile,
  FILE_AUTOSAVE_DELAY_MS,
  installFileAutoSave,
  pauseFileAutoSavesForClose,
  resetFileAutoSaveForTests,
} from "./fileAutoSave";
import * as files from "./files";
import { installQueryTabLifecycle } from "./lifecycle";
import { openFileInNewQueryTab } from "./openSql";
import {
  lastScript,
  newTabScript,
  openNewQueryTab,
  rememberLastScript,
  resetLastScriptsForTests,
} from "./newTab";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

let info: ConnectionInfo;

beforeAll(async () => {
  info = await ipc.connections.connect("p-local-pg");
  installQueryTabLifecycle();
  installFileAutoSave();
});

afterAll(async () => {
  await ipc.connections.disconnect(info.connectionId);
});

beforeEach(() => {
  resetMockQueryState({ emptyHistory: true });
  resetPrefsForTests();
  resetLastScriptsForTests();
  resetFileAutoSaveForTests();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(info);
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    closeRequest: null,
    queryCounter: 0,
    splits: {},
  });
  useQueryTabsStore.setState({ slices: {} });
  toast.error.mockClear();
});

const doc = (id: string) => getEditorState(id)?.doc.toString();
const dirty = (id?: string) => {
  const tabs = useTabsStore.getState().tabs;
  const tab = id ? tabs.find((tab) => tab.id === id) : tabs[0];
  return tab?.kind === "query" ? tab.dirty === true : false;
};
const type = (id: string, text: string) =>
  applyToEditor(id, (s) => ({ changes: { from: s.doc.length, insert: text } }));

async function attachSqlFile(id: string, path: string): Promise<string> {
  await ipc.sqlFiles.write(path, "select 1;");
  const { revision } = await ipc.sqlFiles.readHead(path, null);
  expect(revision).toEqual(expect.any(String));
  updateQueryTab(id, { filePath: path, fileRevision: revision });
  return revision!;
}

describe("Command + T should open", () => {
  it("brings back the last closed script when no query tab of the connection is open", () => {
    const first = openNewQueryTab(info.connectionId)!;
    expect(doc(first) ?? "").toBe("");
    seedEditor(first, "select 'kept';");
    useTabsStore.getState().close(first);
    expect(lastScript(info.profileId)).toBe("select 'kept';");

    const second = openNewQueryTab(info.connectionId)!;
    expect(doc(second)).toBe("select 'kept';");
    // One is open now: the next tab starts empty.
    const third = openNewQueryTab(info.connectionId)!;
    expect(doc(third) ?? "").toBe("");
  });

  it("opens an empty tab with “Empty tab”, or when query tabs are not saved", () => {
    rememberLastScript(info.profileId, "select 1;");
    setPref("newTabOpens", "empty");
    expect(newTabScript(info.connectionId)).toBeNull();
    setPref("newTabOpens", "query");
    setPref("autoSaveQueryTabs", "none");
    expect(newTabScript(info.connectionId)).toBeNull();
    setPref("autoSaveQueryTabs", "all");
    expect(newTabScript(info.connectionId)).toBe("select 1;");
    // Blank text is not remembered.
    rememberLastScript(info.profileId, "   ");
    expect(lastScript(info.profileId)).toBe("select 1;");
  });

  it("validates the pane being replaced by a new query and leaves the other pane visible", () => {
    const { connectionId } = info;
    const tabs = useTabsStore.getState();
    const left = tabs.openTable(connectionId, { schema: "public", name: "users" });
    const right = tabs.splitRight(left)!;
    const stageLeft = vi.fn(() => false);
    const stageRight = vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true);
    const unregister = registerWindowWork(() => [
      { id: "left-cell", tabId: left, title: "Left cell", count: 1, stage: stageLeft },
      { id: "right-cell", tabId: right, title: "Right cell", count: 1, stage: stageRight },
    ]);

    try {
      expect(openNewQueryTab(connectionId)).toBeNull();
      expect(useTabsStore.getState()).toMatchObject({ activeId: right, queryCounter: 0 });

      const query = openNewQueryTab(connectionId);
      expect(query).not.toBeNull();
      expect(useTabsStore.getState()).toMatchObject({
        activeId: query,
        queryCounter: 1,
        splits: { [connectionId]: { shown: [left, query] } },
      });
      expect(stageLeft).not.toHaveBeenCalled();
      expect(stageRight).toHaveBeenCalledTimes(2);
    } finally {
      unregister();
    }
  });
});

it("stops a closing tab's query before it reaches the backend", async () => {
  const tabs = useTabsStore.getState();
  const id = tabs.newQuery(info.connectionId);
  seedEditor(id, "select 42");
  const run = ipc.query.run;
  let release!: () => void;
  const beforeDispatch = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = vi.spyOn(ipc.query, "run").mockImplementationOnce(async (...args) => {
    await beforeDispatch;
    return run(...args);
  });
  const cancel = vi.spyOn(ipc.query, "cancel");
  const execution = runQuery(id);
  try {
    await vi.waitFor(() => expect(running).toHaveBeenCalledTimes(1));
    const queryId = getQueryTab(id).run?.id;
    tabs.close(id);
    expect(tabs.confirmClose()?.dirty).toMatchObject([{ id, running: true }]);
    expect(cancel).toHaveBeenCalledExactlyOnceWith(info.connectionId, queryId, true);
    await cancel.mock.results[0]?.value;

    release();
    await execution;
    await expect(running.mock.results[0]?.value).rejects.toMatchObject({
      payload: { code: "CANCELLED" },
    });
    expect(useTabsStore.getState().tabs).toEqual([]);
  } finally {
    release();
    await execution;
    running.mockRestore();
    cancel.mockRestore();
  }
});

it.each(["reopened", "removed from history"])(
  "ignores a late Explain error after a plan-only tab is %s",
  async (destination) => {
    const tabs = useTabsStore.getState();
    const id = tabs.newQuery(info.connectionId);
    const sql = "select 42";
    seedEditor(id, sql);
    let finish!: () => void;
    const response = new Promise<never>((_, reject) => {
      finish = () =>
        reject({
          code: "QUERY_FAILED",
          message: "Old Explain error",
          position: { offset: 7, line: 1, column: 8 },
        });
    });
    const explain = vi.spyOn(ipc.query, "explain").mockReturnValueOnce(response);
    const cancel = vi.spyOn(ipc.query, "cancel").mockResolvedValueOnce();
    const run = vi.spyOn(ipc.query, "run");
    const explaining = explainQuery(id);

    try {
      await vi.waitFor(() => expect(explain).toHaveBeenCalledOnce());
      const plan = getQueryTab(id).plan!;
      expect(plan.status).toBe("running");
      expect(getQueryTab(id).run).toBeNull();
      tabs.close(id);
      expect(tabs.confirmClose()?.dirty).toMatchObject([{ id, running: true }]);
      expect(cancel).toHaveBeenCalledExactlyOnceWith(info.connectionId, plan.id, true);

      if (destination === "reopened") {
        tabs.reopenClosed();
        expect(useTabsStore.getState().activeId).toBe(id);
        expect(doc(id)).toBe(sql);
        expect(getQueryTab(id)).toMatchObject({ plan: null, pane: "messages" });

        await runQuery(id);
        expect(run).toHaveBeenCalledOnce();
        const current = getQueryTab(id).run;
        expect(current?.status).toBe("done");

        finish();
        await explaining;
        expect(getQueryTab(id)).toMatchObject({ plan: null, run: current });
        expect(diagnosticCount(getEditorState(id)!)).toBe(0);
      } else {
        tabs.closeForConnection(info.connectionId);
        expect(useQueryTabsStore.getState().slices[id]).toBeUndefined();
        finish();
        await explaining;
        expect(useQueryTabsStore.getState().slices[id]).toBeUndefined();
        expect(getEditorState(id)).toBeNull();
      }
    } finally {
      finish();
      await explaining;
      explain.mockRestore();
      cancel.mockRestore();
      run.mockRestore();
    }
  },
);

describe("Automatically save queries while editing", () => {
  it("protects another editor's saved version and keeps the conflicting draft available", async () => {
    setPref("editorAutoSaveFiles", false);
    const path = "/tmp/edited-in-two-windows.sql";
    const copy = "/tmp/recovered-draft.sql";
    await ipc.sqlFiles.write(path, "select 1;");
    const original = (await files.readSqlFileGuarded(path))!;
    const first = openFileInNewQueryTab(info.connectionId, path, original, "postgres");
    const second = openFileInNewQueryTab(info.connectionId, path, original, "postgres");
    type(first, "\nselect 2;");
    expect(await saveQuery(first)).toBe(true);
    type(second, "\nselect 3;");

    setPref("editorAutoSaveFiles", true);
    expect(await autoSaveFile(second)).toBe(false);
    setPref("editorAutoSaveFiles", false);
    expect(toast.error).toHaveBeenCalledWith(
      "Could not auto-save edited-in-two-windows.sql",
      expect.objectContaining({ description: expect.stringContaining("different file") }),
    );
    expect(await saveQuery(second)).toBe(false);
    expect(await ipc.sqlFiles.read(path)).toBe("select 1;\nselect 2;");
    expect(getQueryTab(second).filePath).toBe(path);
    expect(getQueryTab(second).fileRevision).toBe(original.revision);
    expect(doc(second)).toBe("select 1;\nselect 3;");
    expect(dirty(second)).toBe(true);
    expect(toast.error).toHaveBeenCalledWith(
      "Could not save the file",
      expect.objectContaining({ description: expect.stringContaining("different file") }),
    );

    const pick = vi
      .spyOn(files, "pickSavePath")
      .mockResolvedValueOnce(path)
      .mockResolvedValueOnce(path)
      .mockResolvedValueOnce(copy);
    try {
      expect(await saveQuery(second, { saveAs: true })).toBe(false);
      expect(await saveSelectionAs(second)).toBe(false);
      expect(await saveQuery(second, { saveAs: true })).toBe(true);
      expect(getQueryTab(second).filePath).toBe(copy);
      expect(dirty(second)).toBe(false);
      type(second, "\nselect 4;");
      expect(await saveQuery(second)).toBe(true);
      expect(await ipc.sqlFiles.read(copy)).toBe("select 1;\nselect 3;\nselect 4;");
      expect(await ipc.sqlFiles.read(path)).toBe("select 1;\nselect 2;");
    } finally {
      pick.mockRestore();
    }
  });

  it.each([
    { label: "Save As", selectionOnly: false },
    { label: "Save Selection As", selectionOnly: true },
  ])(
    "keeps the SQL draft and allows $label again after a rejected picker",
    async ({ selectionOnly }) => {
      setPref("editorAutoSaveFiles", false);
      const id = useTabsStore.getState().newQuery(info.connectionId);
      const initial = "select 1;";
      const selection = "select 2;";
      const edited = `${initial}\n${selection}`;
      const path = "/tmp/picker-rejection-original.sql";
      const copy = "/tmp/picker-rejection-retry.sql";
      seedEditor(id, initial);
      const revision = await attachSqlFile(id, path);
      type(id, `\n${selection}`);
      applyToEditor(id, () => ({ selection: { anchor: initial.length + 1, head: edited.length } }));
      const save = () => (selectionOnly ? saveSelectionAs(id) : saveQuery(id, { saveAs: true }));
      const picker = vi
        .spyOn(files, "pickSavePath")
        .mockRejectedValueOnce(new Error("Could not open the native picker"))
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(copy);
      const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");

      try {
        await expect(save()).resolves.toBe(false);
        expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not save the file", {
          description: "Could not open the native picker",
        });
        await expect(save()).resolves.toBe(false);
        expect(toast.error).toHaveBeenCalledOnce();
        expect(write).not.toHaveBeenCalled();
        expect(doc(id)).toBe(edited);
        expect(dirty(id)).toBe(true);
        expect(getQueryTab(id)).toMatchObject({ filePath: path, fileRevision: revision });
        expect(getEditorState(id)?.selection.main.from).toBe(initial.length + 1);
        expect(getEditorState(id)?.selection.main.to).toBe(edited.length);

        await expect(save()).resolves.toBe(true);
        expect(await ipc.sqlFiles.read(copy)).toBe(selectionOnly ? `${selection}\n` : edited);
        expect(await ipc.sqlFiles.read(path)).toBe(initial);
        expect(getQueryTab(id).filePath).toBe(selectionOnly ? path : copy);
        expect(dirty(id)).toBe(selectionOnly);
      } finally {
        picker.mockRestore();
        write.mockRestore();
      }
    },
  );

  it.each([
    { label: "Save As", selectionOnly: false },
    { label: "Save Selection As", selectionOnly: true },
  ])("keeps the draft when $label picks a stale file alias", async ({ selectionOnly }) => {
    setPref("editorAutoSaveFiles", false);
    const id = useTabsStore.getState().newQuery(info.connectionId);
    const path = "C:\\QA\\query.sql";
    const alias = "C:\\QA\\QUERY.sql";
    const newer = "select 'changed on disk';";
    const draft = "select 1;\nselect 2;";
    seedEditor(id, "select 1;");
    const revision = await attachSqlFile(id, path);
    type(id, "\nselect 2;");
    applyToEditor(id, () => ({ selection: { anchor: 0, head: "select 1;".length } }));
    await ipc.sqlFiles.write(path, newer);
    const pick = vi.spyOn(files, "pickSavePath").mockResolvedValueOnce(alias);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockRejectedValueOnce({
      code: "SQL_FILE_CHANGED",
      message: "The file changed on disk",
    });

    try {
      const saved = selectionOnly
        ? await saveSelectionAs(id)
        : await saveQuery(id, { saveAs: true });
      expect(saved).toBe(false);
      expect(write).toHaveBeenCalledExactlyOnceWith(
        alias,
        selectionOnly ? "select 1;\n" : draft,
        null,
        undefined,
        [{ path, revision }],
      );
      expect(await ipc.sqlFiles.read(path)).toBe(newer);
      expect(getQueryTab(id)).toMatchObject({ filePath: path, fileRevision: revision });
      expect(doc(id)).toBe(draft);
      expect(dirty(id)).toBe(true);
      expect(toast.error).toHaveBeenCalledWith(
        "Could not save the file",
        expect.objectContaining({ description: expect.stringContaining("different file") }),
      );
    } finally {
      pick.mockRestore();
      write.mockRestore();
    }
  });

  it("sends the live link first when Save As changes the tab link during another picker", async () => {
    setPref("editorAutoSaveFiles", false);
    const originalPath = "C:\\QA\\original.sql";
    const newerPath = "C:\\QA\\replacement.sql";
    const newerDiskText = "select 'someone else';";
    const id = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(id, "select 1;");
    const originalRevision = await attachSqlFile(id, originalPath);
    type(id, "\nselect 2;");
    let finish!: (path: string | null) => void;
    const picking = new Promise<string | null>((resolve) => (finish = resolve));
    const pick = vi
      .spyOn(files, "pickSavePath")
      .mockReturnValueOnce(picking)
      .mockResolvedValueOnce(newerPath);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    const olderSave = saveQuery(id, { saveAs: true });

    try {
      expect(await saveQuery(id, { saveAs: true })).toBe(true);
      const newerRevision = getQueryTab(id).fileRevision;
      expect(newerRevision).toEqual(expect.any(String));
      expect(newerRevision).not.toBe(originalRevision);
      type(id, "\nselect 3;");
      await ipc.sqlFiles.write(originalPath, newerDiskText);
      finish(originalPath);

      await expect(olderSave).resolves.toBe(false);
      expect(write).toHaveBeenNthCalledWith(2, originalPath, doc(id), null, undefined, [
        { path: newerPath, revision: newerRevision },
        { path: originalPath, revision: originalRevision },
      ]);
      expect(await ipc.sqlFiles.read(originalPath)).toBe(newerDiskText);
      expect(getQueryTab(id)).toMatchObject({ filePath: newerPath, fileRevision: newerRevision });
      expect(dirty(id)).toBe(true);
    } finally {
      finish(null);
      await olderSave;
      pick.mockRestore();
      write.mockRestore();
    }
  });

  it.each(["Save As", "Save Selection As"] as const)(
    "ignores %s from an earlier opening of the same tab ID",
    async (operation) => {
      setPref("editorAutoSaveFiles", false);
      const tabs = useTabsStore.getState();
      const id = tabs.newQuery(info.connectionId);
      seedEditor(id, "select 'first opening';");
      const destination = `C:\\QA\\old-picker-${operation}.sql`;
      const freshDestination = `C:\\QA\\new-picker-${operation}.sql`;
      await ipc.sqlFiles.write(destination, "select 'existing file';");
      let finish!: (path: string | null) => void;
      const pick = vi
        .spyOn(files, "pickSavePath")
        .mockReturnValueOnce(new Promise((resolve) => (finish = resolve)))
        .mockResolvedValueOnce(freshDestination);
      const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
      const save = () =>
        operation === "Save As" ? saveQuery(id, { saveAs: true }) : saveSelectionAs(id);
      const saving = save();

      try {
        expect(pick).toHaveBeenCalledOnce();
        tabs.close(id);
        expect(useTabsStore.getState().tabs).toEqual([]);
        tabs.reopenClosed();
        expect(useTabsStore.getState().activeId).toBe(id);
        const newText = "select 'new opening';";
        seedEditor(id, newText);
        applyToEditor(id, () => ({ selection: { anchor: 0, head: newText.length } }));

        finish(destination);
        await expect(saving).resolves.toBe(false);
        expect(write).not.toHaveBeenCalled();
        expect(await ipc.sqlFiles.read(destination)).toBe("select 'existing file';");
        expect(getQueryTab(id).filePath).toBeNull();
        expect(doc(id)).toBe(newText);

        await expect(save()).resolves.toBe(true);
        const expected = operation === "Save Selection As" ? `${newText}\n` : newText;
        expect(await ipc.sqlFiles.read(freshDestination)).toBe(expected);
        expect(getQueryTab(id).filePath).toBe(operation === "Save As" ? freshDestination : null);
      } finally {
        finish(null);
        await saving;
        pick.mockRestore();
        write.mockRestore();
      }
    },
  );

  it("does not attach a completed Save As write to a reopened query tab", async () => {
    setPref("editorAutoSaveFiles", false);
    const tabs = useTabsStore.getState();
    const id = tabs.newQuery(info.connectionId);
    const originalText = "select 'origin';";
    seedEditor(id, originalText);
    const initialRevision = getQueryTab(id).fileRevision;
    const path = "C:\\QA\\save-as-before-reopen.sql";
    const pick = vi.spyOn(files, "pickSavePath").mockResolvedValueOnce(path);
    const writeFile = ipc.sqlFiles.writeVersioned;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let writing!: () => void;
    const didStart = new Promise<void>((resolve) => (writing = resolve));
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockImplementationOnce(async (...args) => {
        writing();
        await held;
        return writeFile(...args);
      });
    const saving = saveQuery(id, { saveAs: true });

    try {
      await didStart;
      tabs.close(id);
      tabs.reopenClosed();
      expect(useTabsStore.getState().activeId).toBe(id);
      const newText = "select 'new draft';";
      seedEditor(id, newText);
      type(id, "\nselect 2;");
      release();
      await saving;

      expect(await ipc.sqlFiles.read(path)).toBe(originalText);
      expect(getQueryTab(id).filePath).toBeNull();
      expect(getQueryTab(id).fileRevision).toBe(initialRevision);
      expect(doc(id)).toBe(`${newText}\nselect 2;`);
      expect(dirty(id)).toBe(true);
    } finally {
      release();
      await saving;
      pick.mockRestore();
      write.mockRestore();
    }
  });

  it("keeps a recovered file draft marked unsaved until the user saves it", async () => {
    setPref("editorAutoSaveFiles", false);
    const path = "/tmp/recovered-draft.sql";
    const original = "select 1;";
    await ipc.sqlFiles.write(path, original);
    const file = (await files.readSqlFileGuarded(path))!;
    const id = openFileInNewQueryTab(info.connectionId, path, file, "postgres");
    const edit = "\nselect 'recovered';";
    expect(type(id, edit)).toBe(true);
    const tabs = useTabsStore.getState();
    expect(tabs.requestClose([id])).toBe(false);
    expect(tabs.confirmClose()?.ids).toEqual([id]);

    tabs.reopenClosed();
    expect(useTabsStore.getState().activeId).toBe(id);
    expect(doc(id)).toBe(`${original}${edit}`);
    expect(getQueryTab(id)).toMatchObject({ filePath: path, fileRevision: file.revision });
    expect(await ipc.sqlFiles.read(path)).toBe(original);
    expect(dirty(id)).toBe(true);

    expect(tabs.requestClose([id])).toBe(false);
    expect(useTabsStore.getState().closeRequest?.total).toBe(1);
    tabs.cancelClose();
    await expect(saveQuery(id)).resolves.toBe(true);
    expect(await ipc.sqlFiles.read(path)).toBe(`${original}${edit}`);
    expect(dirty(id)).toBe(false);
  });

  it("keeps a reopened file tab's own revision while an earlier autosave finishes", async () => {
    const path = "C:\\QA\\autosave-before-reopen.sql";
    const initialText = "select 'on disk';";
    await ipc.sqlFiles.write(path, initialText);
    const file = (await files.readSqlFileGuarded(path))!;
    const id = openFileInNewQueryTab(info.connectionId, path, file, "postgres");
    type(id, "\nselect 'before closing';");
    const originalDraft = doc(id);
    const writeFile = ipc.sqlFiles.writeVersioned;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let writing!: () => void;
    const didStart = new Promise<void>((resolve) => (writing = resolve));
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockImplementationOnce(async (...args) => {
        writing();
        await held;
        return writeFile(...args);
      });
    const saving = autoSaveFile(id);
    try {
      await didStart;
      const tabs = useTabsStore.getState();
      tabs.close(id);
      expect(tabs.confirmClose()?.ids).toEqual([id]);
      expect(useTabsStore.getState().tabs).toEqual([]);
      tabs.reopenClosed();
      expect(useTabsStore.getState().activeId).toBe(id);
      expect(getQueryTab(id)).toMatchObject({ filePath: path, fileRevision: file.revision });

      seedEditor(id, initialText);
      type(id, "\nselect 'new opening';");
      release();
      await saving;

      expect(await ipc.sqlFiles.read(path)).toBe(originalDraft);
      expect(getQueryTab(id).fileRevision).toBe(file.revision);
      expect(doc(id)).toBe(`${initialText}\nselect 'new opening';`);
      expect(dirty(id)).toBe(true);
    } finally {
      setPref("editorAutoSaveFiles", false);
      release();
      await saving;
      write.mockRestore();
    }
  });

  it("does not mark the whole document saved after exporting a selection to its linked file", async () => {
    setPref("editorAutoSaveFiles", false);
    const path = "/tmp/whole-document.sql";
    const fullText = "select 1;\nselect 2;";
    await ipc.sqlFiles.write(path, fullText);
    const file = (await files.readSqlFileGuarded(path))!;
    const id = openFileInNewQueryTab(info.connectionId, path, file, "postgres");
    type(id, "\nselect 3;");
    applyToEditor(id, () => ({ selection: { anchor: 0, head: 9 } }));
    const pick = vi.spyOn(files, "pickSavePath").mockResolvedValueOnce(path);
    try {
      expect(await saveSelectionAs(id)).toBe(true);
      expect(await ipc.sqlFiles.read(path)).toBe("select 1;\n");
      expect(getQueryTab(id).fileRevision).toBe(file.revision);
      expect(doc(id)).toBe(`${fullText}\nselect 3;`);
      expect(dirty(id)).toBe(true);
      expect(await saveQuery(id)).toBe(false);
      expect(await ipc.sqlFiles.read(path)).toBe("select 1;\n");
    } finally {
      pick.mockRestore();
    }
  });

  it("writes a file-backed tab shortly after an edit", async () => {
    vi.useFakeTimers();
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    try {
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const revision = await attachSqlFile(id, "/tmp/auto.sql");
      type(id, "\nselect 2;");
      expect(dirty()).toBe(true);
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS - 100);
      expect(write).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(200);
      expect(write).toHaveBeenCalledExactlyOnceWith(
        "/tmp/auto.sql",
        "select 1;\nselect 2;",
        revision,
      );
      expect(dirty()).toBe(false);
      expect(await ipc.sqlFiles.read("/tmp/auto.sql")).toBe("select 1;\nselect 2;");

      // Off: edits wait for ⌘S.
      setPref("editorAutoSaveFiles", false);
      type(id, "\nselect 3;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS * 2);
      expect(write).toHaveBeenCalledOnce();
      expect(dirty()).toBe(true);
      // Back on: the pending edits save.
      setPref("editorAutoSaveFiles", true);
      await vi.advanceTimersByTimeAsync(50);
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  it("leaves untitled tabs alone and warns once when a write fails", async () => {
    const id = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(id, "select 1;");
    type(id, " -- x");
    expect(await autoSaveFile(id)).toBe(false);
    await attachSqlFile(id, "/tmp/fails.sql");
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockRejectedValue(new Error("disk full"));
    try {
      expect(await autoSaveFile(id)).toBe(false);
      expect(await autoSaveFile(id)).toBe(false);
      expect(toast.error).toHaveBeenCalledOnce();
    } finally {
      write.mockRestore();
    }
  });

  it("cancels the scheduled file write when autosave is disabled, while Save remains available", async () => {
    vi.useFakeTimers();
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    try {
      const path = "/tmp/autosave-disabled-before-write.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const revision = await attachSqlFile(id, path);
      type(id, "\nselect 2;");
      setPref("editorAutoSaveFiles", false);
      type(id, "\nselect 3;");
      const draft = "select 1;\nselect 2;\nselect 3;";

      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      expect(write).not.toHaveBeenCalled();
      expect(await ipc.sqlFiles.read(path)).toBe("select 1;");
      expect(doc(id)).toBe(draft);
      expect(dirty(id)).toBe(true);

      await expect(saveQuery(id)).resolves.toBe(true);
      expect(write).toHaveBeenCalledExactlyOnceWith(path, draft, revision);
      expect(await ipc.sqlFiles.read(path)).toBe(draft);
      expect(dirty(id)).toBe(false);
    } finally {
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  function holdFirstWrite() {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const writeFile = ipc.sqlFiles.writeVersioned;
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockImplementationOnce(async (...args) => {
        await held;
        return writeFile(...args);
      });
    return { release, write };
  }

  it("keeps newer SQL off disk through close replay and pagehide while a submitted autosave finishes", async () => {
    vi.useFakeTimers();
    const { release, write } = holdFirstWrite();
    let sent: Promise<boolean> | undefined;
    let resume: (() => void) | undefined;
    try {
      const path = "/tmp/autosave-held-through-window-close.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const revision = await attachSqlFile(id, path);
      type(id, "\nselect 2;");
      sent = autoSaveFile(id);
      const first = "select 1;\nselect 2;";
      expect(write).toHaveBeenCalledExactlyOnceWith(path, first, revision);

      type(id, "\nselect 3;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      type(id, " -- keep the newer edit");
      const draft = `${first}\nselect 3; -- keep the newer edit`;
      resume = pauseFileAutoSavesForClose();
      window.dispatchEvent(new Event("pagehide"));
      release();

      await expect(sent).resolves.toBe(true);
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      expect(write).toHaveBeenCalledOnce();
      const saved = await ipc.sqlFiles.readHead(path, null);
      expect(saved.text).toBe(first);
      expect(saved.revision).not.toBe(revision);
      expect(getQueryTab(id).fileRevision).toBe(saved.revision);
      expect(doc(id)).toBe(draft);
      expect(dirty(id)).toBe(true);

      resume();
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS - 1);
      expect(write).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenNthCalledWith(2, path, draft, saved.revision);
      expect(await ipc.sqlFiles.read(path)).toBe(draft);
      expect(dirty(id)).toBe(false);
    } finally {
      release();
      await Promise.allSettled([sent]);
      resume?.();
      resetFileAutoSaveForTests();
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  it("starts a fresh debounce when a scoped close is canceled before a queued autosave reaches disk", async () => {
    vi.useFakeTimers();
    const { release, write } = holdFirstWrite();
    let manual: Promise<boolean> | undefined;
    let queued: Promise<boolean> | undefined;
    let resume: (() => void) | undefined;
    try {
      const path = "/tmp/autosave-queued-when-close-cancelled.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const revision = await attachSqlFile(id, path);
      type(id, "\nselect 2;");
      manual = saveQuery(id);
      type(id, "\nselect 3;");
      queued = autoSaveFile(id);
      const first = "select 1;\nselect 2;";
      expect(write).toHaveBeenCalledExactlyOnceWith(path, first, revision);

      resume = pauseFileAutoSavesForClose([id]);
      resume();
      release();
      await expect(manual).resolves.toBe(true);
      await expect(queued).resolves.toBe(false);
      const saved = await ipc.sqlFiles.readHead(path, null);
      expect(saved.text).toBe(first);
      expect(dirty(id)).toBe(true);

      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS - 1);
      expect(write).toHaveBeenCalledOnce();
      await vi.advanceTimersByTimeAsync(1);
      const draft = `${first}\nselect 3;`;
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenNthCalledWith(2, path, draft, saved.revision);
      expect(await ipc.sqlFiles.read(path)).toBe(draft);
      expect(dirty(id)).toBe(false);
    } finally {
      release();
      await Promise.allSettled([manual, queued]);
      resume?.();
      resetFileAutoSaveForTests();
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  // Another renderer's localStorage write is readable before its storage event is delivered.
  function storeRemoteAutoSaveIntent(scope: string, enabled: boolean, id: string) {
    localStorage.setItem(
      fileAutoSaveIntentStorageKey(scope),
      JSON.stringify({ scope, enabled, id }),
    );
  }

  it("honors another window's Off choice for the same process before persistence or events", async () => {
    vi.useFakeTimers();
    const scope = "fixture-db";
    const otherScope = "other-db";
    setFileAutoSaveScope(scope);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saveSettings = vi.spyOn(ipc.settings, "set").mockReturnValueOnce(held);
    try {
      const path = "/tmp/autosave-remote-off-before-persist.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const initialRevision = await attachSqlFile(id, path);
      storeRemoteAutoSaveIntent(otherScope, false, "unrelated-off");
      type(id, "\nselect 2;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      const saved = "select 1;\nselect 2;";
      expect(write).toHaveBeenCalledExactlyOnceWith(path, saved, initialRevision);
      const priorRevision = getQueryTab(id).fileRevision;
      expect(getPrefs().editorAutoSaveFiles).toBe(true);

      type(id, "\nselect 3;");
      storeRemoteAutoSaveIntent(scope, false, "remote-off");
      const pendingSettings = ipc.settings.set(PREFS_KEY, {
        ...DEFAULT_PREFS,
        editorAutoSaveFiles: false,
      });
      expect(pendingSettings).toBe(held);
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      expect(write).toHaveBeenCalledOnce();
      expect(await ipc.sqlFiles.read(path)).toBe(saved);
      expect(getQueryTab(id).fileRevision).toBe(priorRevision);
      expect(doc(id)).toBe(`${saved}\nselect 3;`);
      expect(dirty(id)).toBe(true);
    } finally {
      release();
      await held;
      saveSettings.mockRestore();
      write.mockRestore();
      localStorage.removeItem(fileAutoSaveIntentStorageKey(scope));
      localStorage.removeItem(fileAutoSaveIntentStorageKey(otherScope));
      setFileAutoSaveScope(null);
      vi.useRealTimers();
    }
  });

  it("rejects old queued autosave after another window switches Off and On before event delivery", async () => {
    vi.useFakeTimers();
    const scope = "fixture-db";
    setFileAutoSaveScope(scope);
    storeRemoteAutoSaveIntent(scope, true, "initial-on");
    const { release, write } = holdFirstWrite();
    let manual: Promise<boolean> | undefined;
    let stale: Promise<boolean> | undefined;
    try {
      const path = "/tmp/autosave-remote-off-on-behind-save.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const initialRevision = await attachSqlFile(id, path);
      type(id, "\nselect 2;");
      manual = saveQuery(id);
      type(id, "\nselect 3;");
      stale = autoSaveFile(id);
      const firstSave = "select 1;\nselect 2;";
      expect(write).toHaveBeenCalledExactlyOnceWith(path, firstSave, initialRevision);
      storeRemoteAutoSaveIntent(scope, false, "later-off");
      storeRemoteAutoSaveIntent(scope, true, "latest-on");
      release();

      await expect(manual).resolves.toBe(true);
      await expect(stale).resolves.toBe(false);
      expect(write).toHaveBeenCalledOnce();
      const interim = await ipc.sqlFiles.readHead(path, null);
      expect(interim.text).toBe(firstSave);
      expect(dirty(id)).toBe(true);

      type(id, "\nselect 4;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      const draft = "select 1;\nselect 2;\nselect 3;\nselect 4;";
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenNthCalledWith(2, path, draft, interim.revision);
      expect(await ipc.sqlFiles.read(path)).toBe(draft);
      expect(dirty(id)).toBe(false);
    } finally {
      release();
      await Promise.allSettled([manual, stale]);
      write.mockRestore();
      localStorage.removeItem(fileAutoSaveIntentStorageKey(scope));
      setFileAutoSaveScope(null);
      vi.useRealTimers();
    }
  });

  it("cancels the autosave rerun after disabling and keeps the revision of the already sent write", async () => {
    vi.useFakeTimers();
    const { release, write } = holdFirstWrite();
    let sent: Promise<boolean> | undefined;
    try {
      const path = "/tmp/autosave-disabled-during-write.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const revision = await attachSqlFile(id, path);
      type(id, "\nselect 2;");
      sent = autoSaveFile(id);
      type(id, "\nselect 3;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 1);
      setPref("editorAutoSaveFiles", false);
      type(id, "\nselect 4;");
      release();

      await expect(sent).resolves.toBe(true);
      expect(write).toHaveBeenCalledExactlyOnceWith(path, "select 1;\nselect 2;", revision);
      const saved = await ipc.sqlFiles.readHead(path, null);
      expect(saved.text).toBe("select 1;\nselect 2;");
      expect(saved.revision).not.toBe(revision);
      expect(getQueryTab(id).fileRevision).toBe(saved.revision);
      expect(doc(id)).toBe("select 1;\nselect 2;\nselect 3;\nselect 4;");
      expect(dirty(id)).toBe(true);
    } finally {
      release();
      await Promise.allSettled([sent]);
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  it("waits for a fresh autosave after re-enabling while an old autosave is queued behind Save", async () => {
    vi.useFakeTimers();
    const { release, write } = holdFirstWrite();
    let manual: Promise<boolean> | undefined;
    let stale: Promise<boolean> | undefined;
    try {
      const path = "/tmp/autosave-reenabled-behind-save.sql";
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      const initialRevision = await attachSqlFile(id, path);
      type(id, "\nselect 2;");
      manual = saveQuery(id);
      type(id, "\nselect 3;");
      stale = autoSaveFile(id);
      expect(write).toHaveBeenCalledExactlyOnceWith(path, "select 1;\nselect 2;", initialRevision);
      setPref("editorAutoSaveFiles", false);
      type(id, "\nselect 4;");
      setPref("editorAutoSaveFiles", true);
      release();

      await expect(manual).resolves.toBe(true);
      await expect(stale).resolves.toBe(false);
      expect(write).toHaveBeenCalledOnce();
      const interim = await ipc.sqlFiles.readHead(path, null);
      expect(interim.text).toBe("select 1;\nselect 2;");
      expect(dirty(id)).toBe(true);

      await vi.advanceTimersByTimeAsync(1);
      const draft = "select 1;\nselect 2;\nselect 3;\nselect 4;";
      expect(write).toHaveBeenCalledTimes(2);
      expect(write).toHaveBeenNthCalledWith(2, path, draft, interim.revision);
      expect(await ipc.sqlFiles.read(path)).toBe(draft);
      expect(dirty(id)).toBe(false);
    } finally {
      release();
      await Promise.allSettled([manual, stale]);
      write.mockRestore();
      vi.useRealTimers();
    }
  });

  /** Versioned writes that stay pending until the test finishes them. */
  function deferredWrites() {
    const calls: Array<{ path: string; text: string; finish: (fail?: Error) => void }> = [];
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockImplementation(
      (path, text) =>
        new Promise<string>((resolve, reject) => {
          calls.push({ path, text, finish: (fail) => (fail ? reject(fail) : resolve(text)) });
        }),
    );
    return { calls, write };
  }

  it("keeps the latest SQL on disk when Save follows a pending autosave", async () => {
    const path = "/tmp/manual-after-auto.sql";
    const id = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(id, "select 1;");
    await attachSqlFile(id, path);
    type(id, "\nselect 2;");
    const writeFile = ipc.sqlFiles.writeVersioned;
    let finishOlder!: () => void;
    const olderWrite = new Promise<void>((resolve) => {
      finishOlder = resolve;
    });
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockImplementationOnce(async (...args) => {
        await olderWrite;
        return writeFile(...args);
      });

    const automatic = autoSaveFile(id);
    type(id, "\nselect 3;");
    const manual = saveQuery(id);
    try {
      if (write.mock.calls.length > 1) await manual;
      finishOlder();
      await automatic;
      expect(await manual).toBe(true);
      expect(await ipc.sqlFiles.read(path)).toBe("select 1;\nselect 2;\nselect 3;");
      expect(dirty()).toBe(false);
    } finally {
      finishOlder();
      await Promise.allSettled([automatic, manual]);
      write.mockRestore();
    }
  });

  it("saves later edits to the new file when Save follows a pending Save As", async () => {
    setPref("editorAutoSaveFiles", false);
    const previous = "/tmp/before-save-as.sql";
    const destination = "/tmp/after-save-as.sql";
    const id = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(id, "select 1;");
    const previousRevision = await attachSqlFile(id, previous);
    type(id, "\nselect 2;");

    const pick = vi.spyOn(files, "pickSavePath").mockResolvedValueOnce(destination);
    const writeFile = ipc.sqlFiles.writeVersioned;
    let finishSaveAs!: () => void;
    const firstWrite = new Promise<void>((resolve) => {
      finishSaveAs = resolve;
    });
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockImplementationOnce(async (...args) => {
        await firstWrite;
        return writeFile(...args);
      });
    const saveAs = saveQuery(id, { saveAs: true });
    let manual: Promise<boolean> | undefined;
    try {
      await vi.waitFor(() =>
        expect(write).toHaveBeenCalledExactlyOnceWith(
          destination,
          "select 1;\nselect 2;",
          null,
          undefined,
          [{ path: previous, revision: previousRevision }],
        ),
      );
      type(id, "\nselect 3;");
      manual = saveQuery(id);
      expect(write).toHaveBeenCalledOnce();
      expect(dirty()).toBe(true);
      finishSaveAs();
      await expect(saveAs).resolves.toBe(true);
      await expect(manual).resolves.toBe(true);
      expect(write).toHaveBeenLastCalledWith(
        destination,
        "select 1;\nselect 2;\nselect 3;",
        expect.any(String),
      );
      expect(await ipc.sqlFiles.read(previous)).toBe("select 1;");
      expect(await ipc.sqlFiles.read(destination)).toBe("select 1;\nselect 2;\nselect 3;");
      expect(getQueryTab(id).filePath).toBe(destination);
      expect(dirty()).toBe(false);
    } finally {
      finishSaveAs();
      await Promise.allSettled([saveAs, manual]);
      pick.mockRestore();
      write.mockRestore();
    }
  });

  it("never overlaps two writes of one file, and the last write holds the latest text", async () => {
    vi.useFakeTimers();
    try {
      const { calls, write } = deferredWrites();
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      await attachSqlFile(id, "/tmp/serial.sql");
      type(id, "\nselect 2;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 50);
      expect(write).toHaveBeenCalledOnce();
      expect(calls[0]!.text).toBe("select 1;\nselect 2;");

      // Typing goes on and the next timers fire while the first write has not finished.
      type(id, "\nselect 3;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 50);
      type(id, "\nselect 4;");
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS + 50);
      expect(write).toHaveBeenCalledOnce();

      // The first one ends: the next write starts then, with the latest text.
      calls[0]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(2);
      expect(calls[1]!.text).toBe("select 1;\nselect 2;\nselect 3;\nselect 4;");
      expect(dirty()).toBe(true);
      calls[1]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(dirty()).toBe(false);
      // Nothing more is written, however long we wait.
      await vi.advanceTimersByTimeAsync(FILE_AUTOSAVE_DELAY_MS * 5);
      expect(write).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("makes a save asked for during a write wait for it, then resolve once the tab is saved", async () => {
    vi.useFakeTimers();
    try {
      const { calls, write } = deferredWrites();
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      await attachSqlFile(id, "/tmp/flush.sql");
      type(id, " -- a");
      const first = autoSaveFile(id);
      type(id, " -- b");
      // A flush (the window is going away) while the write runs.
      const second = autoSaveFile(id);
      expect(second).toBe(first);
      expect(write).toHaveBeenCalledOnce();
      let settled = false;
      void second.then(() => (settled = true));
      calls[0]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(2);
      expect(settled).toBe(false);
      expect(calls[1]!.text).toBe("select 1; -- a -- b");
      calls[1]!.finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(await second).toBe(true);
      expect(dirty()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the failure toast to one per file when a queued write fails too", async () => {
    vi.useFakeTimers();
    try {
      const { calls, write } = deferredWrites();
      const id = useTabsStore.getState().newQuery(info.connectionId);
      seedEditor(id, "select 1;");
      await attachSqlFile(id, "/tmp/fails-twice.sql");
      type(id, " -- a");
      const done = autoSaveFile(id);
      type(id, " -- b");
      void autoSaveFile(id);
      calls[0]!.finish(new Error("disk full"));
      await vi.advanceTimersByTimeAsync(0);
      expect(write).toHaveBeenCalledTimes(2);
      calls[1]!.finish(new Error("disk full"));
      expect(await done).toBe(false);
      expect(toast.error).toHaveBeenCalledOnce();
      expect(dirty()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
