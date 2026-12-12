import { isFilterOp } from "@/features/table-tab/filters";
import type { Conjunction, SortSpec, TableRef } from "@/lib/ipc";
import type { AutoSaveQueryTabs } from "./prefs";
import type { FilterRowSpec, TableTabState } from "./tableTabs";
import type { Split, Tab, TableView } from "./tabs";

/**
 * The saved session: the workspaces (connections) that were open, each with its database, schema
 * and tabs, so the next start can reopen them (General ▸ "At launch" ▸ Reopen previous workspaces) and
 * SQL Query tabs keep their text (Editor ▸ "Auto Save SQL Query Tab"). Stored as JSON under the
 * `session` key of the app DB settings. Staged edits are never part of it.
 *
 * This module serializes, parses and filters session data. `sessionPersist.ts` and
 * `sessionRestore.ts` wire it to the stores.
 */

export const SESSION_KEY = "session";
export const SESSION_VERSION = 1;

export interface SessionTableTab {
  kind: "table";
  table: TableRef;
  view: TableView;
  /** The Index segment of the structure view. Absent for the default section. */
  section?: "indexes";
  title: string;
  /**
   * The tab's filter bar, when it has been initialized or travels to another window.
   * An empty list preserves a cleared bar rather than recalling another window's filters.
   */
  filters?: FilterRowSpec[];
  filtersVisible?: boolean;
  conjunction?: Conjunction;
  /** Unapplied input for this tab, kept separately from the query's filters. */
  filterDraft?: NonNullable<TableTabState["filterDraft"]>;
  /** The tab's explicit sort columns, in priority order. */
  sort?: SortSpec[];
}

export interface SessionQueryTab {
  kind: "query";
  title: string;
  /**
   * The buffer. Null when it is not kept: a clean file tab (its file has the text) or one the
   * auto-save setting leaves out. A file tab with text had unsaved edits.
   */
  sql: string | null;
  filePath: string | null;
  /** Revision of the original file against which the draft was made. */
  fileRevision?: string;
  /** The original file protected from replacement when this draft is a preview copy. */
  headOf?: string;
  /** Caret offset (UTF-16). */
  cursor: number;
  /** The second editor pane when open, kept with the query's text. */
  split?: { sql: string; cursor: number; focused: boolean };
}

/** A tool tab whose tool keeps it in the session (`persist` in `registerToolTab`). */
export interface SessionToolTab {
  kind: "tool";
  tool: string;
  title: string;
  /** The tool's params (JSON); checked by the tool when restored. */
  params: unknown;
}

type SessionTabPlacement = {
  /** The right-hand tab group of a split workspace. */
  group?: 1;
  /** The tab that was visible in its group. */
  shown?: true;
};

export type SessionTab = (SessionTableTab | SessionQueryTab | SessionToolTab) & SessionTabPlacement;

export interface SessionWorkspace {
  profileId: string;
  /**
   * Open when the session was written (reopened at startup). A closed one is a workspace that was
   * open at the last quit but has not been reconnected since: its tabs come back on connect.
   */
  open: boolean;
  /** When this workspace was last closed, if the stored snapshot recorded it. */
  closedAt?: number;
  database: string | null;
  schema: string | null;
  tabs: SessionTab[];
  /** Index in `tabs` of the tab the workspace showed last. */
  activeTab: number | null;
}

export interface Session {
  version: typeof SESSION_VERSION;
  /**
   * Rail order: the open workspaces first. A profile can have several workspaces, one per
   * database (TablePlus opens another database in a new workspace).
   */
  workspaces: SessionWorkspace[];
  /** Profile of the workspace that was on screen. */
  activeProfileId: string | null;
  /** Its database (which of the profile's workspaces). */
  activeDatabase?: string | null;
}

/** What tells a profile's workspaces apart: the profile and the database. */
export function workspaceKey(ws: Pick<SessionWorkspace, "profileId" | "database">): string {
  return `${ws.profileId}\u0000${ws.database ?? ""}`;
}

export const EMPTY_SESSION: Readonly<Session> = Object.freeze({
  version: SESSION_VERSION,
  workspaces: [],
  activeProfileId: null,
});

// --- serialise -------------------------------------------------------------------------------

/** A query tab's live buffers (from its editor states) and file. */
export interface LiveQueryTab {
  text: string;
  cursor: number;
  filePath: string | null;
  fileRevision?: string | null;
  headOf?: string | null;
  split?: SessionQueryTab["split"];
}

export interface LiveWorkspace {
  profileId: string;
  database: string | null;
  schema: string | null;
  /** The workspace's tabs, in strip order. */
  tabs: readonly Tab[];
  /** The tab it shows (or showed last). */
  activeTabId: string | null;
  split?: Split;
  query: (tabId: string) => LiveQueryTab;
  tableState?: (
    tabId: string,
  ) =>
    | Pick<SessionTableTab, "filters" | "filtersVisible" | "conjunction" | "sort" | "filterDraft">
    | undefined;
  /** Whether a tool tab is saved (its tool's `persist`, asked with the tab's params); none are without it. */
  keepsTool?: (tool: string, params: unknown) => boolean;
}

/** Whether the auto-save setting keeps the text of the `index`-th query tab of a workspace. */
export function keepsQueryText(mode: AutoSaveQueryTabs, index: number): boolean {
  return mode === "all" || (mode === "first" && index === 0);
}

/**
 * Applies the auto-save setting to a workspace's tabs (when saving and again when restoring, so a
 * changed setting counts): a query tab whose text is not kept loses both drafts; one without a file
 * then has nothing to restore and is left out. Returns the kept tabs and where `active` went (null
 * when that tab was left out).
 */
export function applyAutoSave(
  tabs: readonly SessionTab[],
  mode: AutoSaveQueryTabs,
  active: number | null = null,
  onKeep?: (tab: SessionTab, originalIndex: number) => void,
): { tabs: SessionTab[]; activeTab: number | null } {
  const out: SessionTab[] = [];
  let activeTab: number | null = null;
  let queryIndex = 0;
  tabs.forEach((tab, i) => {
    let kept: SessionTab | null = tab;
    if (tab.kind === "query" && !keepsQueryText(mode, queryIndex++)) {
      const { split: _split, ...file } = tab;
      kept = file.filePath ? { ...file, sql: null } : null;
    }
    if (!kept) return;
    if (i === active) activeTab = out.length;
    out.push(kept);
    onKeep?.(kept, i);
  });
  return { tabs: out, activeTab };
}

/**
 * One live workspace as saved. Preview tabs are saved as regular ones. `tabIds` links the
 * emitted tabs to their live IDs without putting those IDs in the stored session.
 */
export function serializeWorkspace(
  ws: LiveWorkspace,
  mode: AutoSaveQueryTabs,
  tabIds?: Map<SessionTab, string>,
): SessionWorkspace {
  const live = ws.tabs.filter(
    (t) => t.kind !== "tool" || (ws.keepsTool?.(t.tool, t.params ?? null) ?? false),
  );
  let active: number | null = null;
  const tabs = live.map((tab, i): SessionTab => {
    if (tab.id === ws.activeTabId) active = i;
    const placement: SessionTabPlacement = {
      ...(ws.split?.right.includes(tab.id) ? { group: 1 } : {}),
      ...(ws.split?.shown.includes(tab.id) ? { shown: true } : {}),
    };
    if (tab.kind === "tool")
      return {
        kind: "tool",
        tool: tab.tool,
        title: tab.title,
        params: tab.params ?? null,
        ...placement,
      };
    if (tab.kind !== "query")
      return {
        kind: "table",
        table: { ...tab.table },
        view: tab.kind,
        ...(tab.kind === "structure" && tab.section === "indexes" ? { section: tab.section } : {}),
        title: tab.title,
        ...ws.tableState?.(tab.id),
        ...placement,
      };
    const q = ws.query(tab.id);
    const keep = !q.filePath || tab.dirty === true;
    const split = q.split;
    const query: SessionQueryTab & SessionTabPlacement = {
      kind: "query",
      title: tab.title,
      sql: keep ? q.text : null,
      filePath: q.filePath,
      ...(q.filePath && q.fileRevision ? { fileRevision: q.fileRevision } : {}),
      ...(q.headOf ? { headOf: q.headOf } : {}),
      cursor: clampCursor(q.cursor, q.text.length),
      ...placement,
      ...(split
        ? { split: { ...split, cursor: clampCursor(split.cursor, split.sql.length) } }
        : {}),
    };
    return query;
  });
  const kept = applyAutoSave(
    tabs,
    mode,
    active,
    tabIds && ((tab, index) => tabIds.set(tab, live[index]!.id)),
  );
  return {
    profileId: ws.profileId,
    open: true,
    database: ws.database,
    schema: ws.schema,
    tabs: kept.tabs,
    activeTab: kept.activeTab,
  };
}

/**
 * The session to write: the live workspaces (rail order), then the remembered closed ones that
 * are not live (each profile and database once).
 */
export function buildSession(
  live: readonly SessionWorkspace[],
  remembered: readonly SessionWorkspace[],
  activeProfileId: string | null,
  activeDatabase: string | null = null,
): Session {
  const seen = new Set<string>();
  const profiles = new Set<string>();
  const workspaces: SessionWorkspace[] = [];
  for (const ws of live) {
    if (seen.has(workspaceKey(ws))) continue;
    seen.add(workspaceKey(ws));
    profiles.add(ws.profileId);
    workspaces.push(ws);
  }
  for (const ws of remembered) {
    if (seen.has(workspaceKey(ws))) continue;
    seen.add(workspaceKey(ws));
    profiles.add(ws.profileId);
    workspaces.push({ ...ws, open: false });
  }
  const active = activeProfileId !== null && profiles.has(activeProfileId);
  return {
    version: SESSION_VERSION,
    workspaces,
    activeProfileId: active ? activeProfileId : null,
    ...(active && activeDatabase !== null ? { activeDatabase } : {}),
  };
}

// --- parse -----------------------------------------------------------------------------------

type Json = Record<string, unknown>;

const isObject = (v: unknown): v is Json =>
  v !== null && typeof v === "object" && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const nonEmpty = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);
const cursorOf = (v: unknown): number =>
  typeof v === "number" && Number.isInteger(v) && v > 0 ? v : 0;

/** Most filter rows a handed-over tab may carry. */
const MAX_HANDOFF_FILTERS = 50;

/**
 * The filter rows of a handed-over tab, checked: a row needs string id / column / op / value /
 * value2 and a boolean enabled; one with an operator Tabler does not know is dropped, and a
 * repeated id gets a new one.
 */
function parseFilterRows(raw: unknown, limit: number): FilterRowSpec[] {
  if (!Array.isArray(raw)) return [];
  const rows: FilterRowSpec[] = [];
  const ids = new Set<string>();
  for (const r of raw) {
    if (rows.length >= limit) break;
    if (!isObject(r)) continue;
    const { id, column, op, value, value2, enabled } = r;
    if (
      typeof id !== "string" ||
      typeof column !== "string" ||
      typeof op !== "string" ||
      typeof value !== "string" ||
      typeof value2 !== "string" ||
      typeof enabled !== "boolean" ||
      !isFilterOp(op)
    )
      continue;
    const unique = id !== "" && !ids.has(id) ? id : crypto.randomUUID();
    ids.add(unique);
    rows.push({ id: unique, column, op, value, value2, enabled });
  }
  return rows;
}

function parseSort(raw: unknown): SortSpec[] {
  if (!Array.isArray(raw)) return [];
  const sort: SortSpec[] = [];
  for (const term of raw) {
    if (!isObject(term)) continue;
    const { column, dir, nulls } = term;
    if (
      typeof column !== "string" ||
      column.length === 0 ||
      (dir !== "asc" && dir !== "desc") ||
      (nulls !== null && nulls !== "first" && nulls !== "last")
    )
      continue;
    sort.push({ column, dir, nulls });
  }
  return sort;
}

/** One saved tab (also the tab format of a window handoff); null when it cannot be read. */
export function parseTab(
  raw: unknown,
  source: "handoff" | "session" = "handoff",
): SessionTab | null {
  if (!isObject(raw)) return null;
  const placement: SessionTabPlacement =
    source === "session"
      ? { ...(raw.group === 1 ? { group: 1 } : {}), ...(raw.shown === true ? { shown: true } : {}) }
      : {};
  if (raw.kind === "tool") {
    const tool = nonEmpty(raw.tool);
    if (!tool) return null;
    return {
      kind: "tool",
      tool,
      title: nonEmpty(raw.title) ?? tool,
      params: raw.params ?? null,
      ...placement,
    };
  }
  if (raw.kind === "table") {
    const table = raw.table;
    if (!isObject(table)) return null;
    const name = nonEmpty(table.name);
    if (!name) return null;
    const view: TableView = raw.view === "structure" ? "structure" : "table";
    const filterLimit = source === "session" ? Infinity : MAX_HANDOFF_FILTERS;
    const filters = parseFilterRows(raw.filters, filterLimit);
    const hasFilterState =
      filters.length > 0 || (Array.isArray(raw.filters) && raw.filters.length === 0);
    const draft = raw.filterDraft;
    const filterDraft =
      hasFilterState && isObject(draft) && Array.isArray(draft.rows)
        ? {
            rows: parseFilterRows(draft.rows, filterLimit),
            conjunction: draft.conjunction === "or" ? ("or" as const) : ("and" as const),
          }
        : null;
    const sort = parseSort(raw.sort);
    return {
      kind: "table",
      table: { schema: str(table.schema), name },
      view,
      ...(view === "structure" && raw.section === "indexes" ? { section: raw.section } : {}),
      title: nonEmpty(raw.title) ?? name,
      ...placement,
      ...(filterDraft ? { filterDraft } : {}),
      ...(sort.length > 0 ? { sort } : {}),
      ...(hasFilterState
        ? {
            filters,
            filtersVisible: typeof raw.filtersVisible === "boolean" ? raw.filtersVisible : true,
            ...(raw.conjunction === "or" ? { conjunction: "or" as const } : {}),
          }
        : {}),
    };
  }
  if (raw.kind === "query") {
    const sql = str(raw.sql);
    const filePath = nonEmpty(raw.filePath);
    const fileRevision = nonEmpty(raw.fileRevision);
    const headOf = nonEmpty(raw.headOf);
    if (sql === null && filePath === null) return null;
    const split = raw.split;
    return {
      kind: "query",
      title: nonEmpty(raw.title) ?? "Query",
      sql,
      filePath,
      ...(filePath && fileRevision ? { fileRevision } : {}),
      ...(headOf ? { headOf } : {}),
      cursor: cursorOf(raw.cursor),
      ...placement,
      ...(isObject(split) && typeof split.sql === "string"
        ? {
            split: {
              sql: split.sql,
              cursor: cursorOf(split.cursor),
              focused: split.focused === true,
            },
          }
        : {}),
    };
  }
  return null;
}

function parseWorkspace(raw: unknown): SessionWorkspace | null {
  if (!isObject(raw)) return null;
  const profileId = nonEmpty(raw.profileId);
  if (!profileId) return null;
  const rawTabs = Array.isArray(raw.tabs) ? raw.tabs : [];
  const tabs: SessionTab[] = [];
  let activeTab: number | null = null;
  rawTabs.forEach((t, i) => {
    const tab = parseTab(t, "session");
    if (!tab) return;
    if (i === raw.activeTab) activeTab = tabs.length;
    tabs.push(tab);
  });
  return {
    profileId,
    open: raw.open === true,
    ...(!raw.open && typeof raw.closedAt === "number" && Number.isFinite(raw.closedAt)
      ? { closedAt: raw.closedAt }
      : {}),
    database: str(raw.database),
    schema: str(raw.schema),
    tabs,
    activeTab,
  };
}

/**
 * Reads a stored session leniently: unknown versions and malformed parts are dropped (an invalid
 * tab is skipped, not the whole workspace), so stale or hand-edited data never breaks startup.
 */
export function parseSession(raw: unknown): Session {
  if (!isObject(raw) || raw.version !== SESSION_VERSION || !Array.isArray(raw.workspaces))
    return { ...EMPTY_SESSION, workspaces: [] };
  const workspaces: SessionWorkspace[] = [];
  const seen = new Set<string>();
  const profiles = new Set<string>();
  for (const w of raw.workspaces) {
    const ws = parseWorkspace(w);
    if (!ws || seen.has(workspaceKey(ws))) continue;
    seen.add(workspaceKey(ws));
    profiles.add(ws.profileId);
    workspaces.push(ws);
  }
  const active = nonEmpty(raw.activeProfileId);
  const known = active !== null && profiles.has(active);
  const database = str(raw.activeDatabase);
  return {
    version: SESSION_VERSION,
    workspaces,
    activeProfileId: known ? active : null,
    ...(known && database !== null ? { activeDatabase: database } : {}),
  };
}

// --- restore ---------------------------------------------------------------------------------

/** Clamps a saved caret into a document of `length` characters. */
export function clampCursor(cursor: number, length: number): number {
  return Math.max(0, Math.min(cursor, length));
}

/**
 * What a restored query tab starts with. `fileText`: the file's current content (undefined when
 * the tab has no file, null when it could not be read). `doc` is the buffer; `saved` the text it
 * counts as saved against (the tab is dirty while they differ: the editor's own rule). Null when
 * there is nothing to show (a clean file tab whose file is gone).
 */
export function queryTabContent(
  tab: SessionQueryTab,
  fileText: string | null | undefined,
): { doc: string; saved: string } | null {
  if (tab.filePath === null) return tab.sql === null ? null : { doc: tab.sql, saved: "" };
  if (tab.sql !== null) return { doc: tab.sql, saved: fileText ?? "" };
  return fileText == null ? null : { doc: fileText, saved: fileText };
}
