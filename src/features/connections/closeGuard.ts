import { useConnectionsStore } from "@/stores/connections";
import { clearWorkspaceSnapshotMark, snapshotWorkspaceForClose } from "@/stores/sessionPersist";
import { useTabsStore } from "@/stores/tabs";

/**
 * Asks about the unsaved work of `connectionId`, then runs `proceed` (disconnect, switch
 * database…). Staged edits, unsaved queries and the connection's staged sidebar operations get the
 * shared "Discard changes?" prompt first, also when the connection has no tab open; cancelling
 * (or "Review…") keeps everything and skips `proceed`. Resolves true when `proceed` ran.
 *
 * By default the connection's tabs close (its workspace is saved first, so "Reopen last closed
 * workspace" has the tabs). With `keepTabs` this is a check only: no tab closes and nothing is
 * discarded, the caller closes them once its action succeeded.
 */
export function closeConnectionTabs(
  connectionId: string,
  proceed: () => void,
  opts: { keepTabs?: boolean } = {},
): Promise<boolean> {
  if (useConnectionsStore.getState().disconnecting.includes(connectionId))
    return Promise.resolve(false);
  const keepTabs = opts.keepTabs === true;
  let confirmed = false;
  const snapshot = () => {
    if (!keepTabs) snapshotWorkspaceForClose(connectionId);
  };
  const onConfirm = () => {
    confirmed = true;
    snapshot();
  };
  if (
    useTabsStore.getState().requestCloseConnection(connectionId, {
      keepTabs,
      beforeClose: snapshot,
      onConfirm,
    })
  ) {
    proceed();
    return Promise.resolve(true);
  }
  const request = useTabsStore.getState().closeRequest;
  // Another close prompt is already showing; leave the connection alone.
  if (request?.onConfirm !== onConfirm) return Promise.resolve(false);
  return new Promise((resolve) => {
    const unsubscribe = useTabsStore.subscribe((s) => {
      // A refreshed prompt keeps the original callback and is still the same pending close.
      if (s.closeRequest?.onConfirm === onConfirm) return;
      unsubscribe();
      // confirmClose clears the request, THEN runs its hooks and removes the tabs: decide once
      // all of that happened.
      queueMicrotask(() => {
        // Only a confirmed Discard goes on: with no tab open, "nothing kept" says nothing.
        const kept =
          !keepTabs && useTabsStore.getState().tabs.some((t) => t.connectionId === connectionId);
        const open = useConnectionsStore.getState().byId[connectionId] !== undefined;
        const go = confirmed && !kept && open;
        if (go) proceed();
        // A confirmed Discard that did not lead to the action: its saved snapshot must not stand
        // in for the next real close.
        else if (confirmed) clearWorkspaceSnapshotMark(connectionId);
        resolve(go);
      });
    });
  });
}
