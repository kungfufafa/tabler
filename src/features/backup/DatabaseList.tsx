import { RotateCw, Search } from "lucide-react";
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { FormError } from "@/components/FormError";
import { QuietStatus } from "@/components/QuietLoading";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";
import { ColumnHeader } from "./parts";

/** Column 2: the selected connection's databases, with search. */
export function DatabaseList({
  databases,
  selected,
  current,
  loading,
  fetching,
  error,
  onSelect,
  onRetry,
  disabled,
}: {
  databases: readonly string[];
  selected: string | null;
  /** The connection's default database (marked). */
  current: string | null;
  loading: boolean;
  fetching: boolean;
  error: string | null;
  onSelect: (name: string) => void;
  onRetry: () => Promise<unknown>;
  disabled?: boolean;
}) {
  const [query, setQuery] = useState("");
  const [retry, setRetry] = useState<{ error: string; pending: boolean } | null>(null);
  const search = useRef<HTMLInputElement>(null);
  const retryButton = useRef<HTMLButtonElement>(null);
  const shownError = error ?? retry?.error ?? null;
  useLayoutEffect(() => {
    if (retry === null || retry.pending || fetching) return;
    const input = search.current;
    if (error === null && input && input.ownerDocument.activeElement === retryButton.current)
      input.focus({ preventScroll: true });
    setRetry(null);
  }, [error, fetching, retry]);

  const retryInventory = async () => {
    if (disabled || fetching || retry !== null || error === null) return;
    setRetry({ error, pending: true });
    try {
      await onRetry();
    } finally {
      setRetry({ error, pending: false });
    }
  };

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase();
    return q ? databases.filter((d) => d.toLowerCase().includes(q)) : databases;
  }, [databases, query]);
  const selectedIndex = selected === null ? -1 : shown.indexOf(selected);
  const hasOptions = shownError === null && shown.length > 0;
  const selectedRow = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    selectedRow.current?.scrollIntoView?.({ block: "nearest" });
  }, [selected, selectedIndex]);

  const onKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    e.preventDefault();
    if (disabled) return;
    const nextIndex =
      e.key === "ArrowDown"
        ? Math.min(shown.length - 1, selectedIndex + 1)
        : Math.max(0, selectedIndex - 1);
    const next = shown[nextIndex];
    if (next !== undefined) onSelect(next);
  };

  return (
    <div className="border-border flex min-h-0 flex-col border-r">
      <ColumnHeader>Databases</ColumnHeader>
      <div className="px-2 pt-2 pb-1">
        <div className="relative">
          <Search
            aria-hidden
            className="text-muted-foreground pointer-events-none absolute top-1/2 left-2 size-3.5 -translate-y-1/2"
          />
          <Input
            ref={search}
            aria-label="Search databases"
            placeholder="Search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            disabled={disabled || loading || error !== null}
            spellCheck={false}
            autoComplete="off"
            className="h-7 rounded-md pl-7 text-xs md:text-xs"
          />
        </div>
      </div>
      <div className="flex min-h-0 flex-1 flex-col">
        {loading && retry === null && (
          <QuietStatus delay={400} className="block px-3 py-1.5">
            Loading databases
          </QuietStatus>
        )}
        {shownError !== null && (
          <div className="flex flex-col items-start gap-2 px-3 py-2">
            <FormError title={shownError} className="[&>span]:line-clamp-4">
              {shownError}
            </FormError>
            <Button
              ref={retryButton}
              type="button"
              variant="outline"
              size="xs"
              aria-disabled={disabled || fetching || retry?.pending || undefined}
              onClick={() => void retryInventory()}
            >
              <RotateCw /> {retry?.pending ? "Retrying…" : "Try Again"}
            </Button>
          </div>
        )}
        {!loading && shownError === null && shown.length === 0 && (
          <p role="status" className="text-muted-foreground px-3 py-2 text-xs">
            {query ? "No matches" : "No databases"}
          </p>
        )}
        {hasOptions && (
          <div
            role="listbox"
            aria-label="Databases"
            aria-busy={loading || fetching || undefined}
            aria-disabled={disabled || undefined}
            tabIndex={0}
            aria-activedescendant={selectedIndex >= 0 ? `backup-db-${selected}` : undefined}
            onKeyDown={onKeyDown}
            className={cn(
              "focus-visible:ring-ring/50 min-h-0 flex-1 overflow-y-auto pb-1 outline-none focus-visible:ring-2 focus-visible:ring-inset",
              disabled && "pointer-events-none opacity-50",
            )}
          >
            {shown.map((name) => (
              <div
                key={name}
                ref={name === selected ? selectedRow : undefined}
                id={`backup-db-${name}`}
                role="option"
                aria-selected={name === selected}
                onClick={() => !disabled && onSelect(name)}
                className={cn(
                  "mx-1 flex h-7 cursor-default items-center gap-2 rounded-md px-2 font-mono text-xs transition-colors",
                  name === selected ? "bg-brand-soft text-foreground" : "hover:bg-row-hover",
                )}
              >
                <span className="min-w-0 flex-1 truncate" title={name}>
                  {name}
                </span>
                {name === current && (
                  <span className="border-border text-muted-foreground inline-flex h-4 shrink-0 items-center rounded-sm border px-1 font-sans text-[10px] leading-none font-medium">
                    default
                  </span>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
}
