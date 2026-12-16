import { openSearchPanel, getSearchQuery, searchPanelOpen } from "@codemirror/search";
import { EditorView } from "@codemirror/view";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { CodeView } from "@/features/datagrid/quicklook/CodeView";
import { UI_LANGUAGES, type UiLocale } from "@/lib/i18n/languages";
import { usePrefsStore } from "@/stores/prefs";
import { SqlEditor } from "./SqlEditor";
import { createEditorState, dropEditor, getEditorView, seedEditor } from "./editorStates";
import { editorPhrases, editorPhrasesConf } from "./cmPhrases";

const originalLanguage = usePrefsStore.getState().prefs.uiLanguage;
function setLanguage(uiLanguage: typeof originalLanguage) {
  const store = usePrefsStore.getState();
  usePrefsStore.setState({ prefs: { ...store.prefs, uiLanguage } });
}

beforeAll(() => {
  const rects = () => Object.assign([], { item: () => null }) as unknown as DOMRectList;
  Range.prototype.getClientRects ??= rects;
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  Element.prototype.getClientRects ??= rects;
});
afterEach(() => {
  cleanup();
  setLanguage(originalLanguage);
});

describe("CodeMirror interface language", () => {
  it("translates every search control in each supported language", () => {
    for (const locale of UI_LANGUAGES.filter((l): l is UiLocale => l !== "auto")) {
      const state = createEditorState(`phrases-${locale}`).update({
        effects: editorPhrasesConf.reconfigure(editorPhrases(locale)),
      }).state;
      for (const key of [
        "Find",
        "Replace",
        "next",
        "previous",
        "all",
        "match case",
        "regexp",
        "by word",
        "replace",
        "replace all",
        "close",
        "Go to line",
      ]) {
        expect(state.phrase(key)).toBeTruthy();
        if (locale !== "en-US") expect(state.phrase(key)).not.toBe(key);
      }
      expect(state.phrase("replaced $ matches", 7)).toContain("7");
    }
  });

  it("updates an open value search without losing its query, options, focus or document", () => {
    setLanguage("en-US");
    render(<CodeView wrap label="Field" text="alpha beta alpha" />);
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => {
      openSearchPanel(view);
    });
    const find = screen.getByRole("textbox", { name: "Find" }) as HTMLInputElement;
    fireEvent.change(find, { target: { value: "alpha" } });
    expect(screen.getByRole("button", { name: "Next" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Replace all" })).toBeVisible();
    fireEvent.click(screen.getByLabelText("Match case"));
    find.focus();
    find.setSelectionRange(1, 3);
    act(() => setLanguage("id"));
    const translated = screen.getByRole("textbox", { name: "Cari" }) as HTMLInputElement;
    expect(translated).toHaveValue("alpha");
    expect(translated).toHaveFocus();
    expect([translated.selectionStart, translated.selectionEnd]).toEqual([1, 3]);
    expect(screen.getByLabelText("Huruf besar/kecil")).toBeChecked();
    expect(getSearchQuery(view.state).search).toBe("alpha");
    expect(view.state.doc.toString()).toBe("alpha beta alpha");
    expect(searchPanelOpen(view.state)).toBe(true);
    act(() => setLanguage("en-US"));
    expect(screen.getByRole("textbox", { name: "Find" })).toHaveValue("alpha");
  });

  it("leaves focus outside the editor alone when changing the language", () => {
    setLanguage("en-US");
    render(
      <>
        <CodeView wrap label="Field" text="one" />
        <button>Settings</button>
      </>,
    );
    const view = EditorView.findFromDOM(document.querySelector<HTMLElement>(".cm-editor")!)!;
    act(() => {
      openSearchPanel(view);
    });
    const settings = screen.getByRole("button", { name: "Settings" });
    settings.focus();
    act(() => setLanguage("fr"));
    expect(settings).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Rechercher" })).toBeInTheDocument();
  });

  it("uses the current language when a SQL tab is mounted again", () => {
    const tabId = "localized-sql-tab";
    const client = new QueryClient({ defaultOptions: { queries: { enabled: false } } });
    const editor = (
      <QueryClientProvider client={client}>
        <SqlEditor
          tabId={tabId}
          connectionId="test"
          dialect="sqlite"
          currentDatabase={null}
          autoFocus={false}
        />
      </QueryClientProvider>
    );
    setLanguage("en-US");
    seedEditor(tabId, "select 1");
    const mounted = render(editor);
    mounted.unmount();
    setLanguage("ja");
    const remounted = render(editor);
    const view = getEditorView(tabId)!;
    act(() => {
      openSearchPanel(view);
    });
    expect(screen.getByRole("textbox", { name: "検索" })).toBeInTheDocument();
    expect(view.state.doc.toString()).toBe("select 1");
    remounted.unmount();
    dropEditor(tabId);
    client.clear();
  });
});
