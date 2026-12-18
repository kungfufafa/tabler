import { useDraggable } from "@dnd-kit/core";
import { MoreHorizontal, Network } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { kindOf } from "@/features/drivers/catalog";
import { useKindUi } from "@/features/drivers/registry";
import { relativeTime } from "@/lib/format/time";
import type { ConnectionProfile } from "@/lib/ipc";
import { windowsChrome } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { DriverBadge, GroupBreadcrumb, TagPill } from "./badges";
import { connectionRowId } from "./list";
import { ContextMenuEntries, DropdownMenuEntries, type MenuEntry } from "./menuModel";
import { connectionDetail } from "./schema";

/** Indent per group level of the launcher list (headers and rows). */
export const INDENT_PX = 16;

/**
 * One saved connection in the launcher list: driver badge tinted with the connection
 * colour, name + tag + read-only, `host : port : user : database` below, last connect on the right.
 * Selection and keyboard handling live in the list (`Launcher`); a click selects, a double-click
 * connects, right-click or "…" opens the actions (`menu`). The row can be dragged onto a group
 * header to move it there. Inside nested groups it is indented by its group's level; search
 * results show the group path as a breadcrumb instead.
 *
 * The "…" button stays hidden until the row is hovered or selected, so the list reads as quietly
 * as TablePlus's; the detail line uses the UI font with tabular figures (ports line up).
 *
 * The selected row uses a neutral fill until focus enters the connection pane. A ring marks the
 * current row while navigating with the keyboard, including before the first selection.
 */
export function ConnectionRow({
  profile,
  selected,
  current,
  connecting,
  connected,
  menu,
  indent = 0,
  breadcrumb,
  onSelect,
  onConnect,
}: {
  profile: ConnectionProfile;
  selected: boolean;
  /** The row ↑/↓/↩ start from (the list's active descendant). */
  current: boolean;
  connecting: boolean;
  connected: boolean;
  menu: readonly MenuEntry[];
  /** Nesting level of its group (0: top level or no group). */
  indent?: number;
  /** The group path to show (search results). */
  breadcrumb?: string;
  onSelect: () => void;
  onConnect: () => void;
}) {
  const last = profile.lastConnectedAt;
  const drag = useDraggable({ id: profile.id, data: { profile } });
  // A database of a lane writes its own detail line ("account / warehouse") once loaded.
  const kindUi = useKindUi(kindOf(profile));
  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div
          onContextMenu={onSelect}
          style={indent > 0 ? { marginLeft: indent * INDENT_PX } : undefined}
          className="group/row relative"
        >
          <div
            ref={drag.setNodeRef}
            id={connectionRowId(profile.id)}
            role="option"
            aria-selected={selected}
            data-current={current || undefined}
            data-dragging={drag.isDragging || undefined}
            onClick={onSelect}
            onDoubleClick={onConnect}
            onPointerDown={
              drag.listeners?.onPointerDown as React.PointerEventHandler<HTMLElement> | undefined
            }
            className={cn(
              "relative flex items-center gap-2 rounded-md px-2 pr-10",
              windowsChrome ? "h-10" : "h-12",
              selected
                ? [
                    "bg-accent group-focus-within/pane:bg-brand-soft group-focus-within/pane:before:bg-brand",
                    "before:pointer-events-none before:absolute before:inset-y-3 before:left-0 before:w-0.5 before:rounded-full",
                    "forced-colors:outline forced-colors:-outline-offset-1 forced-colors:outline-[Highlight]",
                  ]
                : "group-hover/row:bg-row-hover",
              current &&
                (selected
                  ? "group-focus-visible/list:ring-brand/70 group-focus-visible/list:ring-1 group-focus-visible/list:ring-inset"
                  : [
                      "group-focus/list:ring-brand group-focus/list:ring-1 group-focus/list:ring-inset",
                      "forced-colors:group-focus/list:outline forced-colors:group-focus/list:-outline-offset-1 forced-colors:group-focus/list:outline-[Highlight]",
                    ]),
              drag.isDragging && "opacity-50",
            )}
          >
            <DriverBadge kind={kindOf(profile)} color={profile.color} busy={connecting} />
            <div className="min-w-0 flex-1">
              <div className="flex min-w-0 items-center gap-2">
                <span className="truncate text-sm leading-4 font-semibold" title={profile.name}>
                  {profile.name}
                </span>
                {profile.options.tag && (
                  <TagPill
                    tag={profile.options.tag}
                    className="block max-w-[min(7rem,30%)] truncate leading-4"
                  />
                )}
                {profile.options.readOnly && (
                  <span className="border-border text-muted-foreground inline-flex h-4 shrink-0 items-center rounded-sm border px-1 text-[10px] leading-none font-medium">
                    Read-only
                  </span>
                )}
                {connected && (
                  <span
                    className="bg-success size-1.5 shrink-0 rounded-full"
                    title="Open"
                    aria-label="open"
                    role="img"
                  />
                )}
              </div>
              <div className="text-muted-foreground mt-0.5 flex min-w-0 items-center gap-1 text-[12px] leading-4 tabular-nums">
                {profile.ssh && (
                  <Network className="size-3 shrink-0" aria-label="Over SSH" role="img" />
                )}
                <span className="truncate">{connectionDetail(profile, kindUi)}</span>
                {breadcrumb && (
                  <GroupBreadcrumb
                    path={breadcrumb}
                    className="ml-auto max-w-[min(10rem,40%)] shrink-0 overflow-hidden pl-1 font-sans text-xs"
                  />
                )}
              </div>
            </div>
            {last && (
              <span
                className="text-muted-foreground hidden max-w-24 shrink-0 truncate text-[12px] tabular-nums sm:block"
                title={`Last connected ${new Date(last).toLocaleString()}`}
              >
                {relativeTime(last)}
              </span>
            )}
          </div>
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="icon-sm"
                tabIndex={current ? 0 : -1}
                // It is a sibling of the option so assistive tech can reach row actions separately.
                className={cn(
                  "text-muted-foreground pointer-events-none absolute inset-y-0 right-1 my-auto transition-opacity group-hover/row:pointer-events-auto group-hover/row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100 data-[state=open]:pointer-events-auto data-[state=open]:opacity-100 motion-reduce:transition-none",
                  selected ? "opacity-100" : "opacity-0",
                )}
                title="Connection actions"
                aria-label={`Connection actions for ${profile.name}`}
                onClick={onSelect}
                onDoubleClick={(e) => e.stopPropagation()}
                // A press on "…" must not start dragging the row.
                onPointerDown={(e) => e.stopPropagation()}
              >
                <MoreHorizontal aria-hidden />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent
              align="end"
              className="w-52"
              onClick={(e) => e.stopPropagation()}
              onDoubleClick={(e) => e.stopPropagation()}
            >
              <DropdownMenuEntries entries={menu} />
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent className="w-52">
        <ContextMenuEntries entries={menu} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
