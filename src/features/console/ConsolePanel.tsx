import { Copy, Trash2, X } from "lucide-react";
import { memo, useLayoutEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import { EmptyState } from "@/components/EmptyState";
import { SectionLabel } from "@/components/SectionLabel";
import { Button } from "@/components/ui/button";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { writeClipboard } from "@/features/datagrid/clipboard";
import { formatCount, formatDuration } from "@/lib/format/time";
import { useUiText } from "@/lib/i18n/messages";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { cn } from "@/lib/utils";
import { useUiStore } from "@/stores/ui";
import { consoleSegments } from "./highlight";
import {
  CONSOLE_FILTER_LABEL,
  CONSOLE_FILTERS,
  filterEntries,
  useConsoleStore,
  type ConsoleCategory,
  type ConsoleEntry,
  type ConsoleFilter,
} from "./store";

const CATEGORY: Record<ConsoleCategory, { label: string; className: string }> = {
  data: { label: "Data", className: "bg-brand-soft text-brand-foreground" },
  structure: { label: "Structure", className: "bg-warning/10 text-warning" },
  query: { label: "Query", className: "bg-success/10 text-success" },
};

/** SQL longer than this starts collapsed. */
const LONG_LINES = 6;
const LONG_CHARS = 600;

/** Local wall-clock time, `HH:MM:SS`. */
function clockTime(at: number): string {
  const d = new Date(at);
  return [d.getHours(), d.getMinutes(), d.getSeconds()]
    .map((n) => String(n).padStart(2, "0"))
    .join(":");
}

function stats(e: ConsoleEntry, t: ReturnType<typeof useUiText>): string {
  const parts: string[] = [];
  if (e.durationMs !== undefined) parts.push(formatDuration(e.durationMs));
  if (e.rows !== undefined)
    parts.push(t(e.rows === 1 ? "{count} row" : "{count} rows", { count: formatCount(e.rows) }));
  if (e.affected !== undefined)
    parts.push(t("{count} affected", { count: formatCount(e.affected) }));
  return parts.join(" · ");
}

function copySql(sql: string, t: ReturnType<typeof useUiText>) {
  void writeClipboard(sql).then(
    () => toast.success(t("SQL copied")),
    (e: unknown) => toast.error(t("Could not copy"), { description: (e as Error).message }),
  );
}

/**
 * TablePlus's console log (⇧⌘C): the SQL the app ran, oldest first, filtered by category. Sticks
 * to the newest entry while scrolled to the bottom, like a terminal.
 */
export function ConsolePanel() {
  const t = useUiText();
  const entries = useConsoleStore((s) => s.entries);
  const filter = useConsoleStore((s) => s.filter);
  const setFilter = useConsoleStore((s) => s.setFilter);
  const clear = useConsoleStore((s) => s.clear);
  const close = useUiStore((s) => s.toggleConsole);
  const shown = useMemo(() => filterEntries(entries, filter), [entries, filter]);

  const scrollRef = useRef<HTMLDivElement>(null);
  const atBottom = useRef(true);
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && atBottom.current) el.scrollTop = el.scrollHeight;
  }, [shown]);

  const keys = shortcutFor("ui.toggle-console");

  return (
    <section aria-label={t("Console")} className="bg-surface flex h-full min-h-0 flex-col">
      <div className="border-border flex h-8 shrink-0 items-center gap-2 overflow-hidden border-b px-3 text-xs whitespace-nowrap">
        <SectionLabel as="span">{t("Console")}</SectionLabel>
        <Select
          value={filter}
          onValueChange={(v) => {
            atBottom.current = true;
            setFilter(v as ConsoleFilter);
          }}
        >
          <SelectTrigger
            size="sm"
            aria-label={t("Console filter")}
            className="w-auto min-w-32 gap-1 px-2 text-xs"
          >
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {CONSOLE_FILTERS.map((f) => (
              <SelectItem key={f} value={f} className="text-xs">
                {t(CONSOLE_FILTER_LABEL[f])}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <span className="text-muted-foreground tabular-nums">
          {t(shown.length === 1 ? "{count} entry" : "{count} entries", {
            count: formatCount(shown.length),
          })}
        </span>
        <span className="flex-1" />
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={clear}
          disabled={entries.length === 0}
          aria-label={t("Clear console")}
          title={t("Clear console")}
        >
          <Trash2 />
        </Button>
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={close}
          aria-label={t("Close console")}
          title={
            keys
              ? t("Close console ({shortcut})", { shortcut: formatCombo(keys) })
              : t("Close console")
          }
        >
          <X />
        </Button>
      </div>
      {shown.length === 0 ? (
        entries.length === 0 ? (
          <EmptyState
            title={t("Nothing logged yet")}
            description={t(
              "The SQL Tabler runs (browsing, edits, structure changes and the SQL editor) shows up here.",
            )}
          />
        ) : (
          <EmptyState
            title={t(filter === "meta" ? "No meta queries" : "No data queries")}
            description={t("Choose All queries to see every entry.")}
          />
        )
      ) : (
        <div
          ref={scrollRef}
          role="log"
          aria-label={t("Console entries")}
          aria-live="off"
          className="min-h-0 flex-1 overflow-auto"
          onScroll={(e) => {
            const el = e.currentTarget;
            atBottom.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
          }}
        >
          {shown.map((entry) => (
            <ConsoleRow key={entry.id} entry={entry} />
          ))}
        </div>
      )}
    </section>
  );
}

/** The entry's SQL with the editor's syntax colours (static spans, no editor). */
function HighlightedSql({ entry }: { entry: ConsoleEntry }) {
  const segments = useMemo(() => consoleSegments(entry.sql, entry.dialect), [entry]);
  return segments.map((s, i) =>
    s.cls ? (
      <span key={i} className={s.cls}>
        {s.text}
      </span>
    ) : (
      s.text
    ),
  );
}

const ConsoleRow = memo(function ConsoleRow({ entry }: { entry: ConsoleEntry }) {
  const t = useUiText();
  const [expanded, setExpanded] = useState(false);
  const long = entry.sql.length > LONG_CHARS || entry.sql.split("\n").length > LONG_LINES;
  const category = CATEGORY[entry.category];
  const source = [entry.connectionName, entry.database].filter(Boolean).join(" · ");
  const info = stats(entry, t);
  return (
    <div
      data-testid="console-entry"
      className="group/entry border-border hover:bg-row-hover border-b px-3 py-1.5"
    >
      <div className="text-muted-foreground flex h-5 items-center gap-2 text-xs">
        <time dateTime={new Date(entry.at).toISOString()} className="font-mono tabular-nums">
          {clockTime(entry.at)}
        </time>
        <span
          className={cn(
            "inline-flex h-4 items-center rounded-sm px-1 text-[10px] leading-none font-medium",
            category.className,
          )}
        >
          {t(category.label)}
        </span>
        {entry.label && <span className="font-mono">{entry.label}</span>}
        {source && <span className="min-w-0 truncate">{source}</span>}
        <span className="flex-1" />
        {info && <span className="shrink-0 tabular-nums">{info}</span>}
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label={t("Copy SQL")}
          title={t("Copy SQL")}
          className="size-5 opacity-0 group-hover/entry:opacity-100 focus-visible:opacity-100"
          onClick={() => copySql(entry.sql, t)}
        >
          <Copy />
        </Button>
      </div>
      <pre
        className={cn(
          "selectable font-mono text-xs break-words whitespace-pre-wrap",
          entry.meta && "text-muted-foreground italic",
          long && !expanded && "line-clamp-6",
        )}
      >
        {entry.meta ? entry.sql : <HighlightedSql entry={entry} />}
      </pre>
      {long && (
        <button
          type="button"
          className="text-muted-foreground hover:text-foreground text-xs transition-colors"
          onClick={() => setExpanded((v) => !v)}
        >
          {t(expanded ? "Show less" : "Show more")}
        </button>
      )}
      {entry.error && (
        <p className="selectable text-error mt-0.5 font-mono text-xs break-words whitespace-pre-wrap">
          {entry.error}
        </p>
      )}
    </div>
  );
});
