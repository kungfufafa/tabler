import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { EditorView } from "@codemirror/view";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  holdRestoreEdits,
  releaseRestoreEdits,
  RESTORE_BUSY_REASON,
} from "@/features/commit/store";
import { actions } from "@/features/palette/actions";
import type { Value } from "@/lib/ipc";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { DEFAULT_PREFS, resetPrefsForTests } from "@/stores/prefs";
import { windowWork } from "@/stores/tabs";
import type { GridColumn } from "../types";
import { CellDraftTableContext } from "../useDraftWork";
import { sortKeysStorageKey } from "./jsonPrefs";
import { resetQuickLookPanelForTests } from "./floatPanel";
import { QuickLook, type QuickLookProps, type QuickLookRestoreStatus } from "./QuickLook";
import { LacksFieldsContext } from "../lacksFields";

// CodeMirror can measure the selection while an asynchronous modal action is pending.
Range.prototype.getClientRects ??= () => [] as unknown as DOMRectList;
Range.prototype.getBoundingClientRect ??= () => new DOMRect();

const col = (
  name: string,
  kind: GridColumn["kind"],
  extra: Partial<GridColumn> = {},
): GridColumn => ({
  id: name,
  name,
  kind,
  dataType: kind,
  nullable: true,
  isPk: false,
  hasDefault: false,
  isAutoInc: false,
  editable: true,
  align: "left",
  ...extra,
});

const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13];
const bytes = (data: number[], truncated = false): Value => ({
  t: "bytes",
  v: { base64: btoa(String.fromCharCode(...data)), len: data.length, truncated },
});
const utf8 = (text: string) => Array.from(new TextEncoder().encode(text));

function mount(props: Partial<QuickLookProps> & Pick<QuickLookProps, "column" | "value">) {
  const handlers = { onClose: vi.fn(), onSave: vi.fn() };
  render(
    <KeyboardProvider>
      <QuickLook {...handlers} {...props} />
    </KeyboardProvider>,
  );
  return handlers;
}

/** The CodeMirror view inside the dialog. */
function editor(): EditorView {
  const dom = document.querySelector<HTMLElement>(".cm-editor");
  if (!dom) throw new Error("no editor");
  const view = EditorView.findFromDOM(dom);
  if (!view) throw new Error("no view");
  return view;
}

it("keeps Escape available and leaves the close button to the native frame", () => {
  const { onClose } = mount({
    column: col("email", "text"),
    value: { t: "text", v: "alice@example.com" },
    windowMode: true,
  });

  expect(screen.getByRole("heading", { name: /email/i })).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Close Quick Look" })).not.toBeInTheDocument();
  fireEvent.keyDown(editor().contentDOM, { key: "Escape" });
  expect(onClose).toHaveBeenCalledOnce();
});

function typeText(text: string) {
  const view = editor();
  act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text } }));
}

afterEach(() => {
  resetPrefsForTests();
  vi.restoreAllMocks();
  localStorage.clear();
  resetQuickLookPanelForTests();
});

describe("QuickLook", () => {
  it("edits an absent document field using its column type", () => {
    const onSave = vi.fn();
    render(
      <LacksFieldsContext.Provider value>
        <KeyboardProvider>
          <QuickLook
            column={col("note", "other")}
            value={{ t: "other", v: { ty: "missing", text: "" } }}
            onSave={onSave}
            onClose={vi.fn()}
          />
        </KeyboardProvider>
      </LacksFieldsContext.Provider>,
    );
    expect(screen.getByText("Missing field")).toBeInTheDocument();
    typeText("new note");
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ t: "other", v: { ty: "other", text: "new note" } });
  });

  it("preserves a real type named missing on a core SQL session", () => {
    const { onSave } = mount({
      column: col("note", "other"),
      value: { t: "other", v: { ty: "missing", text: "old" } },
    });
    typeText("new");
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ t: "other", v: { ty: "missing", text: "new" } });
  });

  it("opens a document draft in a separate window with the column type", async () => {
    const onOpenWindow = vi.fn(async () => "opened" as const);
    const onSave = vi.fn();
    render(
      <LacksFieldsContext.Provider value>
        <KeyboardProvider>
          <QuickLook
            column={col("note", "other")}
            value={{ t: "other", v: { ty: "missing", text: "" } }}
            onOpenWindow={onOpenWindow}
            onSave={onSave}
            onClose={vi.fn()}
          />
        </KeyboardProvider>
      </LacksFieldsContext.Provider>,
    );
    typeText("draft");
    fireEvent.click(screen.getByRole("button", { name: "Open in Window" }));
    const expected = { t: "other", v: { ty: "other", text: "draft" } };
    await waitFor(() => expect(onSave).toHaveBeenCalledWith(expected));
    expect(onOpenWindow).toHaveBeenCalledWith(expected, expect.any(Function));
  });

  it("updates value controls and accessible labels when the UI language changes", () => {
    mount({
      column: col("email", "text"),
      value: { t: "text", v: "alice@example.com" },
      onDetach: vi.fn(),
      onOpenWindow: vi.fn(),
    });
    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    const dialog = screen.getByRole("dialog", { name: /^email/ });
    expect(dialog).toBeVisible();
    expect(screen.getByRole("button", { name: "Bungkus" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Tampilkan mentah" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Buka di Jendela" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Batal" })).toBeEnabled();
    expect(screen.getByRole("button", { name: /Simpan/ })).toBeDisabled();
  });

  it("keeps the current text read-only after native release until the cell refreshes", () => {
    const target = {
      connectionId: "restoring-session",
      database: "reports",
      table: { schema: "public", name: "items" },
    };
    const reservation = crypto.randomUUID();
    let waiting = false;
    const onSave = vi.fn();
    const onClose = vi.fn();
    const view = (props: Pick<QuickLookProps, "restoreRefresh">) => (
      <KeyboardProvider>
        <CellDraftTableContext.Provider value={target}>
          <QuickLook
            column={col("notes", "text")}
            value={{ t: "text", v: "Previous cell" }}
            windowMode
            onSave={onSave}
            onClose={onClose}
            isRestoreRefreshBlocked={() => waiting}
            {...props}
          />
        </CellDraftTableContext.Provider>
      </KeyboardProvider>
    );
    holdRestoreEdits(reservation, [target.connectionId]);
    try {
      const { rerender } = render(view({}));
      expect(screen.getByText(RESTORE_BUSY_REASON)).toBeVisible();
      act(() => {
        waiting = true;
        releaseRestoreEdits(reservation);
        const current = editor();
        current.dispatch({
          changes: { from: 0, to: current.state.doc.length, insert: "late typed text" },
        });
        fireEvent.keyDown(current.contentDOM, { key: "Enter", ctrlKey: true });
      });
      expect(editor().state.doc.toString()).toBe("Previous cell");
      expect(onSave).not.toHaveBeenCalled();
      expect(onClose).not.toHaveBeenCalled();
      rerender(view({ restoreRefresh: "waiting" }));
      expect(screen.getByText("Refreshing the cell after Restore…")).toBeVisible();
      expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled();

      waiting = false;
      rerender(view({ restoreRefresh: null }));
      typeText("Edit after refresh");
      fireEvent.click(screen.getByRole("button", { name: /Save/ }));
      expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "Edit after refresh" });
    } finally {
      act(() => releaseRestoreEdits(reservation));
    }
  });

  it("preserves an unexpected draft until a user-authorized clean replacement", () => {
    const onReplacementReady = vi.fn();
    const onSave = vi.fn();
    const props: QuickLookProps = {
      column: col("notes", "text"),
      value: { t: "text", v: "Previous cell" },
      windowMode: true,
      onSave,
      onClose: vi.fn(),
      onReplacementReady,
    };
    const { rerender } = render(<QuickLook {...props} />);
    typeText("Keep this draft");
    rerender(<QuickLook {...props} restoreRefresh="unavailable" replacementRequestId="first" />);

    expect(
      screen.getByText(
        "The source row could not be refreshed. Open Quick Look from the grid to edit it.",
      ),
    ).toBeVisible();
    expect(editor().state.doc.toString()).toBe("Keep this draft");
    expect(onReplacementReady).toHaveBeenCalledExactlyOnceWith("first", false);
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    rerender(<QuickLook {...props} restoreRefresh="unavailable" replacementRequestId="second" />);
    expect(onReplacementReady).toHaveBeenLastCalledWith("second", true);
    expect(onSave).not.toHaveBeenCalled();
  });

  it("reports live text and an in-flight save before the owner receives a dirty update", async () => {
    const restoreStatusRef = createRef<() => QuickLookRestoreStatus>();
    const dirty = vi.fn();
    let finishSave!: (accepted: boolean) => void;
    const onSave = vi.fn(() => new Promise<boolean>((resolve) => (finishSave = resolve)));
    mount({
      column: col("bio", "text"),
      value: { t: "text", v: "before" },
      restoreStatusRef,
      onDirtyChange: dirty,
      onSave,
      windowMode: true,
    });
    const readRestoreStatus = () => restoreStatusRef.current!();
    expect(readRestoreStatus()).toBe("clean");

    act(() => {
      const view = editor();
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: "live draft" } });
      expect(dirty).not.toHaveBeenCalledWith(true);
      expect(readRestoreStatus()).toBe("dirty");
    });

    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "live draft" });
    expect(readRestoreStatus()).toBe("unavailable");
    await act(() => finishSave(true));
    expect(readRestoreStatus()).toBe("clean");
  });

  it.each([{ detached: false }, { detached: true }])(
    "holds the same Quick Look draft against typing, formatting and Save during Restore ($detached)",
    ({ detached }) => {
      const connectionId = "restore-quick-look-fixture";
      const reservationId = crypto.randomUUID();
      const onSave = vi.fn();
      render(
        <KeyboardProvider>
          <CellDraftTableContext.Provider
            value={{
              connectionId,
              database: "reports",
              table: { schema: "public", name: "events" },
            }}
          >
            <QuickLook
              column={col("doc", "json")}
              value={{ t: "json", v: '{"b":1,"a":2}' }}
              onSave={onSave}
              onClose={vi.fn()}
              detached={detached}
            />
          </CellDraftTableContext.Provider>
        </KeyboardProvider>,
      );
      const draft = '{"b":4,"a":3}';
      typeText(draft);
      const save = screen.getByRole("button", { name: /Save/ });
      const sort = screen.getByRole("button", { name: "Sort Keys" });

      try {
        act(() => {
          holdRestoreEdits(reservationId, [connectionId]);
          const view = editor();
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: '{"new":true}' },
          });
          fireEvent.click(sort);
          fireEvent.keyDown(view.contentDOM, { key: "Enter", ctrlKey: true });
        });
        expect(editor().state.doc.toString()).toBe(draft);
        expect(onSave).not.toHaveBeenCalled();
        expect(screen.getByText(RESTORE_BUSY_REASON)).toBeVisible();
        expect(save).toBeDisabled();
        expect(sort).toBeDisabled();

        act(() => releaseRestoreEdits(reservationId));
        expect(save).toBeEnabled();
        fireEvent.click(save);
        expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "json", v: draft });
      } finally {
        act(() => releaseRestoreEdits(reservationId));
      }
    },
  );

  it("edits text in an editor and stages it with Save", () => {
    const { onSave, onClose } = mount({
      column: col("bio", "text"),
      value: { t: "text", v: "hi" },
    });
    expect(screen.getByRole("dialog")).toHaveTextContent("bio");
    expect(editor().state.doc.toString()).toBe("hi");
    const save = screen.getByRole("button", { name: /Save/ });
    expect(save).toBeDisabled();
    typeText("hello\nworld");
    expect(screen.getByText("Edited — not staged yet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ t: "text", v: "hello\nworld" });
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps a native draft when the owner refuses Save and can retry it", async () => {
    const onSave = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    mount({
      column: col("bio", "text"),
      value: { t: "text", v: "before" },
      onSave,
      windowMode: true,
    });
    const draft = "keep this draft";
    const pending = () => windowWork().find((work) => work.title === "Edit of bio");
    typeText(draft);
    const save = screen.getByRole("button", { name: /Save/ });
    await act(async () => {
      fireEvent.click(save);
    });
    expect(screen.getByRole("alert")).toHaveTextContent(/before this edit could be staged/);
    expect(editor().state.doc.toString()).toBe(draft);
    expect(pending()).toMatchObject({ count: 1 });
    expect(save).toBeEnabled();

    await act(async () => {
      fireEvent.click(save);
    });
    expect(pending()).toBeUndefined();
    expect(save).toBeDisabled();
    expect(onSave.mock.calls).toEqual([[{ t: "text", v: draft }], [{ t: "text", v: draft }]]);
  });

  it.each(["native window", "floating panel"] as const)(
    "returns keyboard focus to the value while Save waits in the %s",
    async (mode) => {
      let finish!: (ok: boolean) => void;
      const staging = new Promise<boolean>((resolve) => (finish = resolve));
      const onSave = vi.fn().mockReturnValue(staging);
      mount({
        column: col("bio", "text"),
        value: { t: "text", v: "original" },
        windowMode: mode === "native window",
        detached: mode === "floating panel",
        onSave,
      });
      typeText("submitted text");
      const save = screen.getByRole("button", { name: /Save/ });
      save.focus();
      await userEvent.setup().keyboard("{Enter}");

      expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "submitted text" });
      expect(save).toBeDisabled();
      expect(editor().contentDOM).toHaveFocus();

      typeText("continued editing");
      const wrap = screen.getByRole("button", { name: "Wrap" });
      wrap.focus();
      await act(async () => finish(true));
      expect(editor().state.doc.toString()).toBe("continued editing");
      expect(save).toBeEnabled();
      expect(wrap).toHaveFocus();
    },
  );

  it("keeps typing that arrives while the native owner is staging the submitted value", async () => {
    let finishSave!: (ok: boolean) => void;
    const firstSave = new Promise<boolean>((resolve) => {
      finishSave = resolve;
    });
    const onSave = vi.fn().mockReturnValueOnce(firstSave).mockResolvedValueOnce(true);
    mount({
      column: col("bio", "text"),
      value: { t: "text", v: "before" },
      onSave,
      windowMode: true,
    });
    const draft = () => windowWork().find((work) => work.title === "Edit of bio");
    const save = screen.getByRole("button", { name: /Save/ });
    typeText("submitted edit");
    fireEvent.click(save);
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "submitted edit" });
    expect(save).toBeDisabled();
    const discard = screen.getByRole("button", { name: "Discard" });
    expect(discard).toBeDisabled();
    typeText("submitted edit with more typing");

    await act(async () => finishSave(true));

    expect(editor().state.doc.toString()).toBe("submitted edit with more typing");
    expect(draft()).toMatchObject({ count: 1 });
    expect(save).toBeEnabled();
    expect(discard).toBeEnabled();

    await act(async () => fireEvent.click(save));
    expect(onSave).toHaveBeenLastCalledWith({ t: "text", v: "submitted edit with more typing" });
    expect(draft()).toBeUndefined();
    expect(save).toBeDisabled();
  });

  it.each(["clean", "edited"] as const)(
    "keeps later typing while opening an initially %s editor in a window and can retry",
    async (initial) => {
      let finishOpen!: (result: "opened") => void;
      const opening = new Promise<"opened">((resolve) => (finishOpen = resolve));
      const onOpenWindow = vi.fn().mockReturnValueOnce(opening).mockResolvedValueOnce("opened");
      const { onClose, onSave } = mount({
        column: col("bio", "text"),
        value: { t: "text", v: "original" },
        onOpenWindow,
      });
      if (initial === "edited") typeText("first draft");
      const open = screen.getByRole("button", { name: "Open in Window" });
      fireEvent.click(open);
      expect(onOpenWindow).toHaveBeenCalledExactlyOnceWith(
        { t: "text", v: initial === "edited" ? "first draft" : "original" },
        expect.any(Function),
      );
      expect(open).toBeDisabled();
      typeText("more recent draft");

      await act(async () => finishOpen("opened"));

      expect(onClose).not.toHaveBeenCalled();
      expect(onSave).not.toHaveBeenCalled();
      expect(editor().state.doc.toString()).toBe("more recent draft");
      expect(screen.getByRole("alert")).toHaveTextContent("Your current text is still here");
      expect(windowWork().find((work) => work.title === "Edit of bio")).toMatchObject({ count: 1 });
      expect(open).toBeEnabled();

      await act(async () => fireEvent.click(open));
      expect(onOpenWindow).toHaveBeenLastCalledWith(
        { t: "text", v: "more recent draft" },
        expect.any(Function),
      );
      expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "more recent draft" });
      expect(onClose).toHaveBeenCalledOnce();
    },
  );

  it("keeps the inline cell open when the separate window refuses replacement", async () => {
    const onOpenWindow = vi.fn().mockResolvedValueOnce("blocked").mockResolvedValueOnce("opened");
    const onDetach = vi.fn();
    const value = { t: "text", v: "second cell" } as const;
    const { onClose } = mount({
      column: col("bio", "text"),
      rowNumber: 2,
      value,
      onDetach,
      onOpenWindow,
    });
    const open = screen.getByRole("button", { name: "Open in Window" });

    await act(async () => fireEvent.click(open));

    expect(onOpenWindow).toHaveBeenCalledExactlyOnceWith(value, expect.any(Function));
    expect(onClose).not.toHaveBeenCalled();
    expect(onDetach).not.toHaveBeenCalled();
    expect(screen.getByRole("dialog", { name: /^bio.*row 2$/i })).toBeVisible();
    expect(editor().state.doc.toString()).toBe("second cell");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "The separate Quick Look could not switch to this cell. Check that window and try again.",
    );
    expect(open).toBeEnabled();

    await act(async () => fireEvent.click(open));

    expect(onOpenWindow).toHaveBeenCalledTimes(2);
    expect(onOpenWindow).toHaveBeenLastCalledWith(value, expect.any(Function));
    expect(onClose).toHaveBeenCalledOnce();
    expect(onDetach).not.toHaveBeenCalled();
  });

  it("uses the floating panel when the separate window is unavailable", async () => {
    const onDetach = vi.fn();
    const { onClose } = mount({
      column: col("bio", "text"),
      value: { t: "text", v: "selected cell" },
      onDetach,
      onOpenWindow: vi.fn().mockResolvedValue("unavailable"),
    });

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open in Window" })));

    expect(onDetach).toHaveBeenCalledOnce();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("keeps more typing while Open in Window is staging the earlier text", async () => {
    let finishSave!: (ok: boolean) => void;
    const staging = new Promise<boolean>((resolve) => (finishSave = resolve));
    const onSave = vi.fn().mockReturnValueOnce(staging).mockResolvedValueOnce(true);
    const { onClose } = mount({
      column: col("bio", "text"),
      value: { t: "text", v: "original" },
      onSave,
      onOpenWindow: vi.fn().mockResolvedValue("opened"),
    });
    typeText("first draft");
    fireEvent.click(screen.getByRole("button", { name: "Open in Window" }));
    await waitFor(() =>
      expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "first draft" }),
    );
    typeText("more recent draft");

    await act(async () => finishSave(true));

    expect(onClose).not.toHaveBeenCalled();
    expect(editor().state.doc.toString()).toBe("more recent draft");
    expect(windowWork().find((work) => work.title === "Edit of bio")).toMatchObject({ count: 1 });
    typeText("first draft");
    expect(windowWork().find((work) => work.title === "Edit of bio")).toBeUndefined();
  });

  it("declines a native cell replacement when more typing arrives during its automatic stage", async () => {
    let finishStage!: (ok: boolean) => void;
    const firstStage = new Promise<boolean>((resolve) => {
      finishStage = resolve;
    });
    const onSave = vi.fn().mockReturnValueOnce(firstStage).mockResolvedValueOnce(true);
    const onReplacementReady = vi.fn();
    const cell = {
      column: col("bio", "text"),
      value: { t: "text", v: "first cell" } as const,
      rowNumber: 1,
      onClose: vi.fn(),
      onSave,
      onReplacementReady,
      windowMode: true,
    };
    const view = render(<QuickLook {...cell} />);
    typeText("draft when replacement starts");
    view.rerender(<QuickLook {...cell} replacementRequestId="next-cell" />);
    expect(onSave).toHaveBeenCalledExactlyOnceWith({
      t: "text",
      v: "draft when replacement starts",
    });
    typeText("newer draft in the original cell");

    await act(async () => finishStage(true));

    expect(onReplacementReady).toHaveBeenCalledExactlyOnceWith("next-cell", false);
    expect(screen.getByRole("heading", { name: /row 1/ })).toBeInTheDocument();
    expect(editor().state.doc.toString()).toBe("newer draft in the original cell");
    expect(windowWork().find((work) => work.title === "Edit of bio")).toMatchObject({ count: 1 });

    view.rerender(<QuickLook {...cell} />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: /Save/ })));
    expect(onSave).toHaveBeenLastCalledWith({ t: "text", v: "newer draft in the original cell" });
    expect(windowWork().find((work) => work.title === "Edit of bio")).toBeUndefined();

    view.rerender(<QuickLook {...cell} replacementRequestId="retry-next-cell" />);
    expect(onReplacementReady).toHaveBeenLastCalledWith("retry-next-cell", true);
    expect(onSave).toHaveBeenCalledTimes(2);
  });

  it("clears the old draft when staging succeeds but the owner leaves the same cell open", async () => {
    const onSave = vi.fn().mockResolvedValue(true);
    const onReplacementReady = vi.fn();
    const cell = {
      column: col("bio", "text"),
      value: { t: "text", v: "first cell" } as const,
      onClose: vi.fn(),
      onSave,
      onReplacementReady,
      windowMode: true,
    };
    const view = render(<QuickLook {...cell} />);
    typeText("staged before replacing");
    view.rerender(<QuickLook {...cell} replacementRequestId="closed-target" />);
    await waitFor(() =>
      expect(onReplacementReady).toHaveBeenCalledExactlyOnceWith("closed-target", true),
    );
    view.rerender(<QuickLook {...cell} />);

    expect(editor().state.doc.toString()).toBe("staged before replacing");
    expect(screen.getByRole("button", { name: /^Save/ })).toBeDisabled();
    expect(windowWork().find((work) => work.title === "Edit of bio")).toBeUndefined();
    view.rerender(<QuickLook {...cell} replacementRequestId="valid-target" />);
    expect(onReplacementReady).toHaveBeenLastCalledWith("valid-target", true);
    expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "text", v: "staged before replacing" });
  });

  it("toggles wrapping", () => {
    mount({ column: col("bio", "text"), value: { t: "text", v: "x" } });
    const wrap = screen.getByRole("button", { name: "Wrap" });
    expect(wrap).toHaveAttribute("aria-pressed", "true");
    expect(document.querySelector(".cm-lineWrapping")).not.toBeNull();
    fireEvent.click(wrap);
    expect(wrap).toHaveAttribute("aria-pressed", "false");
    expect(document.querySelector(".cm-lineWrapping")).toBeNull();
  });

  it("validates with the column's type; an emptied number saves NULL", () => {
    const { onSave } = mount({ column: col("age", "int"), value: { t: "int", v: 3 } });
    typeText("abc");
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a whole number");
    expect(onSave).not.toHaveBeenCalled();
    typeText("");
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ t: "null" });
  });

  it("⌘↩ in the editor saves instead of reaching the SQL editor's Run Current", () => {
    const run = vi.fn();
    const off = actions.register("query.run-current", run);
    const { onSave } = mount({ column: col("bio", "text"), value: { t: "text", v: "a" } });
    typeText("b");
    const content = document.querySelector<HTMLElement>(".cm-content")!;
    act(() => content.focus());
    fireEvent.keyDown(content, { key: "Enter", code: "Enter", metaKey: true, ctrlKey: true });
    expect(onSave).toHaveBeenCalledWith({ t: "text", v: "b" });
    expect(run).not.toHaveBeenCalled();
    off();
  });

  it("is read-only without onSave", () => {
    render(
      <QuickLook column={col("bio", "text")} value={{ t: "text", v: "a" }} onClose={vi.fn()} />,
    );
    expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument();
    // The footer says Close (next to the dialog's own ✕), not Cancel.
    expect(screen.getAllByRole("button", { name: "Close" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Cancel" })).not.toBeInTheDocument();
    expect(editor().state.readOnly).toBe(true);
  });

  it("JSON: Format / Raw and a tree view that keeps numbers exact", () => {
    const raw = '{"id":9007199254740993,"tags":["a","b"]}';
    const { onSave } = mount({ column: col("doc", "json"), value: { t: "json", v: raw } });
    expect(editor().state.doc.toString()).toBe(
      '{\n  "id": 9007199254740993,\n  "tags": [\n    "a",\n    "b"\n  ]\n}',
    );
    fireEvent.click(screen.getByRole("radio", { name: "Raw" }));
    expect(editor().state.doc.toString()).toBe(raw);
    fireEvent.click(screen.getByRole("radio", { name: "Format" }));
    // Unchanged: nothing to stage.
    expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled();
    fireEvent.click(screen.getByRole("radio", { name: "Tree" }));
    const tree = screen.getByRole("tree", { name: "JSON tree" });
    expect(tree).toHaveTextContent("id: 9007199254740993");
    expect(tree).toHaveTextContent("tags: [2 items]");
    fireEvent.click(screen.getByRole("radio", { name: "Json" }));
    typeText('{"a": ');
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("Invalid JSON");
    expect(onSave).not.toHaveBeenCalled();
  });

  it("bytes: hex and base64 views, and a preview of images (read-only)", () => {
    mount({ column: col("avatar", "bytes"), value: bytes(PNG), onSave: undefined });
    expect(screen.getByTestId("quick-look-hex")).toHaveTextContent("89 50 4e 47");
    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      expect.stringMatching(/^data:image\/png;base64,/),
    );
    fireEvent.click(screen.getByRole("radio", { name: "Base64" }));
    expect(editor().state.doc.toString()).toBe(btoa(String.fromCharCode(...PNG)));
    expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument();
  });

  it("bytes: a blob holding text has a Text view, the default; binary ones have none", () => {
    const { onSave } = mount({
      column: col("data", "bytes"),
      value: bytes(utf8("Héllo wörld\nline 2")),
    });
    const text = screen.getByRole("radio", { name: "Text" });
    expect(text).toHaveAttribute("aria-checked", "true");
    expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "Hex",
      "Base64",
      "Text",
    ]);
    expect(editor().state.doc.toString()).toBe("Héllo wörld\nline 2");
    expect(editor().state.readOnly).toBe(true);
    // Editing stays hex: one click away, and saves bytes.
    fireEvent.click(screen.getByRole("radio", { name: "Hex" }));
    expect(editor().state.doc.toString()).toBe(
      "48 c3 a9 6c 6c 6f 20 77 c3 b6 72 6c 64 0a 6c 69\n6e 65 20 32",
    );
    expect(editor().state.readOnly).toBe(false);
    act(() => editor().dispatch({ changes: { from: 0, to: 2, insert: "68" } }));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith(expect.objectContaining({ t: "bytes" }));
  });

  it("bytes: binary data offers Hex and Base64 only, and opens on Hex", () => {
    mount({ column: col("id", "bytes"), value: bytes([0x1f, 0x8b, 0x08, 0x00, 0xfe, 0x80]) });
    expect(screen.queryByRole("radio", { name: "Text" })).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Hex" })).toHaveAttribute("aria-checked", "true");
    expect(editor().state.doc.toString()).toBe("1f 8b 08 00 fe 80");
  });

  it("bytes: a text preview reads as text and says it is only a preview", () => {
    // The preview ends in the middle of a 3-byte character.
    const cut = utf8("ab日").slice(0, 4);
    mount({ column: col("body", "bytes"), value: bytes(cut, true) });
    expect(screen.getByRole("radio", { name: "Text" })).toHaveAttribute("aria-checked", "true");
    expect(editor().state.doc.toString()).toBe("ab");
    expect(screen.getByText(/Only a preview is loaded/)).toBeInTheDocument();
    cleanup();
    // A preview that is not text has no Text view.
    mount({ column: col("body", "bytes"), value: bytes([0x61, 0xff, 0x62], true) });
    expect(screen.queryByRole("radio", { name: "Text" })).not.toBeInTheDocument();
  });

  it("bytes: edits a whole blob as hex", () => {
    const { onSave } = mount({ column: col("avatar", "bytes"), value: bytes([1, 2, 255]) });
    expect(editor().state.doc.toString()).toBe("01 02 ff");
    act(() => editor().dispatch({ changes: { from: 0, to: 8, insert: "48 69" } }));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({
      t: "bytes",
      v: { base64: btoa("Hi"), len: 2, truncated: false },
    });
  });

  it("bytes: a cut-off preview can load in full, then edits as hex", async () => {
    const loadFull = vi.fn().mockResolvedValue(bytes([1, 2, 3, 4]));
    mount({ column: col("data", "bytes"), value: bytes([1, 2], true), loadFull });
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Save/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ }));
    await waitFor(() => expect(editor().state.doc.toString()).toBe("01 02 03 04"));
    expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled();
  });

  it("keeps refreshed bytes for the same cell when an older full read completes", async () => {
    let finish!: (value: Value) => void;
    const loadFull = () => new Promise<Value>((resolve) => (finish = resolve));
    const props = { column: col("data", "bytes"), onSave: vi.fn(), onClose: vi.fn(), loadFull };
    const { rerender } = render(<QuickLook {...props} value={bytes([1, 2], true)} />);
    fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ }));

    rerender(<QuickLook {...props} value={bytes([7, 8, 9])} />);
    expect(editor().state.doc.toString()).toBe("07 08 09");
    await act(async () => finish(bytes([1, 2, 3, 4])));
    expect(editor().state.doc.toString()).toBe("07 08 09");
  });

  it("loads a refreshed preview without waiting for an abandoned full read", async () => {
    let failOld!: (error: Error) => void;
    let finishLatest!: (value: Value) => void;
    const loadFull = vi
      .fn<(signal: AbortSignal) => Promise<Value>>()
      .mockImplementationOnce(() => new Promise((_, reject) => (failOld = reject)))
      .mockImplementationOnce(() => new Promise((resolve) => (finishLatest = resolve)));
    const props = { column: col("data", "bytes"), onSave: vi.fn(), onClose: vi.fn(), loadFull };
    const { rerender } = render(<QuickLook {...props} value={bytes([1, 2], true)} detached />);
    const load = () => screen.getByRole("button", { name: /Load Full Value/ });
    fireEvent.click(load());

    rerender(<QuickLook {...props} value={bytes([7, 8], true)} detached />);
    expect(load()).toBeEnabled();
    expect(loadFull.mock.calls[0]?.[0].aborted).toBe(true);
    fireEvent.click(load());

    await act(async () => failOld(new Error("The older value could not be loaded")));
    expect(load()).toBeDisabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    await act(async () => finishLatest(bytes([7, 8, 9])));
    expect(editor().state.doc.toString()).toBe("07 08 09");
  });

  it("bytes: Cancel stops the full load with no error, and closing stops it too", async () => {
    let signal: AbortSignal | undefined;
    const loadFull = vi.fn(
      (s: AbortSignal) =>
        new Promise<Value>((_, reject) => {
          signal = s;
          s.addEventListener("abort", () =>
            reject(Object.assign(new Error("Load cancelled"), { code: "CANCELLED" })),
          );
        }),
    );
    mount({
      column: col("data", "bytes"),
      value: bytes([1, 2], true),
      loadFull,
    });
    fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));
    expect(signal!.aborted).toBe(true);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Load Full Value/ })).toBeEnabled(),
    );
    expect(screen.queryByText(/Load cancelled/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Load Full Value/ }));
    const second = signal!;
    cleanup();
    expect(second.aborted).toBe(true);
  });

  it.each([false, true])(
    "focuses BLOB retry after Cancel (separate window: %s)",
    async (windowMode) => {
      const user = userEvent.setup();
      const loadFull = vi.fn(
        (signal: AbortSignal) =>
          new Promise<Value>((_, reject) => {
            signal.addEventListener("abort", () => reject(new Error("Canceled")), { once: true });
          }),
      );
      const { onClose } = mount({
        column: col("data", "bytes"),
        value: bytes([1, 2], true),
        onSave: undefined,
        loadFull,
        windowMode,
      });
      const load = screen.getByRole("button", { name: "Load Full Value" });
      await user.click(load);
      const cancel = screen.getByRole("button", { name: "Cancel" });
      act(() => cancel.focus());
      await user.keyboard("{Enter}");

      expect(loadFull.mock.calls[0]?.[0].aborted).toBe(true);
      expect(cancel).not.toBeInTheDocument();
      expect(load).toBeEnabled();
      expect(load).toHaveFocus();
      expect(fireEvent.keyDown(load, { key: "Enter", repeat: true })).toBe(false);
      expect(loadFull).toHaveBeenCalledOnce();

      await user.keyboard("{Enter}");
      expect(loadFull).toHaveBeenCalledTimes(2);
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
      expect(onClose).not.toHaveBeenCalled();
    },
  );

  it("JSON: Sort keys reorders the Tree and the Json text; nothing is staged until saved", () => {
    const raw = '{"b":1,"a":{"d":2,"c":3}}';
    const { onSave } = mount({ column: col("doc", "json"), value: { t: "json", v: raw } });
    const unsorted = '{\n  "b": 1,\n  "a": {\n    "d": 2,\n    "c": 3\n  }\n}';
    const sorted = '{\n  "a": {\n    "c": 3,\n    "d": 2\n  },\n  "b": 1\n}';
    expect(editor().state.doc.toString()).toBe(unsorted);
    const sort = screen.getByRole("button", { name: "Sort Keys" });
    expect(sort).toHaveAttribute("aria-pressed", "false");
    fireEvent.click(sort);
    expect(sort).toHaveAttribute("aria-pressed", "true");
    expect(editor().state.doc.toString()).toBe(sorted);
    // Display only: the cell is not staged, and there is nothing to save.
    expect(screen.getByRole("button", { name: /Save/ })).toBeDisabled();
    expect(screen.queryByText("Edited — not staged yet")).not.toBeInTheDocument();
    expect(onSave).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("radio", { name: "Tree" }));
    const tree = screen.getByRole("tree", { name: "JSON tree" }).textContent ?? "";
    expect(tree.indexOf("a: {2 keys}")).toBeGreaterThanOrEqual(0);
    expect(tree.indexOf("a: {2 keys}")).toBeLessThan(tree.indexOf("b: 1"));
    expect(tree.indexOf("c: 3")).toBeLessThan(tree.indexOf("d: 2"));
    fireEvent.click(sort);
    const plain = screen.getByRole("tree", { name: "JSON tree" }).textContent ?? "";
    expect(plain.indexOf("b: 1")).toBeLessThan(plain.indexOf("a: {2 keys}"));
    expect(plain.indexOf("d: 2")).toBeLessThan(plain.indexOf("c: 3"));

    // Saving from the sorted text stages that text (as Format does).
    fireEvent.click(sort);
    fireEvent.click(screen.getByRole("radio", { name: "Json" }));
    typeText(sorted.replace('"b": 1', '"b": 7'));
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ t: "json", v: sorted.replace('"b": 1', '"b": 7') });
  });

  it("JSON: Sort keys keeps big numbers, duplicate keys and escapes, and is remembered", () => {
    const raw = '{"b":9007199254740993,"a":1.10,"b":2,"u":"\\u00e9"}';
    mount({ column: col("doc", "json"), value: { t: "json", v: raw } });
    fireEvent.click(screen.getByRole("button", { name: "Sort Keys" }));
    expect(editor().state.doc.toString()).toBe(
      '{\n  "a": 1.10,\n  "b": 9007199254740993,\n  "b": 2,\n  "u": "\\u00e9"\n}',
    );
    expect(localStorage.getItem(sortKeysStorageKey("quicklook"))).toBe("1");
    // A later Quick Look opens sorted.
    cleanup();
    mount({ column: col("doc", "json"), value: { t: "json", v: raw } });
    expect(screen.getByRole("button", { name: "Sort Keys" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    expect(editor().state.doc.toString().indexOf('"a"')).toBeLessThan(
      editor().state.doc.toString().indexOf('"b"'),
    );
    // Show raw is the stored text: not sorted, and no toggle.
    fireEvent.click(screen.getByRole("button", { name: "Show raw" }));
    expect(editor().state.doc.toString()).toBe(raw);
    expect(screen.queryByRole("button", { name: "Sort Keys" })).not.toBeInTheDocument();
  });

  it("JSON: Sort keys works without localStorage", () => {
    const get = vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("blocked");
    });
    mount({ column: col("doc", "json"), value: { t: "json", v: '{"b":1,"a":2}' } });
    expect(get).toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Sort Keys" }));
    expect(editor().state.doc.toString()).toBe('{\n  "a": 2,\n  "b": 1\n}');
  });

  it("colours JSON, shows the raw value, and draws geometry on a map", () => {
    mount({ column: col("doc", "text"), value: { t: "text", v: '{"a":1}' } });
    expect(document.querySelector(".cm-content span[class]")).not.toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show raw" }));
    expect(document.querySelector(".cm-content span[class]")).toBeNull();
  });

  it("geometry: a Map view with the WKT one step away", () => {
    mount({
      column: col("geom", "geometry"),
      value: { t: "other", v: { ty: "geometry", text: "SRID=4326;POLYGON((0 0,1 0,0 1,0 0))" } },
    });
    expect(screen.getByTestId("quick-look-map")).toHaveTextContent("lon ↔ · lat ↕");
    expect(document.querySelector('[data-geometry="polygons"]')).not.toBeNull();
    fireEvent.click(screen.getByRole("radio", { name: "WKT" }));
    expect(editor().state.doc.toString()).toBe("SRID=4326;POLYGON((0 0,1 0,0 1,0 0))");
  });

  it("keeps the detached panel visible after resizing and reopening in a smaller window", () => {
    resetQuickLookPanelForTests();
    const originalWidth = window.innerWidth;
    const originalHeight = window.innerHeight;
    const setViewport = (width: number, height: number) => {
      Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
      Object.defineProperty(window, "innerHeight", { configurable: true, value: height });
    };
    const panel = () => screen.getByRole("dialog", { name: "Quick Look: bio" });
    let notifyResize = () => {};
    class PanelResizeObserver {
      constructor(private callback: ResizeObserverCallback) {}
      observe(target: Element) {
        if (target.hasAttribute("data-quick-look")) {
          notifyResize = () => this.callback([], this as unknown as ResizeObserver);
        }
      }
      unobserve() {}
      disconnect() {}
    }
    const measurePanel = (width: number, height: number) => {
      Object.defineProperty(panel(), "offsetWidth", { configurable: true, value: width });
      Object.defineProperty(panel(), "offsetHeight", { configurable: true, value: height });
      act(() => notifyResize());
    };
    const content = (
      <QuickLook
        column={col("bio", "text")}
        value={{ t: "text", v: "one" }}
        onClose={vi.fn()}
        detached
      />
    );
    try {
      vi.stubGlobal("ResizeObserver", PanelResizeObserver);
      setViewport(1280, 900);
      const view = render(content);
      expect(panel()).toHaveStyle({ left: "796px", top: "84px" });
      measurePanel(500, 420);
      expect(panel()).toHaveStyle({ left: "780px" });

      act(() => {
        setViewport(620, 300);
        window.dispatchEvent(new Event("resize"));
      });
      measurePanel(500, 300);
      expect(panel()).toHaveStyle({ left: "120px", top: "0px" });
      expect(panel().style.maxHeight).toBe("100vh");
      expect(screen.getByRole("button", { name: "Close Quick Look" })).toBeInTheDocument();
      view.unmount();

      setViewport(300, 200);
      const reopened = render(content);
      expect(panel()).toHaveStyle({ left: "0px", top: "0px" });
      expect(panel().style.maxWidth).toBe("100vw");
      expect(panel().style.minWidth).toBe("min(20rem, 100vw)");
      expect(panel().style.minHeight).toBe("min(14rem, 100vh)");
      measurePanel(300, 200);
      act(() => {
        setViewport(1280, 900);
        window.dispatchEvent(new Event("resize"));
      });
      expect(panel()).toHaveStyle({ width: "500px", height: "420px" });
      reopened.unmount();
    } finally {
      setViewport(originalWidth, originalHeight);
      vi.unstubAllGlobals();
    }
  });

  it("detaches into a floating panel that follows the value it is given", () => {
    const onDetach = vi.fn();
    const { rerender } = render(
      <QuickLook
        column={col("bio", "text")}
        value={{ t: "text", v: "one" }}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onDetach={onDetach}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /Detach/ }));
    expect(onDetach).toHaveBeenCalled();
    rerender(
      <QuickLook
        column={col("bio", "text")}
        value={{ t: "text", v: "two" }}
        onClose={vi.fn()}
        onSave={vi.fn()}
        detached
      />,
    );
    expect(document.querySelector('[data-quick-look="detached"]')).not.toBeNull();
    expect(screen.queryByRole("button", { name: /Detach/ })).not.toBeInTheDocument();
    expect(editor().state.doc.toString()).toBe("two");
  });

  it("tells whether it holds an edit that is not saved, and that it is gone on unmount", () => {
    const onDirtyChange = vi.fn();
    const view = render(
      <QuickLook
        column={col("bio", "text")}
        value={{ t: "text", v: "one" }}
        onClose={vi.fn()}
        onSave={vi.fn()}
        onDirtyChange={onDirtyChange}
        detached
      />,
    );
    const last = () => onDirtyChange.mock.calls.at(-1)![0];
    expect(last()).toBe(false);
    typeText("two");
    expect(last()).toBe(true);
    typeText("one");
    expect(last()).toBe(false);
    typeText("three");
    expect(last()).toBe(true);
    view.unmount();
    expect(last()).toBe(false);
  });

  it("registers an unstaged edit with the window close guard until it is saved or discarded", async () => {
    const view = render(
      <QuickLook
        column={col("bio", "text")}
        value={{ t: "text", v: "one" }}
        onClose={vi.fn()}
        onSave={vi.fn()}
        detached
      />,
    );
    const draft = () => windowWork().find((work) => work.title === "Edit of bio");
    expect(draft()).toBeUndefined();
    typeText("two");
    expect(draft()).toMatchObject({ count: 1 });
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(draft()).toBeUndefined());
    typeText("three");
    expect(draft()).toBeDefined();
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(draft()).toBeUndefined());
    typeText("four");
    view.unmount();
    expect(draft()).toBeUndefined();
  });

  it("a detached panel stops being dirty once its edit is saved, and can discard it", async () => {
    const onDirtyChange = vi.fn();
    const onSave = vi.fn();
    render(
      <QuickLook
        column={col("bio", "text")}
        value={{ t: "text", v: "one" }}
        onClose={vi.fn()}
        onSave={onSave}
        onDirtyChange={onDirtyChange}
        detached
      />,
    );
    const last = () => onDirtyChange.mock.calls.at(-1)![0];
    expect(screen.queryByRole("button", { name: "Discard" })).not.toBeInTheDocument();
    typeText("two");
    expect(screen.getByText("Edited — not staged yet")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    expect(onSave).toHaveBeenCalledWith({ t: "text", v: "two" });
    // The edit is staged: nothing is pending, the panel keeps showing it.
    await waitFor(() => expect(last()).toBe(false));
    await waitFor(() =>
      expect(screen.queryByText("Edited — not staged yet")).not.toBeInTheDocument(),
    );
    await waitFor(() => expect(editor().state.doc.toString()).toBe("two"));
    // Discard drops what was typed.
    typeText("three");
    expect(last()).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(last()).toBe(false));
    await waitFor(() => expect(editor().state.doc.toString()).toBe("two"));
    expect(screen.queryByRole("button", { name: "Discard" })).not.toBeInTheDocument();
  });

  it("FK cells show the referenced row first", async () => {
    const loadReferenced = vi.fn().mockResolvedValue({
      table: "public.users",
      columns: [
        { name: "id", dataType: "bigint" },
        { name: "email", dataType: "text" },
      ],
      rows: [
        [
          { t: "int", v: 7 },
          { t: "text", v: "ann@x.io" },
        ],
      ],
    });
    const onOpenReferenced = vi.fn();
    mount({
      column: col("user_id", "int", { fk: { schema: "public", table: "users", column: "id" } }),
      value: { t: "int", v: 7 },
      loadReferenced,
      onOpenReferenced,
    });
    const row = await screen.findByRole("list", { name: "Referenced row" });
    expect(row).toHaveTextContent("email");
    expect(row).toHaveTextContent("ann@x.io");
    fireEvent.click(screen.getByRole("button", { name: /Open public.users/ }));
    expect(onOpenReferenced).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("radio", { name: "Value" }));
    expect(editor().state.doc.toString()).toBe("7");
  });

  it.each([false, true])(
    "retries a failed referenced-row read without reopening Quick Look (window: %s)",
    async (windowMode) => {
      const result = {
        table: "public.users",
        columns: [{ name: "name", dataType: "text" }],
        rows: [[{ t: "text" as const, v: "Recovered row" }]],
      };
      let showRow!: (row: typeof result) => void;
      const retryResult = new Promise<typeof result>((resolve) => (showRow = resolve));
      const loadReferenced = vi
        .fn<(value: Value) => Promise<typeof result>>()
        .mockRejectedValueOnce(new Error("Connection timed out"))
        .mockReturnValueOnce(retryResult);
      const onOpenReferenced = vi.fn();
      const value = { t: "int", v: 7 } as const;
      const { onSave } = mount({
        column: col("user_id", "int", { fk: { schema: "public", table: "users", column: "id" } }),
        value,
        loadReferenced,
        onOpenReferenced,
        windowMode,
      });

      await screen.findByText(/Connection timed out/);
      const retry = screen.getByRole("button", { name: "Retry referenced row" });
      expect(screen.getByRole("alert")).toHaveTextContent("Connection timed out");
      act(() => retry.focus());
      fireEvent.click(retry);
      await waitFor(() => expect(loadReferenced).toHaveBeenCalledTimes(2));
      expect(loadReferenced.mock.calls).toEqual([[value], [value]]);
      expect(retry).toHaveAttribute("aria-disabled", "true");
      expect(retry).toHaveFocus();
      fireEvent.click(retry);
      expect(fireEvent.keyDown(retry, { key: "Enter", repeat: true })).toBe(false);
      expect(loadReferenced).toHaveBeenCalledTimes(2);

      await act(async () => showRow(result));
      expect(screen.getByRole("list", { name: "Referenced row" })).toHaveTextContent(
        "Recovered row",
      );
      const open = screen.getByRole("button", { name: "Open public.users" });
      expect(open).toHaveFocus();
      expect(fireEvent.keyDown(open, { key: "Enter", repeat: true })).toBe(false);
      expect(onOpenReferenced).not.toHaveBeenCalled();
      fireEvent.click(open);
      expect(onOpenReferenced).toHaveBeenCalledExactlyOnceWith(value);
      expect(onSave).not.toHaveBeenCalled();
    },
  );

  it("refreshes the referenced row when a new foreign key is staged in the native window", async () => {
    const reference = (name: string) => ({
      table: "public.users",
      columns: [{ name: "name", dataType: "text" }],
      rows: [[{ t: "text" as const, v: name }]],
    });
    let showNew!: (row: ReturnType<typeof reference>) => void;
    const next = new Promise<ReturnType<typeof reference>>((resolve) => (showNew = resolve));
    const loadReferenced = vi
      .fn<(value?: Value) => Promise<ReturnType<typeof reference>>>()
      .mockResolvedValueOnce(reference("Original row"))
      .mockResolvedValueOnce(reference("Original row"))
      .mockReturnValueOnce(next);
    const onOpenReferenced = vi.fn();
    const { onSave } = mount({
      column: col("user_id", "int", { fk: { schema: "public", table: "users", column: "id" } }),
      value: { t: "int", v: 7 },
      loadReferenced,
      onOpenReferenced,
      windowMode: true,
    });

    await screen.findByText("Original row");
    fireEvent.click(screen.getByRole("radio", { name: "Value" }));
    typeText("8");
    fireEvent.click(screen.getByRole("radio", { name: "Referenced row" }));
    await screen.findByText("Original row");
    fireEvent.click(screen.getByRole("button", { name: /Save/ }));
    await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({ t: "int", v: 8 }));
    await waitFor(() => expect(loadReferenced).toHaveBeenLastCalledWith({ t: "int", v: 8 }));
    expect(screen.queryByText("Original row")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Open public.users" })).not.toBeInTheDocument();

    await act(async () => showNew(reference("New row")));
    expect(await screen.findByText("New row")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Open public.users" }));
    expect(onOpenReferenced).toHaveBeenCalledExactlyOnceWith({ t: "int", v: 8 });
  });

  it("⎋ closes", () => {
    const { onClose } = mount({ column: col("bio", "text"), value: { t: "text", v: "a" } });
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    { mode: "inline", props: {} },
    { mode: "floating", props: { detached: true } },
    { mode: "native", props: { windowMode: true } },
  ])("dismisses Find before closing $mode Quick Look", ({ props }) => {
    const { onClose } = mount({
      column: col("bio", "text"),
      value: { t: "text", v: "original" },
      ...props,
    });
    typeText("draft with searchable text");
    const { contentDOM } = editor();
    act(() => editor().focus());
    const openFind = () => {
      fireEvent.keyDown(contentDOM, { key: "f", code: "KeyF", ctrlKey: true });
      const find = screen.getByRole("textbox", { name: "Find" });
      act(() => find.focus());
      return find;
    };
    const search = openFind();
    fireEvent.keyDown(search, { key: "Escape" });
    expect(screen.queryByRole("textbox", { name: "Find" })).toBeNull();
    expect(contentDOM).toHaveFocus();
    expect(editor().state.doc.toString()).toBe("draft with searchable text");
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.keyDown(contentDOM, { key: "Escape", repeat: true });
    fireEvent.keyDown(contentDOM, { key: "Escape", isComposing: true });
    expect(onClose).not.toHaveBeenCalled();

    const reopenedFind = openFind();
    fireEvent.keyDown(reopenedFind, { key: "Escape", repeat: true });
    fireEvent.keyDown(reopenedFind, { key: "Escape", isComposing: true });
    expect(reopenedFind).toHaveFocus();
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.keyDown(reopenedFind, { key: "Escape" });
    expect(contentDOM).toHaveFocus();

    fireEvent.keyDown(contentDOM, { key: "Escape" });
    expect(onClose).toHaveBeenCalledOnce();
  });
});
