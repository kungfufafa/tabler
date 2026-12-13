import type { QueryClient } from "@tanstack/react-query";
import { holdRestoreEdits, useCommitStore } from "@/features/commit/store";
import { useConnectionSessionChanges } from "@/features/connections/sessionChange";
import { checkQuickLookRestoreEdits } from "@/features/datagrid/quicklook/QuickLookWindowHost";
import { dirtyResultOf, stagedTargetOf, useResultsStore } from "@/features/results/store";
import { tablesWithPendingEdits } from "@/features/structure/invalidate";
import { structurePendingCount } from "@/features/structure/store";
import { capsOf } from "@/lib/caps";
import { ipc, tableKey, type ConnectionProfile, type TableRef } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { isTableTab, useTabsStore, windowTableDraftTargets } from "@/stores/tabs";

export type RestoreWorkspaceTarget = {
  connectionIds: readonly string[];
  wholeProfile?: true;
};

type RestoreProfile = Pick<ConnectionProfile, "id" | "driver"> &
  Pick<RestoreWorkspaceTarget, "wholeProfile">;

function qualifiedRestoreTable(
  table: TableRef,
  database: string | null,
  databaseIsSchema: boolean,
) {
  const parts = databaseIsSchema
    ? [table.schema ?? database, table.name]
    : [database, table.schema, table.name];
  return parts.filter((part) => part !== null).join(".");
}

/** Holds target edits and prevents a local endpoint from switching into the target database. */
export function holdLocalRestoreEdits(
  reservationId: string,
  connectionIds: readonly string[],
  database: string,
  wholeProfile?: true,
): void {
  const { byId } = useConnectionsStore.getState();
  const local = connectionIds.filter((id) => byId[id] !== undefined);
  const { pending } = useConnectionSessionChanges.getState();
  if (local.some((id) => byId[id]?.switchingDatabase || pending.get(id) === "database"))
    throw new Error("Wait for the database switch to finish, then start Restore again.");

  const editing = local.filter((id) => {
    const { info } = byId[id]!;
    return (
      wholeProfile ||
      info.currentDatabase === database ||
      capsOf(info).namespaces.schemas === "databaseIsSchema"
    );
  });
  const { committing } = useCommitStore.getState();
  if (editing.some((id) => committing[id]))
    throw new Error("Wait for the target workspace's commit to finish, then start Restore again.");
  if (!holdRestoreEdits(reservationId, editing, local))
    throw new Error("This Restore reservation has ended. Start the operation again.");
}

/** Resolves live connection IDs from the native endpoint, including matching profile aliases. */
export async function resolveRestoreTarget(
  { id, driver, wholeProfile }: RestoreProfile,
  database: string,
  reservationId?: string,
  signal?: AbortSignal,
) {
  signal?.throwIfAborted();
  const pending =
    reservationId === undefined
      ? ipc.backup.restoreConnections(id, database)
      : ipc.backup.restoreConnections(id, database, reservationId);
  const connectionIds = await (signal
    ? new Promise<string[]>((resolve, reject) => {
        const onAbort = () => reject(signal.reason);
        signal.addEventListener("abort", onAbort, { once: true });
        if (signal.aborted) onAbort();
        void pending.then(resolve, reject).then(() => signal.removeEventListener("abort", onAbort));
      })
    : pending);
  signal?.throwIfAborted();
  return { id, driver, connectionIds, ...(wholeProfile ? { wholeProfile } : {}) };
}

/** A clean peer reply covers only the connections included in the request. */
export async function verifyRestoreConnections(
  target: RestoreProfile & RestoreWorkspaceTarget,
  database: string,
  reservationId: string | undefined,
  signal: AbortSignal,
): Promise<void> {
  const previous = new Set(target.connectionIds);
  const current = new Set(
    (await resolveRestoreTarget(target, database, reservationId, signal)).connectionIds,
  );
  if (previous.size !== current.size || [...current].some((id) => !previous.has(id)))
    throw new Error("The target's open connections changed. Start the restore check again.");
}

/** Tables with staged changes or open cell drafts on this renderer's Restore target. */
export function pendingRestoreEdits(
  { connectionIds, wholeProfile }: RestoreWorkspaceTarget,
  database: string,
): string[] {
  const names = new Set<string>();
  const { tabs } = useTabsStore.getState();
  const results = useResultsStore.getState();
  const { byId } = useConnectionsStore.getState();
  const draftTargets = windowTableDraftTargets();

  for (const connectionId of connectionIds) {
    const info = byId[connectionId]?.info;
    if (!info) continue;
    const databaseIsSchema = capsOf(info).namespaces.schemas === "databaseIsSchema";
    if (!wholeProfile && !databaseIsSchema && info.currentDatabase !== database) continue;
    const target = databaseIsSchema ? database.toLowerCase() : database;
    const tables = tablesWithPendingEdits(info.connectionId);
    for (const draft of draftTargets)
      if (draft.connectionId === connectionId && draft.database === info.currentDatabase)
        tables.push(draft.table);
    for (const tab of tabs) {
      if (tab.connectionId !== info.connectionId) continue;
      if (isTableTab(tab) && structurePendingCount(tab.id) > 0) tables.push(tab.table);
      if (tab.kind === "query") {
        const resultId = dirtyResultOf(results, tab.id);
        const editTarget = resultId ? stagedTargetOf(results, resultId) : null;
        if (editTarget) tables.push(editTarget.table);
      }
    }

    for (const table of tables) {
      // A qualified table can use another database when schema names are database names.
      if (wholeProfile)
        names.add(qualifiedRestoreTable(table, info.currentDatabase, databaseIsSchema));
      else if (
        !databaseIsSchema ||
        (table.schema ?? info.currentDatabase)?.toLowerCase() === target
      )
        names.add(table.name);
    }
  }

  return [...names];
}

/** Ask separate Quick Look editors for their live drafts before the workspace answers clean. */
export async function checkLocalRestoreEdits(
  target: RestoreWorkspaceTarget,
  database: string,
  reservationId: string,
  signal?: AbortSignal,
): Promise<string[]> {
  signal?.throwIfAborted();
  const initial = pendingRestoreEdits(target, database);
  if (initial.length) return initial;
  holdLocalRestoreEdits(reservationId, target.connectionIds, database, target.wholeProfile);

  const ids = new Set(target.connectionIds);
  const { byId } = useConnectionsStore.getState();
  const detached = await checkQuickLookRestoreEdits(
    reservationId,
    (context) => {
      if (!ids.has(context.connectionId)) return false;
      const info = byId[context.connectionId]?.info;
      if (!info || context.database !== info.currentDatabase) return false;
      if (target.wholeProfile) return true;
      if (capsOf(info).namespaces.schemas === "databaseIsSchema")
        return (context.table.schema ?? context.database)?.toLowerCase() === database.toLowerCase();
      return context.database === database;
    },
    signal,
    target.wholeProfile
      ? (context) =>
          qualifiedRestoreTable(
            context.table,
            context.database,
            capsOf(byId[context.connectionId]!.info).namespaces.schemas === "databaseIsSchema",
          )
      : undefined,
  );
  signal?.throwIfAborted();
  return [...new Set([...pendingRestoreEdits(target, database), ...detached])];
}

/** Keep the loaded data under a draft even when its reload started before the editor was dirty. */
export function cancelHeldRestoreReads(
  qc: QueryClient,
  connectionId: string,
  database: string,
  wholeProfile?: true,
): void {
  const info = useConnectionsStore.getState().byId[connectionId]?.info;
  if (!info) return;
  const databaseIsSchema = capsOf(info).namespaces.schemas === "databaseIsSchema";
  if (!wholeProfile && !databaseIsSchema && info.currentDatabase !== database) return;
  const target = database.toLowerCase();
  const tables = tablesWithPendingEdits(connectionId).filter(
    (table) =>
      wholeProfile ||
      !databaseIsSchema ||
      (table.schema ?? info.currentDatabase)?.toLowerCase() === target,
  );
  if (tables.length === 0) return;

  const keys = new Set(tables.map(tableKey));
  void qc.cancelQueries(
    {
      predicate: ({ queryKey: [kind, id, key, name], state }) => {
        if (id !== connectionId || state.data === undefined || state.fetchStatus === "idle")
          return false;
        if (kind === "table")
          return tables.some((table) => (table.schema ?? "") === key && table.name === name);
        return (kind === "rows" || kind === "count") && typeof key === "string" && keys.has(key);
      },
    },
    { revert: true },
  );
}
