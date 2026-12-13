import { EditorSelection } from "@codemirror/state";
import { toast } from "sonner";
import { openCreateSchema } from "@/features/admin/store";
import { markDefinition } from "@/features/commit/definitions";
import { notAvailableFor } from "@/features/drivers/catalog";
import { applyToEditor } from "@/features/editor/editorStates";
import {
  findOpenObjectTab,
  openSqlInNewQueryTab,
  openSqlInObjectTab,
} from "@/features/editor/openSql";
import { openExport, openExportTables } from "@/features/export/store";
import { openImport, type ImportKind } from "@/features/import/store";
import { useLockStore } from "@/features/lock/store";
import { actions } from "@/features/palette/actions";
import { openGroupDialog } from "@/features/sidebar/groups";
import { dialectFor, kindFor } from "@/lib/caps";
import {
  ipc,
  toIpcError,
  type Dialect,
  type Driver,
  type ObjectOp,
  type RoutineSummary,
  type SequenceSummary,
  type TableRef,
  type TableSummary,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { isPinned, togglePin } from "@/stores/pins";
import { prepareNewQueryTab, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { laravelMigrations } from "./laravel";
import type { NewTarget } from "./menu";
import { openObjectDialog, routineRef } from "./store";
import { NEW_OBJECT_LABEL, newObjectTemplate, type NewObjectKind } from "./templates";

/** The connection and sidebar state a menu acts in. */
export interface ObjectContext {
  connectionId: string;
  driver: Driver;
  readOnly: boolean;
  /** The schema the sidebar shows (PG schema, MySQL database, SQLite attached database). */
  schema: string | null;
  /** Where pins are kept (`pinScope`); null when pinning is unavailable. */
  pinScope: string | null;
}

/**
 * The session's core dialect (`dialectFor`) on an action: throws for a session without one (a
 * Redshift session, PostgreSQL's driver, too), with a message the error toast can show.
 */
function requireSessionDialect(ctx: ObjectContext, what = "This"): Dialect {
  const dialect = dialectFor(ctx.connectionId, ctx.driver);
  if (dialect) return dialect;
  throw new Error(notAvailableFor(kindFor(ctx.connectionId, ctx.driver), what));
}

export const refOf = (t: Pick<TableSummary, "schema" | "name">): TableRef => ({
  schema: t.schema,
  name: t.name,
});

/** Shows the workspace (the connection manager may be in front). */
function showWorkspace(): void {
  useUiStore.getState().setView("workspace");
}

export function copyText(text: string, what = "Copied"): void {
  const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
  if (!clip) {
    toast.error("Could not copy");
    return;
  }
  void clip.writeText(text).then(
    () => toast.success(what, { description: text.length > 200 ? `${text.slice(0, 200)}…` : text }),
    () => toast.error("Could not copy"),
  );
}

/** Copy Name: every selected item, comma-separated. */
export function copyNames(names: readonly string[]): void {
  copyText(names.join(", "), names.length > 1 ? `Copied ${names.length} names` : "Copied");
}

/** Statements as one script, each ending in `;`. */
export function scriptOf(statements: readonly string[]): string {
  return statements.map((s) => (s.trimEnd().endsWith(";") ? s.trimEnd() : `${s};`)).join("\n");
}

function failed(what: string, e: unknown): void {
  toast.error(what, { description: toIpcError(e).message });
}

/** What `openSqlInObjectTab` remembers a routine's tab by (overloads are told apart). */
const routineTabKey = (r: RoutineSummary) =>
  `routine\u0000${r.schema ?? ""}\u0000${r.name}\u0000${r.kind}\u0000${r.identityArguments}`;
const sequenceTabKey = (s: SequenceSummary) => `sequence\u0000${s.schema ?? ""}\u0000${s.name}`;

/** The latest ordinary definition open in each workspace. */
const opening = new Map<string, { key: string; isCurrent: () => boolean }>();

/**
 * Opens an object's SQL (`load`) in a tab titled `name`, remembered by `key`. The tab it is
 * already open in comes to the front instead (a sidebar click opens it, so clicking again must not
 * stack copies); `newTab` (the menu's Open in New Tab) always opens another one.
 */
async function openObjectSql(
  ctx: ObjectContext,
  key: string,
  name: string,
  newTab: boolean,
  load: () => Promise<string>,
): Promise<string | null> {
  const { connectionId } = ctx;
  const origin = useConnectionsStore.getState().byId[connectionId]?.info;
  if (!origin) return null;
  const originView = useUiStore.getState().view;
  const originTab = useTabsStore.getState().activeId;
  const lockCount = useLockStore.getState().lockCount;
  let retained = true;
  const isAtOrigin = () => {
    if (!retained) return false;
    const { activeId, byId } = useConnectionsStore.getState();
    const connection = byId[connectionId];
    const lock = useLockStore.getState();
    return (
      activeId === connectionId &&
      connection?.status === "connected" &&
      !connection.switchingDatabase &&
      connection.info.profileId === origin.profileId &&
      connection.info.driver === origin.driver &&
      connection.info.currentDatabase === origin.currentDatabase &&
      connection.info.currentUser === origin.currentUser &&
      useUiStore.getState().view === originView &&
      (newTab || useTabsStore.getState().activeId === originTab) &&
      lock.status === "unlocked" &&
      lock.lockCount === lockCount
    );
  };
  if (!isAtOrigin()) return null;
  const isCurrent = (): boolean =>
    isAtOrigin() && (newTab || opening.get(connectionId) === request);
  const request = { key, isCurrent };
  if (!newTab) {
    const pending = opening.get(connectionId);
    if (pending?.key === key && pending.isCurrent()) return null;
    const existing = findOpenObjectTab(connectionId, key);
    if (existing !== null) {
      if (!useTabsStore.getState().navigate(existing)) return null;
      opening.delete(connectionId);
      showWorkspace();
      return null;
    }
    opening.set(connectionId, request);
  }
  // Leaving and returning while a read is held still abandons that read.
  const watch = () => {
    retained = isCurrent();
  };
  const offConnection = useConnectionsStore.subscribe(watch);
  const offView = useUiStore.subscribe(watch);
  const offTab = newTab ? undefined : useTabsStore.subscribe(watch);
  try {
    const dialect = requireSessionDialect(ctx);
    const sql = await load();
    if (!isCurrent() || !prepareNewQueryTab(connectionId) || !isCurrent()) return null;
    const id = openSqlInObjectTab(connectionId, key, sql, dialect, name);
    showWorkspace();
    return id;
  } catch (e) {
    if (isCurrent()) failed(`Could not open ${name}`, e);
    return null;
  } finally {
    offConnection();
    offView();
    offTab?.();
    if (opening.get(connectionId) === request) opening.delete(connectionId);
  }
}

/** Opens a routine's definition in a SQL tab titled with its name (see `openObjectSql`). */
export async function openRoutine(
  ctx: ObjectContext,
  r: RoutineSummary,
  newTab = false,
): Promise<void> {
  const id = await openObjectSql(ctx, routineTabKey(r), r.name, newTab, () =>
    ipc.objects.routineDefinition(ctx.connectionId, routineRef(r)),
  );
  // ⌘S in this tab drops and recreates the routine (TablePlus), instead of saving a file.
  if (id !== null) markDefinition(id, { drop: routineRef(r) });
}

/** Opens a sequence's CREATE SEQUENCE text in a SQL tab (see `openObjectSql`). */
export async function openSequence(
  ctx: ObjectContext,
  s: SequenceSummary,
  newTab = false,
): Promise<void> {
  await openObjectSql(ctx, sequenceTabKey(s), s.name, newTab, () =>
    ipc.objects.sequenceDefinition(ctx.connectionId, refOf(s)),
  );
}

/** New ▸ View… / Function… …: a SQL tab with the template, its placeholder name selected. */
export function openNewObject(ctx: ObjectContext, kind: NewObjectKind): string {
  // The New ▸ menu offers these for a session of a core dialect only (`newEntries`): the
  // template is that dialect's, never PostgreSQL's for a Redshift session.
  const dialect = requireSessionDialect(ctx, `Creating a ${NEW_OBJECT_LABEL[kind].toLowerCase()}`);
  const t = newObjectTemplate(dialect, kind, ctx.schema);
  const id = openSqlInNewQueryTab(ctx.connectionId, t.sql, dialect, t.title);
  applyToEditor(id, () => ({ selection: EditorSelection.range(t.from, t.to) }));
  // ⌘S in the template's tab creates the object (instead of asking to save a file).
  markDefinition(id, { drop: null });
  showWorkspace();
  return id;
}

/**
 * New ▸ … and the "+" menu: Table… opens the create-table dialog (`createTable`, or the host's),
 * View… / Function… … a SQL tab with a template, Schema… the admin dialog, Group… the sidebar
 * group dialog, New Query a query tab.
 */
export function runNew(ctx: ObjectContext, what: NewTarget, createTable?: () => void): void {
  switch (what) {
    case "table":
      if (createTable) createTable();
      else {
        const dialect = dialectFor(ctx.connectionId, ctx.driver);
        if (!dialect)
          toast.error(notAvailableFor(kindFor(ctx.connectionId, ctx.driver), "Creating a table"));
        else
          openObjectDialog({
            connectionId: ctx.connectionId,
            dialect,
            dialog: { kind: "createTable", schema: ctx.schema },
          });
      }
      return;
    case "schema":
      openCreateSchema(ctx.connectionId);
      return;
    case "query":
      void actions.run("tab.new-query");
      return;
    case "group":
      if (ctx.pinScope !== null) openGroupDialog({ scope: ctx.pinScope });
      return;
    default:
      try {
        if (!prepareNewQueryTab(ctx.connectionId)) return;
        openNewObject(ctx, what);
      } catch (e) {
        toast.error(toIpcError(e).message);
      }
  }
}

/** Pin to Top for every target; when all of them are pinned already, unpins them. */
export function togglePins(scope: string, tables: readonly TableRef[]): void {
  const allPinned = tables.every((t) => isPinned(scope, t));
  for (const t of tables) if (isPinned(scope, t) === allPinned) togglePin(scope, t);
}

export function exportTables(ctx: ObjectContext, tables: readonly TableSummary[]): void {
  openExportTables(ctx.connectionId, tables.map(refOf));
}

/** Export this Table with Column Selection… (TablePlus): one table, the Fields box focused. */
export function exportTableColumns(ctx: ObjectContext, table: TableSummary): void {
  openExport({
    connectionId: ctx.connectionId,
    source: { kind: "table", table: refOf(table) },
    focus: "fields",
  });
}

export function importInto(ctx: ObjectContext, kind: ImportKind, table: TableSummary | null): void {
  openImport({ connectionId: ctx.connectionId, kind, table: table ? refOf(table) : null });
}

async function copyPlan(ctx: ObjectContext, op: ObjectOp, what: string): Promise<void> {
  try {
    const plan = await ipc.objects.preview(ctx.connectionId, op);
    copyText(scriptOf(plan.statements), `Copied ${what} script`);
  } catch (e) {
    failed(`Could not build the ${what} script`, e);
  }
}

export type ScriptKind = "creation" | "drop" | "truncate";
export type TableScriptKind = ScriptKind | "selectTop100";

/** Copy Script As ▸ CREATION / DROP / TRUNCATE of the clicked table or view. */
export async function copyTableScript(
  ctx: ObjectContext,
  table: TableSummary,
  kind: TableScriptKind,
): Promise<void> {
  if (kind === "creation") {
    try {
      copyText(await ipc.ddl.tableDdl(ctx.connectionId, refOf(table)), "Copied CREATE script");
    } catch (e) {
      failed("Could not load the CREATE script", e);
    }
    return;
  }
  if (kind === "selectTop100") {
    try {
      copyText(await ipc.ddl.selectTop100(ctx.connectionId, refOf(table)), "Copied SELECT TOP 100");
    } catch (e) {
      failed("Could not build the SELECT TOP 100 query", e);
    }
    return;
  }
  const op: ObjectOp =
    kind === "drop"
      ? {
          op: "dropTables",
          tables: [{ table: refOf(table), kind: table.kind }],
          cascade: false,
          ignoreForeignKeys: false,
        }
      : {
          op: "truncateTables",
          tables: [refOf(table)],
          cascade: false,
          restartIdentity: false,
          ignoreForeignKeys: false,
        };
  await copyPlan(ctx, op, kind === "drop" ? "DROP" : "TRUNCATE");
}

/**
 * Copy Script As ▸ Laravel Migration: one migration per table (from its metadata), separated by
 * `// ----- <table> -----` lines.
 */
export async function copyLaravelMigrations(
  ctx: ObjectContext,
  tables: readonly TableSummary[],
): Promise<void> {
  if (tables.length === 0) return;
  try {
    const dialect = requireSessionDialect(ctx);
    const metas = await Promise.all(
      tables.map((t) => ipc.schema.table(ctx.connectionId, refOf(t))),
    );
    copyText(
      laravelMigrations(metas, dialect),
      tables.length > 1 ? `Copied ${tables.length} Laravel migrations` : "Copied Laravel migration",
    );
  } catch (e) {
    failed("Could not build the Laravel migration", e);
  }
}

export async function copyRoutineScript(
  ctx: ObjectContext,
  r: RoutineSummary,
  kind: Exclude<ScriptKind, "truncate">,
): Promise<void> {
  if (kind === "creation") {
    try {
      copyText(
        await ipc.objects.routineDefinition(ctx.connectionId, routineRef(r)),
        "Copied CREATE script",
      );
    } catch (e) {
      failed("Could not load the CREATE script", e);
    }
    return;
  }
  await copyPlan(ctx, { op: "dropRoutines", routines: [routineRef(r)], cascade: false }, "DROP");
}

export async function copySequenceScript(
  ctx: ObjectContext,
  s: SequenceSummary,
  kind: Exclude<ScriptKind, "truncate">,
): Promise<void> {
  if (kind === "creation") {
    try {
      copyText(
        await ipc.objects.sequenceDefinition(ctx.connectionId, refOf(s)),
        "Copied CREATE script",
      );
    } catch (e) {
      failed("Could not load the CREATE script", e);
    }
    return;
  }
  await copyPlan(ctx, { op: "dropSequences", sequences: [refOf(s)], cascade: false }, "DROP");
}
