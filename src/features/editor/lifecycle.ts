import { answerRerunConfirm, useRerunConfirmStore } from "@/features/results/rerunConfirm";
import { ipc } from "@/lib/ipc";
import { getQueryTab, isBusy, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { dropResults } from "@/stores/resultData";
import { registerRunningSource, retainedTabs, useTabsStore } from "@/stores/tabs";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { useWindowShape } from "@/stores/windowShape";
import { cancelQueryPreparation, retireQueryExecution } from "./controller";
import { dropEditor, editorTabIds, getEditorState } from "./editorStates";
import { rememberLastScript } from "./newTab";
import { cancelParamsPrompt, dropRememberedParams } from "./paramsPrompt";
import { baseTabId, dropSplit } from "./split";
import { dropSubmissions } from "./submissions";

/** Stops whatever the tab is executing (its tab went away). */
function stopRunning(tabId: string, connectionId: string): void {
  const s = getQueryTab(tabId);
  const id =
    s.run?.status === "running" ? s.run.id : s.plan?.status === "running" ? s.plan.id : null;
  if (id) void ipc.query.cancel(connectionId, id, true).catch(() => undefined);
}

/** Frees a tab's result buffers and clears its execution state before it can reopen. */
function releaseResults(tabId: string): void {
  const { run, plan } = getQueryTab(tabId);
  if (!run && !plan) return;
  if (run) dropResults((id) => id.startsWith(`${run.id}:`));
  updateQueryTab(tabId, { run: null, plan: null, pane: "messages" });
}

function cancelQueryPrompts(tabId: string): void {
  cancelQueryPreparation(tabId);
  cancelParamsPrompt(tabId);
  const rerun = useRerunConfirmStore.getState().request;
  if (rerun?.tabId === tabId) answerRerunConfirm(false, rerun);
}

/** Retires work owned by the old session before a verified replacement takes over this tab. */
export function prepareQueryTabForReconnect(
  tabId: string,
  verified?: { previous: OpenConnection; replacement: OpenConnection },
): void {
  cancelQueryPrompts(tabId);
  retireQueryExecution(tabId);
  const { run } = getQueryTab(tabId);
  if (run?.scope && verified && sameConnectionTarget(run.scope.connection, verified.previous))
    updateQueryTab(tabId, {
      run: { ...run, scope: { ...run.scope, connection: verified.replacement } },
    });
}

let installed = false;

/**
 * Closing a query tab cancels its pending prompts, stops its query, and frees its result rows.
 * Its document is kept while the tab can be reopened with ⇧⌘T and dropped once it leaves the
 * closed-tabs list.
 */
export function installQueryTabLifecycle(): void {
  if (installed) return;
  installed = true;
  // A running query (or plan) is work the close / disconnect / quit guards ask about.
  registerRunningSource((tab) => tab.kind === "query" && isBusy(getQueryTab(tab.id)));
  useTabsStore.subscribe((s, prev) => {
    if (s.tabs === prev.tabs && s.closed === prev.closed && s.transferring === prev.transferring)
      return;
    const open = new Set(retainedTabs(s).map((t) => t.id));
    for (const t of retainedTabs(prev)) {
      if (t.kind !== "query" || open.has(t.id)) continue;
      cancelQueryPrompts(t.id);
      stopRunning(t.id, t.connectionId);
      releaseResults(t.id);
      // "Command + T should open: SQL Query Editor tab" brings it back (a file reopens from disk).
      const profileId = useConnectionsStore.getState().byId[t.connectionId]?.info.profileId;
      const text = getEditorState(t.id)?.doc.toString();
      if (
        profileId &&
        text &&
        !getQueryTab(t.id).filePath &&
        !useWindowShape.getState().preparingTabMove
      )
        rememberLastScript(profileId, text);
    }
    const keep = new Set<string>(open);
    for (const t of s.closed) if (t.kind === "query") keep.add(t.id);
    for (const id of Object.keys(useQueryTabsStore.getState().slices))
      if (!keep.has(id)) useQueryTabsStore.getState().remove(id);
    // A split pane (`tabId::split`) lives as long as its tab.
    for (const key of editorTabIds()) {
      const id = baseTabId(key);
      if (keep.has(id)) continue;
      dropEditor(key);
      if (key === id) {
        dropRememberedParams(id);
        dropSplit(id);
        dropSubmissions(id);
      }
    }
  });
}
