import type { EditorState } from "@codemirror/state";
import { useCallback, useSyncExternalStore } from "react";
import { uiText, useUiLocale } from "@/lib/i18n/messages";
import type { UiLocale } from "@/lib/i18n/languages";
import { getEditorState, subscribeEditor } from "./editorStates";

/**
 * TablePlus' bottom bar: "Line 4, Column 13, Location 40", plus " (12 characters selected)" while
 * text is selected. Line, column and location are all 1-based, so the document's first character
 * reads "Line 1, Column 1, Location 1"; Location is the absolute offset of the caret (the head of
 * the main selection range) in the document.
 */
const countFormats = new Map<UiLocale, Intl.NumberFormat>();

export function cursorLabel(state: EditorState | null, locale: UiLocale = "en-US"): string {
  const head = state?.selection.main.head ?? 0;
  const line = state?.doc.lineAt(head);
  const where = uiText("Line {line}, Column {column}, Location {location}", locale, {
    line: String(line?.number ?? 1),
    column: String(head - (line?.from ?? 0) + 1),
    location: String(head + 1),
  });
  let selected = 0;
  for (const r of state?.selection.ranges ?? []) selected += r.to - r.from;
  if (selected === 0) return where;
  let format = countFormats.get(locale);
  if (!format) {
    format = new Intl.NumberFormat(locale);
    countFormats.set(locale, format);
  }
  const selection = uiText(
    selected === 1 ? "({count} character selected)" : "({count} characters selected)",
    locale,
    { count: format.format(selected) },
  );
  return `${where} ${selection}`;
}

/** The tab's cursor position / selection size, live while its editor is mounted. */
export function useCursorLabel(tabId: string): string {
  const locale = useUiLocale();
  const subscribe = useCallback((fn: () => void) => subscribeEditor(tabId, fn), [tabId]);
  return useSyncExternalStore(subscribe, () => cursorLabel(getEditorState(tabId), locale));
}
