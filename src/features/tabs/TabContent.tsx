import { EmptyState } from "@/components/EmptyState";
import { QuietLoading } from "@/components/QuietLoading";
import { LacksFieldsContext } from "@/features/datagrid/lacksFields";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import { rowsCanLackFields } from "@/features/drivers/catalog";
import { useDriverUi } from "@/features/drivers/registry";
import { QueryTab } from "@/features/editor/QueryTab";
import { actions, ActionsEnabledContext } from "@/features/palette/actions";
import { StructureTab } from "@/features/structure/StructureTab";
import { BottomBarFrame } from "@/features/table-tab/BarParts";
import { TableTab } from "@/features/table-tab/TableTab";
import { capsOf } from "@/lib/caps";
import { useConnectionsStore } from "@/stores/connections";
import { useActiveTab, useTabsStore, type Tab, type TabGroup } from "@/stores/tabs";
import { getToolTab } from "./toolTabs";
import { ViewSwitch } from "./ViewSwitch";

/**
 * The connected workspace before any tab opens: blank, as in TablePlus (the sidebar, Open anything
 * ⌘P, New query ⌘T and the toolbar's + are the ways in). A double-click opens a new query, as the
 * tab bar's empty filler did before the bar hid itself while no tab is open.
 */
function WorkspaceHint() {
  return (
    <div
      data-slot="workspace-hint"
      role="region"
      aria-label="No tab open"
      className="bg-background h-full w-full"
      onDoubleClick={() => void actions.run("tab.new-query")}
    />
  );
}

/** A tool tab's registered component (a placeholder when its feature is not there). */
function ToolTabBody({ tab, focused }: { tab: Extract<Tab, { kind: "tool" }>; focused: boolean }) {
  const def = getToolTab(tab.tool);
  if (!def)
    return (
      <div data-slot="tool-tab-missing" className="h-full">
        <EmptyState
          title="This tab cannot be shown"
          description={`Nothing in this build opens the “${tab.tool}” tool.`}
        />
      </div>
    );
  const Component = def.component;
  return <Component tab={tab} params={tab.params} focused={focused} />;
}

/**
 * A table tab's data: the grid, or the view a lane gives its driver in its place
 * (`DriverUi.TableView`: a key browser, a document list), above the Data | Structure switch. The
 * core drivers have no lane: their grid shows at once.
 */
function TableTabBody({ tab }: { tab: Extract<Tab, { kind: "table" }> }) {
  const info = useConnectionsStore((s) => s.byId[tab.connectionId]?.info);
  const ui = useDriverUi(info?.driver ?? null);
  // The lane's module is still loading.
  if (ui === undefined) return <QuietLoading header data-slot="lane-loading" />;
  const View = ui?.TableView;
  if (!View || !info) return <TableTab tab={tab} />;
  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <View connectionId={tab.connectionId} table={tab.table} caps={capsOf(info)} />
      </div>
      <BottomBarFrame aria-label="Table data">
        <ViewSwitch tabId={tab.id} view="table" />
      </BottomBarFrame>
    </div>
  );
}

/**
 * One tab's content. `focused`: false for the tab of a split workspace's other group; its
 * shortcuts and menu items are off (`ActionsEnabledContext`) until that group gets the focus.
 */
export function TabBody({ tab, focused = true }: { tab: Tab; focused?: boolean }) {
  // Whether its rows can lack a field (`isMissingValue`): a session of a driver beyond the core ones.
  const lacksFields = useConnectionsStore((s) => rowsCanLackFields(s.byId[tab.connectionId]?.info));
  const switching = useConnectionsStore(
    (s) => s.byId[tab.connectionId]?.switchingDatabase === true,
  );
  let body;
  switch (tab.kind) {
    case "table":
      body = <TableTabBody key={tab.id} tab={tab} />;
      break;
    case "structure":
      body = <StructureTab key={tab.id} tab={tab} />;
      break;
    case "query":
      body = <QueryTab key={tab.id} tab={tab} />;
      break;
    case "tool":
      body = <ToolTabBody key={tab.id} tab={tab} focused={focused} />;
      break;
  }
  return (
    <ActionsEnabledContext.Provider value={focused && !switching}>
      <CellDraftTabContext.Provider value={tab.id}>
        <LacksFieldsContext.Provider value={lacksFields}>{body}</LacksFieldsContext.Provider>
      </CellDraftTabContext.Provider>
    </ActionsEnabledContext.Provider>
  );
}

/** The tab a group of a split workspace shows (`group` set), else the active tab. */
export function TabContent({ connectionId, group }: { connectionId?: string; group?: TabGroup }) {
  const active = useActiveTab();
  const shown = useTabsStore((s) => {
    if (connectionId === undefined || group === undefined) return null;
    const id = s.splits[connectionId]?.shown[group];
    return id ? (s.tabs.find((t) => t.id === id) ?? null) : null;
  });
  if (group === undefined || connectionId === undefined) {
    if (!active) return <WorkspaceHint />;
    return <TabBody tab={active} />;
  }
  if (!shown) return <WorkspaceHint />;
  return <TabBody tab={shown} focused={active?.id === shown.id} />;
}
