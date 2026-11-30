import { useEffect, useId } from "react";
import { registerWindowWork } from "@/stores/tabs";

/**
 * An edit of a cell that is not staged yet (an open editor's text): until it is, it is the
 * window's own unsaved work, so closing the window or quitting asks first instead of dropping it.
 */
export function useDraftWork(dirty: boolean, colName: string): void {
  // Two editors may hold drafts at once (a detached Quick Look and an inline editor): one entry
  // each, with its own key in the close prompt.
  const editor = useId();
  useEffect(() => {
    if (!dirty) return;
    return registerWindowWork(() => [
      { id: `cell-editor${editor}`, title: `Edit of ${colName}`, count: 1 },
    ]);
  }, [dirty, colName, editor]);
}
