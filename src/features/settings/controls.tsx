import { useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { SectionLabel } from "@/components/SectionLabel";
import { Input } from "@/components/ui/input";
import { useUiText } from "@/lib/i18n/messages";
import { cn } from "@/lib/utils";

/** Scrollable section body with a fixed header row (the dialog close button sits at its right). */
export function SectionShell({
  title,
  actions,
  children,
  bodyClassName,
}: {
  title: string;
  actions?: ReactNode;
  children: ReactNode;
  bodyClassName?: string;
}) {
  const t = useUiText();
  return (
    <>
      {/* data-settings-drag: drags the Settings window on Windows (no title bar, like TablePlus). */}
      <header
        data-settings-drag=""
        className="border-border flex h-11 shrink-0 items-center gap-3 border-b pr-12 pl-5"
      >
        <h2 className="text-sm font-medium">{t(title)}</h2>
        {actions && <div className="ml-auto flex items-center">{actions}</div>}
      </header>
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto px-5 py-4",
          bodyClassName,
        )}
      >
        {children}
      </div>
    </>
  );
}

/** A titled card of setting rows (macOS settings style). */
export function SettingGroup({ title, children }: { title?: string; children: ReactNode }) {
  const t = useUiText();
  return (
    <section className="flex flex-col gap-1.5">
      {title && <SectionLabel className="px-1">{t(title)}</SectionLabel>}
      <div className="border-border bg-surface divide-border divide-y rounded-lg border">
        {children}
      </div>
    </section>
  );
}

/** Label + description on the left, control on the right. `id` is the control's id. */
export function SettingRow({
  id,
  label,
  description,
  children,
}: {
  id?: string;
  label: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
}) {
  const t = useUiText();
  return (
    <div className="flex min-h-11 items-center gap-6 px-3 py-2">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <label id={id ? `${id}-label` : undefined} htmlFor={id} className="text-sm leading-5">
          {typeof label === "string" ? t(label) : label}
        </label>
        {description && (
          <div
            id={id ? `${id}-description` : undefined}
            className="text-muted-foreground text-xs leading-4"
          >
            {typeof description === "string" ? t(description) : description}
          </div>
        )}
      </div>
      {children && <div className="flex shrink-0 items-center gap-2">{children}</div>}
    </div>
  );
}

export interface SegmentOption<T> {
  value: T;
  label: ReactNode;
  icon?: ReactNode;
  title?: string;
}

/** Compact segmented radio group; arrow keys move the selection (roving tabindex). */
export function Segmented<T extends string | number>({
  id,
  value,
  options,
  onChange,
  className,
  variant = "segment",
}: {
  /** Control id; the group is labelled by `${id}-label` (see SettingRow). */
  id: string;
  value: T;
  options: readonly SegmentOption<T>[];
  onChange: (value: T) => void;
  className?: string;
  /** Underlined tabs for format panels; the default is the compact segmented control. */
  variant?: "segment" | "tabs";
}) {
  const t = useUiText();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const selected = options.findIndex((o) => o.value === value);

  const select = (index: number) => {
    const opt = options[index];
    if (!opt) return;
    onChange(opt.value);
    refs.current[index]?.focus();
  };

  const onKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    const n = options.length;
    let next: number | null = null;
    if (e.key === "ArrowRight" || e.key === "ArrowDown") next = (index + 1) % n;
    else if (e.key === "ArrowLeft" || e.key === "ArrowUp") next = (index - 1 + n) % n;
    else if (e.key === "Home") next = 0;
    else if (e.key === "End") next = n - 1;
    if (next === null) return;
    e.preventDefault();
    select(next);
  };

  return (
    <div
      id={id}
      role="radiogroup"
      aria-labelledby={`${id}-label`}
      className={cn(
        variant === "tabs"
          ? "border-border inline-flex h-8 w-full items-center justify-start gap-0 rounded-none border-x-0 border-t-0 border-b bg-transparent p-0"
          : "border-border bg-surface-2 inline-flex h-7 items-center gap-0.5 rounded-md border p-0.5",
        className,
      )}
    >
      {options.map((o, i) => {
        const checked = i === selected;
        return (
          <button
            key={String(o.value)}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role="radio"
            aria-checked={checked}
            title={o.title}
            tabIndex={checked || (selected < 0 && i === 0) ? 0 : -1}
            onClick={() => onChange(o.value)}
            onKeyDown={(e) => onKeyDown(e, i)}
            className={cn(
              variant === "tabs"
                ? "text-muted-foreground hover:text-foreground aria-checked:border-foreground aria-checked:text-foreground flex h-full min-w-11 flex-none items-center justify-center gap-1.5 rounded-none border-x-0 border-t-0 border-b-2 border-transparent px-3 text-xs font-medium tabular-nums transition-colors outline-none [&_svg]:size-3.5"
                : "text-muted-foreground hover:text-foreground flex h-full min-w-11 items-center justify-center gap-1.5 rounded-sm px-2.5 text-xs font-medium tabular-nums transition-colors outline-none [&_svg]:size-3.5",
              // Tailwind v4: `outline-none` sets --tw-outline-style:none, which `outline-2` reads back,
              // so the focus ring needs an explicit style to draw at all.
              "focus-visible:outline-ring/70 focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-solid",
              variant === "segment" &&
                "aria-checked:bg-surface aria-checked:text-foreground aria-checked:ring-border-strong/70 aria-checked:shadow-xs aria-checked:ring-1",
              variant === "segment" && "dark:aria-checked:bg-accent",
            )}
          >
            {o.icon}
            {typeof o.label === "string" ? t(o.label) : o.label}
          </button>
        );
      })}
    </div>
  );
}

/** Parses a whole number and clamps it to [min, max]. */
function parseClampedInt(text: string, min: number, max: number): number | null {
  if (text.trim() === "") return null;
  const n = Number(text);
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : null;
}

/**
 * Integer input that commits on Enter, blur or unmount, clamped to [min, max]; garbage reverts.
 * Committing on unmount matters: ⌘W / Esc close the dialog with focus still in the field, and a
 * focused node that is removed fires no blur, so the typed value would otherwise be dropped.
 */
export function NumberField({
  id,
  value,
  min,
  max,
  suffix,
  onCommit,
}: {
  id: string;
  value: number;
  min: number;
  max: number;
  suffix?: string;
  onCommit: (value: number) => void;
}) {
  const [draft, setDraftState] = useState<string | null>(null);
  // Read by the unmount commit, which must see the latest draft and props without re-rendering.
  const draftRef = useRef<string | null>(null);
  const latest = useRef({ min, max, onCommit });
  useEffect(() => {
    latest.current = { min, max, onCommit };
  });
  const setDraft = (next: string | null) => {
    draftRef.current = next;
    setDraftState(next);
  };
  const commit = () => {
    const pending = draftRef.current;
    if (pending === null) return;
    setDraft(null);
    const n = parseClampedInt(pending, min, max);
    if (n !== null) onCommit(n);
  };
  useEffect(
    () => () => {
      const pending = draftRef.current;
      if (pending === null) return;
      draftRef.current = null;
      const { min, max, onCommit } = latest.current;
      const n = parseClampedInt(pending, min, max);
      if (n !== null) onCommit(n);
    },
    [],
  );
  return (
    <div className="flex items-center gap-1.5">
      <Input
        id={id}
        type="number"
        inputMode="numeric"
        min={min}
        max={max}
        step={1}
        value={draft ?? String(value)}
        aria-labelledby={`${id}-label`}
        aria-describedby={`${id}-description`}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          }
        }}
        className="h-7 w-16 [appearance:textfield] rounded-md px-2 text-right text-xs tabular-nums md:text-xs [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
      />
      {suffix && <span className="text-muted-foreground text-xs">{suffix}</span>}
    </div>
  );
}
