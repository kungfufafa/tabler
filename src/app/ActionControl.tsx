import { CircleX, Eye, ListStart, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";
import { useCommitting } from "@/features/commit/store";
import { useActiveWorkspaceId } from "@/features/commit/workspace";
import { actions, type ActionId } from "@/features/palette/actions";
import { cn } from "@/lib/utils";
import { ToolbarSeparator, ToolbarTip } from "./ToolbarButton";
import { TOOLBAR_ICON } from "./toolbarStyles";
import { useActivePendingCount } from "./useActivePendingCount";

function Segment({
  label,
  action,
  icon: Icon,
  disabled,
  disabledReason,
  className,
  children,
}: {
  label: string;
  action: ActionId;
  icon: LucideIcon;
  disabled: boolean;
  /** Why it is greyed out, under the label in the tooltip. */
  disabledReason: string;
  className?: string;
  children?: ReactNode;
}) {
  const button = (
    <button
      type="button"
      aria-label={label}
      disabled={disabled}
      onClick={() => void actions.run(action)}
      className={cn(
        "text-foreground hover:bg-foreground/[0.08] focus-visible:ring-ring/50 flex h-[34px] min-w-[35px] items-center justify-center gap-1 rounded-full px-0 transition-colors outline-none focus-visible:ring-2 focus-visible:ring-inset disabled:pointer-events-none disabled:opacity-35",
        className,
      )}
    >
      <Icon
        strokeWidth={TOOLBAR_ICON.strokeWidth}
        className={cn(TOOLBAR_ICON.className, "shrink-0")}
      />
      {children}
    </button>
  );
  // The tooltip hangs on a span around the button: a disabled button gets no pointer events, and
  // its tooltip says why it is off. Always wrapped, so toggling `disabled` does not remount it.
  return (
    <ToolbarTip
      label={label}
      action={action}
      disabledReason={disabled ? disabledReason : undefined}
      wrap
      wrapClassName="flex items-center"
    >
      {button}
    </ToolbarTip>
  );
}

/** Why Discard / Commit are off while a commit runs. */
const BUSY_REASON = "Wait for the commit to finish";

/**
 * TablePlus's action control: Discard / Preview SQL / Commit of the whole workspace — every
 * pending change of the active connection: the rows staged in any of its table tabs, the edits in
 * its query results, its staged structure, and the sidebar's pending Truncate… / Delete…, all
 * committed together in one transaction (`features/commit/workspace.ts`). Disabled while nothing
 * is pending, and Discard / Commit while a commit runs; Commit shows the pending count.
 */
export function ActionControl() {
  const pending = useActivePendingCount();
  const connectionId = useActiveWorkspaceId();
  const committing = useCommitting(connectionId);
  const none = pending === 0;
  const changes = `${pending} change${pending === 1 ? "" : "s"}`;
  return (
    <div
      role="group"
      aria-label="Staged changes"
      data-slot="action-control"
      className="border-capsule-border flex h-9 shrink-0 items-center overflow-hidden rounded-full border bg-transparent px-px"
    >
      <Segment
        label="Discard changes"
        action="grid.discard"
        icon={CircleX}
        disabled={none || committing}
        disabledReason={none ? "No changes to discard" : BUSY_REASON}
      />
      <ToolbarSeparator />
      <Segment
        label="Preview SQL"
        action="grid.preview"
        icon={Eye}
        disabled={none}
        disabledReason="No changes to preview"
      />
      <ToolbarSeparator />
      <Segment
        label={none ? "Commit changes" : `Commit ${changes}`}
        action="grid.commit"
        icon={ListStart}
        disabled={none || committing}
        disabledReason={none ? "Nothing to commit" : BUSY_REASON}
        className={cn(!none && "bg-foreground/[0.08] px-2")}
      >
        {!none && (
          <span
            data-slot="pending-badge"
            className="bg-brand-soft text-brand-foreground flex h-4 min-w-4 items-center justify-center rounded-sm px-1 text-[10px] leading-none font-medium tabular-nums"
          >
            {pending > 999 ? "999+" : pending}
          </span>
        )}
      </Segment>
    </div>
  );
}
