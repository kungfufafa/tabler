import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { beginConnectionSessionChange } from "@/features/connections/sessionChange";
import { openSqlFile } from "@/features/deeplink/open";
import { openPendingSqlFiles } from "@/features/deeplink/openSqlFiles";
import { claimPendingFileConnection, enqueuePendingFile } from "@/features/deeplink/store";
import { closeImport, useImportStore } from "@/features/import/store";
import { loadViewerFile } from "@/features/sqlviewer/files";
import { loadViewerText, viewerText } from "@/features/sqlviewer/buffers";
import { viewerTitle } from "@/features/sqlviewer/labels";
import { SQL_VIEWER_TOOL } from "@/features/sqlviewer/open";
import { ensureDoc, getDoc, newDoc, resetSqlViewerStore } from "@/features/sqlviewer/store";
import { capsOf } from "@/lib/caps";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import { mockFileText, resetMockQueryState } from "@/lib/ipc/mock/query";
import { useConnectionsStore } from "@/stores/connections";
import { getQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { useTabsStore } from "@/stores/tabs";
import { saveQuery, openQueryFile, saveSelectionAs } from "./controller";
import { applyToEditor, getEditorState, seedEditor } from "./editorStates";
import { baseName, headTitle, readSqlFileGuarded } from "./files";
import {
  answerLargeFile,
  askLargeFile,
  HEAD_BYTES,
  LARGE_FILE_BYTES,
  LARGE_GZ_BYTES,
  sizeLabel,
  useLargeFileStore,
} from "./largeFile";
import { LargeFileDialog } from "./LargeFileDialog";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const MB = 1024 * 1024;
const BIG = "/Users/me/dumps/huge-dump.sql";
const SMALL = "/Users/me/queries/small.sql";

let info: ConnectionInfo;

beforeAll(async () => {
  info = await ipc.connections.connect("p-local-pg");
});

afterAll(async () => {
  await ipc.connections.disconnect(info.connectionId);
});

beforeEach(() => {
  resetMockQueryState({ emptyHistory: true });
  closeImport();
  resetSqlViewerStore();
  useLargeFileStore.setState({ request: null });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useConnectionsStore.getState().add(info);
  useTabsStore.setState({
    tabs: [],
    activeId: null,
    closed: [],
    closeRequest: null,
    queryCounter: 0,
  });
  useQueryTabsStore.setState({ slices: {} });
});

afterEach(() => {
  answerLargeFile("cancel");
  Object.values(toast).forEach((fn) => fn.mockReset());
  vi.restoreAllMocks();
});

/** A query tab with some text (so Open goes to a new tab, not into this one). */
function busyTab(): string {
  const id = useTabsStore.getState().newQuery(info.connectionId);
  seedEditor(id, "select 1;", { dialect: "postgres" });
  return id;
}

/** `ipc.sqlFiles.info` for BIG: the size on disk. */
function bigFile(bytes: number, compressed = false) {
  return vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes, compressed });
}

function withoutDumpImport(reason: "read-only" | "unsupported"): ConnectionInfo {
  if (reason === "read-only") return { ...info, readOnly: true };
  const caps = capsOf(info);
  return {
    ...info,
    capabilities: {
      ...caps,
      features: caps.features.filter((feature) => feature !== "importSqlDump"),
    },
  };
}

const HEAD_TEXT = "INSERT INTO t VALUES (1);\nINSERT INTO t VALUES (2);\n";
function headRead(extra: Partial<Awaited<ReturnType<typeof ipc.sqlFiles.readHead>>> = {}) {
  return vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValue({
    text: HEAD_TEXT,
    totalBytes: 50 * MB,
    truncated: true,
    compressed: false,
    encoding: null,
    ...extra,
  });
}

/** Holds the next file-read result until the test changes the workspace. */
function holdNextRead() {
  let release!: () => void;
  const held = new Promise<void>((resolve) => (release = resolve));
  const realRead = ipc.sqlFiles.readHead;
  const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
    const result = await realRead(...args);
    await held;
    return result;
  });
  return { read, release };
}

const queryTabs = () => useTabsStore.getState().tabs.filter((t) => t.kind === "query");

/** Starts ⌘O with `path` picked and waits for the large-file question. */
async function openAndWaitForQuestion(tabId: string, path = BIG) {
  vi.spyOn(window, "prompt").mockReturnValue(path);
  const opened = openQueryFile(tabId);
  await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
  // Wrapped: an async function would otherwise wait for the promise it returns.
  return { opened };
}

describe("opening an SQL file in the editor", () => {
  it("opens a small file without asking anything, as it always did", async () => {
    await ipc.sqlFiles.write(SMALL, "select 42;");
    const info_ = vi.spyOn(ipc.sqlFiles, "info");
    const head = vi.spyOn(ipc.sqlFiles, "readHead");
    vi.spyOn(window, "prompt").mockReturnValue(SMALL);
    const before = queryTabs().length;
    await openQueryFile(busyTab());
    expect(useLargeFileStore.getState().request).toBeNull();
    expect(info_).toHaveBeenCalledOnce();
    expect(head).toHaveBeenCalledExactlyOnceWith(SMALL, LARGE_FILE_BYTES);
    const tab = queryTabs().at(-1)!;
    expect(queryTabs()).toHaveLength(before + 2);
    expect(getEditorState(tab.id)?.doc.toString()).toBe("select 42;");
    expect(getQueryTab(tab.id)).toMatchObject({ filePath: SMALL, headNotice: null });
    expect(tab.title).toBe("small.sql");
    expect(toast.message).not.toHaveBeenCalled();
  });

  it.each(["empty", "edited"] as const)(
    "ignores a late Open result after its tab was closed and reopened %s",
    async (buffer) => {
      const fileText = "select 42;";
      const draft = buffer === "edited" ? "select 'new draft';" : "";
      await ipc.sqlFiles.write(SMALL, fileText);
      vi.spyOn(window, "prompt").mockReturnValue(SMALL);
      const { read, release } = holdNextRead();
      const tabs = useTabsStore.getState();
      const id = tabs.newQuery(info.connectionId);
      seedEditor(id, "");
      const opening = openQueryFile(id);

      try {
        await waitFor(() => expect(read).toHaveBeenCalledOnce());
        tabs.close(id);
        expect(queryTabs()).toEqual([]);
        tabs.reopenClosed();
        expect(useTabsStore.getState().activeId).toBe(id);
        if (draft) applyToEditor(id, () => ({ changes: { from: 0, insert: draft } }));

        release();
        await opening;
        expect(queryTabs().map((tab) => tab.id)).toEqual([id]);
        expect(useTabsStore.getState().activeId).toBe(id);
        expect(getEditorState(id)?.doc.toString()).toBe(draft);
        expect(getQueryTab(id).filePath).toBeNull();

        await openQueryFile(id);
        const fileTab = queryTabs().find((tab) => getQueryTab(tab.id).filePath === SMALL);
        expect(fileTab).toBeDefined();
        expect(read).toHaveBeenCalledTimes(2);
        expect(useTabsStore.getState().activeId).toBe(fileTab?.id);
        expect(getEditorState(fileTab!.id)?.doc.toString()).toBe(fileText);
        if (draft) expect(getEditorState(id)?.doc.toString()).toBe(draft);
      } finally {
        release();
        await opening;
      }
    },
  );

  it("reports a failed Open picker and keeps the draft available for retry", async () => {
    await ipc.sqlFiles.write(SMALL, "select 42;");
    vi.spyOn(window, "prompt")
      .mockImplementationOnce(() => {
        throw new Error("Could not open the native picker");
      })
      .mockReturnValueOnce(SMALL);
    const id = busyTab();
    const draft = getEditorState(id)?.doc.toString();
    const read = vi.spyOn(ipc.sqlFiles, "readHead");

    await expect(openQueryFile(id)).resolves.toBeUndefined();
    expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not open the file dialog", {
      description: "Could not open the native picker",
    });
    expect(read).not.toHaveBeenCalled();
    expect(queryTabs().map((tab) => tab.id)).toEqual([id]);
    expect(getEditorState(id)?.doc.toString()).toBe(draft);

    await openQueryFile(id);
    const fileTab = queryTabs().at(-1)!;
    expect(fileTab.id).not.toBe(id);
    expect(getQueryTab(fileTab.id).filePath).toBe(SMALL);
    expect(getEditorState(id)?.doc.toString()).toBe(draft);
  });

  it.each([
    ["editor", "editor"],
    ["editor", "Recent"],
    ["Recent", "editor"],
  ])("keeps one file tab when an older %s read finishes after %s", async (older, newer) => {
    await ipc.sqlFiles.write(SMALL, "select 42;");
    vi.spyOn(window, "prompt").mockReturnValue(SMALL);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const realRead = ipc.sqlFiles.readHead;
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementationOnce(async (...args) => {
      await held;
      return realRead(...args);
    });
    const firstTab = busyTab();
    const secondTab = busyTab();
    const open = (source: string, tabId: string) =>
      source === "editor" ? openQueryFile(tabId) : openSqlFile(info.connectionId, SMALL);
    const tabs = useTabsStore.getState();
    tabs.activate(firstTab);
    const first = open(older, firstTab);
    try {
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      tabs.activate(secondTab);
      await open(newer, secondTab);
      const fileTab = useTabsStore.getState().activeId!;
      expect(getQueryTab(fileTab).filePath).toBe(SMALL);
      applyToEditor(fileTab, (state) => ({
        changes: { from: state.doc.length, insert: "\nselect 'new edit';" },
      }));
      tabs.activate(firstTab);
      release();
      await first;

      expect(queryTabs().map((tab) => tab.id)).toEqual([firstTab, secondTab, fileTab]);
      expect(getEditorState(fileTab)?.doc.toString()).toBe("select 42;\nselect 'new edit';");
      expect(useTabsStore.getState().activeId).toBe(firstTab);

      // A new direct request still focuses the existing tab immediately.
      await open(older, firstTab);
      expect(useTabsStore.getState().activeId).toBe(fileTab);
      expect(read).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await first;
    }
  });

  it.each(["editor", "Recent"])(
    "reuses the linked draft when %s opens a different name for the same SQL file",
    async (source) => {
      const alias = "/Users/me/QUERY ALIASES/SMALL.SQL";
      await ipc.sqlFiles.write(SMALL, "select 42;");
      await ipc.sqlFiles.write(alias, "select 42;");
      await openSqlFile(info.connectionId, SMALL);
      const fileTabId = useTabsStore.getState().activeId!;
      const draft = "select 42;\nselect 'unsaved';";
      applyToEditor(fileTabId, (state) => ({
        changes: { from: 0, to: state.doc.length, insert: draft },
      }));
      const origin = busyTab();
      const match = vi.spyOn(ipc.sqlFiles, "matchOpenPath").mockResolvedValue(SMALL);
      const read = vi.spyOn(ipc.sqlFiles, "readHead");
      vi.spyOn(window, "prompt").mockReturnValue(alias);

      if (source === "editor") await openQueryFile(origin);
      else await openSqlFile(info.connectionId, alias);

      expect(match).toHaveBeenCalledExactlyOnceWith(alias, [SMALL]);
      expect(read).not.toHaveBeenCalled();
      expect(useTabsStore.getState().activeId).toBe(fileTabId);
      expect(queryTabs().map((tab) => tab.id)).toEqual([fileTabId, origin]);
      expect(getQueryTab(fileTabId).filePath).toBe(SMALL);
      expect(getEditorState(fileTabId)?.doc.toString()).toBe(draft);
    },
  );

  it("rechecks aliases against tabs linked during an earlier file lookup", async () => {
    const alias = "/Users/me/QUERY ALIASES/SMALL.SQL";
    const otherPath = "/Users/me/queries/unrelated.sql";
    await ipc.sqlFiles.write(SMALL, "select 42;");
    await ipc.sqlFiles.write(alias, "select 42;");
    await ipc.sqlFiles.write(otherPath, "select 0;");
    await openSqlFile(info.connectionId, otherPath);
    const other = useTabsStore.getState().activeId!;
    let finishLookup!: (path: string | null) => void;
    const lookup = new Promise<string | null>((resolve) => (finishLookup = resolve));
    const match = vi.spyOn(ipc.sqlFiles, "matchOpenPath").mockImplementation((path, candidates) => {
      if (path === alias && candidates.includes(SMALL)) return Promise.resolve(SMALL);
      return Promise.resolve(null);
    });
    match.mockReturnValueOnce(lookup);

    const older = openSqlFile(info.connectionId, alias);
    try {
      await waitFor(() => expect(match).toHaveBeenCalledExactlyOnceWith(alias, [otherPath]));
      await openSqlFile(info.connectionId, SMALL);
      const opened = useTabsStore.getState().activeId!;
      expect(getQueryTab(opened).filePath).toBe(SMALL);

      useTabsStore.getState().activate(other);
      finishLookup(null);
      await older;
      expect(match).toHaveBeenCalledWith(alias, [otherPath, SMALL]);
      expect(queryTabs().map((tab) => tab.id)).toEqual([other, opened]);
      expect(useTabsStore.getState().activeId).toBe(opened);
    } finally {
      finishLookup(null);
      await older;
    }
  });

  it("asks above 8 MB (2 MB when gzipped), and 'Import as SQL Dump…' hands the file to the wizard", async () => {
    bigFile(50 * MB);
    const read = vi.spyOn(ipc.sqlFiles, "read");
    const head = vi.spyOn(ipc.sqlFiles, "readHead");
    const tabId = busyTab();
    const { opened } = await openAndWaitForQuestion(tabId);
    expect(useLargeFileStore.getState().request).toMatchObject({
      name: "huge-dump.sql",
      bytes: 50 * MB,
      compressed: false,
      canImport: true,
    });
    answerLargeFile("import");
    await opened;
    // The SQL import wizard on this connection, on the file; nothing was loaded into an editor.
    expect(useImportStore.getState().request).toEqual({
      connectionId: info.connectionId,
      kind: "sql",
      table: null,
    });
    expect(useImportStore.getState().path).toBe(BIG);
    expect(read).not.toHaveBeenCalled();
    expect(head).not.toHaveBeenCalled();
    expect(queryTabs()).toHaveLength(1);
  });

  it.each(["read-only", "unsupported"] as const)(
    "keeps the original draft when a pending SQL dump import becomes %s",
    async (reason) => {
      const path = "C:\\QA\\script.sql.gz";
      const draft = "select 'keep this draft';";
      bigFile(3 * MB, true);
      render(<LargeFileDialog />);
      const head = vi.spyOn(ipc.sqlFiles, "readHead");
      const preview = vi.spyOn(ipc.imports, "previewSql");
      const run = vi.spyOn(ipc.imports, "sql");
      const tabId = busyTab();
      applyToEditor(tabId, (state) => ({
        changes: { from: 0, to: state.doc.length, insert: draft },
        selection: { anchor: 7 },
      }));
      const { opened } = await openAndWaitForQuestion(tabId, path);
      const chooseImport = await screen.findByRole("button", { name: "Import as SQL Dump…" });

      act(() => useConnectionsStore.getState().setInfo(withoutDumpImport(reason)));
      fireEvent.click(chooseImport);
      await opened;

      expect(useImportStore.getState().request).toBeNull();
      expect(useImportStore.getState().path).toBeNull();
      expect(head).not.toHaveBeenCalled();
      expect(preview).not.toHaveBeenCalled();
      expect(run).not.toHaveBeenCalled();
      expect(queryTabs().map((tab) => tab.id)).toEqual([tabId]);
      expect(getEditorState(tabId)?.doc.toString()).toBe(draft);
      expect(getEditorState(tabId)?.selection.main.head).toBe(7);
      expect(toast.error).toHaveBeenCalledWith("SQL dump import is unavailable", expect.anything());
    },
  );

  it("does not offer a late large-file prompt after the originating query closes", async () => {
    vi.spyOn(window, "prompt").mockReturnValue(BIG);
    let finishProbe!: (info: { bytes: number; compressed: boolean }) => void;
    const probe = new Promise<{ bytes: number; compressed: boolean }>((resolve) => {
      finishProbe = resolve;
    });
    const metadata = vi.spyOn(ipc.sqlFiles, "info").mockReturnValue(probe);
    const tabId = busyTab();
    const opened = openQueryFile(tabId);
    await waitFor(() => expect(metadata).toHaveBeenCalledWith(BIG));

    useTabsStore.getState().closeForConnection(info.connectionId);
    let stopWatching = () => {};
    const prompted = new Promise<void>((resolve) => {
      stopWatching = useLargeFileStore.subscribe((state) => {
        if (state.request) resolve();
      });
    });
    finishProbe({ bytes: 50 * MB, compressed: false });
    await Promise.race([opened, prompted]);
    stopWatching();

    expect(useLargeFileStore.getState().request).toBeNull();
  });

  it("does not send a large file to Import while the originating database is switching", async () => {
    bigFile(50 * MB);
    const tabId = busyTab();
    const { opened } = await openAndWaitForQuestion(tabId);

    useConnectionsStore.getState().setSwitchingDatabase(info.connectionId, true);
    answerLargeFile("import");
    await opened;

    expect(useImportStore.getState().request).toBeNull();
    expect(getEditorState(tabId)?.doc.toString()).toBe("select 1;");
  });

  it("threshold: 8 MB plain opens at once, a bit more asks; a 3 MB gzip file asks, 1 MB does not", async () => {
    for (const [bytes, compressed, asks] of [
      [LARGE_FILE_BYTES, false, false],
      [LARGE_FILE_BYTES + 1, false, true],
      [3 * MB, false, false],
      [LARGE_GZ_BYTES, true, false],
      [LARGE_GZ_BYTES + 1, true, true],
      [1 * MB, true, false],
    ] as const) {
      vi.restoreAllMocks();
      bigFile(bytes, compressed);
      headRead({ truncated: false, totalBytes: bytes });
      // Its own path each time: a file that is open already is only brought to the front.
      vi.spyOn(window, "prompt").mockReturnValue(`${BIG}.${bytes}.${compressed}`);
      const opened = openQueryFile(busyTab());
      if (asks) {
        await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
        expect(useLargeFileStore.getState().request?.compressed).toBe(compressed);
        answerLargeFile("cancel");
      } else {
        expect(useLargeFileStore.getState().request).toBeNull();
      }
      await opened;
    }
  });

  it("'Open the First 5 MB' opens a tab that is NOT linked to the file, with a notice", async () => {
    bigFile(50 * MB);
    const head = headRead();
    const tabId = busyTab();
    const { opened } = await openAndWaitForQuestion(tabId);
    answerLargeFile("head");
    await opened;
    expect(head).toHaveBeenCalledExactlyOnceWith(BIG, HEAD_BYTES);
    const tab = queryTabs().at(-1)!;
    expect(tab.id).not.toBe(tabId);
    expect(getEditorState(tab.id)?.doc.toString()).toBe(HEAD_TEXT);
    const slice = getQueryTab(tab.id);
    // No file behind the tab: saving can never truncate the original.
    expect(slice.filePath).toBeNull();
    expect(slice.headNotice).toBe(
      "Showing the first 5 MB of huge-dump.sql. Saving this copy cannot overwrite the original.",
    );
    expect(tab.title).toBe("huge-dump-head.sql");
    expect(tab.title).toBe(headTitle(BIG));
  });

  it("saving the head asks for a new file: the original is never written", async () => {
    bigFile(50 * MB);
    headRead();
    const { opened } = await openAndWaitForQuestion(busyTab());
    answerLargeFile("head");
    await opened;
    const tab = queryTabs().at(-1)!;
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");
    const prompt = vi.mocked(window.prompt);
    prompt.mockClear();
    prompt.mockReturnValue("/Users/me/queries/first-part.sql");
    expect(await saveQuery(tab.id)).toBe(true);
    // It asked where to save (the tab has no file), and wrote only the path it was given.
    expect(prompt).toHaveBeenCalledOnce();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      "/Users/me/queries/first-part.sql",
      HEAD_TEXT,
      null,
      BIG,
    );
    expect(write).not.toHaveBeenCalledWith(BIG, expect.anything(), expect.anything());
    // Saved under its own name now: linked to that file, and the notice is gone.
    expect(getQueryTab(tab.id)).toMatchObject({
      filePath: "/Users/me/queries/first-part.sql",
      headNotice: null,
    });
  });

  it("protects the full dump when the Save picker returns the preview's source", async () => {
    const original = `${HEAD_TEXT}\n-- This tail is outside the preview\nSELECT 3;`;
    await ipc.sqlFiles.write(BIG, original);
    bigFile(50 * MB);
    headRead();
    const { opened } = await openAndWaitForQuestion(busyTab());
    answerLargeFile("head");
    await opened;
    const tab = queryTabs().at(-1)!;
    const edited = `${HEAD_TEXT}-- keep this edit\n`;
    applyToEditor(tab.id, (state) => ({
      changes: { from: 0, to: state.doc.length, insert: edited },
    }));

    expect(await saveQuery(tab.id)).toBe(false);
    expect(mockFileText(BIG)).toBe(original);
    expect(getEditorState(tab.id)?.doc.toString()).toBe(edited);
    expect(getQueryTab(tab.id)).toMatchObject({ filePath: null, headNotice: expect.any(String) });

    const copy = "/Users/me/queries/preview-copy.sql";
    vi.mocked(window.prompt).mockReturnValue(copy);
    expect(await saveQuery(tab.id)).toBe(true);
    expect(await ipc.sqlFiles.read(copy)).toBe(edited);
    expect(mockFileText(BIG)).toBe(original);

    vi.mocked(window.prompt).mockReturnValue(BIG);
    expect(await saveQuery(tab.id, { saveAs: true })).toBe(false);
    expect(mockFileText(BIG)).toBe(original);
    expect(getQueryTab(tab.id).filePath).toBe(copy);
  });

  it("protects the dump from Save Selected SQL Statements As", async () => {
    const original = `${HEAD_TEXT}\nSELECT 'tail outside the preview';`;
    await ipc.sqlFiles.write(BIG, original);
    bigFile(50 * MB);
    headRead();
    const { opened } = await openAndWaitForQuestion(busyTab());
    answerLargeFile("head");
    await opened;
    const tab = queryTabs().at(-1)!;
    applyToEditor(tab.id, () => ({ selection: { anchor: 0, head: 25 } }));

    expect(await saveSelectionAs(tab.id)).toBe(false);
    expect(mockFileText(BIG)).toBe(original);

    const copy = "/Users/me/queries/preview-selection.sql";
    vi.mocked(window.prompt).mockReturnValue(copy);
    expect(await saveSelectionAs(tab.id)).toBe(true);
    expect(await ipc.sqlFiles.read(copy)).toBe(`${HEAD_TEXT.slice(0, 25)}\n`);
    expect(getQueryTab(tab.id).filePath).toBeNull();
  });

  it("'Open Anyway' reads the whole file and links the tab to it", async () => {
    bigFile(50 * MB);
    const head = headRead({ truncated: false, text: "select 7;" });
    const { opened } = await openAndWaitForQuestion(busyTab());
    answerLargeFile("anyway");
    await opened;
    expect(head).toHaveBeenCalledExactlyOnceWith(BIG, null);
    const tab = queryTabs().at(-1)!;
    expect(getQueryTab(tab.id)).toMatchObject({ filePath: BIG, headNotice: null });
    expect(tab.title).toBe("huge-dump.sql");
  });

  it("Cancel opens nothing and reads nothing", async () => {
    bigFile(50 * MB);
    const head = headRead();
    const { opened } = await openAndWaitForQuestion(busyTab());
    answerLargeFile("cancel");
    await opened;
    expect(head).not.toHaveBeenCalled();
    expect(queryTabs()).toHaveLength(1);
  });

  it("reuses the empty tab for a head too, and still does not link it", async () => {
    bigFile(50 * MB);
    headRead();
    const id = useTabsStore.getState().newQuery(info.connectionId);
    seedEditor(id, "", { dialect: "postgres" });
    const { opened } = await openAndWaitForQuestion(id);
    answerLargeFile("head");
    await opened;
    expect(queryTabs()).toHaveLength(1);
    expect(getEditorState(id)?.doc.toString()).toBe(HEAD_TEXT);
    expect(getQueryTab(id).filePath).toBeNull();
    expect(getQueryTab(id).headNotice).toContain("first 5 MB of huge-dump.sql");
  });

  it("a file that is not UTF-8 opens, and a toast says how it was read", async () => {
    const real = vi.spyOn(ipc.sqlFiles, "readHead");
    real.mockResolvedValue({
      text: "select 'café';",
      totalBytes: 14,
      truncated: false,
      compressed: false,
      encoding: "Windows-1252",
    });
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes: 14, compressed: false });
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/queries/latin1.sql");
    await openQueryFile(busyTab());
    expect(getEditorState(queryTabs().at(-1)!.id)?.doc.toString()).toBe("select 'café';");
    expect(toast.message).toHaveBeenCalledWith("Opened as Windows-1252", expect.anything());
  });

  it("says why a file could not be opened", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/queries/missing.sql");
    await openQueryFile(busyTab());
    expect(toast.error).toHaveBeenCalledWith("Could not open the file", expect.anything());
    expect(queryTabs()).toHaveLength(1);
  });
});

describe("readSqlFileGuarded", () => {
  it("does not replace a current prompt when a superseded file probe finishes late", async () => {
    let finishProbe!: (info: { bytes: number; compressed: boolean }) => void;
    const probe = new Promise<{ bytes: number; compressed: boolean }>((resolve) => {
      finishProbe = resolve;
    });
    vi.spyOn(ipc.sqlFiles, "info").mockReturnValueOnce(probe);
    let current = true;
    const old = readSqlFileGuarded("C:\\QA\\old.sql", { isCurrent: () => current });
    current = false;
    const latest = askLargeFile({
      name: "current.sql",
      bytes: 10 * MB,
      compressed: false,
      canImport: false,
    });
    finishProbe({ bytes: 20 * MB, compressed: false });
    // A settled probe can enqueue a dialog after the currently displayed one.
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(useLargeFileStore.getState().request?.name).toBe("current.sql");
    answerLargeFile("cancel");
    await expect(latest).resolves.toBe("cancel");
    await expect(old).resolves.toBeNull();
  });

  it("asks before fully reading a small gzip that expands beyond the editor threshold", async () => {
    const path = "C:\\QA\\sales.sql.gz";
    bigFile(64 * 1024, true);
    const head = headRead({ compressed: true, totalBytes: 64 * 1024 });
    render(<LargeFileDialog />);
    const read = readSqlFileGuarded(path, { connectionId: info.connectionId });
    expect(await screen.findByRole("alertdialog")).toHaveTextContent("more than 8 MB");
    expect(head).toHaveBeenCalledExactlyOnceWith(path, LARGE_FILE_BYTES);

    fireEvent.click(screen.getByRole("button", { name: "Open the First 5 MB as a Copy" }));
    await expect(read).resolves.toMatchObject({ readOnlyHead: true, text: HEAD_TEXT });
    expect(head.mock.calls).toEqual([
      [path, LARGE_FILE_BYTES],
      [path, HEAD_BYTES],
    ]);
  });

  it("reuses the bounded read when the entire gzip fits", async () => {
    const path = "C:\\QA\\small.sql.gz";
    bigFile(64, true);
    const head = headRead({ compressed: true, truncated: false, totalBytes: 64 });
    await expect(readSqlFileGuarded(path)).resolves.toMatchObject({
      readOnlyHead: false,
      text: HEAD_TEXT,
    });
    expect(head).toHaveBeenCalledExactlyOnceWith(path, LARGE_FILE_BYTES);
    expect(useLargeFileStore.getState().request).toBeNull();
  });

  it("asks before loading a plain SQL file that grows after its size check", async () => {
    const path = "C:\\QA\\growing.sql";
    bigFile(64, false);
    const head = vi.spyOn(ipc.sqlFiles, "readHead").mockImplementation(async (_path, limit) => ({
      text: HEAD_TEXT,
      totalBytes: 50 * MB,
      truncated: limit !== null,
      compressed: false,
      encoding: null,
    }));
    render(<LargeFileDialog />);
    const read = readSqlFileGuarded(path);

    expect(await screen.findByRole("alertdialog")).toHaveTextContent("growing.sql is 50 MB");
    expect(head).toHaveBeenCalledExactlyOnceWith(path, LARGE_FILE_BYTES);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await expect(read).resolves.toBeNull();
    expect(head).toHaveBeenCalledTimes(1);
  });

  it("does not offer the import wizard without a connection to import into", async () => {
    bigFile(50 * MB);
    const read = readSqlFileGuarded(BIG, {});
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    expect(useLargeFileStore.getState().request?.canImport).toBe(false);
    answerLargeFile("import");
    // Nothing to import into: treated as no answer (and nothing opened).
    await expect(read).resolves.toBeNull();
    expect(useImportStore.getState().request).toBeNull();
  });

  it("honors the user's choice to open a copy even if the file shrinks before the read", async () => {
    bigFile(9 * MB);
    headRead({ truncated: false, totalBytes: 9 * MB, text: "select 1;" });
    const read = readSqlFileGuarded(BIG, { connectionId: info.connectionId });
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    answerLargeFile("head");
    await expect(read).resolves.toMatchObject({
      text: "select 1;",
      readOnlyHead: true,
      headNotice: "Opened a copy of huge-dump.sql. Saving this copy cannot overwrite the original.",
    });
  });

  it("sizes read as '5 MB', '12.4 MB' and '1.20 GB'", () => {
    expect(sizeLabel(HEAD_BYTES)).toBe("5 MB");
    expect(sizeLabel(Math.round(12.4 * MB))).toBe("12.4 MB");
    expect(sizeLabel(1.2 * 1024 * MB)).toBe("1.20 GB");
    expect(baseName(BIG)).toBe("huge-dump.sql");
  });
});

describe("LargeFileDialog", () => {
  it("ignores an answer from a replaced file prompt", async () => {
    const request = { bytes: 50 * MB, compressed: false, canImport: true };
    const first = askLargeFile({ ...request, name: "first.sql" });
    const previous = useLargeFileStore.getState().request!;
    const second = askLargeFile({ ...request, name: "second.sql" });
    await expect(first).resolves.toBe("cancel");

    answerLargeFile("import", previous);
    expect(useLargeFileStore.getState().request?.name).toBe("second.sql");
    answerLargeFile("head");
    await expect(second).resolves.toBe("head");
  });

  it("offers the four choices and answers the question", async () => {
    render(<LargeFileDialog />);
    bigFile(50 * MB);
    const read = readSqlFileGuarded(BIG, { connectionId: info.connectionId });
    expect(
      await screen.findByRole("button", { name: "Open the First 5 MB as a Copy" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("alertdialog")).toHaveTextContent("huge-dump.sql is 50 MB");
    for (const name of ["Import as SQL Dump…", "Open Anyway", "Cancel"])
      expect(screen.getByRole("button", { name })).toBeInTheDocument();

    headRead();
    fireEvent.click(screen.getByRole("button", { name: "Open the First 5 MB as a Copy" }));
    await expect(read).resolves.toMatchObject({ readOnlyHead: true });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
  });

  it("Escape cancels, and 'Import as SQL Dump…' is left out without a connection", async () => {
    render(<LargeFileDialog />);
    bigFile(50 * MB);
    const read = readSqlFileGuarded(BIG);
    await screen.findByRole("alertdialog");
    expect(screen.queryByRole("button", { name: "Import as SQL Dump…" })).toBeNull();
    fireEvent.keyDown(screen.getByRole("alertdialog"), { key: "Escape" });
    await expect(read).resolves.toBeNull();
  });

  it.each(["read-only", "unsupported"] as const)(
    "omits SQL dump import from the large file prompt when the connection is %s",
    async (reason) => {
      useConnectionsStore.getState().setInfo(withoutDumpImport(reason));
      render(<LargeFileDialog />);
      bigFile(50 * MB);
      const read = readSqlFileGuarded(BIG, { connectionId: info.connectionId });
      const dialog = await screen.findByRole("alertdialog");
      expect(screen.queryByRole("button", { name: "Import as SQL Dump…" })).toBeNull();
      expect(screen.getByRole("button", { name: "Open Anyway" })).toBeInTheDocument();
      fireEvent.keyDown(dialog, { key: "Escape" });
      await expect(read).resolves.toBeNull();
    },
  );

  it("offers SQL dump import for a large gzip on writable SQLite", async () => {
    const sqlite = await ipc.connections.connect("p-sample-sqlite");
    useConnectionsStore.getState().add(sqlite);
    render(<LargeFileDialog />);
    const path = "C:\\QA\\sales.sql.gz";
    bigFile(3 * MB, true);
    try {
      const read = readSqlFileGuarded(path, { connectionId: sqlite.connectionId });
      fireEvent.click(await screen.findByRole("button", { name: "Import as SQL Dump…" }));
      await expect(read).resolves.toBeNull();
      expect(useImportStore.getState()).toMatchObject({
        request: { connectionId: sqlite.connectionId, kind: "sql", table: null },
        path,
      });
    } finally {
      await ipc.connections.disconnect(sqlite.connectionId);
    }
  });
});

describe("the SQL Viewer", () => {
  it("opens the head of a big file unlinked, with a notice and a title of its own", async () => {
    bigFile(50 * MB);
    headRead();
    ensureDoc("standalone", () => newDoc(null));
    const loaded = loadViewerFile("standalone", BIG);
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    // The standalone viewer has no connection: no import wizard.
    expect(useLargeFileStore.getState().request?.canImport).toBe(false);
    answerLargeFile("head");
    await expect(loaded).resolves.toBe(true);
    const doc = getDoc("standalone")!;
    expect(doc).toMatchObject({ path: null, headOf: BIG, loading: false, dirty: false });
    expect(doc.headNotice).toContain("first 5 MB of huge-dump.sql");
    expect(viewerTitle(doc)).toBe("huge-dump-head.sql");
    expect(viewerText("standalone")).toBe(HEAD_TEXT);
  });

  it("a viewer tab can send a big file to the import wizard", async () => {
    bigFile(50 * MB);
    const tabId = useTabsStore.getState().newQuery(info.connectionId);
    // A tool tab of the same workspace stands for the viewer tab.
    useTabsStore.setState((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t } : t)),
    }));
    ensureDoc(tabId, () => newDoc(null));
    const loaded = loadViewerFile(tabId, BIG);
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    expect(useLargeFileStore.getState().request?.canImport).toBe(true);
    answerLargeFile("import");
    await expect(loaded).resolves.toBe(false);
    expect(useImportStore.getState().request).toMatchObject({ kind: "sql" });
    expect(useImportStore.getState().path).toBe(BIG);
    // The viewer is not left "loading".
    expect(getDoc(tabId)?.loading).toBe(false);
  });

  it("keeps the viewer buffer when its workspace changes before the Import choice", async () => {
    bigFile(50 * MB);
    const tabId = "qa-sql-viewer";
    useTabsStore.getState().open({
      id: tabId,
      kind: "tool",
      tool: SQL_VIEWER_TOOL,
      title: "SQL Viewer",
      connectionId: info.connectionId,
    });
    ensureDoc(tabId, () => newDoc(SMALL));
    loadViewerText(tabId, "select 'keep this buffer';", "postgres");
    const loaded = loadViewerFile(tabId, BIG);
    await waitFor(() =>
      expect(useLargeFileStore.getState().request).toMatchObject({ canImport: true }),
    );

    useConnectionsStore.getState().setInfo({ ...info, currentDatabase: "another_database" });
    answerLargeFile("import");
    await expect(loaded).resolves.toBe(false);

    expect(useImportStore.getState().request).toBeNull();
    expect(useImportStore.getState().path).toBeNull();
    expect(getDoc(tabId)).toMatchObject({ path: SMALL, loading: false });
    expect(viewerText(tabId)).toBe("select 'keep this buffer';");
    expect(toast.error).toHaveBeenCalledWith("The import target changed", expect.anything());
  });

  it("opens a small file as before", async () => {
    await ipc.sqlFiles.write(SMALL, "select 5;");
    ensureDoc("standalone", () => newDoc(null));
    await expect(loadViewerFile("standalone", SMALL)).resolves.toBe(true);
    expect(getDoc("standalone")).toMatchObject({ path: SMALL, headOf: null, headNotice: null });
    expect(viewerText("standalone")).toBe("select 5;");
  });
});

describe("opening a file from a link or the Recent menu", () => {
  it("leaves the file unopened while a switch waits for approval", async () => {
    await ipc.sqlFiles.write(SMALL, "select 42;");
    const stat = vi.spyOn(ipc.sqlFiles, "info");
    const finishChange = beginConnectionSessionChange(info.connectionId, "database");
    expect(finishChange).not.toBeNull();
    expect(useConnectionsStore.getState().byId[info.connectionId]?.switchingDatabase).toBeFalsy();
    try {
      await openSqlFile(info.connectionId, SMALL);
      expect(stat).not.toHaveBeenCalled();
      expect(queryTabs()).toEqual([]);
      expect(toast.error).toHaveBeenCalledTimes(1);
    } finally {
      finishChange?.();
    }
  });

  it.each(["while switching", "after switching"] as const)(
    "waits for a fresh selection when the original file read finishes %s",
    async (when) => {
      await ipc.sqlFiles.write(SMALL, "select 42;");
      const { read, release } = holdNextRead();
      const connections = useConnectionsStore.getState();
      const switched = { ...info, currentDatabase: "another_database" };
      const completeSwitch = () => {
        connections.setInfo(switched);
        connections.setSwitchingDatabase(info.connectionId, false);
      };
      const opened = openSqlFile(info.connectionId, SMALL);
      try {
        await waitFor(() => expect(read).toHaveBeenCalledOnce());
        connections.setSwitchingDatabase(info.connectionId, true);
        if (when === "after switching") completeSwitch();
        release();
        await opened;

        expect(queryTabs()).toEqual([]);
        expect(toast.error).toHaveBeenCalledTimes(1);
        const [notice, details] = toast.error.mock.calls[0]!;
        const message = [notice, details?.description].join(" ");
        expect(message).toContain("small.sql");
        expect(message).toMatch(/again/i);

        completeSwitch();
        await openSqlFile(info.connectionId, SMALL);
        expect(read).toHaveBeenCalledTimes(2);
        expect(queryTabs()).toHaveLength(1);
        const tab = queryTabs()[0]!;
        expect(tab.connectionId).toBe(info.connectionId);
        expect(getQueryTab(tab.id).filePath).toBe(SMALL);
        expect(getEditorState(tab.id)?.doc.toString()).toBe("select 42;");
      } finally {
        release();
        await opened;
      }
    },
  );

  it("keeps a stale large-file choice from opening Import on the new database", async () => {
    bigFile(50 * MB);
    const read = vi.spyOn(ipc.sqlFiles, "readHead");
    const opened = openSqlFile(info.connectionId, BIG);
    await waitFor(() =>
      expect(useLargeFileStore.getState().request).toMatchObject({ canImport: true }),
    );

    const connections = useConnectionsStore.getState();
    connections.setSwitchingDatabase(info.connectionId, true);
    connections.setInfo({ ...info, currentDatabase: "another_database" });
    connections.setSwitchingDatabase(info.connectionId, false);
    answerLargeFile("import");
    await opened;

    expect(useImportStore.getState().request).toBeNull();
    expect(useImportStore.getState().path).toBeNull();
    expect(read).not.toHaveBeenCalled();
    expect(queryTabs()).toEqual([]);
    expect(toast.error).toHaveBeenCalledTimes(1);
  });

  it("opens the file in its original workspace while keeping focus in the newly selected one", async () => {
    await ipc.sqlFiles.write(SMALL, "select 42;");
    const sourceTab = busyTab();
    const connections = useConnectionsStore.getState();
    const tabs = useTabsStore.getState();
    const other = { ...info, connectionId: "other", currentDatabase: "other_database" };
    connections.add(other);
    const otherTab = tabs.newQuery(other.connectionId);
    connections.setActive(info.connectionId);
    tabs.activate(sourceTab);

    const { read, release } = holdNextRead();
    const opened = openSqlFile(info.connectionId, SMALL);
    try {
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      connections.setActive(other.connectionId);
      tabs.activate(otherTab);
      release();
      await opened;

      const file = queryTabs().find((tab) => getQueryTab(tab.id).filePath === SMALL);
      expect(file?.connectionId).toBe(info.connectionId);
      expect(useTabsStore.getState().activeId).toBe(otherTab);
      expect(useConnectionsStore.getState().activeId).toBe(other.connectionId);
      expect(toast.error).not.toHaveBeenCalled();
    } finally {
      release();
      await opened;
    }
  });

  it("deduplicates an existing file without activating its switching workspace", async () => {
    await ipc.sqlFiles.write(SMALL, "select 6;");
    const read = vi.spyOn(ipc.sqlFiles, "readHead");
    const origin = busyTab();
    const anotherConnection = "another-connection";
    const connections = useConnectionsStore.getState();
    connections.add({
      ...info,
      connectionId: anotherConnection,
      currentDatabase: "another_database",
    });
    await openSqlFile(anotherConnection, SMALL);
    const fileTab = queryTabs().at(-1)!;
    expect(fileTab.connectionId).toBe(anotherConnection);
    const tabs = useTabsStore.getState();
    tabs.activate(origin);
    connections.setActive(info.connectionId);
    connections.setSwitchingDatabase(anotherConnection, true);

    await openSqlFile(info.connectionId, SMALL);
    expect(useTabsStore.getState().activeId).toBe(origin);
    expect(useConnectionsStore.getState().activeId).toBe(info.connectionId);
    expect(queryTabs().map((tab) => tab.id)).toEqual([origin, fileTab.id]);

    connections.setSwitchingDatabase(anotherConnection, false);
    await openSqlFile(info.connectionId, SMALL);
    expect(useTabsStore.getState().activeId).toBe(fileTab.id);
    expect(read).toHaveBeenCalledOnce();
  });

  it("uses the explicitly chosen workspace for a file already open with a draft elsewhere", async () => {
    const diskSql = "select 6;";
    const originalDraft = "select 42;";
    const chosenConnection = "chosen-connection";
    await ipc.sqlFiles.write(SMALL, diskSql);
    await openSqlFile(info.connectionId, SMALL);
    const original = queryTabs()[0]!;
    applyToEditor(original.id, (state) => ({
      changes: { from: 0, to: state.doc.length, insert: originalDraft },
    }));

    const connections = useConnectionsStore.getState();
    const tabs = useTabsStore.getState();
    connections.add({
      ...info,
      connectionId: chosenConnection,
      currentDatabase: "chosen_database",
    });
    connections.setActive(chosenConnection);
    tabs.newQuery(chosenConnection);

    const choose = async () => {
      enqueuePendingFile(SMALL);
      await openPendingSqlFiles(chosenConnection, claimPendingFileConnection());
    };
    await choose();

    const opened = queryTabs().find((tab) => tab.id === useTabsStore.getState().activeId)!;
    expect(opened.connectionId).toBe(chosenConnection);
    expect(getEditorState(opened.id)?.doc.toString()).toBe(diskSql);
    expect(getEditorState(original.id)?.doc.toString()).toBe(originalDraft);
    expect(getQueryTab(opened.id)).toMatchObject({
      filePath: SMALL,
      fileRevision: getQueryTab(original.id).fileRevision,
    });

    const count = queryTabs().length;
    await choose();
    await openSqlFile(chosenConnection, SMALL);
    expect(queryTabs()).toHaveLength(count);
    expect(useTabsStore.getState().activeId).toBe(opened.id);

    const chosenDraft = "select 73;";
    applyToEditor(opened.id, (state) => ({
      changes: { from: 0, to: state.doc.length, insert: chosenDraft },
    }));
    expect(await saveQuery(opened.id)).toBe(true);
    expect(await saveQuery(original.id)).toBe(false);
    expect(getEditorState(original.id)?.doc.toString()).toBe(originalDraft);
    expect(mockFileText(SMALL)).toBe(chosenDraft);
  });

  it("opens the head of a big file unlinked in a new query tab of the connection", async () => {
    bigFile(50 * MB);
    headRead();
    const opened = openSqlFile(info.connectionId, BIG);
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    answerLargeFile("head");
    await opened;
    const tab = queryTabs().at(-1)!;
    expect(getEditorState(tab.id)?.doc.toString()).toBe(HEAD_TEXT);
    expect(getQueryTab(tab.id)).toMatchObject({ filePath: null });
    expect(getQueryTab(tab.id).headNotice).toContain("first 5 MB");
  });

  it("opens a small file as before and a cancelled big one not at all", async () => {
    await ipc.sqlFiles.write(SMALL, "select 6;");
    await openSqlFile(info.connectionId, SMALL);
    expect(getQueryTab(queryTabs().at(-1)!.id).filePath).toBe(SMALL);

    bigFile(50 * MB);
    const before = queryTabs().length;
    const opened = openSqlFile(info.connectionId, BIG);
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    act(() => answerLargeFile("cancel"));
    await opened;
    expect(queryTabs()).toHaveLength(before);
  });
});
