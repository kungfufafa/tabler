import { useEffect } from "react";
import { QuietLoading } from "@/components/QuietLoading";
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable";
import { AdminHost } from "@/features/admin/AdminHost";
import { AppearanceHost } from "@/features/appearance";
import { AssistantHost } from "@/features/assistant/AssistantHost";
import { BackupHost } from "@/features/backup/BackupHost";
import { ConnectionDialogHost } from "@/features/connections/ConnectionDialogHost";
import { ConnectionPickerHost } from "@/features/connections/ConnectionPickerHost";
import { ConnectionExtrasHost } from "@/features/connections/EncodingDialog";
import { HostKeyPromptHost } from "@/features/connections/HostKeyPrompt";
import { useKeepAlive } from "@/features/connections/keepAlive";
import { Launcher } from "@/features/connections/Launcher";
import { SshPromptHost } from "@/features/connections/SshPrompt";
import { ConsolePanel } from "@/features/console/ConsolePanel";
import { GeometryDecoderSync } from "@/features/datagrid/geometry/DecoderSync";
import { QuickLookWindowHost } from "@/features/datagrid/quicklook/QuickLookWindowHost";
import { DeepLinkHost } from "@/features/deeplink/DeepLinkHost";
import { DiagramHost } from "@/features/diagram/DiagramHost";
import { ExportHost } from "@/features/export";
import { ImportHost } from "@/features/import";
import { InspectorPanel } from "@/features/inspector/InspectorPanel";
import { NotifyHost } from "@/features/notify/NotifyHost";
import { LockHost } from "@/features/lock/LockHost";
import { LanguageHost } from "@/features/settings/LanguageHost";
import { LocationsHost } from "@/features/locations/LocationsHost";
import { MetricsHost } from "@/features/metrics/MetricsHost";
import { MetricsWorkspace } from "@/features/metrics/MetricsWorkspace";
import { METRICS_TITLE } from "@/features/metrics/open";
import { boardsFor, shownBoard, useMetricsStore } from "@/features/metrics/store";
import { McpActivityHost } from "@/features/mcp/McpActivityHost";
import { ObjectsHost } from "@/features/objects/ObjectsHost";
import { CommandPalette } from "@/features/palette/CommandPalette";
import { PluginsHost } from "@/features/plugins/PluginsHost";
import { QueriesHost } from "@/features/queries/QueriesHost";
import { RecentHost } from "@/features/recent/RecentHost";
import { RerunConfirmDialog } from "@/features/results/RerunConfirmDialog";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { SettingsDialog } from "@/features/settings/SettingsDialog";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { SqlViewerHost } from "@/features/sqlviewer/SqlViewerHost";
import { SessionHost } from "@/features/tabs/SessionHost";
import { TabStrip } from "@/features/tabs/TabStrip";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { UpdaterHost } from "@/features/updater/UpdaterHost";
import { WindowHost } from "@/features/tabs/WindowHost";
import { WorkspaceCheckpointDialog } from "@/features/tabs/WorkspaceCheckpointDialog";
import { WorkspaceGroups } from "@/features/tabs/WorkspaceGroups";
import { useActiveSplit, useWorkspaceHasTabs } from "@/features/tabs/workspaces";
import { WorkspaceSwitcherHost } from "@/features/tabs/WorkspaceSwitcher";
import { useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { useKeymapVersion } from "@/lib/keys/keymap";
import { applyAccent, type AccentPreset } from "@/lib/theme";
import { useActiveConnection, useConnectionsStore } from "@/stores/connections";
import { useUiStore } from "@/stores/ui";
import { useIsWelcomeWindow, useWindowShape } from "@/stores/windowShape";
import { ConnectionBanner } from "./ConnectionBanner";
import { ownTitleBar } from "./titleBar";
import { Toolbar } from "./Toolbar";
import { WindowShapeHost } from "./WindowShapeHost";
import { WindowTitleHost } from "./WindowTitleHost";
import { WorkspaceRail } from "./WorkspaceRail";

/** Left object browser; sized to keep the table list readable without crowding the grid. */
function WorkspaceSidebar() {
  return (
    <ResizablePanel id="sidebar" defaultSize={200} minSize={180} maxSize={420}>
      <Sidebar />
    </ResizablePanel>
  );
}

/** Center work surface: connection context, tabs, the active view, and the optional console. */
function WorkspaceMain({ split, consoleOpen }: { split: boolean; consoleOpen: boolean }) {
  const hasTabs = useWorkspaceHasTabs();
  return (
    <ResizablePanel id="main" minSize={360}>
      <div className="bg-background flex h-full min-h-0 flex-col">
        {/* TablePlus shows no tab bar until a tab opens (a split always has tabs in both groups). */}
        {!split && hasTabs && <TabStrip />}
        <ConnectionBanner />
        {/* The console log (⇧⌘C) docks under the tab content. */}
        <ResizablePanelGroup orientation="vertical" className="min-h-0 flex-1">
          <ResizablePanel id="content" minSize={120}>
            <WorkspaceGroups />
          </ResizablePanel>
          {consoleOpen && (
            <>
              <ResizableHandle className="bg-pane-divider" />
              <ResizablePanel id="console" defaultSize={200} minSize={80} maxSize="75%">
                <ConsolePanel />
              </ResizablePanel>
            </>
          )}
        </ResizablePanelGroup>
      </div>
    </ResizablePanel>
  );
}

/** Right row inspector, matching the compact Details column in the reference workspace. */
function WorkspaceInspector() {
  return (
    <ResizablePanel id="inspector" defaultSize={200} minSize={180} maxSize={420}>
      <InspectorPanel />
    </ResizablePanel>
  );
}

/**
 * TablePlus-style workspace frame: object browser | tabbed work surface | row details. A split
 * workspace (Split Right) shows two tab groups, each with its own tab bar, under the banner.
 */
function Workspace() {
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const inspectorOpen = useUiStore((s) => s.inspectorOpen);
  const consoleOpen = useUiStore((s) => s.consoleOpen);
  const split = useActiveSplit();
  const switching = useActiveConnection()?.switchingDatabase === true;
  const disconnecting = useConnectionsStore(
    (s) => s.activeId !== null && s.disconnecting.includes(s.activeId),
  );
  const status = disconnecting ? "Disconnecting…" : switching ? "Switching database…" : null;
  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      <ResizablePanelGroup
        orientation="horizontal"
        className="min-h-0 min-w-0 flex-1"
        inert={status !== null}
      >
        {sidebarOpen && (
          <>
            <WorkspaceSidebar />
            <ResizableHandle className="bg-pane-divider" />
          </>
        )}
        <WorkspaceMain split={split} consoleOpen={consoleOpen} />
        {inspectorOpen && (
          <>
            <ResizableHandle className="bg-pane-divider" />
            <WorkspaceInspector />
          </>
        )}
      </ResizablePanelGroup>
      {status && (
        <div
          role="status"
          className="bg-background/85 text-muted-foreground absolute inset-0 z-10 grid place-items-center text-sm"
        >
          {status}
        </div>
      )}
    </div>
  );
}

export function AppShell() {
  const view = useUiStore((s) => s.view);
  const active = useActiveConnection();
  // macOS: a window with nothing open is the Welcome window (small, its own toolbar). It keeps
  // that layout until it has the workspace window's size (`WindowShapeHost`).
  const welcome = useIsWelcomeWindow();
  const preparingMove = useWindowShape((s) => s.preparingTabMove);
  const showLauncher = view === "launcher" || !active || welcome;
  const metrics = !showLauncher && !preparingMove && view === "metrics" ? active?.info : null;
  const metricsTitle = useMetricsStore((s) =>
    metrics
      ? (shownBoard(boardsFor(s, metrics.profileId), s.selectedByConnection[metrics.connectionId])
          ?.name ?? METRICS_TITLE)
      : undefined,
  );
  // Window close / quit while tabs hold unsaved work (the dialog below asks).
  useUnsavedGuard(undefined, ownTitleBar);
  // A remapped shortcut re-renders the shell, so menus and tooltips show the new keys.
  useKeymapVersion();
  // Settings ▸ Connections ▸ Keep connection alive (ping every 30 s).
  useKeepAlive();

  useEffect(() => {
    applyAccent((active?.info.color as AccentPreset | null) ?? null);
  }, [active?.info.color]);

  return (
    <div className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden">
      {!welcome && (
        <Toolbar launcher={showLauncher} windowOnly={preparingMove} metricsTitle={metricsTitle} />
      )}
      <div className="flex min-h-0 flex-1">
        {!welcome && !preparingMove && <WorkspaceRail />}
        {preparingMove ? (
          <QuietLoading aria-label="Moving tab" />
        ) : showLauncher ? (
          <main className="min-w-0 flex-1">
            <Launcher />
          </main>
        ) : metrics ? (
          <MetricsWorkspace key={metrics.connectionId} connectionId={metrics.connectionId} />
        ) : (
          <Workspace />
        )}
      </div>
      {/* The one unsaved-changes confirmation for every close path (tabs, disconnect, window). */}
      <UnsavedChangesDialog />
      <WorkspaceCheckpointDialog />
      <CommandPalette />
      <SettingsDialog />
      <LanguageHost />
      {/* Settings ▸ Appearance: theme, fonts and colours, applied to the whole window. */}
      <AppearanceHost />
      {/* App-wide hosts: the export dialog (and its ⌘⇧E default) and the SSH host-key prompt. */}
      <ExportHost />
      <QuickLookWindowHost />
      {/* File ▸ Import ▸ From CSV… / From SQL dump…. */}
      <ImportHost />
      {/* File ▸ Backup… / Restore… (pg_dump, mysqldump…). */}
      <BackupHost />
      <McpActivityHost />
      <NotifyHost />
      <HostKeyPromptHost />
      {/* SSH keyboard-interactive (2FA) questions during connects and tests. */}
      <SshPromptHost />
      <DeepLinkHost />
      <ConnectionDialogHost />
      <ConnectionPickerHost />
      {/* Connection ▸ View Using Encoding…. */}
      <ConnectionExtrasHost />
      {/* Process List…, User Management…, the database / schema dialogs. */}
      <AdminHost />
      <QueriesHost />
      {/* Settings ▸ Locations startup warnings and the "Keep history for" pruning. */}
      <LocationsHost />
      {/* Sidebar object dialogs (delete / truncate / clone…) and the Item Overview. */}
      <ObjectsHost />
      {/* Generate Diagram… (sidebar menus, the palette). */}
      <DiagramHost />
      {/* Metrics Board (toolbar, Tools ▸ Metrics Board, the palette). */}
      <MetricsHost />
      {/* Safe-mode alerts and password prompts (guardExecution). */}
      <SafetyHost />
      {/* Startup, session restore / auto-save, and Show Workspaces (⇧⌘\). */}
      <SessionHost />
      <WorkspaceSwitcherHost />
      {/* New Workspace (⌘N / Ctrl+N), Move Tab to New Window, Split Right (⇧⌘D). */}
      <WindowHost />
      {/* macOS and Windows: the Welcome window while nothing is open, the workspace window otherwise. */}
      <WindowShapeHost />
      {/* The window's title: the connection and the visible tab (taskbar, Alt+Tab). */}
      <WindowTitleHost metricsTitle={metricsTitle} />
      {/* "Discard N uncommitted result changes and run?" before a SQL editor run. */}
      <RerunConfirmDialog />
      {/* Settings ▸ Data Decoder ▸ spatial values as WKT (sent to the backend). */}
      <GeometryDecoderSync />
      {/* The app lock (Settings ▸ Security ▸ Passcode, Window ▸ Lock Tabler ⌃⌘L). */}
      <LockHost />
      {/* File ▸ Open Recent: records what opens, opens what the menu picks. */}
      <RecentHost />
      {/* File ▸ New SQL Viewer (⇧⌘O): viewer tabs, and the standalone viewer with no connection. */}
      <SqlViewerHost />
      {/* Tools ▸ Manage Plugins… (⌘L), the plugins' commands, menus and dialogs. */}
      <PluginsHost />
      {/* The palette's "Ask Assistant…" (right sidebar, Assistant tab). */}
      <AssistantHost />
      {/* Check for Updates… (the app menu), the quiet check at launch and the update dialog. */}
      <UpdaterHost showLaunchNotice={!(ownTitleBar && showLauncher && !preparingMove)} />
    </div>
  );
}
