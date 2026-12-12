import type { ComponentProps, ReactNode } from "react";
import { KbdHint } from "@/components/KbdHint";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { actions, type ActionId } from "@/features/palette/actions";
import { shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { TOOLBAR_BUTTON } from "./toolbarStyles";

/**
 * Tooltip with the action's label and its primary shortcut, and `disabledReason` under them (why
 * the button is greyed out: "Nothing to commit").
 *
 * `wrap`: the tooltip hangs on a `<span>` around `children` instead of on `children` itself. A
 * disabled button gets no pointer events (`disabled:pointer-events-none`), so a tooltip on the
 * button would never open; the span still gets the hover, and keyboard focus on the button
 * bubbles up to it. The span takes no focus of its own (no tabIndex). `wrapClassName` lays it out
 * (`flex h-full` inside a stretched group).
 */
export function ToolbarTip({
  label,
  action,
  side = "bottom",
  disabledReason,
  wrap = false,
  wrapClassName,
  children,
}: {
  label: ReactNode;
  action?: ActionId;
  side?: "top" | "bottom" | "left" | "right";
  disabledReason?: string;
  wrap?: boolean;
  wrapClassName?: string;
  children: ReactNode;
}) {
  const combo = action ? shortcutFor(action) : undefined;
  const title = (
    <>
      {label}
      {combo && <KbdHint combo={combo} />}
    </>
  );
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {wrap ? (
          <span data-slot="toolbar-tip" className={cn("inline-flex", wrapClassName)}>
            {children}
          </span>
        ) : (
          children
        )}
      </TooltipTrigger>
      {disabledReason ? (
        <TooltipContent side={side} className="flex flex-col items-start gap-0.5">
          <span className="flex items-center gap-1.5">{title}</span>
          <span data-slot="toolbar-tip-reason" className="opacity-70">
            {disabledReason}
          </span>
        </TooltipContent>
      ) : (
        <TooltipContent side={side} className="flex items-center gap-1.5">
          {title}
        </TooltipContent>
      )}
    </Tooltip>
  );
}

/**
 * The buttons inside a capsule shrink to its inner height, and the icon-only ones stay square
 * (a button with a caption, Icon and Text, keeps its width). Descendant rules, so every kind of
 * toolbar button fits without knowing it sits in one.
 */
const GROUP_BUTTONS =
  "[&_[data-size]]:h-[34px] [&_[data-size]]:rounded-full [&_[data-size=icon-sm]:not(:has([data-slot=toolbar-text]))]:w-8";

/** The short divider between the segments of a capsule (the action control, the panel switches). */
export function ToolbarSeparator() {
  return <span aria-hidden className="bg-foreground/[0.09] h-4 w-px shrink-0" />;
}

/**
 * TablePlus's toolbar capsule: a fully rounded run of buttons that belong together (sidebar, menu
 * and connection, lock and Databases / SQL, Metrics / Refresh / Open Anything, the panel
 * switches), outlined by a faint border with no fill of its own.
 */
export function ToolbarGroup({ className, children, ...props }: ComponentProps<"div">) {
  return (
    <div
      data-slot="toolbar-group"
      {...props}
      className={cn(
        "border-capsule-border flex h-9 shrink-0 items-center gap-0 rounded-full border bg-transparent px-px",
        GROUP_BUTTONS,
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * Small ghost icon button of the toolbar: runs `action` (unless `onClick` is given) and shows its
 * label and shortcut in a tooltip, also while it is disabled (with `disabledReason`, if given).
 * `pressed` marks a toggle (panel buttons) with `aria-pressed` (no fill: TablePlus shows an open panel by the panel itself). `text`: a caption beside the icon
 * (Customize Toolbar ▸ Icon and Text).
 */
export function ToolbarButton({
  label,
  action,
  onClick,
  onPointerDown,
  disabled,
  disabledReason,
  pressed,
  className,
  text,
  children,
}: {
  label: string;
  action: ActionId;
  onClick?: () => void;
  onPointerDown?: ComponentProps<"button">["onPointerDown"];
  disabled?: boolean;
  disabledReason?: string;
  pressed?: boolean;
  className?: string;
  text?: string;
  children: ReactNode;
}) {
  // Always wrapped: toggling `disabled` must not remount the button (it would lose focus).
  return (
    <ToolbarTip
      label={label}
      action={action}
      disabledReason={disabled ? disabledReason : undefined}
      wrap
    >
      <Button
        variant="ghost"
        size="icon-sm"
        data-action={action}
        aria-label={label}
        aria-pressed={pressed}
        disabled={disabled}
        onClick={onClick ?? (() => void actions.run(action))}
        onPointerDown={onPointerDown}
        className={cn(
          TOOLBAR_BUTTON,
          text &&
            "w-auto gap-1 px-2.5 text-xs font-medium @max-3xl/toolbar:w-8 @max-3xl/toolbar:gap-0 @max-3xl/toolbar:px-0",
          className,
        )}
      >
        {children}
        {text && (
          <span data-slot="toolbar-text" className="@max-3xl/toolbar:hidden">
            {text}
          </span>
        )}
      </Button>
    </ToolbarTip>
  );
}
