import { PanelBottom, PanelLeft, PanelRight } from "lucide-react";
import { Fragment, type ReactNode } from "react";
import { useUiStore } from "@/stores/ui";
import { ToolbarButton, ToolbarGroup, ToolbarSeparator } from "./ToolbarButton";
import { TOOLBAR_ICON } from "./toolbarStyles";

/** The switches inside the panels capsule are a touch wider than the 32px pitch elsewhere. */
const WIDE = "[&_[data-size=icon-sm]:not(:has([data-slot=toolbar-text]))]:w-9";

/**
 * The panel switches at the toolbar's right: console log and right sidebar, with the left sidebar
 * first unless the toolbar's own Toggle Sidebar item (TablePlus's leftmost button) already has it.
 * A short divider separates them, as in TablePlus for Windows.
 */
export function PanelToggles({ leftSidebar = true }: { leftSidebar?: boolean }) {
  const sidebarOpen = useUiStore((s) => s.sidebarOpen);
  const consoleOpen = useUiStore((s) => s.consoleOpen);
  const inspectorOpen = useUiStore((s) => s.inspectorOpen);
  const buttons: { key: string; node: ReactNode }[] = [];
  if (leftSidebar)
    buttons.push({
      key: "left",
      node: (
        <ToolbarButton label="Left sidebar" action="ui.toggle-sidebar" pressed={sidebarOpen}>
          <PanelLeft {...TOOLBAR_ICON} />
        </ToolbarButton>
      ),
    });
  buttons.push({
    key: "console",
    node: (
      <ToolbarButton label="Console log" action="ui.toggle-console" pressed={consoleOpen}>
        <PanelBottom {...TOOLBAR_ICON} />
      </ToolbarButton>
    ),
  });
  buttons.push({
    key: "right",
    node: (
      <ToolbarButton label="Right sidebar" action="ui.toggle-inspector" pressed={inspectorOpen}>
        <PanelRight {...TOOLBAR_ICON} />
      </ToolbarButton>
    ),
  });
  return (
    <ToolbarGroup role="group" aria-label="Panels" data-slot="panel-toggles" className={WIDE}>
      {buttons.map((b, i) => (
        <Fragment key={b.key}>
          {i > 0 && <ToolbarSeparator />}
          {b.node}
        </Fragment>
      ))}
    </ToolbarGroup>
  );
}
