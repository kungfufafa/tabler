import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import { useContext, useEffect } from "react";
import { toast } from "sonner";
import { startImportConnections } from "@/features/connections/ioStore";
import { openConnectionDialog } from "@/features/connections/store";
import { profileKeys } from "@/features/connections/useConnections";
import { openNewQueryTab } from "@/features/editor/newTab";
import { cyclePane, paneOf } from "@/features/navigate/panes";
import { openSqlViewer } from "@/features/sqlviewer/open";
import { reopenLastClosedWorkspace } from "@/stores/sessionRestore";
import { pendingCount } from "@/features/staging/model";
import { cycleWorkspace, showConnectionManager, showWorkspace } from "@/features/tabs/workspaces";
import { requestWindowClose } from "@/hooks/useUnsavedGuard";
import { isShortcutDispatch, resolveScope } from "@/lib/keys/useShortcuts";
import { ipc } from "@/lib/ipc";
import { windowsChrome } from "@/lib/platform";
import { useConnectionsStore } from "@/stores/connections";
import { useTableTabsStore } from "@/stores/tableTabs";
import { isTableTab, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { actions } from "./actions";
import { reloadSchema } from "./commands";
import { focusTabSurface } from "./focus";
import { usePaletteStore } from "./store";

/**
 * Connection ▸ Reload Workspace (⌘R, TablePlus): the active tab reloads as with ⌥⌘R (asking first when
 * it holds staged edits), and the sidebar with it (`view.refresh` observers); the workspace's other
 * table tabs refetch their rows when they show next (one holding staged edits keeps them, and its
 * rows); and the connection's schema caches are dropped: sidebar lists, table structures, enums
 * and the editor's completion.
 */
export async function reloadWorkspace(qc: QueryClient | undefined): Promise<void> {
  const connectionId = useConnectionsStore.getState().activeId;
  const tabId = useTabsStore.getState().activeId;
  await actions.run("view.refresh");
  if (connectionId) await reloadWorkspaceTables(qc, connectionId, tabId);
}

/** Reloads the rest of a workspace after its current tab has finished refreshing. */
export async function reloadWorkspaceTables(
  qc: QueryClient | undefined,
  connectionId: string,
  tabId: string | null,
): Promise<void> {
  const { tabs } = useTabsStore.getState();
  const tables = useTableTabsStore.getState();
  for (const tab of tabs) {
    if (tab.id === tabId || tab.connectionId !== connectionId || !isTableTab(tab)) continue;
    const slice = tables.slices[tab.id];
    if (!slice || pendingCount(slice.staging) > 0) continue;
    tables.update(tab.id, (s) => ({ refreshToken: s.refreshToken + 1 }));
  }
  if (!qc) return;
  try {
    await reloadSchema(qc, connectionId);
  } catch (e) {
    toast.error("Could not reload the workspace", {
      description: e instanceof Error ? e.message : String(e),
    });
  }
}

/**
 * ⌘↩ with the focus outside the SQL editor, a grid and the filter bar (TablePlus): a SQL tab runs
 * its current statement; any other tab, or none, opens the SQL editor (like ⌘E).
 */
export async function openEditorFromTab(): Promise<void> {
  if (useUiStore.getState().view !== "workspace") return;
  const { tabs, activeId } = useTabsStore.getState();
  const tab = tabs.find((t) => t.id === activeId);
  if (tab?.kind === "query") {
    await actions.run("query.run-current");
    return;
  }
  await actions.run("tab.new-query");
}

/** Store-backed actions that are always available (tabs, panels, launcher, palette). */
export function useDefaultActions(): void {
  // The app's query client (absent in unit tests that mount these actions alone).
  const qc = useContext(QueryClientContext);
  useEffect(() => {
    const tabs = useTabsStore.getState;
    const ui = useUiStore.getState;
    const workspace = () => useConnectionsStore.getState().activeId;
    const navigateTabs = (navigate: (connectionId: string) => void) => () => {
      const connectionId = workspace();
      if (ui().view !== "workspace" || connectionId === null) return;
      const previousTabId = tabs().activeId;
      const previousFocus = document.activeElement;
      // Repeated shortcuts can arrive while the previous switch is still loading its grid.
      const followFocus =
        previousFocus === document.body
          ? isShortcutDispatch()
          : paneOf(previousFocus) === "content" && !previousFocus?.closest('[data-slot="tab-bar"]');
      navigate(connectionId);
      if (!followFocus) return;

      const { activeId, tabs: open } = tabs();
      if (activeId === previousTabId) return;
      const target = open.find((tab) => tab.id === activeId);
      if (!target) return;
      // Some destinations take focus on mount. Preserve anything that already gained it.
      const currentFocus = document.activeElement;
      if (currentFocus !== previousFocus && currentFocus !== document.body) return;
      focusTabSurface(
        () =>
          ui().view === "workspace" &&
          workspace() === target.connectionId &&
          tabs().activeId === target.id,
      );
    };
    const unregister = [
      actions.register("tab.close", () => {
        // ⌘W is allowed inside dialogs so Settings can claim it (its handler stacks on top while
        // open). Any other modal (palette, Preview SQL, connection form…) must not close the tab
        // behind it, nor may an editor inside one (Bootstrap commands, a trigger's body).
        if (resolveScope(document.activeElement) === "dialog") return;
        const connectionId = workspace();
        if (ui().view === "metrics" && connectionId) {
          showWorkspace(connectionId, { focusTab: true });
          return;
        }
        // TablePlus ⌘W: "Close tab/window". The tab of the workspace on screen closes; with none to
        // close (the welcome screen or Connection Manager, an empty workspace, a ⌘N window) the
        // window closes through the unsaved-work guard on macOS. TablePlus for Windows leaves the
        // window alone there (Ctrl+W pressed once too often must not close the workspace and its
        // connections). The Connection Manager hides the open tabs, so ⌘W there must not close one
        // of them unseen.
        const { tabs: open, activeId } = tabs();
        const shown =
          ui().view === "workspace"
            ? open.find(
                (t) =>
                  t.id === activeId && (connectionId === null || t.connectionId === connectionId),
              )
            : undefined;
        if (shown) tabs().close(shown.id);
        else if (!windowsChrome) void requestWindowClose();
      }),
      actions.register(
        "tab.reopen-closed",
        navigateTabs((id) => tabs().reopenClosed(id)),
      ),
      actions.register(
        "tab.next",
        navigateTabs((id) => tabs().next(id)),
      ),
      actions.register(
        "tab.prev",
        navigateTabs((id) => tabs().prev(id)),
      ),
      actions.register(
        "tab.back",
        navigateTabs(() => tabs().back()),
      ),
      actions.register(
        "tab.forward",
        navigateTabs(() => tabs().forward()),
      ),
      actions.register("workspace.next", () => cycleWorkspace(1)),
      actions.register("workspace.prev", () => cycleWorkspace(-1)),
      ...([1, 2, 3, 4, 5, 6, 7, 8, 9] as const).map((n) =>
        actions.register(
          `tab.goto-${n}`,
          navigateTabs((id) => tabs().activateIndex(n - 1, id)),
        ),
      ),
      actions.register("tab.new-query", () => {
        // "Command + T should open" (General): the last script, or an empty tab.
        const active = workspace();
        if (active && openNewQueryTab(active) !== null) ui().setView("workspace");
      }),
      actions.register("ui.toggle-sidebar", () => ui().toggleSidebar()),
      actions.register("ui.toggle-inspector", () => void ui().toggleInspector()),
      actions.register("ui.toggle-console", () => ui().toggleConsole()),
      actions.register("ui.next-pane", () => void cyclePane(1)),
      actions.register("ui.prev-pane", () => void cyclePane(-1)),
      actions.register("palette.open", () => usePaletteStore.getState().toggle("all")),
      actions.register("palette.databases", () => {
        // The database list belongs to a connection; without one, list the connections.
        const connected = useConnectionsStore.getState().activeId !== null;
        usePaletteStore.getState().toggle(connected ? "databases" : "connections");
      }),
      actions.register("palette.search-database", () => {
        // Objects belong to a connection: without one there is nothing to search.
        if (useConnectionsStore.getState().activeId === null) return;
        usePaletteStore.getState().openPalette("objects");
      }),
      actions.register("palette.connections", () =>
        usePaletteStore.getState().toggle("connections"),
      ),
      actions.register("connection.new", () => openConnectionDialog()),
      actions.register("connection.import", startImportConnections),
      actions.register("connection.edit", async () => {
        const connectionId = workspace();
        const profileId = connectionId
          ? useConnectionsStore.getState().byId[connectionId]?.info.profileId
          : null;
        if (!profileId || !qc) return;
        try {
          const profiles = await qc.fetchQuery({
            queryKey: profileKeys.all,
            queryFn: ipc.profiles.list,
            staleTime: 60_000,
          });
          const profile = profiles.find((p) => p.id === profileId);
          if (profile) openConnectionDialog(profile);
        } catch (error) {
          toast.error("Could not open connection settings", {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      }),
      actions.register("ui.launcher", () => {
        const connectionId = workspace();
        if (ui().view === "launcher" && connectionId) showWorkspace(connectionId);
        else showConnectionManager();
      }),
      actions.registerFallback("workspace.reload", () => reloadWorkspace(qc)),
      actions.register("workspace.reopen-last-closed", () => reopenLastClosedWorkspace(qc)),
      // Pick a saved connection (⇧⌘K); it opens in a workspace of its own, or its open workspace
      // comes to the front.
      actions.register("workspace.new", () =>
        usePaletteStore.getState().openPalette("connections"),
      ),
      actions.register("sqlviewer.new", () => openSqlViewer(null)),
      actions.register("query.open-editor", openEditorFromTab),
    ];
    return () => unregister.forEach((u) => u());
  }, [qc]);
}
