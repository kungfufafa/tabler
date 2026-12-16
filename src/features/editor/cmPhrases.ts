import {
  closeSearchPanel,
  getSearchQuery,
  openSearchPanel,
  searchPanelOpen,
  setSearchQuery,
} from "@codemirror/search";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import type { UiLocale } from "@/lib/i18n/languages";

// CodeMirror uses these exact phrases as keys, including their capitalization.
const phrases = {
  Find: ["Cari", "Tìm", "查找", "検索", "Rechercher", "Suchen"],
  Replace: ["Ganti", "Thay thế", "替换", "置換", "Remplacer", "Ersetzen"],
  next: ["berikutnya", "tiếp theo", "下一个", "次へ", "suivant", "weiter"],
  previous: ["sebelumnya", "trước", "上一个", "前へ", "précédent", "zurück"],
  all: ["semua", "tất cả", "全部", "すべて", "tout", "alle"],
  "match case": [
    "huruf besar/kecil",
    "phân biệt hoa thường",
    "区分大小写",
    "大文字と小文字を区別",
    "respecter la casse",
    "Groß-/Kleinschreibung",
  ],
  regexp: [
    "ekspresi reguler",
    "biểu thức chính quy",
    "正则表达式",
    "正規表現",
    "expression régulière",
    "regulärer Ausdruck",
  ],
  "by word": ["kata utuh", "nguyên từ", "全词匹配", "単語単位", "mot entier", "ganzes Wort"],
  replace: ["ganti", "thay thế", "替换", "置換", "remplacer", "ersetzen"],
  "replace all": [
    "ganti semua",
    "thay thế tất cả",
    "全部替换",
    "すべて置換",
    "tout remplacer",
    "alle ersetzen",
  ],
  close: ["tutup", "đóng", "关闭", "閉じる", "fermer", "schließen"],
  "Go to line": ["Ke baris", "Đến dòng", "转到行", "行へ移動", "Aller à la ligne", "Gehe zu Zeile"],
  go: ["pergi", "đi", "转到", "移動", "aller", "los"],
  "current match": [
    "kecocokan saat ini",
    "kết quả hiện tại",
    "当前匹配",
    "現在の一致",
    "correspondance actuelle",
    "aktueller Treffer",
  ],
  "on line": ["pada baris", "trên dòng", "所在行", "行", "à la ligne", "in Zeile"],
  "replaced match on line $": [
    "kecocokan pada baris $ diganti",
    "đã thay kết quả ở dòng $",
    "已替换第 $ 行的匹配",
    "行 $ の一致を置換",
    "correspondance remplacée à la ligne $",
    "Treffer in Zeile $ ersetzt",
  ],
  "replaced $ matches": [
    "$ kecocokan diganti",
    "đã thay $ kết quả",
    "已替换 $ 个匹配",
    "$ 件を置換",
    "$ correspondances remplacées",
    "$ Treffer ersetzt",
  ],
} satisfies Record<string, readonly [string, string, string, string, string, string]>;

const columns = { id: 0, vi: 1, "zh-CN": 2, ja: 3, fr: 4, de: 5 } as const;
const englishControls: Record<string, string> = {
  next: "Next",
  previous: "Previous",
  all: "All",
  "match case": "Match case",
  regexp: "Regular expression",
  "by word": "Whole word",
  replace: "Replace",
  "replace all": "Replace all",
  close: "Close",
  go: "Go",
};
const controlKeys = new Set(Object.keys(englishControls));
export const editorPhrasesConf = new Compartment();

export function editorPhrases(locale: UiLocale): Extension {
  if (locale === "en-US") return EditorState.phrases.of(englishControls);
  const column = columns[locale];
  return EditorState.phrases.of(
    Object.fromEntries(
      Object.entries(phrases).map(([key, translations]) => {
        const value = translations[column];
        const label = controlKeys.has(key)
          ? value.charAt(0).toLocaleUpperCase(locale) + value.slice(1)
          : value;
        return [key, label];
      }),
    ),
  );
}

/** Refresh the built-in search panel, whose labels are created when it opens. */
export function localizeEditor(view: EditorView, locale: UiLocale): void {
  const open = searchPanelOpen(view.state);
  const query = open ? getSearchQuery(view.state) : null;
  const focused = view.root.activeElement;
  const panel = view.dom.querySelector(".cm-search");
  const control = focused instanceof HTMLElement && panel?.contains(focused) ? focused : null;
  const name = control?.getAttribute("name");
  const selection =
    control instanceof HTMLInputElement && control.type === "text"
      ? ([control.selectionStart, control.selectionEnd] as const)
      : null;
  if (open) closeSearchPanel(view);
  view.dispatch({ effects: editorPhrasesConf.reconfigure(editorPhrases(locale)) });
  if (!open || !query) return;
  openSearchPanel(view);
  view.dispatch({ effects: setSearchQuery.of(query) });
  if (control && name) {
    const replacement = view.dom.querySelector<HTMLElement>(`.cm-search [name="${name}"]`);
    replacement?.focus();
    if (replacement instanceof HTMLInputElement && selection)
      replacement.setSelectionRange(...selection);
  } else if (focused instanceof HTMLElement && focused.isConnected) {
    focused.focus();
  }
}
