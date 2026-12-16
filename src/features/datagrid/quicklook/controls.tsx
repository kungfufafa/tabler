import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { useUiText } from "@/lib/i18n/messages";
import { radioGroupKeyDown } from "@/lib/radioKeys";
import { cn } from "@/lib/utils";

/** The small segmented control of the value viewers (Quick Look, the Cell view): a radio group. */
export function Seg<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled,
}: {
  label: string;
  value: T;
  options: ReadonlyArray<{ value: T; label: string }>;
  onChange: (value: T) => void;
  disabled?: boolean;
}) {
  const t = useUiText();
  return (
    <div
      role="radiogroup"
      aria-label={t(label)}
      className="border-border bg-surface-2 dark:bg-background/40 flex h-6 items-center rounded-md border p-px"
    >
      {options.map((o) => (
        <button
          key={o.value}
          type="button"
          role="radio"
          aria-checked={o.value === value}
          tabIndex={o.value === value ? 0 : -1}
          disabled={disabled}
          onKeyDown={radioGroupKeyDown}
          onClick={() => onChange(o.value)}
          className={cn(
            "focus-visible:ring-ring/50 h-full rounded-[5px] px-2 text-xs leading-none font-medium transition-colors outline-none focus-visible:ring-2 disabled:pointer-events-none disabled:opacity-50",
            o.value === value
              ? "bg-surface text-foreground dark:bg-accent shadow-xs"
              : "text-muted-foreground hover:text-foreground",
          )}
        >
          {t(o.label)}
        </button>
      ))}
    </div>
  );
}

/** A small pressed / not pressed button of the value viewers. */
export function Toggle({
  pressed,
  onChange,
  children,
  title,
  disabled,
}: {
  pressed: boolean;
  onChange: (pressed: boolean) => void;
  children: ReactNode;
  title?: string;
  disabled?: boolean;
}) {
  const t = useUiText();
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      aria-pressed={pressed}
      disabled={disabled}
      title={title ? t(title) : undefined}
      onClick={() => onChange(!pressed)}
      className={cn(
        "text-muted-foreground hover:text-foreground",
        pressed &&
          "bg-brand-soft text-brand-foreground hover:bg-brand-soft hover:text-brand-foreground dark:hover:bg-brand-soft",
      )}
    >
      {typeof children === "string" ? t(children) : children}
    </Button>
  );
}
