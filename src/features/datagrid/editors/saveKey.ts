import { actions } from "@/features/palette/actions";
import { comboFromEvent } from "@/lib/keys/combo";
import { findShortcut, shortcutFor } from "@/lib/keys/keymap";
import { sameConnectionTarget, useConnectionsStore } from "@/stores/connections";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";

/**
 * Commit Changes in a cell editor. The grid's `grid.commit` key is not available while an
 * editor has the focus (`notWhileEditing`: its edit is not staged yet), so the editors take the key
 * themselves: they stage what was typed, then commit the tab (`commitTabSoon`), as the Details
 * fields and the structure cells do.
 */
export function cellCommitShortcut(): string | undefined {
  const combo = shortcutFor("grid.commit");
  return combo && findShortcut(combo, "global")?.id === "grid.commit" ? combo : undefined;
}

export function isSaveKey(
  e: Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
): boolean {
  return comboFromEvent(e) === cellCommitShortcut();
}

function commitTarget() {
  const { activeId: tabId, tabs } = useTabsStore.getState();
  const { activeId: activeConnectionId, byId, disconnecting } = useConnectionsStore.getState();
  const tab = tabs.find((tab) => tab.id === tabId);
  const connectionId = tab?.connectionId ?? activeConnectionId;
  const connection = connectionId === null ? undefined : byId[connectionId];
  const unavailable =
    connectionId !== null &&
    (!connection || !!connection.switchingDatabase || disconnecting.includes(connectionId));
  return {
    tabId,
    tabKind: tab?.kind,
    activeConnectionId,
    connectionId,
    connection,
    unavailable,
    view: useUiStore.getState().view,
  };
}

/** Stages the edit now and waits for React to register the commit action for the staged work. */
export function commitTabSoon(stage: () => boolean | void): boolean {
  const target = commitTarget();
  let unchanged = !target.unavailable;
  const checkTarget = () => {
    const current = commitTarget();
    unchanged &&=
      !current.unavailable &&
      current.view === target.view &&
      current.tabId === target.tabId &&
      current.tabKind === target.tabKind &&
      current.activeConnectionId === target.activeConnectionId &&
      current.connectionId === target.connectionId &&
      (!target.connection || sameConnectionTarget(target.connection, current.connection));
  };
  // A workspace change cancels the queued action even if the user returns before it runs.
  const subscriptions = [
    useTabsStore.subscribe(checkTarget),
    useConnectionsStore.subscribe(checkTarget),
    useUiStore.subscribe(checkTarget),
  ];
  const stopWatching = () => subscriptions.forEach((unsubscribe) => unsubscribe());
  let staged = false;
  try {
    staged = stage() !== false;
  } finally {
    if (!staged || !unchanged) stopWatching();
  }
  if (staged && unchanged) {
    window.setTimeout(() => {
      stopWatching();
      if (unchanged) void actions.run("grid.commit");
    }, 0);
  }
  return staged;
}
