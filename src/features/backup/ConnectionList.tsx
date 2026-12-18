import { useLayoutEffect, useMemo, useRef, type KeyboardEvent } from "react";
import { SectionLabel } from "@/components/SectionLabel";
import { DriverBadge } from "@/features/connections/badges";
import { groupProfiles } from "@/features/connections/list";
import type { ConnectionProfile } from "@/lib/ipc";
import { cn } from "@/lib/utils";
import { useConnectionsStore } from "@/stores/connections";
import { ColumnHeader } from "./parts";

/** Column 1: the saved PostgreSQL / MySQL connections, grouped like the welcome screen. */
export function ConnectionList({
  profiles,
  selectedId,
  onSelect,
  disabled,
}: {
  profiles: readonly ConnectionProfile[];
  selectedId: string | null;
  onSelect: (id: string) => void;
  disabled?: boolean;
}) {
  const groups = useMemo(() => groupProfiles(profiles, ""), [profiles]);
  const flat = useMemo(() => groups.flatMap(([, items]) => items), [groups]);
  const selectedIndex = flat.findIndex((profile) => profile.id === selectedId);
  const selectedRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [selectedId, selectedIndex]);
  const openProfiles = useConnectionsStore((s) =>
    Object.values(s.byId)
      .map((c) => c.info.profileId)
      .sort()
      .join("\n"),
  );
  const isOpen = (id: string) => openProfiles.split("\n").includes(id);

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (disabled) return;
    const nextIndex =
      e.key === "ArrowDown"
        ? Math.min(flat.length - 1, selectedIndex + 1)
        : Math.max(0, selectedIndex - 1);
    const next = flat[nextIndex];
    if (next) onSelect(next.id);
  };

  return (
    <div className="border-border flex min-h-0 flex-col border-r">
      <ColumnHeader>Connections</ColumnHeader>
      {flat.length === 0 ? (
        <p role="status" className="text-muted-foreground px-3 py-2 text-xs">
          No PostgreSQL or MySQL connections yet
        </p>
      ) : (
        <div
          role="listbox"
          aria-label="Connections"
          aria-disabled={disabled || undefined}
          tabIndex={0}
          aria-activedescendant={selectedIndex >= 0 ? `backup-conn-${selectedId}` : undefined}
          onKeyDown={onKeyDown}
          className={cn(
            "focus-visible:ring-ring/50 min-h-0 flex-1 overflow-y-auto py-1 outline-none focus-visible:ring-2 focus-visible:ring-inset",
            disabled && "pointer-events-none opacity-50",
          )}
        >
          {groups.map(([group, items]) => (
            <div key={group || "(none)"} role="group" aria-label={group || "Connections"}>
              {group && (
                <SectionLabel as="div" aria-hidden className="truncate px-3 pt-2 pb-0.5">
                  {group}
                </SectionLabel>
              )}
              {items.map((p) => {
                const selected = p.id === selectedId;
                return (
                  <div
                    key={p.id}
                    ref={selected ? selectedRow : undefined}
                    id={`backup-conn-${p.id}`}
                    role="option"
                    aria-selected={selected}
                    onClick={() => !disabled && onSelect(p.id)}
                    className={cn(
                      "mx-1 flex h-7 cursor-default items-center gap-2 rounded-md px-1.5 text-xs transition-colors",
                      selected ? "bg-brand-soft text-foreground" : "hover:bg-row-hover",
                    )}
                  >
                    <DriverBadge
                      driver={p.driver}
                      mysqlVersion={p.options.mysqlVersion}
                      pgFlavor={p.options.pgFlavor}
                      color={p.color}
                      className="size-5 rounded text-[8px]"
                    />
                    <span className="min-w-0 flex-1 truncate">{p.name}</span>
                    {isOpen(p.id) && (
                      <span
                        className="bg-success size-1.5 shrink-0 rounded-full"
                        role="img"
                        aria-label="open"
                        title="Open"
                      />
                    )}
                  </div>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
