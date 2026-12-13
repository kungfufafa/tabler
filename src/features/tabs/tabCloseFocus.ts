import { keepTabBarFocusOnEditorMount } from "@/features/editor/editorStates";
import { useConnectionsStore } from "@/stores/connections";
import { useTabsStore, type CloseRequest } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";

interface TabCloseFocus {
  tab: HTMLElement;
  list: HTMLElement;
  workspace: string;
}

/** A pending keyboard Delete owns this focus handoff for the lifetime of its close request. */
export const tabCloseFocus = new WeakMap<CloseRequest, TabCloseFocus>();

function inWorkspace(workspace: string) {
  return (
    useConnectionsStore.getState().activeId === workspace &&
    useUiStore.getState().view === "workspace"
  );
}

function focusAvailable({ tab }: TabCloseFocus, dialog?: HTMLElement | null) {
  const doc = tab.ownerDocument;
  const focused = doc.activeElement;
  return !focused || focused === doc.body || focused === tab || !!dialog?.contains(focused);
}

export function canRestoreTabCloseFocus(origin: TabCloseFocus, dialog: HTMLElement | null) {
  return (
    origin.tab.isConnected &&
    inWorkspace(origin.workspace) &&
    useTabsStore.getState().activeId === origin.tab.dataset.tabId &&
    focusAvailable(origin, dialog)
  );
}

export function restoreTabCloseFocus(origin: TabCloseFocus): (() => boolean) | null {
  const { activeId } = useTabsStore.getState();
  if (!activeId || activeId === origin.tab.dataset.tabId) return null;
  keepTabBarFocusOnEditorMount(activeId);
  return () => {
    const { activeId: current, closeRequest, splits } = useTabsStore.getState();
    if (current !== activeId || closeRequest || !inWorkspace(origin.workspace)) return false;
    if (!focusAvailable(origin)) return false;

    const doc = origin.tab.ownerDocument;
    // If closing the last tab of a pane collapsed the split, both original bars were replaced.
    const list = origin.list.isConnected
      ? origin.list
      : !splits[origin.workspace] &&
        doc.querySelector('[data-slot="tab-bar"]:not([data-tab-group]) [role="tablist"]');
    if (!list) return false;
    const target = Array.from(
      list.querySelectorAll<HTMLElement>('[role="tab"][aria-selected="true"]'),
    ).find((element) => element.dataset.tabId === activeId);
    target?.focus();
    return doc.activeElement === target;
  };
}
