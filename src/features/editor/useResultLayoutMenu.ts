import { useRef, useState } from "react";
import { getPrefs, setPref, type ResultViewMode } from "@/stores/prefs";
import { stageTabDrafts, useTabsStore } from "@/stores/tabs";

/** Both layout menus change a shared preference that can remount the open query grids. */
export function useResultLayoutMenu() {
  const [open, setOpen] = useState(false);
  const previousEditor = useRef<HTMLElement | null>(null);

  return {
    open,
    onOpenChange(next: boolean) {
      if (next) {
        const active = document.activeElement;
        previousEditor.current =
          active instanceof HTMLElement && active.closest('[data-scope="grid-edit"]')
            ? active
            : null;
      }
      setOpen(next);
    },
    onCloseAutoFocus(event: Event) {
      const editor = previousEditor.current;
      previousEditor.current = null;
      if (!editor?.isConnected) return;
      event.preventDefault();
      const active = editor.ownerDocument.activeElement;
      if (active === editor.ownerDocument.body) editor.focus({ preventScroll: true });
    },
    selectMode(mode: ResultViewMode) {
      if (mode === getPrefs().resultViewMode) return;
      const queryIds = useTabsStore
        .getState()
        .tabs.flatMap((tab) => (tab.kind === "query" ? [tab.id] : []));
      if (stageTabDrafts(queryIds)) setPref("resultViewMode", mode);
      else setOpen(false);
    },
  };
}
