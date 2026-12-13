import {
  createContext,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  type MouseEvent,
} from "react";
import {
  RESTORE_BUSY_REASON,
  useWorkspaceBusyReason,
  workspaceBusyReason,
} from "@/features/commit/store";
import {
  registerWindowWork,
  useTabsStore,
  windowWork,
  type TableDraftTarget,
  type WindowWork,
} from "@/stores/tabs";

export const CellDraftTabContext = createContext<string | null>(null);
export const CellDraftTableContext = createContext<TableDraftTarget | null>(null);

/** Event handlers recheck the hold before the editor's rendered props catch up. */
export function useRestoreEditGuard() {
  const target = useContext(CellDraftTableContext);
  const tabId = useContext(CellDraftTabContext);
  const connectionId =
    target?.connectionId ??
    useTabsStore.getState().tabs.find((tab) => tab.id === tabId)?.connectionId ??
    null;
  return {
    held: useWorkspaceBusyReason(connectionId) === RESTORE_BUSY_REASON,
    isHeld: () => workspaceBusyReason(connectionId) === RESTORE_BUSY_REASON,
  };
}

export function hasCellDraft(tabId: string): boolean {
  return windowWork().some((work) => work.tabId === tabId);
}

/** Leaves draft validation to the action's click handler before the input can blur. */
export function keepCellEditorFocused(event: MouseEvent<HTMLElement>): void {
  const { activeId } = useTabsStore.getState();
  const focused = event.currentTarget.ownerDocument.activeElement;
  if (
    event.button === 0 &&
    activeId &&
    focused?.closest('[data-scope="grid-edit"]') &&
    hasCellDraft(activeId)
  ) {
    event.preventDefault();
  }
}

/**
 * An open cell editor's unstaged text is included in close confirmations for its owning tab
 * and window. An editor without a tab, such as detached Quick Look, belongs to its window.
 */
export function useDraftWork(
  dirty: boolean,
  colName: string,
  stage?: () => boolean,
  surface?: WindowWork["surface"],
): void {
  // Two editors may hold drafts at once (a detached Quick Look and an inline editor): one entry
  // each, with its own key in the close prompt.
  const editor = useId();
  const tabId = useContext(CellDraftTabContext);
  const tableTarget = useContext(CellDraftTableContext);
  const stageRef = useRef(stage);
  useLayoutEffect(() => {
    stageRef.current = stage;
  }, [stage]);
  useEffect(() => {
    if (!dirty) return;
    return registerWindowWork(() => [
      {
        id: `cell-editor${editor}`,
        title: `Edit of ${colName}`,
        count: 1,
        ...(tabId !== null ? { tabId } : {}),
        ...(tableTarget ? { tableTarget } : {}),
        ...(surface ? { surface } : {}),
        stage: () => stageRef.current?.() ?? false,
      },
    ]);
  }, [dirty, colName, editor, tabId, tableTarget, surface]);
}
