import {
  closestCenter,
  DndContext,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useQueryClient } from "@tanstack/react-query";
import { ChartNoAxesColumnIncreasing, Lock, Plus } from "lucide-react";
import { KbdHint } from "@/components/KbdHint";
import {
  ContextMenu,
  ContextMenuCheckboxItem,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { badgeContrastStyle } from "@/features/connections/badgeContrast";
import { tagColorOf, tagLabel, tagShortLabel, useCustomTags } from "@/features/connections/tags";
import { useDisconnect, useProfiles } from "@/features/connections/useConnections";
import { keepCellEditorFocused } from "@/features/datagrid/useDraftWork";
import { actions } from "@/features/palette/actions";
import { disconnectGuarded } from "@/features/palette/commands";
import { openProfileInNewWindow } from "@/features/tabs/windowHandoff";
import {
  moveWorkspace,
  showWorkspace,
  useRailOrder,
  workspaceInitials,
} from "@/features/tabs/workspaces";
import { reconnectConnection, useReconnectInFlight } from "@/hooks/useConnectionEvents";
import { has } from "@/lib/caps";
import { shortcutFor, useKeymapVersion } from "@/lib/keys/keymap";
import { accentColor } from "@/lib/theme";
import { cn } from "@/lib/utils";
import {
  isConnectionTransitioning,
  useActiveConnection,
  useConnectionsStore,
} from "@/stores/connections";
import { useUiStore } from "@/stores/ui";
import { databaseDisplay, serverLabel } from "./connectionLabels";
import { ToolbarTip } from "./ToolbarButton";

function RailItem({
  connectionId,
  active,
  onDisconnect,
}: {
  connectionId: string;
  active: boolean;
  onDisconnect: (connectionId: string) => void;
}) {
  const conn = useConnectionsStore((s) => s.byId[connectionId]);
  const disconnecting = useConnectionsStore((s) => s.disconnecting.includes(connectionId));
  const switchingDatabase = conn?.switchingDatabase === true;
  const transitioning = isConnectionTransitioning(conn, disconnecting);
  const profiles = useProfiles();
  const customTags = useCustomTags();
  const showDatabase = useUiStore((s) => s.railShowDatabase);
  const showConnection = useUiStore((s) => s.railShowConnection);
  const { attributes, listeners, setNodeRef, transform, transition, isDragging } = useSortable({
    id: connectionId,
    disabled: transitioning,
  });
  const qc = useQueryClient();
  const reconnecting = useReconnectInFlight(connectionId);
  // Re-render with the user's bindings (the tooltip shows them).
  useKeymapVersion();
  if (!conn) return null;
  const next = shortcutFor("workspace.next");
  const prev = shortcutFor("workspace.prev");
  const { info } = conn;
  const accent = accentColor(info.color);
  const problem = conn.status === "lost" || conn.status === "reconnecting";
  const { label: database, path: databasePath } = databaseDisplay(info);
  const databaseIdentity = databasePath || database;
  const connectionLabel =
    databasePath && database === info.name
      ? databasePath
      : databaseIdentity
        ? `${databaseIdentity} (${info.name})`
        : info.name;
  // The database's initials (TablePlus's database icons); the connection's without one.
  const initials = workspaceInitials(database || info.name);
  // The environment tag and read-only state on the icon itself: two workspaces of the same
  // database (local and production) otherwise differ only by colour.
  const tag = profiles.data?.find((p) => p.id === info.profileId)?.options.tag ?? null;
  const tagShort = tagShortLabel(tag);
  const tagColor = tag ? tagColorOf(tag, customTags) : null;
  const label = [
    connectionLabel,
    tagShort && tag ? tagLabel(tag) : null,
    info.readOnly ? "read-only" : null,
    switchingDatabase ? "switching database" : null,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <ContextMenu>
      <Tooltip>
        <ContextMenuTrigger asChild>
          <TooltipTrigger asChild>
            <button
              ref={setNodeRef}
              type="button"
              data-connection-id={connectionId}
              aria-label={label}
              aria-current={active ? "true" : undefined}
              style={{ transform: CSS.Translate.toString(transform), transition }}
              {...attributes}
              {...listeners}
              disabled={transitioning}
              onMouseDown={keepCellEditorFocused}
              onClick={() => showWorkspace(connectionId, { focusTab: true })}
              className={cn(
                "group/rail focus-visible:ring-ring/50 flex w-12 flex-col items-center gap-0.5 rounded-md py-1 outline-none focus-visible:ring-2 disabled:opacity-50",
                active ? "text-foreground" : "text-muted-foreground hover:text-foreground",
                isDragging && "z-10 opacity-80",
              )}
            >
              <span
                aria-hidden
                className={cn(
                  "relative flex size-8 items-center justify-center rounded-lg text-xs font-semibold transition-shadow",
                  // Room for the tag badge hanging under the square.
                  tagShort && "mb-1",
                  !active && "group-hover/rail:brightness-95 dark:group-hover/rail:brightness-110",
                )}
                style={{
                  backgroundColor: `color-mix(in oklab, ${accent} ${active ? 26 : 16}%, var(--surface))`,
                  color: `color-mix(in oklab, ${accent} 65%, var(--foreground))`,
                  boxShadow: active
                    ? `0 0 0 2px var(--sidebar), 0 0 0 3.5px ${accent}`
                    : `inset 0 0 0 1px color-mix(in oklab, ${accent} 30%, transparent)`,
                }}
              >
                {initials}
                {tagShort && tag && (
                  <span
                    data-slot="rail-tag"
                    style={badgeContrastStyle(tagColor)}
                    className="ring-sidebar absolute -bottom-1.5 left-1/2 -translate-x-1/2 rounded-sm bg-[var(--db-badge-bg)] px-0.5 text-[7px] leading-[9px] font-semibold text-[var(--db-badge-fg)] ring-1 dark:bg-[var(--db-badge-dark-bg)] dark:text-[var(--db-badge-dark-fg)] forced-colors:bg-[Canvas] forced-colors:text-[CanvasText]"
                  >
                    {tagShort}
                  </span>
                )}
                {info.readOnly && (
                  <span
                    data-slot="rail-read-only"
                    className="bg-sidebar text-muted-foreground absolute -top-1 -left-1 flex size-3.5 items-center justify-center rounded-full"
                  >
                    <Lock className="size-2.5" />
                  </span>
                )}
                {problem && (
                  <span
                    data-slot="rail-problem"
                    className="bg-warning ring-sidebar absolute -top-0.5 -right-0.5 size-2 rounded-full ring-2"
                  />
                )}
              </span>
              {showDatabase && database && (
                <span
                  aria-hidden
                  data-slot="rail-database"
                  className={cn(
                    "w-full truncate px-0.5 text-center text-[10px] leading-tight",
                    active && "font-medium",
                  )}
                >
                  {database}
                </span>
              )}
              {showConnection && (
                <span
                  aria-hidden
                  data-slot="rail-connection"
                  className={cn(
                    "w-full truncate px-0.5 text-center text-[10px] leading-tight",
                    showDatabase && database ? "text-muted-foreground" : active && "font-medium",
                  )}
                >
                  {info.name}
                </span>
              )}
            </button>
          </TooltipTrigger>
        </ContextMenuTrigger>
        <TooltipContent side="right" className="flex flex-col items-start gap-0.5">
          <span className="font-medium">{database || info.name}</span>
          {database && (!databasePath || database !== info.name) && <span>{info.name}</span>}
          {databasePath && databasePath !== database && (
            <span className="max-w-xs wrap-anywhere opacity-70">{databasePath}</span>
          )}
          <span className="opacity-70">{serverLabel(info)}</span>
          {(tag || info.readOnly) && (
            <span className="opacity-70">
              {[tag ? tagLabel(tag) : null, info.readOnly ? "Read-only" : null]
                .filter(Boolean)
                .join(" · ")}
            </span>
          )}
          {problem && (
            <span className="opacity-70">
              {conn.status === "lost" ? "Connection lost" : "Reconnecting…"}
            </span>
          )}
          {switchingDatabase && <span className="opacity-70">Switching database…</span>}
          {(next || prev) && (
            <span data-slot="rail-switch-keys" className="flex items-center gap-1 opacity-70">
              Switch workspaces
              {prev && <KbdHint combo={prev} />}
              {next && <KbdHint combo={next} />}
            </span>
          )}
        </TooltipContent>
      </Tooltip>
      <ContextMenuContent className="min-w-44">
        <ContextMenuCheckboxItem
          checked={showDatabase}
          onSelect={(e) => {
            e.preventDefault();
            useUiStore.getState().toggleRailDatabase();
          }}
        >
          Show Database Name
        </ContextMenuCheckboxItem>
        <ContextMenuCheckboxItem
          checked={showConnection}
          onSelect={(e) => {
            e.preventDefault();
            useUiStore.getState().toggleRailConnection();
          }}
        >
          Show Connection Name
        </ContextMenuCheckboxItem>
        <ContextMenuSeparator />
        <ContextMenuItem
          disabled={disconnecting}
          onSelect={() =>
            void openProfileInNewWindow(
              info.profileId,
              info.driver === "sqlite" ? null : info.currentDatabase,
            )
          }
        >
          Open in New Window
        </ContextMenuItem>
        {/* The amber dot's fix, where the user right-clicks it (TablePlus: Connection ▸ Reconnect). */}
        {problem && (
          <ContextMenuItem
            disabled={reconnecting}
            onSelect={() => void reconnectConnection(connectionId, qc)}
          >
            {reconnecting ? "Reconnecting…" : "Reconnect"}
          </ContextMenuItem>
        )}
        <ContextMenuItem disabled={disconnecting} onSelect={() => onDisconnect(connectionId)}>
          Disconnect
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

/**
 * TablePlus's workspace rail at the window's far left, shown when another workspace is available:
 * one icon per connection workspace — the database's
 * initials in the connection's colour, the names in its tooltip (the right-click menu can show
 * the database or connection name under it) — that switches to it, drags to reorder (kept across restarts)
 * and right-clicks to open it in a new window or disconnect; a `+` opens the connection manager
 * (highlighted while it shows). Metrics is a separate workspace for the selected connection.
 */
export function WorkspaceRail() {
  const order = useRailOrder();
  const active = useActiveConnection();
  const activeId = active?.info.connectionId;
  const view = useUiStore((s) => s.view);
  const launcher = view === "launcher";
  const hasMetrics = !!active && has(active.info, "metrics");
  const disconnecting = useConnectionsStore(
    (s) => !!activeId && s.disconnecting.includes(activeId),
  );
  const { mutate: disconnect } = useDisconnect();
  const sensors = useSensors(useSensor(PointerSensor, { activationConstraint: { distance: 6 } }));
  if (order.length < 2 && !hasMetrics && view !== "metrics") return null;
  const onDragEnd = (e: DragEndEvent) => {
    if (!e.over || e.active.id === e.over.id) return;
    moveWorkspace(order.indexOf(String(e.active.id)), order.indexOf(String(e.over.id)));
  };
  return (
    <nav
      aria-label="Open connections"
      data-slot="workspace-rail"
      className="bg-sidebar border-border flex w-13 shrink-0 flex-col items-center border-r"
    >
      <div className="flex min-h-0 w-full flex-1 [scrollbar-width:none] flex-col items-center gap-1.5 overflow-y-auto py-2 [&::-webkit-scrollbar]:hidden">
        <DndContext sensors={sensors} collisionDetection={closestCenter} onDragEnd={onDragEnd}>
          <SortableContext items={order} strategy={verticalListSortingStrategy}>
            {order.map((id) => (
              <RailItem
                key={id}
                connectionId={id}
                active={view === "workspace" && id === activeId}
                onDisconnect={(connectionId) => void disconnectGuarded(connectionId, disconnect)}
              />
            ))}
          </SortableContext>
        </DndContext>
        {(hasMetrics || view === "metrics") && (
          <ToolbarTip label="Metrics Boards" action="metrics.open" side="right">
            <button
              type="button"
              aria-label="Metrics Boards"
              aria-current={view === "metrics" ? "true" : undefined}
              disabled={
                !hasMetrics || isConnectionTransitioning(active ?? undefined, disconnecting)
              }
              onMouseDown={keepCellEditorFocused}
              onClick={() => void actions.run("metrics.open")}
              className={cn(
                "text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 flex size-8 shrink-0 items-center justify-center rounded-lg transition-colors outline-none focus-visible:ring-2 disabled:opacity-50",
                view === "metrics" && "bg-brand-soft text-brand-foreground ring-brand ring-1",
              )}
            >
              <ChartNoAxesColumnIncreasing className="size-4" />
            </button>
          </ToolbarTip>
        )}
      </div>
      <div className="border-border flex w-full justify-center border-t py-2">
        <ToolbarTip label="Connection manager" action="ui.launcher" side="right">
          <button
            type="button"
            aria-label="Connection manager"
            aria-current={launcher ? "true" : undefined}
            onMouseDown={keepCellEditorFocused}
            onClick={() => {
              if (!launcher) void actions.run("ui.launcher");
            }}
            className={cn(
              "border-border text-muted-foreground hover:bg-accent hover:text-foreground focus-visible:ring-ring/50 flex size-8 items-center justify-center rounded-lg border border-dashed transition-colors outline-none focus-visible:ring-2",
              launcher && "border-brand text-brand-foreground bg-brand-soft border-solid",
            )}
          >
            <Plus className="size-4" />
          </button>
        </ToolbarTip>
      </div>
    </nav>
  );
}
