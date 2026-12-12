import { useCallback, useRef, type PointerEvent } from "react";

export type ThemeColorDraft = { valid: boolean; reset: () => void };
export type ThemeColorDraftChange = (id: string, draft: ThemeColorDraft | null) => void;

/** A theme form keeps uncommitted hex input until the user fixes or resets it. */
export function useThemeColorDrafts() {
  const drafts = useRef(new Map<string, ThemeColorDraft>());
  const onDraftChange: ThemeColorDraftChange = useCallback((id, draft) => {
    if (draft) drafts.current.set(id, draft);
    else drafts.current.delete(id);
  }, []);

  const validate = () => {
    for (const [id, draft] of drafts.current) {
      if (draft.valid) continue;
      const field = document.getElementById(id);
      field?.focus({ preventScroll: true });
      // An input can keep focus even after it has scrolled out of the compact dialog.
      field?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
      return false;
    }
    return true;
  };

  const keepInvalidFieldFocused = (event: PointerEvent<HTMLButtonElement>) => {
    const id = event.currentTarget.ownerDocument.activeElement?.id;
    if (event.button === 0 && id && drafts.current.get(id)?.valid === false) event.preventDefault();
  };

  const resetOnEscape = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return;
    if (event.isComposing || event.repeat) {
      event.preventDefault();
      return;
    }
    const draft = event.target instanceof HTMLElement && drafts.current.get(event.target.id);
    if (!draft) return;
    event.preventDefault();
    draft.reset();
  };
  return { onDraftChange, validate, keepInvalidFieldFocused, resetOnEscape };
}
