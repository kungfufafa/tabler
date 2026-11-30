import {
  Activity,
  ChartNoAxesColumnIncreasing,
  Command,
  Database,
  LayoutGrid,
  ListStart,
  Lock,
  MoveHorizontal,
  PanelLeft,
  PanelsTopLeft,
  RotateCw,
  Space,
  UserCog,
  type LucideIcon,
} from "lucide-react";
import type { ToolbarItemId } from "./toolbarLayout";

/** The Customize Toolbar sheet's icon for each item. */
export const TOOLBAR_ITEM_ICON: Record<ToolbarItemId, LucideIcon> = {
  sidebar: PanelLeft,
  actions: ListStart,
  safeMode: Lock,
  databases: Database,
  status: Activity,
  refresh: RotateCw,
  openAnything: Command,
  workspaces: LayoutGrid,
  users: UserCog,
  metrics: ChartNoAxesColumnIncreasing,
  panels: PanelsTopLeft,
  space: Space,
  flexibleSpace: MoveHorizontal,
};
