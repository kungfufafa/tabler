import { QueryClient } from "@tanstack/react-query";
import {
  act,
  fireEvent,
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { toast } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { answerLargeFile, useLargeFileStore } from "@/features/editor/largeFile";
import * as editorFiles from "@/features/editor/files";
import { actions } from "@/features/palette/actions";
import { TabBody, TabContent } from "@/features/tabs/TabContent";
import { dispatchMenuAction } from "@/hooks/useNativeMenu";
import { ipc, type ConnectionInfo } from "@/lib/ipc";
import "@/lib/ipc/mock";
import { mockFileText, resetMockQueryState } from "@/lib/ipc/mock/query";
import { mockRecentItems, resetMockRecent } from "@/lib/ipc/mock/recent";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests } from "@/stores/prefs";
import { currentSession, resetSessionForTests, setRemembered } from "@/stores/sessionPersist";
import { installConnectRestore, resetSessionRestoreForTests } from "@/stores/sessionRestore";
import { hasUnsaved, unsavedCount, useTabsStore, type ToolTab } from "@/stores/tabs";
import { forgetQuitRequest, handleQuitRequest, subscribeUnsaved } from "@/hooks/useUnsavedGuard";
import { useUiStore } from "@/stores/ui";
import { getViewerView, viewerText } from "./buffers";
import { closeStandalone, dropClosedViewers } from "./lifecycle";
import {
  defaultDialect,
  keepsViewerTab,
  openPathFromViewerTab,
  openSqlViewer,
  restoreViewerParams,
  SQL_VIEWER_TOOL,
} from "./open";
import { SqlViewerHost } from "./SqlViewerHost";
import { STANDALONE, getDoc, patchDoc, resetSqlViewerStore, useSqlViewerStore } from "./store";

// jsdom has no layout: CodeMirror measures through these.
beforeAll(() => {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
});

const SAMPLE = "/Users/me/queries/sample.sql";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((accept) => (resolve = accept));
  return { promise, resolve };
}

const sqlRead = (text: string): editorFiles.SqlFileRead => ({
  text,
  readOnlyHead: false,
  headNotice: null,
  encoding: null,
});

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });

const info = (id: string): ConnectionInfo => ({
  connectionId: id,
  profileId: `p-${id}`,
  name: id,
  color: null,
  driver: "mysql",
  serverVersion: "9.6",
  currentDatabase: "app",
  currentUser: "me",
  tunnel: null,
  readOnly: false,
});

const viewerTabs = () =>
  useTabsStore.getState().tabs.filter((t): t is ToolTab => t.kind === "tool");

/** Types into the viewer's editor as the user would (one transaction). */
function type(key: string, text: string) {
  const view = getViewerView(key)!;
  act(() => view.dispatch({ changes: { from: view.state.doc.length, insert: text } }));
}

beforeEach(() => {
  resetSqlViewerStore();
  resetMockQueryState();
  resetMockRecent();
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useUiStore.setState({ view: "launcher" });
});
afterEach(() => {
  dropClosedViewers(new Set());
  closeStandalone();
  vi.restoreAllMocks();
});

describe("params and defaults", () => {
  it("restores only viewers of a file, and highlights like the connection", () => {
    expect(restoreViewerParams({ path: "/a.sql" })).toEqual({ path: "/a.sql" });
    expect(restoreViewerParams({ path: null })).toBeNull();
    expect(restoreViewerParams({ path: " " })).toBeNull();
    expect(restoreViewerParams(null)).toBeNull();
    expect(defaultDialect("mysql")).toBe("mysql");
    expect(defaultDialect("sqlite")).toBe("sqlite");
    expect(defaultDialect(undefined)).toBe("postgres");
  });
});

describe("params and defaults: what the session keeps", () => {
  it("keeps only viewers of a file, the same test the restore makes", () => {
    expect(keepsViewerTab({ path: "/a.sql" })).toBe(true);
    expect(keepsViewerTab({ path: null })).toBe(false);
    expect(keepsViewerTab({ path: "  " })).toBe(false);
    expect(keepsViewerTab(null)).toBe(false);
    for (const params of [{ path: "/a.sql" }, { path: null }, { path: "" }, null])
      expect(keepsViewerTab(params), JSON.stringify(params)).toBe(
        restoreViewerParams(params) !== null,
      );
  });
});

describe("the standalone viewer (no connection open)", () => {
  it("opens a file, saves it and asks before closing with unsaved changes", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    expect(await screen.findByRole("dialog", { name: "SQL Viewer" })).toBeInTheDocument();
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    expect(viewerText(STANDALONE)).toBe(mockFileText(SAMPLE));
    expect(screen.getByText("sample.sql")).toBeInTheDocument();
    await waitFor(() => expect(mockRecentItems().files).toEqual([SAMPLE]));

    type(STANDALONE, "-- more\n");
    expect(getDoc(STANDALONE)?.dirty).toBe(true);
    expect(screen.getByLabelText("Edited")).toBeInTheDocument();

    // ⌘W asks first; Cancel keeps it open.
    await act(() => actions.run("tab.close"));
    expect(screen.getByRole("alert")).toHaveTextContent("Save the changes to sample.sql");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();

    // ⌘S writes the file (the browser mock's file system).
    await act(() => actions.run("query.save"));
    expect(mockFileText(SAMPLE)?.endsWith("-- more\n")).toBe(true);
    expect(getDoc(STANDALONE)?.dirty).toBe(false);
    await act(() => actions.run("tab.close"));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(getDoc(STANDALONE)).toBeUndefined();
  });

  it("keeps the inline draft and restores editor focus when Escape cancels closing", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    type(STANDALONE, "\n-- keep this draft");
    const draft = viewerText(STANDALONE);
    const editor = getViewerView(STANDALONE)!.contentDOM;
    const viewer = screen.getByRole("dialog", { name: "SQL Viewer" });
    const escape = { key: "Escape", code: "Escape" };

    fireEvent.keyDown(editor, escape);
    const notice = within(viewer).getByRole("alert");
    expect(notice).toHaveTextContent("Save the changes to sample.sql");
    const cancel = within(notice).getByRole("button", { name: "Cancel" });
    act(() => cancel.focus());
    fireEvent.keyDown(cancel, { ...escape, isComposing: true });
    fireEvent.keyDown(cancel, { ...escape, repeat: true });
    expect(notice).toBeInTheDocument();
    expect(cancel).toHaveFocus();

    fireEvent.keyDown(cancel, escape);
    expect(notice).not.toBeInTheDocument();
    expect(viewer).toBeInTheDocument();
    expect(viewerText(STANDALONE)).toBe(draft);
    expect(getDoc(STANDALONE)?.dirty).toBe(true);
    expect(editor).toHaveFocus();

    fireEvent.keyDown(editor, { ...escape, isComposing: true });
    fireEvent.keyDown(editor, { ...escape, repeat: true });
    expect(within(viewer).queryByRole("alert")).not.toBeInTheDocument();
    fireEvent.keyDown(editor, escape);
    expect(within(viewer).getByRole("alert")).toBeInTheDocument();
    fireEvent.keyDown(editor, escape);
    expect(within(viewer).queryByRole("alert")).not.toBeInTheDocument();
    expect(editor).toHaveFocus();
  });

  it("keeps the draft open when another writer changes the file before Save and Close", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    type(STANDALONE, "\n-- my draft");
    const draft = viewerText(STANDALONE);
    const competingText = "select 'another writer';";
    await ipc.sqlFiles.write(SAMPLE, competingText);

    await act(() => actions.run("tab.close"));
    const closePrompt = screen.getByRole("alert");
    await act(async () => {
      fireEvent.click(within(closePrompt).getByRole("button", { name: "Save" }));
    });

    expect(mockFileText(SAMPLE)).toBe(competingText);
    expect(closePrompt).toBeInTheDocument();
    expect(viewerText(STANDALONE)).toBe(draft);
    expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, dirty: true });
    const conflict = screen.getByText(/file changed on disk.*Save As/);

    const pick = vi.spyOn(window, "prompt").mockReturnValue(SAMPLE);
    await act(() => actions.run("query.save-as"));
    expect(mockFileText(SAMPLE)).toBe(competingText);
    expect(conflict).toBeInTheDocument();

    const recoveryPath = "/Users/me/queries/recovered.sql";
    pick.mockReturnValue(recoveryPath);
    await act(() => actions.run("query.save-as"));
    expect(mockFileText(recoveryPath)).toBe(draft);
    expect(mockFileText(SAMPLE)).toBe(competingText);
    expect(getDoc(STANDALONE)).toMatchObject({ path: recoveryPath, dirty: false });
    expect(conflict).not.toBeInTheDocument();
  });

  it("keeps the viewer draft when Save As picks a stale file alias", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    const revision = getDoc(STANDALONE)?.fileRevision;
    expect(revision).toEqual(expect.any(String));
    type(STANDALONE, "\n-- keep my draft");
    const draft = viewerText(STANDALONE);
    const alias = SAMPLE.replace("sample.sql", "SAMPLE.sql");
    const newer = "select 'changed on disk';";
    await ipc.sqlFiles.write(SAMPLE, newer);
    vi.spyOn(editorFiles, "pickSavePath").mockResolvedValueOnce(alias);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockRejectedValueOnce({
      code: "SQL_FILE_CHANGED",
      message: "The file changed on disk",
    });

    await act(() => actions.run("query.save-as"));

    expect(write).toHaveBeenCalledExactlyOnceWith(alias, draft, null, undefined, [
      { path: SAMPLE, revision },
    ]);
    expect(screen.getByText(/file changed on disk.*Save As/)).toBeInTheDocument();
    expect(mockFileText(SAMPLE)).toBe(newer);
    expect(viewerText(STANDALONE)).toBe(draft);
    expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, fileRevision: revision, dirty: true });
  });

  it("keeps a linked viewer draft when Save cannot verify its file revision", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    const original = mockFileText(SAMPLE);
    act(() => patchDoc(STANDALONE, { fileRevision: null }));
    type(STANDALONE, "\n-- keep my draft");
    const draft = viewerText(STANDALONE);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned");

    await act(() => actions.run("query.save"));

    expect(write).not.toHaveBeenCalled();
    expect(screen.getByText(/file changed on disk.*Save As/)).toBeInTheDocument();
    expect(mockFileText(SAMPLE)).toBe(original);
    expect(viewerText(STANDALONE)).toBe(draft);
    expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, dirty: true });
  });

  it("says above the text that the first 5 MB of a big file is a copy, not the file", async () => {
    const BIG = "/Users/me/dumps/huge-dump.sql";
    const MB = 1024 * 1024;
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes: 50 * MB, compressed: false });
    vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValue({
      text: "INSERT INTO t VALUES (1);\n",
      totalBytes: 50 * MB,
      truncated: true,
      compressed: false,
      encoding: null,
    });
    render(<SqlViewerHost />);
    act(() => openSqlViewer(BIG));
    await screen.findByRole("dialog", { name: "SQL Viewer" });
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    // Nothing is shown before the answer, and a file that opens whole never shows the notice.
    expect(screen.queryByTestId("head-notice")).toBeNull();
    answerLargeFile("head");

    const notice = await screen.findByTestId("head-notice");
    expect(notice).toHaveAttribute("role", "status");
    expect(notice).toHaveTextContent(
      "Showing the first 5 MB of huge-dump.sql. Saving this copy cannot overwrite the original.",
    );
    expect(getDoc(STANDALONE)).toMatchObject({ path: null, headOf: BIG });
    expect(viewerText(STANDALONE)).toBe("INSERT INTO t VALUES (1);\n");
  });

  it("shows no notice for a file that opens whole", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    expect(screen.queryByTestId("head-notice")).toBeNull();
  });

  it("preserves both the full dump and the edited preview when saving to the original is refused", async () => {
    const source = "/Users/me/dumps/editor-dump.sql";
    const head = "SELECT 1;\n";
    const original = `${head}SELECT 'tail outside the preview';`;
    await ipc.sqlFiles.write(source, original);
    const bytes = 50 * 1024 * 1024;
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValue({ bytes, compressed: false });
    vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValue({
      text: head,
      totalBytes: bytes,
      truncated: true,
      compressed: false,
      encoding: null,
    });
    render(<SqlViewerHost />);
    act(() => openSqlViewer(source));
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    answerLargeFile("head");
    await screen.findByTestId("head-notice");
    type(STANDALONE, "-- keep this edit");
    const edited = viewerText(STANDALONE);

    const pick = vi.spyOn(window, "prompt").mockReturnValue(source);
    await act(() => actions.run("query.save"));
    expect(mockFileText(source)).toBe(original);
    expect(viewerText(STANDALONE)).toBe(edited);
    expect(getDoc(STANDALONE)).toMatchObject({ path: null, headOf: source, dirty: true });

    const copy = "/Users/me/dumps/preview-copy.sql";
    pick.mockReturnValue(copy);
    await act(() => actions.run("query.save-as"));
    expect(mockFileText(copy)).toBe(edited);
    expect(mockFileText(source)).toBe(original);
    expect(getDoc(STANDALONE)).toMatchObject({ path: copy, headNotice: null, dirty: false });

    type(STANDALONE, "\n-- edit after saving a copy");
    const editedCopy = viewerText(STANDALONE);
    pick.mockReturnValue(source);
    await act(() => actions.run("query.save-as"));
    expect(mockFileText(source)).toBe(original);
    expect(mockFileText(copy)).toBe(edited);
    expect(viewerText(STANDALONE)).toBe(editedCopy);
    expect(getDoc(STANDALONE)).toMatchObject({ path: copy, dirty: true });
  });

  it("keeps unsaved text until the user discards it for another file", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer());
    await screen.findByRole("dialog", { name: "SQL Viewer" });
    expect(getDoc(STANDALONE)).toMatchObject({ path: null, loading: false });
    type(STANDALONE, "select 1;");
    act(() => openSqlViewer(SAMPLE));
    expect(screen.getByRole("alert")).toHaveTextContent("Discard the unsaved changes to Untitled");
    expect(viewerText(STANDALONE)).toBe("select 1;");
    fireEvent.click(screen.getByRole("button", { name: "Discard and Open" }));
    await waitFor(() => expect(getDoc(STANDALONE)?.path).toBe(SAMPLE));
    expect(getDoc(STANDALONE)?.dirty).toBe(false);
  });

  it.each(["Escape", "Cancel"] as const)(
    "%s dismisses a pending Open without asking to close the inline viewer",
    async (gesture) => {
      vi.spyOn(window, "prompt").mockReturnValue(SAMPLE);
      render(<SqlViewerHost />);
      act(() => openSqlViewer());
      const viewer = await screen.findByRole("dialog", { name: "SQL Viewer" });
      const draft = "select 'keep current draft';";
      type(STANDALONE, draft);
      fireEvent.click(within(viewer).getByRole("button", { name: "Open…" }));
      const notice = await within(viewer).findByRole("alert");
      expect(notice).toHaveTextContent(
        "Discard the unsaved changes to Untitled and open sample.sql?",
      );
      const cancel = within(notice).getByRole("button", { name: "Cancel" });
      act(() => cancel.focus());

      if (gesture === "Escape") {
        fireEvent.keyDown(cancel, { key: "Escape", isComposing: true });
        fireEvent.keyDown(cancel, { key: "Escape", repeat: true });
        expect(notice).toBeInTheDocument();
        fireEvent.keyDown(cancel, { key: "Escape" });
      } else fireEvent.click(cancel);

      expect(within(viewer).queryByRole("alert")).not.toBeInTheDocument();
      expect(getViewerView(STANDALONE)?.contentDOM).toHaveFocus();
      expect(getDoc(STANDALONE)).toMatchObject({ dirty: true, path: null, pendingPath: null });
      expect(viewerText(STANDALONE)).toBe(draft);
      await act(() => actions.run("tab.close"));
      expect(within(viewer).getByRole("alert")).toHaveTextContent("Save the changes to Untitled");
    },
  );

  it("saves an untitled buffer under the name the user picks", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/queries/new");
    render(<SqlViewerHost />);
    act(() => openSqlViewer());
    await screen.findByRole("dialog", { name: "SQL Viewer" });
    type(STANDALONE, "select 2;");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(getDoc(STANDALONE)?.path).toBe("/Users/me/queries/new.sql"));
    expect(mockFileText("/Users/me/queries/new.sql")).toBe("select 2;");
  });

  it("ignores a Save As picker that outlives the standalone document", async () => {
    const picked = deferred<string>();
    vi.spyOn(editorFiles, "pickSavePath").mockReturnValueOnce(picked.promise);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockResolvedValue("revision");
    render(<SqlViewerHost />);
    act(() => openSqlViewer());
    type(STANDALONE, "select 'old';");
    fireEvent.click(screen.getByRole("button", { name: "Save As…" }));

    act(closeStandalone);
    act(() => openSqlViewer());
    type(STANDALONE, "select 'reopened';");
    await act(async () => picked.resolve("/stale-save.sql"));

    expect(write).not.toHaveBeenCalled();
    expect(viewerText(STANDALONE)).toBe("select 'reopened';");
    expect(getDoc(STANDALONE)).toMatchObject({ path: null, dirty: true });
  });

  it("keeps new typing when an open finishes asynchronously", async () => {
    const reading = deferred<editorFiles.SqlFileRead>();
    vi.spyOn(editorFiles, "readSqlFileGuarded")
      .mockReturnValueOnce(reading.promise)
      .mockResolvedValueOnce(sqlRead("select 'file';"));
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    type(STANDALONE, "select 'draft';");
    await act(async () => reading.resolve(sqlRead("select 'file';")));

    expect(viewerText(STANDALONE)).toBe("select 'draft';");
    fireEvent.click(screen.getByRole("button", { name: "Discard and Open" }));
    await waitFor(() => expect(viewerText(STANDALONE)).toBe("select 'file';"));
    expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, dirty: false });
  });

  it("keeps a close decision in focus when a pending file read finishes", async () => {
    const file = await ipc.sqlFiles.readHead(SAMPLE, null);
    const reading = deferred<typeof file>();
    const read = vi.spyOn(ipc.sqlFiles, "readHead").mockReturnValueOnce(reading.promise);
    vi.spyOn(window, "prompt").mockReturnValue(SAMPLE);
    render(<SqlViewerHost />);
    act(() => openSqlViewer());
    const viewer = await screen.findByRole("dialog", { name: "SQL Viewer" });
    const open = within(viewer).getByRole("button", { name: "Open…" });
    act(() => open.focus());
    fireEvent.click(open);
    await waitFor(() => expect(read).toHaveBeenCalledOnce());

    const draft = "select 'keep this draft';";
    type(STANDALONE, draft);
    await act(() => actions.run("tab.close"));
    const closeNotice = within(viewer).getByRole("alert");
    expect(closeNotice).toHaveTextContent("Save the changes to Untitled");
    const cancel = within(closeNotice).getByRole("button", { name: "Cancel" });
    act(() => cancel.focus());
    await act(async () => reading.resolve(file));

    expect(cancel).toHaveFocus();
    expect(within(viewer).getAllByRole("alert")).toEqual([closeNotice]);
    expect(viewerText(STANDALONE)).toBe(draft);
    fireEvent.keyDown(cancel, { key: "Escape" });

    const openNotice = within(viewer).getByRole("alert");
    expect(openNotice).toHaveTextContent(
      "Discard the unsaved changes to Untitled and open sample.sql?",
    );
    fireEvent.click(within(openNotice).getByRole("button", { name: "Cancel" }));
    expect(within(viewer).queryByRole("alert")).not.toBeInTheDocument();
    expect(getViewerView(STANDALONE)?.contentDOM).toHaveFocus();
    expect(viewerText(STANDALONE)).toBe(draft);
  });

  it("keeps late reads out of a reopened standalone document", async () => {
    const reading = deferred<editorFiles.SqlFileRead>();
    vi.spyOn(editorFiles, "readSqlFileGuarded").mockReturnValueOnce(reading.promise);
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    act(closeStandalone);
    act(() => openSqlViewer());
    type(STANDALONE, "select 'reopened';");
    await act(async () => reading.resolve(sqlRead("select 'old file';")));

    expect(viewerText(STANDALONE)).toBe("select 'reopened';");
    expect(getDoc(STANDALONE)).toMatchObject({ path: null, dirty: true });
  });

  it("ignores an Open picker that outlives the standalone document", async () => {
    const picked = deferred<string>();
    vi.spyOn(editorFiles, "pickOpenPath").mockReturnValueOnce(picked.promise);
    const read = vi.spyOn(editorFiles, "readSqlFileGuarded");
    render(<SqlViewerHost />);
    act(() => openSqlViewer());
    fireEvent.click(screen.getByRole("button", { name: "Open…" }));

    act(closeStandalone);
    act(() => openSqlViewer());
    type(STANDALONE, "select 'reopened';");
    await act(async () => picked.resolve(SAMPLE));

    expect(read).not.toHaveBeenCalled();
    expect(viewerText(STANDALONE)).toBe("select 'reopened';");
    expect(getDoc(STANDALONE)).toMatchObject({ path: null, dirty: true, pendingPath: null });
  });

  it.each(["viewer toolbar", "Welcome menu"] as const)(
    "refuses another Open while the picker from the %s is outstanding, then allows retry",
    async (route) => {
      const picked = deferred<string | null>();
      const picker = vi
        .spyOn(editorFiles, "pickOpenPath")
        .mockReturnValueOnce(picked.promise)
        .mockResolvedValue(SAMPLE);
      render(<SqlViewerHost />);
      let opening: Promise<boolean> | undefined;
      if (route === "Welcome menu") {
        act(() => {
          opening = dispatchMenuAction("query.open");
        });
      }
      act(() => openSqlViewer());
      const draft = "select 'keep this draft';";
      type(STANDALONE, draft);
      const editor = getViewerView(STANDALONE)!.contentDOM;
      const button = screen.getByRole("button", { name: "Open…" });
      if (route === "viewer toolbar") fireEvent.click(button);

      try {
        fireEvent.click(button);
        expect(picker).toHaveBeenCalledOnce();
        expect(screen.queryByRole("alert")).not.toBeInTheDocument();
      } finally {
        await act(async () => {
          picked.resolve(null);
          await opening;
        });
      }

      expect(viewerText(STANDALONE)).toBe(draft);
      expect(editor).toHaveFocus();
      fireEvent.click(button);
      expect(await screen.findByRole("alert")).toHaveTextContent("open sample.sql?");
      expect(picker).toHaveBeenCalledTimes(2);
      expect(viewerText(STANDALONE)).toBe(draft);
    },
  );

  it("keeps the inline viewer open when typing continues during Save and Close", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    const originalRevision = getDoc(STANDALONE)?.fileRevision;
    const writing = deferred<string>();
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockReturnValueOnce(writing.promise);
    type(STANDALONE, "\n-- before save");
    const before = viewerText(STANDALONE);
    await act(() => actions.run("tab.close"));
    fireEvent.click(within(screen.getByRole("alert")).getByRole("button", { name: "Save" }));
    expect(originalRevision).toEqual(expect.any(String));
    expect(write).toHaveBeenCalledExactlyOnceWith(SAMPLE, before, originalRevision);
    type(STANDALONE, "\n-- during save");
    await act(async () => writing.resolve("new revision"));

    expect(screen.getByRole("dialog", { name: "SQL Viewer" })).toBeInTheDocument();
    expect(viewerText(STANDALONE)).toBe(`${before}\n-- during save`);
    expect(getDoc(STANDALONE)).toMatchObject({ dirty: true, fileRevision: "new revision" });
  });

  it.each(["query.save", "query.save-as"] as const)(
    "preserves focus on the pending close confirmation when %s finishes",
    async (action) => {
      const path = action === "query.save-as" ? "/Users/me/queries/close-focus.sql" : SAMPLE;
      vi.spyOn(editorFiles, "pickSavePath").mockResolvedValue(path);
      render(<SqlViewerHost />);
      act(() => openSqlViewer(SAMPLE));
      await waitFor(() =>
        expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }),
      );
      type(STANDALONE, "\n-- saved text");
      const draft = viewerText(STANDALONE);
      const writing = deferred<string>();
      const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockReturnValueOnce(writing.promise);
      let saving!: Promise<boolean>;
      act(() => {
        saving = actions.run(action);
      });
      try {
        await waitFor(() => expect(write).toHaveBeenCalledOnce());
        await act(() => actions.run("tab.close"));
        const cancel = within(screen.getByRole("alert")).getByRole("button", { name: "Cancel" });
        act(() => cancel.focus());
        expect(cancel).toHaveFocus();

        await act(async () => {
          writing.resolve("saved revision");
          await saving;
        });
        expect(cancel).toHaveFocus();
        expect(getDoc(STANDALONE)).toMatchObject({ path, dirty: false });
        fireEvent.click(cancel);
        expect(viewerText(STANDALONE)).toBe(draft);
        expect(getViewerView(STANDALONE)?.contentDOM).toHaveFocus();
        expect(screen.getByRole("dialog", { name: "SQL Viewer" })).toBeInTheDocument();
      } finally {
        await act(async () => {
          writing.resolve("saved revision");
          await saving;
        });
      }
    },
  );

  it.each(["query.save", "query.save-as"] as const)(
    "saves the latest text when another Save is requested during %s",
    async (firstAction) => {
      const path = firstAction === "query.save-as" ? "/Users/me/queries/updated-copy.sql" : SAMPLE;
      vi.spyOn(editorFiles, "pickSavePath").mockResolvedValue(path);
      render(<SqlViewerHost />);
      act(() => openSqlViewer(SAMPLE));
      await waitFor(() =>
        expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }),
      );
      const originalText = viewerText(STANDALONE);
      const originalRevision = getDoc(STANDALONE)!.fileRevision;
      type(STANDALONE, "\n-- first save");
      const firstText = viewerText(STANDALONE);

      const release = deferred<void>();
      const writeFile = ipc.sqlFiles.writeVersioned;
      const write = vi
        .spyOn(ipc.sqlFiles, "writeVersioned")
        .mockImplementationOnce(async (...args) => {
          await release.promise;
          return writeFile(...args);
        });
      let first!: Promise<boolean>;
      let second: Promise<boolean> | undefined;
      act(() => {
        first = actions.run(firstAction);
      });
      try {
        await waitFor(() => expect(write).toHaveBeenCalledTimes(1));
        if (firstAction === "query.save-as") {
          expect(write).toHaveBeenLastCalledWith(path, firstText, null, undefined, [
            { path: SAMPLE, revision: originalRevision },
          ]);
        } else {
          expect(write).toHaveBeenLastCalledWith(path, firstText, originalRevision);
        }
        type(STANDALONE, "\n-- save this too");
        const latestText = viewerText(STANDALONE);
        act(() => {
          second = actions.run("query.save");
        });
        expect(write).toHaveBeenCalledTimes(1);
        await act(async () => {
          release.resolve();
          await Promise.all([first, second]);
        });

        const firstRevision = await write.mock.results[0]!.value;
        expect(write).toHaveBeenCalledTimes(2);
        expect(write).toHaveBeenLastCalledWith(path, latestText, firstRevision);
        expect(mockFileText(path)).toBe(latestText);
        if (path !== SAMPLE) expect(mockFileText(SAMPLE)).toBe(originalText);
        expect(getDoc(STANDALONE)).toMatchObject({ path, dirty: false });
      } finally {
        await act(async () => {
          release.resolve();
          await Promise.all([first, second]);
        });
      }
    },
  );

  it("opens File ▸ Open… in the viewer while no connection is open", async () => {
    vi.spyOn(window, "prompt").mockReturnValue(SAMPLE);
    render(<SqlViewerHost />);
    expect(actions.has("query.open")).toBe(true);
    await act(() => actions.run("query.open"));
    await waitFor(() => expect(getDoc(STANDALONE)?.path).toBe(SAMPLE));
    expect(useSqlViewerStore.getState().standaloneOpen).toBe(true);
  });
});

describe("the standalone viewer and the window's quit guard", () => {
  it("counts unsaved text as unsaved work: the window close and ⌘Q ask first", async () => {
    render(<SqlViewerHost />);
    act(() => openSqlViewer(SAMPLE));
    await waitFor(() => expect(getDoc(STANDALONE)).toMatchObject({ path: SAMPLE, loading: false }));
    // Nothing edited: nothing to ask about.
    expect(hasUnsaved()).toBe(false);
    expect(useTabsStore.getState().requestWindowClose()).toBe(true);

    // The guard's reporter hears the change (it tells the backend, so a Dock quit asks too).
    const heard = vi.fn();
    const stop = subscribeUnsaved(heard);
    type(STANDALONE, "-- more\n");
    expect(heard).toHaveBeenCalled();
    stop();
    expect(hasUnsaved()).toBe(true);

    const quit = vi.fn(() => Promise.resolve());
    act(() => handleQuitRequest("viewer-dirty-quit", undefined, quit, () => Promise.resolve()));
    expect(quit).not.toHaveBeenCalled();
    const request = useTabsStore.getState().closeRequest;
    expect(request).toMatchObject({ kind: "window", total: 1 });
    expect(request?.dirty).toEqual([
      { id: "window:sql-viewer", kind: "query", title: "sample.sql", count: 1 },
    ]);
    useTabsStore.getState().cancelClose();
    forgetQuitRequest();

    // Saved: the window may close again.
    await act(() => actions.run("query.save"));
    expect(hasUnsaved()).toBe(false);
    act(() => handleQuitRequest("viewer-clean-quit", undefined, quit, () => Promise.resolve()));
    await waitFor(() => expect(quit).toHaveBeenCalledExactlyOnceWith("viewer-clean-quit"));
    forgetQuitRequest();
  });

  it("stops counting once the viewer is closed, and with the host gone", async () => {
    const { unmount } = render(<SqlViewerHost />);
    act(() => openSqlViewer());
    await screen.findByRole("dialog", { name: "SQL Viewer" });
    type(STANDALONE, "select 1;");
    expect(hasUnsaved()).toBe(true);
    act(() => closeStandalone());
    expect(hasUnsaved()).toBe(false);
    act(() => openSqlViewer());
    await screen.findByRole("dialog", { name: "SQL Viewer" });
    type(STANDALONE, "select 2;");
    expect(hasUnsaved()).toBe(true);
    unmount();
    expect(hasUnsaved()).toBe(false);
  });
});

describe("viewer tabs (a connection is open)", () => {
  beforeEach(() => useConnectionsStore.getState().add(info("c1")));

  it("opens a tab per ⇧⌘O and shows the tab of a file that is open already", () => {
    openSqlViewer();
    openSqlViewer();
    openSqlViewer(SAMPLE);
    openSqlViewer(SAMPLE);
    expect(viewerTabs().map((t) => [t.tool, t.title, t.params])).toEqual([
      [SQL_VIEWER_TOOL, "SQL Viewer", { path: null }],
      [SQL_VIEWER_TOOL, "SQL Viewer", { path: null }],
      [SQL_VIEWER_TOOL, "sample.sql", { path: SAMPLE }],
    ]);
    expect(useTabsStore.getState().activeId).toBe(viewerTabs()[2]!.id);
  });

  it("reads its file, follows Save As in its title and counts as unsaved work", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("/Users/me/queries/copy.sql");
    render(<SqlViewerHost />);
    openSqlViewer(SAMPLE);
    const tab = viewerTabs()[0]!;
    const { rerender } = render(<TabBody tab={tab} />);
    await waitFor(() => expect(viewerText(tab.id)).toBe(mockFileText(SAMPLE)));
    // The connection is MySQL: the viewer highlights MySQL.
    expect(getDoc(tab.id)?.dialect).toBe("mysql");
    expect(unsavedCount(tab)).toBe(0);
    type(tab.id, "-- edited\n");
    expect(unsavedCount(tab)).toBe(1);

    await act(() => actions.run("query.save-as"));
    await waitFor(() =>
      expect(viewerTabs()[0]).toMatchObject({
        title: "copy.sql",
        params: { path: "/Users/me/queries/copy.sql" },
      }),
    );
    rerender(<TabBody tab={viewerTabs()[0]!} />);
    expect(unsavedCount(viewerTabs()[0]!)).toBe(0);
    expect(mockFileText("/Users/me/queries/copy.sql")?.endsWith("-- edited\n")).toBe(true);
  });

  it("reuses and restores a saved preview copy without forgetting its protected source", async () => {
    const source = "/Users/me/dumps/huge.sql";
    const copy = "/Users/me/queries/prepared-copy.sql";
    const bytes = 50 * 1024 * 1024;
    vi.spyOn(ipc.sqlFiles, "info").mockResolvedValueOnce({ bytes, compressed: false });
    vi.spyOn(ipc.sqlFiles, "readHead").mockResolvedValueOnce({
      text: "SELECT 1;",
      totalBytes: bytes,
      truncated: true,
      compressed: false,
      encoding: null,
    });
    vi.spyOn(window, "prompt").mockReturnValue(copy);
    render(
      <>
        <SqlViewerHost />
        <TabContent />
      </>,
    );
    act(() => openSqlViewer(source));
    const tab = viewerTabs()[0]!;
    await waitFor(() => expect(useLargeFileStore.getState().request).not.toBeNull());
    answerLargeFile("head");
    await screen.findByTestId("head-notice");
    await act(() => actions.run("query.save-as"));
    expect(viewerTabs()[0]?.params).toEqual({ path: copy, headOf: source });

    act(() => openSqlViewer(copy));
    expect(viewerTabs().map((t) => t.id)).toEqual([tab.id]);
    act(() => expect(useTabsStore.getState().requestClose([tab.id])).toBe(true));
    act(() => useTabsStore.getState().reopenClosed());
    await waitFor(() => expect(viewerText(tab.id)).toBe("SELECT 1;"));
    expect(getDoc(tab.id)).toMatchObject({ path: copy, headOf: source, headNotice: null });
  });

  it("reopens the saved copy after switching away during Save As and closing the viewer tab", async () => {
    const copy = "/Users/me/queries/save-and-reopen.sql";
    vi.spyOn(window, "prompt").mockReturnValue(copy);
    const finish = deferred<void>();
    const writeFile = ipc.sqlFiles.writeVersioned;
    const write = vi
      .spyOn(ipc.sqlFiles, "writeVersioned")
      .mockImplementationOnce(async (...args) => {
        await finish.promise;
        return writeFile(...args);
      });
    render(
      <>
        <SqlViewerHost />
        <TabContent />
      </>,
    );
    act(() => openSqlViewer(SAMPLE));
    const tab = viewerTabs()[0]!;
    await waitFor(() => expect(getDoc(tab.id)).toMatchObject({ path: SAMPLE, loading: false }));
    type(tab.id, "\n-- saved copy");
    const saved = viewerText(tab.id);

    let saving!: ReturnType<typeof actions.run>;
    act(() => {
      saving = actions.run("query.save-as");
    });
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    act(() => openSqlViewer());
    expect(getViewerView(tab.id)).toBeNull();
    await act(async () => {
      finish.resolve();
      await saving;
    });
    act(() => expect(useTabsStore.getState().requestClose([tab.id])).toBe(true));
    expect(mockFileText(copy)).toBe(saved);
    expect(useTabsStore.getState().closed.at(-1)).toMatchObject({
      title: "save-and-reopen.sql",
      params: { path: copy },
    });

    act(() => useTabsStore.getState().reopenClosed());
    await waitFor(() => expect(viewerText(tab.id)).toBe(saved));
    expect(getDoc(tab.id)).toMatchObject({ path: copy, dirty: false });
  });

  it("cannot save an empty buffer over a file the viewer is still reading", async () => {
    const reading = deferred<editorFiles.SqlFileRead>();
    vi.spyOn(editorFiles, "readSqlFileGuarded").mockReturnValueOnce(reading.promise);
    const write = vi.spyOn(ipc.sqlFiles, "writeVersioned").mockResolvedValue("revision");
    openSqlViewer(SAMPLE);
    const tab = viewerTabs()[0]!;
    render(<TabBody tab={tab} />);
    await act(() => actions.run("query.save"));
    expect(write).not.toHaveBeenCalled();
    await act(async () => reading.resolve(sqlRead("select 'file';")));
    expect(viewerText(tab.id)).toBe("select 'file';");
  });

  it.each([false, true])(
    "restores focus after opening a file in place only if the viewer still owns it (moved: %s)",
    async (moved) => {
      openSqlViewer(SAMPLE);
      const tab = viewerTabs()[0]!;
      render(<TabBody tab={tab} />);
      await waitFor(() => expect(getDoc(tab.id)).toMatchObject({ path: SAMPLE, loading: false }));

      const path = "/Users/me/queries/second.sql";
      vi.spyOn(window, "prompt").mockReturnValue(path);
      const reading = deferred<editorFiles.SqlFileRead>();
      const read = vi.spyOn(editorFiles, "readSqlFileGuarded").mockReturnValueOnce(reading.promise);
      const openButton = screen.getByRole("button", { name: "Open…" });
      act(() => openButton.focus());
      let opening!: ReturnType<typeof actions.run>;
      act(() => {
        opening = actions.run("query.open");
      });
      await waitFor(() => expect(read).toHaveBeenCalledOnce());
      expect(getDoc(tab.id)?.loading).toBe(true);

      const dialect = screen.getByRole("combobox", { name: "SQL dialect" });
      if (moved) act(() => dialect.focus());
      await act(async () => {
        reading.resolve(sqlRead("select 'second file';"));
        await opening;
      });
      expect(viewerTabs().map((candidate) => candidate.id)).toEqual([tab.id]);
      expect(getDoc(tab.id)).toMatchObject({ path, loading: false });
      expect(viewerText(tab.id)).toBe("select 'second file';");
      expect(moved ? dialect : getViewerView(tab.id)?.contentDOM).toHaveFocus();
    },
  );

  it("opens a picked file in place, in a new tab over unsaved changes, or shows its tab", async () => {
    openSqlViewer();
    const untitled = viewerTabs()[0]!;
    render(<TabBody tab={untitled} />);
    await waitFor(() => expect(getViewerView(untitled.id)).not.toBeNull());
    type(untitled.id, "select 3;");
    openPathFromViewerTab(untitled.id, SAMPLE);
    expect(viewerTabs()).toHaveLength(2);
    expect(viewerText(untitled.id)).toBe("select 3;");
    const fileTab = viewerTabs()[1]!;
    // Picking it again from the first viewer shows its tab.
    useTabsStore.getState().activate(untitled.id);
    openPathFromViewerTab(untitled.id, SAMPLE);
    expect(useTabsStore.getState().activeId).toBe(fileTab.id);
  });

  it("saves a viewer of a file in the session, not an untitled one that could never come back", async () => {
    resetPrefsForTests();
    resetSessionForTests();
    resetSessionRestoreForTests();
    const warning = vi.spyOn(toast, "warning");
    try {
      openSqlViewer();
      openSqlViewer(SAMPLE);
      expect(viewerTabs()).toHaveLength(2);
      const saved = currentSession().workspaces.find((w) => w.profileId === "p-c1");
      expect(saved?.tabs).toEqual([
        { kind: "tool", tool: SQL_VIEWER_TOOL, title: "sample.sql", params: { path: SAMPLE } },
      ]);

      // The next start: the connection is back, its remembered tabs reopen, and nothing is
      // reported as "No longer there".
      setRemembered([{ ...saved!, open: false }]);
      installConnectRestore(new QueryClient());
      useTabsStore.setState({ tabs: [], activeId: null, closed: [], closeRequest: null });
      useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
      useConnectionsStore.getState().add(info("c1"));
      await waitFor(() => expect(viewerTabs()).toHaveLength(1));
      expect(viewerTabs()[0]).toMatchObject({
        tool: SQL_VIEWER_TOOL,
        title: "sample.sql",
        params: { path: SAMPLE },
      });
      // Let the restore finish before looking for the warning.
      await new Promise((r) => setTimeout(r, 20));
      expect(warning).not.toHaveBeenCalled();
    } finally {
      resetSessionRestoreForTests();
      resetSessionForTests();
    }
  });

  it("forgets the buffers of closed viewer tabs", async () => {
    openSqlViewer();
    const tab = viewerTabs()[0]!;
    render(<SqlViewerHost />);
    render(<TabBody tab={tab} />);
    await waitFor(() => expect(getDoc(tab.id)).toBeDefined());
    act(() => useTabsStore.getState().close(tab.id));
    expect(getDoc(tab.id)).toBeUndefined();
  });
});
