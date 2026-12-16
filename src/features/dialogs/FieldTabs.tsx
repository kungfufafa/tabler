import { Children, useId, useState, type KeyboardEvent, type ReactNode } from "react";
import { cn } from "@/lib/utils";

/** Keeps each editor mounted while switching between related fields. */
export function FieldTabs({
  enabled,
  tabs,
  children,
}: {
  enabled: boolean;
  tabs: { id: string; label: string }[];
  children: ReactNode;
}) {
  const prefix = useId();
  const [selected, setSelected] = useState<string | null>(null);
  const active = tabs.find((tab) => tab.id === selected)?.id ?? tabs[0]?.id;
  const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number) => {
    let next: number;
    switch (event.key) {
      case "ArrowRight":
        next = (index + 1) % tabs.length;
        break;
      case "ArrowLeft":
        next = (index + tabs.length - 1) % tabs.length;
        break;
      case "Home":
        next = 0;
        break;
      case "End":
        next = tabs.length - 1;
        break;
      default:
        return;
    }
    event.preventDefault();
    setSelected(tabs[next]!.id);
    event.currentTarget.parentElement
      ?.querySelectorAll<HTMLButtonElement>('[role="tab"]')
      [next]?.focus();
  };
  if (!enabled || tabs.length < 2) return children;
  const panels = Children.toArray(children);
  return (
    <div className="grid min-w-0 gap-3">
      <div role="tablist" className="border-border bg-muted/40 flex w-fit rounded-md border p-0.5">
        {tabs.map((tab, index) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            id={`${prefix}-tab-${tab.id}`}
            aria-controls={`${prefix}-panel-${tab.id}`}
            aria-selected={active === tab.id}
            tabIndex={active === tab.id ? 0 : -1}
            className={cn(
              "focus-visible:ring-ring rounded px-3 py-1 text-xs outline-none focus-visible:ring-2",
              active === tab.id
                ? "bg-background text-foreground shadow-xs"
                : "text-muted-foreground hover:text-foreground",
            )}
            onClick={() => setSelected(tab.id)}
            onKeyDown={(event) => onKeyDown(event, index)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {tabs.map((tab, index) => (
        <div
          key={tab.id}
          role="tabpanel"
          id={`${prefix}-panel-${tab.id}`}
          aria-labelledby={`${prefix}-tab-${tab.id}`}
          hidden={active !== tab.id}
        >
          {panels[index]}
        </div>
      ))}
    </div>
  );
}
