import {
  AArrowDown,
  AArrowUp,
  Activity,
  AppWindow,
  ArrowLeft,
  ArrowLeftToLine,
  ArrowRight,
  ArrowRightToLine,
  ArrowUpRight,
  BookmarkPlus,
  Cable,
  Check,
  ChevronLeft,
  ChevronRight,
  ChevronsLeft,
  ChevronsRight,
  CircleDashed,
  CircleDot,
  CircleMinus,
  CirclePlay,
  CircleSlash2,
  ClipboardPaste,
  ClipboardType,
  Columns2,
  Columns3Cog,
  Copy,
  CopyPlus,
  ArchiveRestore,
  Database,
  DatabaseBackup,
  DatabaseZap,
  Eraser,
  Eye,
  FileCode,
  FileCode2,
  FileDown,
  FileJson,
  FileUp,
  FileSearch,
  FoldVertical,
  FolderOpen,
  Funnel,
  Gauge,
  Network,
  History,
  LayoutGrid,
  ListPlus,
  ListTree,
  ListX,
  LockKeyhole,
  PanelBottom,
  PanelLeft,
  PanelRight,
  PanelRightOpen,
  PencilLine,
  Play,
  Plug,
  PlugZap,
  Plus,
  Puzzle,
  Redo2,
  RefreshCw,
  RotateCcw,
  RotateCw,
  Save,
  SaveAll,
  ScrollText,
  Search,
  Settings,
  Sigma,
  Square,
  SquareSplitHorizontal,
  SquareSlash,
  CornerDownLeft,
  MessageSquareCode,
  SquareArrowLeft,
  SquareArrowRight,
  SquareChevronRight,
  SquareFunction,
  Sparkles,
  Table2,
  TableProperties,
  TextAlignStart,
  Trash2,
  Undo2,
  Unplug,
  UserCog,
  WandSparkles,
  Workflow,
  X,
  type LucideIcon,
} from "lucide-react";
import { databaseLabel } from "@/app/connectionLabels";
import type { PendingFileConnectionChoice } from "@/features/deeplink/store";
import type { ImportKind } from "@/features/import/store";
import type {
  ConnectionInfo,
  ConnectionProfile,
  ConnectionTag,
  DatabaseInfo,
  Driver,
  RoutineKind,
  RoutineSummary,
  SavedQuery,
  SchemaInfo,
  TableKind,
  TableSummary,
} from "@/lib/ipc";
import type { ShortcutDef } from "@/lib/keys/keymap";
import type { OpenTableOptions, Tab, TabKind } from "@/stores/tabs";
import type { ActionId } from "./actions";
import {
  fuzzyMatch,
  isWordStart,
  normalizeQuery,
  STRICT_TIER_RANK,
  strictMatch,
  type MatchRange,
} from "./fuzzy";

export type PaletteGroupId =
  "tables" | "routines" | "tabs" | "queries" | "schemas" | "databases" | "connections" | "actions";
/**
 * Grouped sections (⌘K, ⇧⌘K) use their group's id; Open Anything (⌘P) shows one flat list of
 * database objects, or of commands once the query starts with `>`.
 */
export type PaletteSectionId = PaletteGroupId | "objects" | "commands" | "more";

/** Group order: of the narrowed lists' sections, and the last tie-break of Open Anything. */
export const GROUP_ORDER: readonly PaletteGroupId[] = [
  "tables",
  "routines",
  "tabs",
  "queries",
  "schemas",
  "databases",
  "connections",
  "actions",
];

/** What Open Anything lists without the `>` prefix. */
export const OBJECT_GROUPS: readonly PaletteGroupId[] = [
  "tables",
  "routines",
  "tabs",
  "queries",
  "schemas",
  "databases",
  "connections",
];

/** Heading of the commands that Open Anything lists after its objects. */
export const COMMANDS_HEADING = "Commands";

export const SECTION_HEADINGS: Record<PaletteGroupId, string> = {
  tables: "Tables",
  routines: "Functions",
  tabs: "Open tabs",
  queries: "Queries",
  schemas: "Schemas",
  databases: "Databases",
  connections: "Connections",
  actions: "Actions",
};

/** Large schemas can have thousands of tables; only this many are rendered per query. */
export const TABLE_LIMIT = 200;
/** Open Anything's trailing "Commands" section: shortest query that searches commands, … */
export const COMMAND_HITS_MIN_QUERY = 2;
/** … and how many matching commands it shows (`>` lists them all). */
export const COMMAND_HITS_LIMIT = 5;
/** Recently used items listed first while the query is empty. */
export const RECENT_LIMIT = 5;
/** Open Anything lists commands (keymap actions, palette commands) after this prefix. */
export const COMMAND_PREFIX = ">";

export type PaletteIcon =
  | { type: "table"; kind: TableKind }
  | { type: "tab"; kind: TabKind }
  | { type: "connection"; color: string | null; driver: Driver }
  | { type: "database" }
  | { type: "schema" }
  | { type: "action"; icon: LucideIcon };

export interface PaletteItem {
  /** Stable unique id: the cmdk value and the MRU key. */
  key: string;
  group: PaletteGroupId;
  label: string;
  /** Muted text after the label; searched too, with a lower weight than the label. */
  detail?: string;
  /** Extra search terms that are not displayed. */
  keywords?: string[];
  /**
   * Hidden terms that match only when the whole query equals one of them (e.g. "view" lists the
   * views). Shared by many items, so a partial query must not pull them all in.
   */
  tags?: string[];
  /** A connection's environment tag, shown as a pill after the label. */
  tag?: ConnectionTag;
  /** A read-only connection: shown with a lock. */
  readOnly?: boolean;
  /** Right-aligned muted text (row estimate, connection name, …). */
  meta?: string;
  /** What the object is ("table", "view", "schema", …), shown on the right in Open Anything. */
  kind?: string;
  /** Keyboard shortcut rendered with <Kbd>. */
  combo?: string;
  icon: PaletteIcon;
  /** Shows the "unsaved changes" dot (table tabs with staged edits). */
  dirty?: boolean;
  /** The item reflects the current state (active tab, active connection, current theme). */
  current?: boolean;
  /** Visible as status only until its operation settles. */
  disabled?: boolean;
  /** Revalidates a displayed destination before closing the palette. */
  destinationAvailable?: () => boolean;
  /** May return a promise; rejections surface as a toast. */
  run: (choice?: PendingFileConnectionChoice | null) => unknown;
  /** Takes the waiting SQL files at selection time, before the picker closes. */
  acceptsWaitingSqlFiles?: boolean;
  /** What ↩ does, shown in the footer ("Open", "Connect", "Run", …). */
  verb: string;
  /** ⌘↩ / ⌘-click alternative, e.g. open a table in a new tab instead of the preview tab. */
  runAlt?: () => unknown;
  altLabel?: string;
  /**
   * Never recorded as recently used nor listed first as recent (destructive commands such as
   * Disconnect, database switches) so it never becomes the default ↩ target of an empty query.
   */
  noRecent?: boolean;
  /** Runs with the palette left open ("Load All Schemas": the list grows in place). */
  keepOpen?: boolean;
  /** Right-click menu of the row (⌘K database list). */
  menu?: PaletteMenuEntry[];
}

/** One entry of a row's right-click menu. */
export interface PaletteMenuEntry {
  label: string;
  run: () => unknown;
  destructive?: boolean;
  disabled?: boolean;
  /** Draws a separator above the entry. */
  separated?: boolean;
  /** Runs with the palette left open (Copy Name). */
  keepOpen?: boolean;
}

export interface RankedItem {
  item: PaletteItem;
  /** Highlight ranges within `item.label`. */
  ranges: MatchRange[];
}

export interface PaletteSection {
  id: PaletteSectionId;
  /** Group heading; Open Anything's flat lists have none. */
  heading?: string;
  items: RankedItem[];
  /** Matches that were cut off by the section limit. */
  more: number;
  /** What is still loading ("tables", "databases"…): a placeholder row follows the items. */
  loading?: string;
  /** Rows show their kind on the right instead of their detail (Open Anything's objects). */
  showKind?: boolean;
}

// ---- matching & ranking ------------------------------------------------------

/** Detail/keyword hits rank below label hits and highlight nothing. */
const SECONDARY_WEIGHT = 0.5;
const SECONDARY_PENALTY = 10;
/** A tag hit scores like a plain prefix match of the same length. */
const SCORE_PER_TAG_CHAR = 2;

/**
 * Hidden or secondary text only counts when every matched run starts a word ("dark" in "dark
 * mode", "lp" in "Local Postgres"), so short queries do not pull in noise through keywords.
 */
function wordStartScore(query: string, text: string): number | null {
  const m = fuzzyMatch(query, text);
  if (!m || !m.ranges.every(([start]) => isWordStart(text, start))) return null;
  return m.score;
}

/** Loose (subsequence) match of the narrowed lists (⌘K, ⇧⌘K). */
export function matchItem(
  query: string,
  item: PaletteItem,
): { score: number; ranges: MatchRange[] } | null {
  const label = fuzzyMatch(query, item.label);
  if (label) return label;
  let best: number | null = null;
  for (const text of [item.detail, ...(item.keywords ?? [])]) {
    if (!text) continue;
    const score = wordStartScore(query, text);
    if (score !== null && (best === null || score > best)) best = score;
  }
  if (best === null) {
    const q = normalizeQuery(query);
    if (!item.tags?.some((tag) => normalizeQuery(tag) === q)) return null;
    best = q.length * SCORE_PER_TAG_CHAR;
  }
  return { score: best * SECONDARY_WEIGHT - SECONDARY_PENALTY, ranges: [] };
}

/**
 * Filters and orders one group. With an empty query the natural order is kept; otherwise matches
 * are sorted by score, ties broken by recency (MRU) and then by the natural order.
 */
export function rankItems(
  items: readonly PaletteItem[],
  query: string,
  mru: readonly string[] = [],
  limit: number = Infinity,
): { items: RankedItem[]; more: number } {
  if (normalizeQuery(query) === "") {
    const shown = items.slice(0, limit).map((item) => ({ item, ranges: [] }));
    return { items: shown, more: Math.max(0, items.length - shown.length) };
  }
  const recency = new Map(mru.map((k, i) => [k, i]));
  const matched: Array<RankedItem & { score: number; index: number }> = [];
  items.forEach((item, index) => {
    const m = matchItem(query, item);
    if (m) matched.push({ item, ranges: m.ranges, score: m.score, index });
  });
  matched.sort(
    (a, b) =>
      b.score - a.score ||
      (recency.get(a.item.key) ?? Infinity) - (recency.get(b.item.key) ?? Infinity) ||
      a.index - b.index,
  );
  const shown = matched.slice(0, limit).map(({ item, ranges }) => ({ item, ranges }));
  return { items: shown, more: matched.length - shown.length };
}

/** Label hits of a strict match rank by tier; these rank below every label hit. */
const SECONDARY_RANK = 0.5;
const TAG_RANK = 0.25;

/**
 * Strict match of Open Anything: the label must match by prefix, word starts or as a contiguous
 * substring (see `strictMatch`). With `secondary` (commands), detail and keyword hits that start
 * words count too, below every label hit; `details: false` leaves the detail out (a command's
 * detail is the connection or schema it acts on, not what it does). A whole-query tag hit ("view",
 * "schema") ranks last.
 */
export function matchItemStrict(
  query: string,
  item: PaletteItem,
  { secondary = false, details = true }: { secondary?: boolean; details?: boolean } = {},
): { rank: number; ranges: MatchRange[] } | null {
  const label = strictMatch(query, item.label);
  if (label) return { rank: STRICT_TIER_RANK[label.tier], ranges: label.ranges };
  if (secondary) {
    for (const text of [details ? item.detail : undefined, ...(item.keywords ?? [])]) {
      if (!text) continue;
      const m = strictMatch(query, text);
      if (m && m.tier !== "substring") return { rank: SECONDARY_RANK, ranges: [] };
    }
  }
  const q = normalizeQuery(query);
  if (item.tags?.some((tag) => normalizeQuery(tag) === q)) return { rank: TAG_RANK, ranges: [] };
  return null;
}

const collator = new Intl.Collator(undefined, { sensitivity: "base", numeric: true });
const groupIndex = (g: PaletteGroupId) => GROUP_ORDER.indexOf(g);

/** Alphabetical by label, then by group (a table before its open tab), then natural order. */
function compareLabels(
  a: { item: PaletteItem; index: number },
  b: { item: PaletteItem; index: number },
): number {
  return (
    collator.compare(a.item.label, b.item.label) ||
    groupIndex(a.item.group) - groupIndex(b.item.group) ||
    a.index - b.index
  );
}

function capped(
  items: readonly RankedItem[],
  limit: number,
): { items: RankedItem[]; more: number } {
  const shown = items.slice(0, limit);
  return { items: shown, more: items.length - shown.length };
}

/**
 * One flat list for a query: strict matches ordered by tier (exact > prefix > word starts >
 * contiguous), ties broken by recency (MRU), then alphabetically.
 */
export function rankStrict(
  items: readonly PaletteItem[],
  query: string,
  {
    mru = [],
    limit = Infinity,
    secondary = false,
    details = true,
  }: { mru?: readonly string[]; limit?: number; secondary?: boolean; details?: boolean } = {},
): { items: RankedItem[]; more: number } {
  const recency = new Map(mru.map((k, i) => [k, i]));
  const matched: Array<RankedItem & { rank: number; index: number }> = [];
  items.forEach((item, index) => {
    const m = matchItemStrict(query, item, { secondary, details });
    if (m) matched.push({ item, ranges: m.ranges, rank: m.rank, index });
  });
  matched.sort(
    (a, b) =>
      b.rank - a.rank ||
      (recency.get(a.item.key) ?? Infinity) - (recency.get(b.item.key) ?? Infinity) ||
      compareLabels(a, b),
  );
  return capped(
    matched.map(({ item, ranges }) => ({ item, ranges })),
    limit,
  );
}

/**
 * The list of an empty query: up to `recentLimit` recently used items first (MRU order), then the
 * rest alphabetically. `noRecent` items (Disconnect, database switches) come last, so they are
 * never the default ↩ target.
 */
export function browseOrder(
  items: readonly PaletteItem[],
  { mru = [], recentLimit = RECENT_LIMIT }: { mru?: readonly string[]; recentLimit?: number } = {},
): PaletteItem[] {
  const byKey = new Map(items.map((item) => [item.key, item]));
  const recent: PaletteItem[] = [];
  for (const key of mru) {
    if (recent.length >= recentLimit) break;
    const item = byKey.get(key);
    if (item && !item.noRecent) recent.push(item);
  }
  const taken = new Set(recent);
  const rest = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => !taken.has(item))
    .sort(
      (a, b) =>
        Number(a.item.noRecent ?? false) - Number(b.item.noRecent ?? false) || compareLabels(a, b),
    )
    .map(({ item }) => item);
  return [...recent, ...rest];
}

/** True when Open Anything's query asks for commands (`>` first, like VS Code). */
export function isCommandQuery(query: string): boolean {
  return query.trimStart().startsWith(COMMAND_PREFIX);
}

/** The part of a command query after the `>` prefix. */
export function commandQuery(query: string): string {
  return query.trimStart().slice(COMMAND_PREFIX.length);
}

/**
 * Inline completion: the part of `label` that follows `query` when the query is a
 * (case-insensitive) prefix of it; empty otherwise.
 */
export function completionOf(query: string, label: string): string {
  if (query === "" || query.length >= label.length || isCommandQuery(query)) return "";
  return label.toLowerCase().startsWith(query.toLowerCase()) ? label.slice(query.length) : "";
}

export interface OpenAnythingOptions {
  mru?: readonly string[];
  /** Groups listed while the query is empty: the active connection's tables (or connections). */
  browse?: readonly PaletteGroupId[];
  /** Groups still loading: a placeholder row follows the list while one of them is listed. */
  loading?: readonly PaletteGroupId[];
  limit?: number;
  recentLimit?: number;
}

/**
 * Open Anything (⌘P), like TablePlus: one flat list without headings.
 * - Empty query: the `browse` groups (the current schema's tables, views…), recently opened ones
 *   first, then alphabetically.
 * - A query: tables, open tabs, schemas, databases and connections in one strictly ranked list,
 *   then (TablePlus b676: Open Anything also searches app features) a "Commands" section with
 *   the few commands matching it (from two characters on, each with its shortcut).
 * - `>` first: the commands (keymap actions and palette commands) matching the rest, all of them
 *   (`>` alone lists every command).
 */
export function buildOpenAnything(
  groups: Partial<Record<PaletteGroupId, readonly PaletteItem[]>>,
  query: string,
  {
    mru = [],
    browse = ["tables"],
    loading = [],
    limit = TABLE_LIMIT,
    recentLimit = RECENT_LIMIT,
  }: OpenAnythingOptions = {},
): PaletteSection[] {
  const gather = (ids: readonly PaletteGroupId[]) => ids.flatMap((g) => groups[g] ?? []);

  if (isCommandQuery(query)) {
    const rest = commandQuery(query);
    const actions = gather(["actions"]);
    const ranked =
      normalizeQuery(rest) === ""
        ? capped(
            browseOrder(actions, { mru, recentLimit }).map((item) => ({ item, ranges: [] })),
            Infinity,
          )
        : rankStrict(actions, rest, { mru, secondary: true });
    return ranked.items.length > 0 ? [{ id: "commands", ...ranked }] : [];
  }

  const empty = normalizeQuery(query) === "";
  const listed = empty ? browse : OBJECT_GROUPS;
  const pending = listed.find((g) => loading.includes(g));
  const ranked = empty
    ? capped(
        browseOrder(gather(listed), { mru, recentLimit }).map((item) => ({ item, ranges: [] })),
        limit,
      )
    : rankStrict(gather(listed), query, { mru, limit });
  const sections: PaletteSection[] = [];
  if (ranked.items.length > 0 || pending !== undefined)
    sections.push({
      id: "objects",
      ...ranked,
      showKind: true,
      ...(pending !== undefined ? { loading: pending } : {}),
    });
  // Features and commands match too, after the objects (never before a table of that name). Not
  // through their detail: "pos" (for posts) must not list every command of "Local Postgres".
  if (!empty && normalizeQuery(query).length >= COMMAND_HITS_MIN_QUERY) {
    const commands = rankStrict(gather(["actions"]), query, {
      mru,
      limit: COMMAND_HITS_LIMIT,
      secondary: true,
      details: false,
    });
    if (commands.items.length > 0)
      sections.push({ id: "commands", heading: COMMANDS_HEADING, ...commands });
  }
  return sections;
}

export interface BuildSectionsOptions {
  mru?: readonly string[];
  limits?: Partial<Record<PaletteGroupId, number>>;
  /** Group order; defaults to `GROUP_ORDER`. */
  order?: readonly PaletteGroupId[];
  /** Groups still loading: an empty one becomes a `loading` section in its place. */
  loading?: readonly PaletteGroupId[];
}

/** Builds the headed sections of the narrowed lists (⌘K, ⇧⌘K) in the given group order. */
export function buildSections(
  groups: Partial<Record<PaletteGroupId, readonly PaletteItem[]>>,
  query: string,
  {
    mru = [],
    limits = { tables: TABLE_LIMIT },
    order = GROUP_ORDER,
    loading = [],
  }: BuildSectionsOptions = {},
): PaletteSection[] {
  const sections: PaletteSection[] = [];
  for (const g of order) {
    const ranked = rankItems(groups[g] ?? [], query, mru, limits[g] ?? Infinity);
    const heading = SECTION_HEADINGS[g];
    if (ranked.items.length > 0) sections.push({ id: g, heading, ...ranked });
    else if (loading.includes(g))
      sections.push({ id: g, heading, items: [], more: 0, loading: heading.toLowerCase() });
  }
  return sections;
}

/** Flattened item order as rendered, used to resolve the selected key. */
export function flattenSections(sections: readonly PaletteSection[]): PaletteItem[] {
  return sections.flatMap((s) => s.items.map((r) => r.item));
}

// ---- builders ---------------------------------------------------------------

/** Encodes user-controlled parts so keys never carry whitespace (cmdk trims values). */
const enc = (s: string | null | undefined) => encodeURIComponent(s ?? "");

export function tableItemKey(profileId: string, table: { schema: string | null; name: string }) {
  return `table:${enc(profileId)}:${enc(table.schema)}:${enc(table.name)}`;
}

function formatEstimate(n: number | null): string | undefined {
  if (n === null || n < 0) return undefined;
  const text = new Intl.NumberFormat(undefined, {
    notation: n >= 10_000 ? "compact" : "standard",
    maximumFractionDigits: 1,
  }).format(n);
  return n > 1000 ? `~${text}` : text;
}

/** Typing a whole kind ("view", "materialized view", "table") lists the relations of that kind. */
const KIND_TAGS: Record<TableKind, string[]> = {
  table: ["table"],
  partitioned: ["table", "partitioned", "partitioned table"],
  foreignTable: ["table", "foreign", "foreign table"],
  view: ["view"],
  systemView: ["view", "system view"],
  materializedView: ["view", "materialized view", "matview"],
};

/** The kind shown on the right of a relation in Open Anything. */
export const TABLE_KIND_LABELS: Record<TableKind, string> = {
  table: "table",
  partitioned: "partitioned table",
  foreignTable: "foreign table",
  view: "view",
  systemView: "system view",
  materializedView: "materialized view",
};

/**
 * Whether Search in Database… shows each object's schema. PostgreSQL and SQLite always do; MySQL
 * lists the objects of the default database only, or of every database when the connection has
 * none, so its rows show the database once the result spans more than one (two `users` tables
 * of different databases must be told apart).
 */
export function showSchemaInObjects(
  driver: string | null,
  objects: readonly { schema: string | null }[],
): boolean {
  return driver !== "mysql" || new Set(objects.map((o) => o.schema)).size > 1;
}

/**
 * ↩ shows the table in the connection's preview tab, like a single click in the sidebar
 * (TablePlus Open Anything; the table's own tab when it is open); ⌘↩ / ⌘-click opens it in a new
 * tab of its own every time. The structure is one ⌃⌘] away once the table shows.
 */
export function tableItems(
  tables: readonly TableSummary[],
  ctx: {
    profileId: string;
    open: (table: TableSummary, options: OpenTableOptions) => boolean | void;
    /** Several schemas are listed: each row shows its schema instead of the row estimate. */
    showSchema?: boolean;
  },
): PaletteItem[] {
  return tables.map((t) => ({
    key: tableItemKey(ctx.profileId, t),
    group: "tables",
    label: t.name,
    tags: KIND_TAGS[t.kind],
    meta: ctx.showSchema ? (t.schema ?? undefined) : formatEstimate(t.rowEstimate),
    kind: TABLE_KIND_LABELS[t.kind],
    icon: { type: "table", kind: t.kind },
    run: () => ctx.open(t, { preview: true }),
    verb: "Open",
    // Always another tab, even when the table is open already (one table, several tabs).
    runAlt: () => ctx.open(t, { preview: false, newTab: true }),
    altLabel: "New tab",
  }));
}

const ROUTINE_ICONS: Record<RoutineKind, LucideIcon> = {
  function: SquareFunction,
  procedure: Workflow,
  aggregate: Sigma,
  window: SquareFunction,
};

const ROUTINE_KIND_LABELS: Record<RoutineKind, string> = {
  function: "function",
  procedure: "procedure",
  aggregate: "aggregate function",
  window: "window function",
};

/**
 * The schema's functions and procedures (TablePlus Open Anything lists them next to the tables).
 * ↩ opens the definition in a new SQL tab, as a click in the sidebar's Functions section does.
 */
export function routineItems(
  routines: readonly RoutineSummary[],
  ctx: {
    profileId: string;
    open: (routine: RoutineSummary) => unknown;
    /** Several schemas are listed: each row shows its schema. */
    showSchema?: boolean;
  },
): PaletteItem[] {
  return routines.map((r) => ({
    key: `routine:${enc(ctx.profileId)}:${enc(r.schema)}:${enc(r.name)}:${enc(r.identityArguments)}`,
    group: "routines",
    label: r.name,
    detail: r.identityArguments || undefined,
    ...(ctx.showSchema && r.schema ? { meta: r.schema } : {}),
    tags: r.kind === "procedure" ? ["procedure", "routine"] : ["function", "routine"],
    kind: ROUTINE_KIND_LABELS[r.kind],
    icon: { type: "action", icon: ROUTINE_ICONS[r.kind] },
    run: () => ctx.open(r),
    verb: "Open",
  }));
}

/**
 * Saved queries of the Queries pane (TablePlus b388: Open Anything searches "Queries"). ↩ opens
 * the query in a new SQL tab; ⌘↩ opens and runs it. The binding keyword is searchable.
 */
export function savedQueryItems(
  queries: readonly SavedQuery[],
  ctx: { open: (query: SavedQuery) => unknown; run: (query: SavedQuery) => unknown },
): PaletteItem[] {
  return queries.map((q) => ({
    key: `query:${enc(q.id)}`,
    group: "queries",
    label: q.name,
    detail: q.keyword ?? undefined,
    keywords: q.keyword ? [q.keyword] : undefined,
    tags: ["query", "queries"],
    kind: "query",
    icon: { type: "action", icon: FileCode },
    run: () => ctx.open(q),
    verb: "Open",
    runAlt: () => ctx.run(q),
    altLabel: "Run",
  }));
}

/**
 * What an open tab's right-hand meta names its connection: the connection's name, or
 * "name / database" when more than one workspace of that profile is open (tabs of different
 * databases of one server would look alike). Empty when only one connection is open.
 */
export function tabConnectionLabels(
  conns: readonly Pick<
    ConnectionInfo,
    "connectionId" | "profileId" | "name" | "driver" | "currentDatabase"
  >[],
): Map<string, string> {
  const perProfile = new Map<string, number>();
  for (const c of conns) perProfile.set(c.profileId, (perProfile.get(c.profileId) ?? 0) + 1);
  const labels = new Map<string, string>();
  if (conns.length < 2) return labels;
  for (const c of conns) {
    const database = (perProfile.get(c.profileId) ?? 0) > 1 ? databaseLabel(c) : "";
    labels.set(c.connectionId, database ? `${c.name} / ${database}` : c.name);
  }
  return labels;
}

export function tabItems(
  tabs: readonly Tab[],
  ctx: {
    activeId: string | null;
    isDirty?: (tab: Tab) => boolean;
    /** Connection name for the right-hand meta; omitted when only one connection is open. */
    connectionName?: (connectionId: string) => string | null;
    activate: (tab: Tab) => boolean;
  },
): PaletteItem[] {
  return tabs.map((tab) => ({
    key: `tab:${tab.id}`,
    group: "tabs",
    label: tab.title,
    meta: ctx.connectionName?.(tab.connectionId) ?? undefined,
    kind: "tab",
    // The icon tells data, structure and query tabs apart.
    icon: { type: "tab", kind: tab.kind },
    dirty: ctx.isDirty?.(tab) ?? false,
    current: tab.id === ctx.activeId,
    run: () => ctx.activate(tab),
    verb: "Switch to tab",
  }));
}

export function connectionItems(
  profiles: readonly ConnectionProfile[],
  ctx: {
    /** profileId → open connectionId */
    openByProfile: ReadonlyMap<string, string>;
    /** Profiles with a connect in flight. */
    connecting?: ReadonlySet<string>;
    /** A profile with open workspaces, all switching database or disconnecting. */
    transitioning?: ReadonlyMap<string, string>;
    activeConnectionId: string | null;
    summary: (p: ConnectionProfile, connectionId: string | null) => string;
    connect: (p: ConnectionProfile, choice?: PendingFileConnectionChoice | null) => void;
    switchTo: (connectionId: string, choice?: PendingFileConnectionChoice | null) => boolean;
    switchDestinationAvailable?: (connectionId: string) => boolean;
    /** The row's right-click menu (Open in New Window). */
    menu?: (p: ConnectionProfile) => PaletteMenuEntry[];
  },
): PaletteItem[] {
  return profiles.map((p) => {
    const connectionId = ctx.openByProfile.get(p.id) ?? null;
    const active = connectionId !== null && connectionId === ctx.activeConnectionId;
    const pending =
      ctx.transitioning?.get(p.id) ?? (ctx.connecting?.has(p.id) ? "Connecting…" : null);
    const base = {
      key: `conn:${enc(p.id)}`,
      group: "connections",
      label: p.name,
      detail: ctx.summary(p, connectionId) || undefined,
      keywords: [p.driver, p.group ?? "", p.database ?? "", p.host ?? ""].filter(Boolean),
      kind: "connection",
      ...(p.options.tag ? { tag: p.options.tag } : {}),
      ...(p.options.readOnly ? { readOnly: true } : {}),
      icon: { type: "connection", color: p.color, driver: p.driver },
      ...(ctx.menu ? { menu: ctx.menu(p) } : {}),
    } satisfies Partial<PaletteItem>;
    if (connectionId)
      return {
        ...base,
        meta: active ? undefined : "Connected",
        current: active,
        acceptsWaitingSqlFiles: true,
        ...(ctx.switchDestinationAvailable && {
          destinationAvailable: () => ctx.switchDestinationAvailable!(connectionId),
        }),
        run: (choice) =>
          choice === undefined ? ctx.switchTo(connectionId) : ctx.switchTo(connectionId, choice),
        verb: "Switch",
      };
    // Already on its way: a second connect would open a duplicate session.
    if (pending)
      return {
        ...base,
        meta: pending,
        disabled: true,
        run: () => false,
        verb: pending,
      };
    return {
      ...base,
      acceptsWaitingSqlFiles: true,
      run: (choice) => (choice === undefined ? ctx.connect(p) : ctx.connect(p, choice)),
      verb: "Connect",
    };
  });
}

/** Typing the whole word lists every schema / database. */
const SCHEMA_TAGS = ["schema", "schemas", "switch schema"];
const DATABASE_TAGS = ["database", "databases", "db", "switch database"];

/** PostgreSQL schemas / SQLite attached databases of the active connection. */
export function schemaItems(
  schemas: readonly SchemaInfo[],
  ctx: {
    profileId: string;
    /** Database the schemas belong to (part of the MRU key). */
    database: string | null;
    current: string | null;
    select: (schema: string) => void;
    /** The row's right-click menu. */
    menu?: (schema: string) => PaletteMenuEntry[];
  },
): PaletteItem[] {
  return schemas.map((s) => ({
    key: `schema:${enc(ctx.profileId)}:${enc(ctx.database)}:${enc(s.name)}`,
    group: "schemas",
    label: s.name,
    tags: SCHEMA_TAGS,
    meta: s.isDefault ? "default" : undefined,
    kind: "schema",
    icon: { type: "schema" },
    current: s.name === ctx.current,
    run: () => ctx.select(s.name),
    verb: "Switch",
    ...(ctx.menu ? { menu: ctx.menu(s.name) } : {}),
  }));
}

/** Databases of the active connection's server (PostgreSQL, MySQL). */
export function databaseItems(
  databases: readonly DatabaseInfo[],
  ctx: {
    profileId: string;
    /** The connection's current database (`isCurrent` of the list may lag behind a switch). */
    current: string | null;
    /** Database a switch is on its way to. */
    switching?: string | null;
    switchTo: (database: string) => unknown;
    /** The row's right-click menu. */
    menu?: (database: string, current: boolean) => PaletteMenuEntry[];
  },
): PaletteItem[] {
  return databases.map((d) => {
    const current = ctx.current !== null ? d.name === ctx.current : d.isCurrent;
    return {
      key: `db:${enc(ctx.profileId)}:${enc(d.name)}`,
      group: "databases",
      label: d.name,
      tags: DATABASE_TAGS,
      meta: d.name === ctx.switching ? "Switching…" : undefined,
      kind: "database",
      icon: { type: "database" },
      current,
      run: () => ctx.switchTo(d.name),
      verb: "Open",
      // Switching closes every tab of the connection: never the ↩ default of an empty query.
      noRecent: true,
      ...(ctx.menu ? { menu: ctx.menu(d.name, current) } : {}),
    };
  });
}

/**
 * Lazy load (TablePlus #3309): Open Anything searches only the loaded schemas; this row, listed
 * after the results, loads the `notLoaded` others (the palette stays open and the list grows).
 */
export function loadAllSchemasItem(ctx: {
  profileId: string;
  notLoaded: number;
  run: () => unknown;
}): PaletteItem {
  return {
    key: `schemas-load-all:${enc(ctx.profileId)}`,
    group: "schemas",
    label: "Load All Schemas",
    meta: `${ctx.notLoaded} not searched`,
    keywords: ["lazy load every schema items search"],
    icon: { type: "action", icon: ListPlus },
    run: ctx.run,
    verb: "Load",
    noRecent: true,
    keepOpen: true,
  };
}

/**
 * The "+ New Database…" / "+ New Schema…" row at the end of the ⌘K list. Never a Recent default,
 * and listed for "new", "create" or "+".
 */
export function createItem(
  group: "databases" | "schemas",
  ctx: { profileId: string; run: () => unknown },
): PaletteItem {
  const what = group === "databases" ? "Database" : "Schema";
  return {
    key: `${group === "databases" ? "db-new" : "schema-new"}:${enc(ctx.profileId)}`,
    group,
    label: `New ${what}…`,
    keywords: [`create add + new ${what.toLowerCase()}`],
    icon: { type: "action", icon: Plus },
    run: ctx.run,
    verb: "Create",
    noRecent: true,
  };
}

const ACTION_ICONS: Partial<Record<ActionId, LucideIcon>> = {
  "tab.new-query": Plus,
  "tab.close": X,
  "tab.reopen-closed": RotateCcw,
  "tab.next": ChevronRight,
  "tab.prev": ChevronLeft,
  "palette.open": Search,
  "palette.databases": Database,
  "palette.connections": Cable,
  "settings.open": Settings,
  "ui.toggle-sidebar": PanelLeft,
  "ui.toggle-inspector": PanelRight,
  "ui.toggle-console": ScrollText,
  "ui.launcher": Plug,
  "sidebar.focus-search": Search,
  "view.refresh": RefreshCw,
  "view.data": Table2,
  "view.structure": TableProperties,
  "connection.reconnect": PlugZap,
  "grid.commit": Check,
  "grid.preview": FileSearch,
  "grid.discard": Eraser,
  "grid.filter": Funnel,
  "grid.columns": Columns3Cog,
  "grid.jump-column": Search,
  "grid.new-row": Plus,
  "grid.delete-rows": Trash2,
  "grid.duplicate-row": CopyPlus,
  "grid.set-null": CircleSlash2,
  "grid.set-empty": CircleDashed,
  "grid.set-default": CircleDot,
  "grid.open-fk": ArrowUpRight,
  "grid.undo": Undo2,
  "grid.redo": Redo2,
  "grid.toggle-detail": PanelRightOpen,
  "grid.copy": Copy,
  "grid.copy-selected-cells": ClipboardType,
  "grid.copy-cell": ClipboardType,
  "grid.paste": ClipboardPaste,
  "grid.paste-selected": ClipboardPaste,
  "query.run": Play,
  "query.run-current": CirclePlay,
  "query.cancel": Square,
  "query.explain": ListTree,
  "query.format": TextAlignStart,
  "query.minify": FoldVertical,
  "query.toggle-results": PanelBottom,
  "query.history": History,
  "query.save": Save,
  "query.open": FolderOpen,
  "export.open": FileDown,
  "connection.new": Plus,
  "admin.process-list": Activity,
  "admin.users": UserCog,
  "admin.new-database": DatabaseZap,
  "admin.drop-database": CircleMinus,
  "admin.new-schema": Plus,
  "admin.drop-schema": ListX,
  "connection.disconnect": Unplug,
  "grid.quick-look": Eye,
  "grid.set-value": PencilLine,
  "grid.prev-page": ChevronsLeft,
  "grid.next-page": ChevronsRight,
  "query.add-to-queries": BookmarkPlus,
  "query.save-selection": SaveAll,
  "query.font-bigger": AArrowUp,
  "query.font-smaller": AArrowDown,
  "query.split": Columns2,
  "workspace.show": LayoutGrid,
  "workspace.split-right": SquareSplitHorizontal,
  "window.new": AppWindow,
  "window.move-tab": AppWindow,
  "workspace.next": SquareArrowRight,
  "workspace.prev": SquareArrowLeft,
  "tab.back": ArrowLeft,
  "tab.forward": ArrowRight,
  "ui.next-pane": ArrowRightToLine,
  "ui.prev-pane": ArrowLeftToLine,
  "backup.open": DatabaseBackup,
  "restore.open": ArchiveRestore,
  "sync.open": DatabaseBackup,
  "sync.schedules": History,
  "sync.task-history": History,
  "mcp.activity": Activity,
  "diagram.open": Network,
  "import.csv": FileUp,
  "import.json": FileJson,
  "import.sql": FileCode,
  "metrics.open": Gauge,
  "assistant.ask": Sparkles,
  "app.lock": LockKeyhole,
  "workspace.reload": RotateCw,
  "sqlviewer.new": FileCode2,
  "query.open-editor": CornerDownLeft,
  "query.comment-line": SquareSlash,
  "query.comment-block": MessageSquareCode,
  "plugins.manage": Puzzle,
  "plugins.sql-format": WandSparkles,
};

export function actionIcon(id: ActionId): LucideIcon {
  return ACTION_ICONS[id] ?? SquareChevronRight;
}

/**
 * The palette's own openers (⌘P, ⌘K, ⇧⌘K; their lists are the Databases / Connections groups) and
 * the per-index tab jumps (open tabs are listed as objects) are not listed.
 */
export function isListedAction(id: ActionId): boolean {
  // The filter bar's keys only mean something while one of its fields has the focus.
  return !id.startsWith("palette.") && !id.startsWith("tab.goto-") && !id.startsWith("filter.");
}

export interface ActionContext {
  hasConnection: boolean;
  exportAvailable?: boolean;
  importKinds?: readonly ImportKind[];
  switchingDatabase?: boolean;
  canReopenClosedTab?: boolean;
  metricsVisible?: boolean;
  tabCount: number;
  history?: { back: boolean; forward: boolean };
}

/**
 * The tab actions' handlers are registered for the app's lifetime; hide them while they would do
 * nothing (no tab to close, no ready connection for a new query).
 */
export function actionApplies(id: ActionId, ctx: ActionContext): boolean {
  switch (id) {
    case "tab.new-query":
      return ctx.hasConnection && !ctx.switchingDatabase;
    // Without a table or result tab, ⇧⌘E exports several tables of the current schema.
    case "export.open":
      return ctx.exportAvailable === true;
    case "import.csv":
      return ctx.importKinds?.includes("csv") === true;
    case "import.json":
      return ctx.importKinds?.includes("json") === true;
    case "import.sql":
      return ctx.importKinds?.includes("sql") === true;
    case "tab.close":
      return ctx.tabCount > 0 || ctx.metricsVisible === true;
    case "tab.reopen-closed":
      return ctx.canReopenClosedTab === true;
    case "tab.next":
    case "tab.prev":
      return ctx.tabCount > 1;
    case "tab.back":
      return ctx.history?.back === true;
    case "tab.forward":
      return ctx.history?.forward === true;
    default:
      return true;
  }
}

/**
 * One item per keymap action that currently has a handler. Actions bound to several combos are
 * listed once, with their first (primary) shortcut.
 */
export function keymapActionItems(
  keymap: readonly ShortcutDef[],
  has: (id: ActionId) => boolean,
  run: (id: ActionId) => unknown,
): PaletteItem[] {
  const seen = new Set<ActionId>();
  const items: PaletteItem[] = [];
  for (const def of keymap) {
    if (seen.has(def.id)) continue;
    seen.add(def.id);
    if (!isListedAction(def.id) || !has(def.id)) continue;
    items.push({
      key: `action:${def.id}`,
      group: "actions",
      label: def.label,
      keywords: [def.id.replace(/[.-]/g, " ")],
      combo: def.keys,
      icon: { type: "action", icon: actionIcon(def.id) },
      run: () => run(def.id),
      verb: "Run",
    });
  }
  return items;
}
