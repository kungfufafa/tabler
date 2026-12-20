import { useMemo } from "react";
import { create } from "zustand";
import { focusTabSurface } from "@/features/palette/focus";
import type { ConnectionTag, Driver } from "@/lib/ipc";
import {
  isConnectionTransitioning,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { workspaceKey } from "@/stores/session";
import { stageTabDrafts, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";

/**
 * A workspace is one open connection: a profile on one database (TablePlus opens another database
 * of the server in a workspace of its own). Its key (profile + database) outlives the connection
 * id, so the rail's order survives reconnects and restarts.
 */
export function connectionWorkspaceKey(conn: OpenConnection): string {
  return workspaceKey({ profileId: conn.info.profileId, database: conn.info.currentDatabase });
}

/**
 * The open connections in rail order: those whose workspace key is in `saved` (the order the user
 * dragged) by its position there, then the others in the order they were opened.
 */
export function sortWorkspaces(
  order: readonly string[],
  byId: Readonly<Record<string, OpenConnection>>,
  saved: readonly string[],
): string[] {
  const rank = new Map(saved.map((key, i) => [key, i]));
  const at = (id: string) => {
    const conn = byId[id];
    return conn ? (rank.get(connectionWorkspaceKey(conn)) ?? Infinity) : Infinity;
  };
  return order
    .map((id, i) => ({ id, i, r: at(id) }))
    .sort((a, b) => (a.r === b.r ? a.i - b.i : a.r - b.r))
    .map((e) => e.id);
}

/**
 * The saved rail order after dragging the workspace at `from` to `to` (positions in `visible`, the
 * rail as shown): the visible workspaces' keys in their new order, then the saved keys of
 * workspaces that are not open (kept for when they come back).
 */
export function reorderWorkspaces(
  visible: readonly string[],
  byId: Readonly<Record<string, OpenConnection>>,
  saved: readonly string[],
  from: number,
  to: number,
): string[] {
  const ids = [...visible];
  if (from < 0 || to < 0 || from >= ids.length || to >= ids.length) return [...saved];
  const [moved] = ids.splice(from, 1);
  ids.splice(to, 0, moved!);
  const keys: string[] = [];
  for (const id of ids) {
    const conn = byId[id];
    if (!conn) continue;
    const key = connectionWorkspaceKey(conn);
    if (!keys.includes(key)) keys.push(key);
  }
  return [...keys, ...saved.filter((k) => !keys.includes(k))];
}

/** The open connections in rail order, now. */
export function railOrder(): string[] {
  const { order, byId } = useConnectionsStore.getState();
  return sortWorkspaces(order, byId, useUiStore.getState().railOrder);
}

/** The open connections in rail order (reactive). */
export function useRailOrder(): string[] {
  const order = useConnectionsStore((s) => s.order);
  const byId = useConnectionsStore((s) => s.byId);
  const saved = useUiStore((s) => s.railOrder);
  return useMemo(() => sortWorkspaces(order, byId, saved), [order, byId, saved]);
}

/** Drags a rail entry (positions in the rail as shown) and keeps the new order. */
export function moveWorkspace(from: number, to: number): void {
  const { byId } = useConnectionsStore.getState();
  const ui = useUiStore.getState();
  ui.setRailOrder(reorderWorkspaces(railOrder(), byId, ui.railOrder, from, to));
}

/**
 * The workspace `delta` steps away from `activeId` in rail order, wrapping around; null when there
 * is nothing else to go to.
 */
export function stepWorkspace(
  order: readonly string[],
  activeId: string | null,
  delta: number,
): string | null {
  if (order.length === 0) return null;
  const i = activeId === null ? -1 : order.indexOf(activeId);
  if (i < 0) return order[delta < 0 ? order.length - 1 : 0] ?? null;
  const next = order[(((i + delta) % order.length) + order.length) % order.length] ?? null;
  return next === activeId ? null : next;
}

let cancelPendingWorkspaceActivation: (() => void) | undefined;

/** Keeps a deferred activation eligible while its original selection is still current. */
export function beginWorkspaceActivation({ watchTabs = true }: { watchTabs?: boolean } = {}) {
  cancelPendingWorkspaceActivation?.();
  const cancel = () => {
    stops.forEach((stop) => stop());
    if (cancelPendingWorkspaceActivation === cancel) cancelPendingWorkspaceActivation = undefined;
  };
  const stops = [
    useConnectionsStore.subscribe((next, prev) => {
      if (next.activeId !== prev.activeId) cancel();
    }),
    useTabsStore.subscribe((next, prev) => {
      if (watchTabs && next.activeId !== prev.activeId) cancel();
    }),
    useUiStore.subscribe((next, prev) => {
      if (next.view !== prev.view) cancel();
    }),
  ];
  cancelPendingWorkspaceActivation = cancel;
  return { cancel, isCurrent: () => cancelPendingWorkspaceActivation === cancel };
}

export function isSelectableWorkspace(
  connection: OpenConnection | undefined,
  disconnecting: boolean,
): boolean {
  return connection !== undefined && !isConnectionTransitioning(connection, disconnecting);
}

/** Shows a workspace and optionally focuses its last tab when the visible workspace changes. */
export function showWorkspace(
  connectionId: string,
  { focusTab = false }: { focusTab?: boolean } = {},
): boolean {
  const connections = useConnectionsStore.getState();
  if (
    !isSelectableWorkspace(
      connections.byId[connectionId],
      connections.disconnecting.includes(connectionId),
    )
  )
    return false;
  const changingConnection = connections.activeId !== connectionId;
  if (changingConnection && !stageWorkspaceEdits()) return false;
  const ui = useUiStore.getState();
  const leavingOtherView = ui.view !== "workspace";
  cancelPendingWorkspaceActivation?.();
  connections.setActive(connectionId);
  ui.setView("workspace");
  if (focusTab && (changingConnection || leavingOtherView)) {
    const { activeId: tabId, tabs } = useTabsStore.getState();
    if (tabs.some((tab) => tab.id === tabId && tab.connectionId === connectionId)) {
      focusTabSurface(
        () =>
          useUiStore.getState().view === "workspace" &&
          useConnectionsStore.getState().activeId === connectionId &&
          useTabsStore.getState().activeId === tabId,
      );
    }
  }
  return true;
}

/** Shows the connection manager while keeping the current workspace and its tabs open. */
export function showConnectionManager(): boolean {
  const ui = useUiStore.getState();
  if (ui.view === "launcher") return true;
  if (!stageWorkspaceEdits()) return false;
  ui.setView("launcher");
  return true;
}

/** Shows metrics for the active connection without changing its selected database tab. */
export function showMetricsWorkspace(): boolean {
  const { activeId, byId, disconnecting } = useConnectionsStore.getState();
  if (!activeId || !isSelectableWorkspace(byId[activeId], disconnecting.includes(activeId)))
    return false;
  const ui = useUiStore.getState();
  if (ui.view === "metrics") return true;
  if (ui.view === "workspace" && !stageWorkspaceEdits()) return false;
  ui.setView("metrics");
  return true;
}

/** A workspace change unmounts its cell editors, so finish their local edits first. */
function stageWorkspaceEdits(): boolean {
  const { activeId } = useConnectionsStore.getState();
  const { tabs, closeRequest } = useTabsStore.getState();
  if (closeRequest) return false;
  return stageTabDrafts(tabs.filter((tab) => tab.connectionId === activeId).map((tab) => tab.id));
}

/**
 * Select Next / Previous Workspace (TablePlus Keymap ▸ Navigate). From another view the
 * active workspace comes back first.
 */
export function cycleWorkspace(delta: 1 | -1): void {
  const { activeId, byId, disconnecting } = useConnectionsStore.getState();
  const order = railOrder().filter((id) =>
    isSelectableWorkspace(byId[id], disconnecting.includes(id)),
  );
  const target =
    useUiStore.getState().view !== "workspace" && activeId && order.includes(activeId)
      ? activeId
      : stepWorkspace(order, activeId, delta);
  if (target) showWorkspace(target, { focusTab: true });
}

/** Open state of Show Workspaces (⇧⌘\). */
export const useWorkspaceSwitcher = create<{ open: boolean }>()(() => ({ open: false }));

export const toggleWorkspaceSwitcher = (): void =>
  useWorkspaceSwitcher.setState((s) => ({ open: !s.open }));

export interface WorkspaceEntry {
  connectionId: string;
  name: string;
  color: string | null;
  driver: Driver;
  database: string | null;
  /** The profile's environment tag (production, local, …). */
  tag: ConnectionTag | null;
  readOnly: boolean;
  tabCount: number;
}

export function workspaceSearchText({ name, tag, database }: WorkspaceEntry): string {
  return [name, tag, database].filter(Boolean).join(" ");
}

/** The open workspaces in rail order, filtered by name, tag, and database. */
export function workspaceEntries(
  order: readonly string[],
  byId: Readonly<Record<string, OpenConnection>>,
  tabCounts: ReadonlyMap<string, number>,
  query = "",
  tagOf: (profileId: string) => ConnectionTag | null = () => null,
): WorkspaceEntry[] {
  const terms = query.toLowerCase().split(/\s+/).filter(Boolean);
  return order.flatMap((id) => {
    const c = byId[id];
    if (!c) return [];
    const entry: WorkspaceEntry = {
      connectionId: id,
      name: c.info.name,
      color: c.info.color,
      driver: c.info.driver,
      database: c.info.currentDatabase,
      tag: tagOf(c.info.profileId),
      readOnly: c.info.readOnly,
      tabCount: tabCounts.get(id) ?? 0,
    };
    const text = workspaceSearchText(entry).toLowerCase();
    return terms.every((t) => text.includes(t)) ? [entry] : [];
  });
}

/**
 * The two letters of a workspace's icon in the rail (TablePlus's database icons): the initials of
 * the first two words of the database name (`tabler_dev` → TD, `ShopOrders` → SO), else its first
 * two letters (`shop` → SH); a SQLite file shows its name without the extension.
 */
export function workspaceInitials(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? name;
  const stem = base.replace(/\.(sqlite3?|db3?|s3db|sl3)$/i, "");
  const words = stem
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (words.length === 0) return "?";
  const letters =
    words.length >= 2
      ? `${[...words[0]!][0]}${[...words[1]!][0]}`
      : [...words[0]!].slice(0, 2).join("");
  return letters.toUpperCase();
}

/** Whether the workspace on screen is split (Split Right). */
export function useActiveSplit(): boolean {
  const connectionId = useConnectionsStore((s) => s.activeId);
  return useTabsStore((s) => (connectionId === null ? false : !!s.splits[connectionId]));
}

/**
 * Whether the workspace on screen has a tab open. TablePlus shows no tab bar until one opens, so the
 * unsplit bar hides while this is false.
 */
export function useWorkspaceHasTabs(): boolean {
  const connectionId = useConnectionsStore((s) => s.activeId);
  return useTabsStore((s) =>
    connectionId === null ? false : s.tabs.some((t) => t.connectionId === connectionId),
  );
}
