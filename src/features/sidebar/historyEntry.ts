import { useSyncExternalStore } from "react";
import { toast } from "sonner";
import { timeOfDay } from "@/features/editor/historyGroups";
import { relativeTime } from "@/lib/format/time";
import { toIpcError, type HistoryEntry } from "@/lib/ipc";

/** The connection and database where the history action would run. */
export interface HistoryScope {
  profileId: string;
  connectionName: string;
  database: string | null;
}

export function isForeignHistoryEntry(entry: HistoryEntry, scope: HistoryScope): boolean {
  if (entry.profileId !== scope.profileId) return true;
  return Boolean(entry.database && scope.database && entry.database !== scope.database);
}

export function reportForeignHistoryEntry(entry: HistoryEntry, scope: HistoryScope): void {
  const source = entry.database
    ? `${entry.connectionName} / ${entry.database}`
    : entry.connectionName;
  const target = scope.database
    ? `${scope.connectionName} / ${scope.database}`
    : scope.connectionName;
  toast.message(`Inserted without running: it ran on ${source}`, {
    description: `This tab is connected to ${target}.`,
  });
}

/**
 * When an entry ran: relative within the last day ("just now", "5 min ago", "3 h ago"), else the
 * time of day (its day header gives the date).
 */
export function entryTime(iso: string, now: Date = new Date()): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  if (now.getTime() - at.getTime() < 86_400_000) return relativeTime(iso, now);
  return timeOfDay(iso).slice(0, 5);
}

/** Tooltip of a history row: the SQL (capped), when and where it ran, and its error. */
export function entryTitle(e: HistoryEntry): string {
  const sql = e.sql.length > 600 ? `${e.sql.slice(0, 600)}…` : e.sql;
  const where = e.database ? `${e.connectionName} / ${e.database}` : e.connectionName;
  const lines = [sql, "", `${new Date(e.startedAt).toLocaleString()} · ${where}`];
  if (!e.success && e.error) lines.push(e.error);
  return lines.join("\n");
}

/** History search options (TablePlus b818): Match Case, Whole Word, Regex. */
export interface HistorySearchOptions {
  matchCase: boolean;
  wholeWord: boolean;
  regex: boolean;
}

export const NO_SEARCH_OPTIONS: HistorySearchOptions = {
  matchCase: false,
  wholeWord: false,
  regex: false,
};

/** localStorage: the search options, shared by the History pane and the History sheet. */
export const HISTORY_SEARCH_OPTIONS_KEY = "tabler.history.searchOptions";

let storedOptions: string | null = null;
let optionsSnapshot = NO_SEARCH_OPTIONS;
const optionListeners = new Set<() => void>();

function readHistorySearchOptions(): HistorySearchOptions {
  let raw: string | null;
  try {
    raw = localStorage.getItem(HISTORY_SEARCH_OPTIONS_KEY);
  } catch {
    return optionsSnapshot;
  }
  if (raw === storedOptions) return optionsSnapshot;
  storedOptions = raw;
  try {
    const options = JSON.parse(raw ?? "null") as Partial<HistorySearchOptions> | null;
    optionsSnapshot = {
      matchCase: options?.matchCase === true,
      wholeWord: options?.wholeWord === true,
      regex: options?.regex === true,
    };
  } catch {
    optionsSnapshot = NO_SEARCH_OPTIONS;
  }
  return optionsSnapshot;
}

function subscribeHistorySearchOptions(onChange: () => void): () => void {
  optionListeners.add(onChange);
  const onStorage = (event: StorageEvent) => {
    if (event.key === HISTORY_SEARCH_OPTIONS_KEY || event.key === null) onChange();
  };
  window.addEventListener("storage", onStorage);
  return () => {
    optionListeners.delete(onChange);
    window.removeEventListener("storage", onStorage);
  };
}

export function useHistorySearchOptions(): HistorySearchOptions {
  return useSyncExternalStore(subscribeHistorySearchOptions, readHistorySearchOptions);
}

export function writeHistorySearchOptions(patch: Partial<HistorySearchOptions>): void {
  optionsSnapshot = { ...readHistorySearchOptions(), ...patch };
  try {
    const raw = JSON.stringify(optionsSnapshot);
    localStorage.setItem(HISTORY_SEARCH_OPTIONS_KEY, raw);
    storedOptions = raw;
  } catch {
    // The open history views can still share these options in memory.
  }
  optionListeners.forEach((notify) => notify());
}

/** Whether an entry came from an MCP client (`source` is "mcp"): its row carries a badge. */
export function isMcpEntry(e: Pick<HistoryEntry, "source">): boolean {
  return e.source === "mcp";
}

/** Filter literal searches while the debounced request is in flight. Rust owns regex matching. */
export function historyMatcher(
  term: string,
  o: HistorySearchOptions,
): ((sql: string) => boolean) | null | "backend" {
  if (!term) return null;
  if (o.regex) return "backend";
  if (!o.matchCase && !o.wholeWord) {
    const needle = term.toLowerCase();
    return (sql) => sql.toLowerCase().includes(needle);
  }
  let body = term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (o.wholeWord) body = `\\b(?:${body})\\b`;
  const re = new RegExp(body, o.matchCase ? "u" : "iu");
  return (sql) => re.test(sql);
}

export function isInvalidHistoryRegex(error: unknown): boolean {
  const { code, message } = toIpcError(error);
  return code === "INVALID_INPUT" && message.startsWith("invalid regular expression:");
}

/** Several entries copied at once: each statement on its own line(s), `;`-terminated. */
export function entriesSql(entries: readonly Pick<HistoryEntry, "sql">[]): string {
  return entries.map((e) => e.sql.trim().replace(/;?$/, ";")).join("\n");
}

/** `n` years before `now` (the "Keep history for" cutoff). */
export function yearsAgo(n: number, now: Date = new Date()): Date {
  const d = new Date(now);
  d.setFullYear(d.getFullYear() - n);
  return d;
}
