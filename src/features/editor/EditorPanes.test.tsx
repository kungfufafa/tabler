import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { toast } from "sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import * as clipboard from "@/features/datagrid/clipboard";
import { actions } from "@/features/palette/actions";
import { dispatchMenuAction } from "@/hooks/useNativeMenu";
import { formatCombo, isMac } from "@/lib/keys/combo";
import { KEYMAP } from "@/lib/keys/keymap";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { resetPrefsForTests, setPref } from "@/stores/prefs";
import { dropEditor, getEditorView } from "./editorStates";
import { EditorPanes, type EditorPaneHandlers } from "./EditorPanes";
import { closeSplit, openSplit, splitKey } from "./split";

// jsdom has no layout: CodeMirror measures through these.
beforeAll(() => {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.scrollIntoView ??= () => {};
});

const TAB = "editor-panes-test-tab";

const handlers = (): EditorPaneHandlers => ({
  run: vi.fn(),
  runCurrent: vi.fn(),
  cancel: vi.fn(),
  explain: vi.fn(),
  analyze: vi.fn(),
  format: vi.fn(),
  minify: vi.fn(),
  toggleResults: vi.fn(),
  history: vi.fn(),
  open: vi.fn(),
  save: vi.fn(),
  saveAs: vi.fn(),
  saveSelection: vi.fn(),
  addToQueries: vi.fn(),
  exportResults: vi.fn(),
  split: vi.fn(),
});

function mount(throughKeyboardProvider = false) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const editor = (
    <EditorPanes
      tabId={TAB}
      connectionId="c1"
      dialect="postgres"
      currentDatabase="app"
      handlers={handlers()}
    />
  );
  const { container } = render(
    <QueryClientProvider client={qc}>
      <TooltipProvider>
        {throughKeyboardProvider ? <KeyboardProvider>{editor}</KeyboardProvider> : editor}
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return container;
}

/** Right-clicks the editor pane and returns the open context menu. */
async function openMenu(container: HTMLElement) {
  const pane = container.querySelector<HTMLElement>("[data-pane=main]")!;
  fireEvent.contextMenu(pane);
  return screen.findByRole("menu");
}

const itemText = (menu: HTMLElement, label: string) =>
  within(menu).getByRole("menuitem", { name: new RegExp(`^${label}`) }).textContent ?? "";

beforeEach(() => resetPrefsForTests());
afterEach(() => {
  resetPrefsForTests();
  dropEditor(TAB);
  vi.restoreAllMocks();
});

it("lets IME handle Enter and Escape in SQL Find and Replace", () => {
  mount();
  const view = getEditorView(TAB)!;
  const original = "select 'old', 'old';";
  const from = original.indexOf("old");
  act(() => {
    view.dispatch({
      changes: { from: 0, insert: original },
      selection: { anchor: from, head: from + 3 },
    });
    view.focus();
  });
  fireEvent.keyDown(view.contentDOM, {
    key: "f",
    code: "KeyF",
    [isMac ? "metaKey" : "ctrlKey"]: true,
  });
  const search = screen.getByRole("textbox", { name: "Find" });
  const replacement = screen.getByRole("textbox", { name: "Replace" });
  fireEvent.change(search, { target: { value: "old" } });
  fireEvent.change(replacement, { target: { value: "新" } });
  replacement.focus();

  const composingEnter = fireEvent.keyDown(replacement, {
    key: "Enter",
    keyCode: 13,
    isComposing: true,
  });
  const composingEscape = fireEvent.keyDown(replacement, {
    key: "Escape",
    keyCode: 27,
    isComposing: true,
  });
  expect({
    text: view.state.doc.toString(),
    searchOpen: search.isConnected,
    composingEnter,
    composingEscape,
  }).toEqual({ text: original, searchOpen: true, composingEnter: true, composingEscape: true });
  expect(replacement).toHaveFocus();

  fireEvent.keyDown(replacement, { key: "Enter", keyCode: 13 });
  expect(view.state.doc.toString()).toBe("select '新', 'old';");
  fireEvent.keyDown(replacement, { key: "Escape", keyCode: 27 });
  expect(search).not.toBeInTheDocument();
  expect(view.contentDOM).toHaveFocus();
});

it("keeps query execution shortcuts out of SQL Find and Replace", async () => {
  const runCurrent = vi.fn();
  const runAll = vi.fn();
  const removeRunCurrent = actions.register("query.run-current", runCurrent);
  const removeRunAll = actions.register("query.run", runAll);
  try {
    mount(true);
    const view = getEditorView(TAB)!;
    const original = "select 'old', 'old';";
    const from = original.indexOf("old");
    act(() => {
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: original },
        selection: { anchor: from, head: from + 3 },
      });
      view.focus();
    });
    const mod = isMac ? { metaKey: true } : { ctrlKey: true };
    const enter = { key: "Enter", code: "Enter", keyCode: 13 };
    fireEvent.keyDown(view.contentDOM, { key: "f", code: "KeyF", ...mod });
    const find = screen.getByRole("textbox", { name: "Find" });
    const replace = screen.getByRole("textbox", { name: "Replace" });
    find.focus();
    fireEvent.keyDown(find, { ...enter, ...mod });
    fireEvent.change(replace, { target: { value: "old" } });
    replace.focus();
    fireEvent.keyDown(replace, { ...enter, ...mod });
    fireEvent.keyDown(replace, { ...enter, ...mod, shiftKey: true });
    expect(await dispatchMenuAction("query.run-current")).toBe(false);
    expect(await dispatchMenuAction("query.run")).toBe(false);

    expect(runCurrent).not.toHaveBeenCalled();
    expect(runAll).not.toHaveBeenCalled();
    expect(view.state.doc.toString()).toBe(original);
    expect(replace).toHaveFocus();

    fireEvent.change(replace, { target: { value: "new" } });
    fireEvent.keyDown(replace, enter);
    expect(view.state.doc.toString().match(/new/g)).toHaveLength(1);
    fireEvent.keyDown(replace, { key: "Escape", code: "Escape" });
    expect(find).not.toBeInTheDocument();
    expect(view.contentDOM).toHaveFocus();
    fireEvent.keyDown(view.contentDOM, { ...enter, ...mod });
    fireEvent.keyDown(view.contentDOM, { ...enter, ...mod, shiftKey: true });
    expect(runCurrent).toHaveBeenCalledOnce();
    expect(runAll).toHaveBeenCalledOnce();
  } finally {
    removeRunCurrent();
    removeRunAll();
  }
});

describe("the editor pane's context menu", () => {
  it.each(["original pane", "newly focused split pane"] as const)(
    "keeps keyboard focus in the %s when the editor context menu closes",
    async (destination) => {
      const container = mount();
      act(() => openSplit(TAB));
      try {
        const original = getEditorView(TAB)!;
        const split = getEditorView(splitKey(TAB))!;
        act(() => original.focus());
        const menu = await openMenu(container);
        fireEvent.keyDown(menu, { key: "Escape" });
        expect(screen.queryByRole("menu")).toBeNull();
        if (destination === "newly focused split pane") {
          act(() => split.focus());
          expect(split.contentDOM).toHaveFocus();
        }

        await act(() => new Promise<void>((resolve) => setTimeout(resolve, 0)));
        expect(
          (destination === "newly focused split pane" ? split : original).contentDOM,
        ).toHaveFocus();
      } finally {
        act(() => closeSplit(TAB));
        dropEditor(splitKey(TAB));
      }
    },
  );

  it.each(["new selection", "new text", "write failure"] as const)(
    "keeps the draft safe when Cut is pending and there is %s",
    async (change) => {
      let copied!: () => void;
      let failed!: (error: Error) => void;
      const writing = new Promise<void>((resolve, reject) => {
        copied = resolve;
        failed = reject;
      });
      const write = vi.spyOn(clipboard, "writeClipboard").mockReturnValueOnce(writing);
      const error = vi.spyOn(toast, "error");
      const container = mount();
      const view = getEditorView(TAB)!;
      const first = "select 'cut';\n";
      const second = "select 42;";
      const sql = first + second;
      act(() =>
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: sql },
          selection: { anchor: 0, head: first.length },
        }),
      );
      const menu = await openMenu(container);
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Cut/ }));
      try {
        expect(write).toHaveBeenCalledExactlyOnceWith(first);
        expect(view.state.doc.toString()).toBe(sql);
        if (change === "write failure") {
          await act(async () => failed(new Error("Clipboard unavailable")));
          expect(error).toHaveBeenCalledOnce();
          expect(view.state.doc.toString()).toBe(sql);
        } else if (change === "new text") {
          const added = "\n-- edited while waiting";
          act(() => view.dispatch({ changes: { from: sql.length, insert: added } }));
          await act(async () => copied());
          expect(view.state.doc.toString()).toBe(sql + added);
        } else {
          act(() => view.dispatch({ selection: { anchor: first.length, head: sql.length } }));
          await act(async () => copied());
          const { doc, selection } = view.state;
          expect(doc.toString()).toBe(second);
          expect(doc.sliceString(selection.main.from, selection.main.to)).toBe(second);
        }
      } finally {
        await act(async () => copied());
      }
    },
  );

  it.each(["new selection", "new text", "reopened editor"] as const)(
    "keeps the original Paste target safe when there is %s during the clipboard read",
    async (change) => {
      let finish!: (text: string) => void;
      const reading = new Promise<string>((resolve) => {
        finish = resolve;
      });
      const read = vi.spyOn(clipboard, "readClipboardText").mockReturnValueOnce(reading);
      const container = mount();
      const view = getEditorView(TAB)!;
      const first = "select 'replace';\n";
      const second = "select 42;";
      const sql = first + second;
      const replacement = "select 'pasted';\n";
      act(() =>
        view.dispatch({
          changes: { from: 0, to: view.state.doc.length, insert: sql },
          selection: { anchor: 0, head: first.length },
        }),
      );
      const menu = await openMenu(container);
      fireEvent.click(within(menu).getByRole("menuitem", { name: /^Paste/ }));
      try {
        expect(read).toHaveBeenCalledOnce();
        expect(view.state.doc.toString()).toBe(sql);
        if (change === "reopened editor") {
          const obsolete = vi.spyOn(view, "dispatch");
          cleanup();
          mount();
          const reopened = getEditorView(TAB)!;
          expect(reopened).not.toBe(view);
          obsolete.mockClear();
          await act(async () => finish(replacement));
          expect(obsolete).not.toHaveBeenCalled();
          expect(reopened.state.doc.toString()).toBe(sql);
        } else if (change === "new text") {
          const added = "\n-- edited while waiting";
          act(() => view.dispatch({ changes: { from: sql.length, insert: added } }));
          await act(async () => finish(replacement));
          expect(view.state.doc.toString()).toBe(sql + added);
        } else {
          act(() => view.dispatch({ selection: { anchor: first.length, head: sql.length } }));
          await act(async () => finish(replacement));
          const { doc, selection } = view.state;
          expect(doc.toString()).toBe(replacement + second);
          expect(doc.sliceString(selection.main.from, selection.main.to)).toBe(second);
        }
      } finally {
        await act(async () => finish(replacement));
      }
    },
  );

  it("shows the comment toggles' default keys", async () => {
    const menu = await openMenu(mount());
    expect(itemText(menu, "Toggle Line Comment")).toContain(formatCombo("Mod+/"));
    expect(itemText(menu, "Toggle Block Comment")).toContain(formatCombo("Mod+Alt+/"));
  });

  it("follows a remap of the comment toggles instead of the hard-coded ⌘/ and ⌥⌘/", async () => {
    setPref("keymapOverrides", {
      "query.comment-line": ["Mod+Shift+7"],
      "query.comment-block": ["Mod+Shift+8"],
    });
    expect(KEYMAP.find((d) => d.id === "query.comment-line")?.keys).toBe("Mod+Shift+7");
    const menu = await openMenu(mount());
    await waitFor(() =>
      expect(itemText(menu, "Toggle Line Comment")).toContain(formatCombo("Mod+Shift+7")),
    );
    expect(itemText(menu, "Toggle Line Comment")).not.toContain(formatCombo("Mod+/"));
    expect(itemText(menu, "Toggle Block Comment")).toContain(formatCombo("Mod+Shift+8"));
    expect(itemText(menu, "Toggle Block Comment")).not.toContain(formatCombo("Mod+Alt+/"));
  });

  it("shows no key for a comment toggle the user unbound", async () => {
    setPref("keymapOverrides", { "query.comment-line": [""] });
    const menu = await openMenu(mount());
    expect(itemText(menu, "Toggle Line Comment")).toBe("Toggle Line Comment");
  });
});
