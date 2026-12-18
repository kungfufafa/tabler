import { useLayoutEffect, useRef } from "react";

/** Insert a filename token at the current selection in both window and inline editors. */
export function useExportPatternTokens(pattern: string, setPattern: (value: string) => void) {
  const patternRef = useRef<HTMLTextAreaElement>(null);
  const pendingSelection = useRef<number | null>(null);

  useLayoutEffect(() => {
    const caret = pendingSelection.current;
    const field = patternRef.current;
    if (caret === null || !field) return;
    pendingSelection.current = null;
    field.focus();
    field.setSelectionRange(caret, caret);
  }, [pattern]);

  const insertToken = (key: string) => {
    const field = patternRef.current;
    if (!field) return;
    const start = field.selectionStart;
    const end = field.selectionEnd;
    const token = `{${key}}`;
    const next = `${pattern.slice(0, start)}${token}${pattern.slice(end)}`;
    const caret = start + token.length;
    if (next === pattern) {
      field.focus();
      field.setSelectionRange(caret, caret);
      return;
    }
    pendingSelection.current = caret;
    setPattern(next);
  };

  return { patternRef, insertToken };
}
