import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { getEditorView } from "./editorStates";
import { activeEditorKey } from "./split";

/** Restores the current editor when the same workspace is still visible and focus is unclaimed. */
export function captureEditorFocus(): (() => boolean) | null {
  if (typeof document === "undefined") return null;
  const element = document.activeElement;
  if (!(element instanceof HTMLElement) || element === document.body) return null;

  const connectionId = useConnectionsStore.getState().activeId;
  const tabId = useTabsStore.getState().activeId;
  const workspaceView = useUiStore.getState().view;
  const restore = (focus: () => void) => {
    if (
      !element.isConnected ||
      element.closest("[inert]") ||
      document.activeElement !== document.body ||
      useConnectionsStore.getState().activeId !== connectionId ||
      useTabsStore.getState().activeId !== tabId ||
      useUiStore.getState().view !== workspaceView
    )
      return false;
    focus();
    return document.activeElement === element;
  };
  if (
    (element instanceof HTMLInputElement ||
      element instanceof HTMLTextAreaElement ||
      element instanceof HTMLSelectElement) &&
    element.closest('[data-scope="grid-edit"]')
  )
    return () => restore(() => element.focus({ preventScroll: true }));

  if (!tabId) return null;
  const key = activeEditorKey(tabId);
  const editor = getEditorView(key);
  if (!editor || editor.contentDOM !== element) return null;
  return () =>
    activeEditorKey(tabId) === key &&
    getEditorView(key) === editor &&
    restore(() => editor.focus());
}
