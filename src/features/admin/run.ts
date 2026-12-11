import type { QueryClient } from "@tanstack/react-query";
import { guardExecution } from "@/features/safety/guard";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import { invalidateSchema } from "@/features/structure/invalidate";
import { ipc, toIpcError, type AdminDdl, type AdminResult } from "@/lib/ipc";
import type { ErrorPayload } from "@/lib/ipc/transport";
import { useConnectionsStore } from "@/stores/connections";
import { isTableTab, useTabsStore } from "@/stores/tabs";

export interface AdminErrorInfo {
  code?: string;
  message: string;
  detail: string | null;
  hint: string | null;
}

export function errorInfo(e: unknown): AdminErrorInfo {
  return payloadInfo(toIpcError(e).payload);
}

export function payloadInfo(p: ErrorPayload): AdminErrorInfo {
  return { code: p.code, message: p.message, detail: p.detail ?? null, hint: p.hint ?? null };
}

/** How an admin change ended: ran, cancelled before dispatch, or failed. */
export type AdminOutcome =
  | { status: "done"; result: AdminResult }
  | { status: "cancelled" }
  | { status: "failed"; error: AdminErrorInfo; result: AdminResult | null };

/**
 * Asks the connection's safe mode first (`label` is what the prompt names), then runs `call`.
 * A failure inside the result and a rejected call both come back as `failed`.
 */
export async function guarded(
  connectionId: string,
  label: string,
  call: () => Promise<AdminResult>,
  signal?: AbortSignal,
  beforeDispatch?: () => Promise<void>,
): Promise<AdminOutcome> {
  if (signal?.aborted) return { status: "cancelled" };
  const request = { kind: "operation", label, write: true } as const;
  const allowed = await (signal
    ? guardExecution(connectionId, request, signal)
    : guardExecution(connectionId, request));
  if (!allowed || signal?.aborted) return { status: "cancelled" };
  if (beforeDispatch) {
    try {
      await beforeDispatch();
    } catch (error) {
      if (signal?.aborted) return { status: "cancelled" };
      return { status: "failed", error: errorInfo(error), result: null };
    }
    if (signal?.aborted) return { status: "cancelled" };
  }
  try {
    const result = await call();
    return result.error
      ? { status: "failed", error: payloadInfo(result.error), result }
      : { status: "done", result };
  } catch (e) {
    return { status: "failed", error: errorInfo(e), result: null };
  }
}

/** What the safe-mode prompt calls each database / schema change. */
export function ddlLabel(op: AdminDdl): string {
  switch (op.op) {
    case "createDatabase":
      return `Create database ${op.name}`;
    case "renameDatabase":
      return `Rename database ${op.name} to ${op.newName}`;
    case "dropDatabase":
      return `Drop database ${op.name}`;
    case "createSchema":
      return `Create schema ${op.name}`;
    case "dropSchema":
      return `Drop schema ${op.name}${op.cascade ? " (cascade)" : ""}`;
  }
}

/** Validation shared by the open dialog and the check immediately before dispatch. */
export function schemaDatabaseProblem(
  expected: string | null | undefined,
  current: string | null | undefined,
  switching: boolean,
): string | null {
  if (switching) return "Wait for the database switch to finish, then review your target.";
  if (expected == null || current !== expected)
    return "The database is no longer available for this dialog. Close it and reopen it in the database you want to change.";
  return null;
}

function currentDatabaseProblem(connectionId: string, expected: string): string | null {
  const connection = useConnectionsStore.getState().byId[connectionId];
  return schemaDatabaseProblem(
    expected,
    connection?.status === "connected" ? connection.info.currentDatabase : undefined,
    useDatabaseSwitchStore.getState().pending[connectionId] !== undefined,
  );
}

/** Runs and refreshes an approved database / schema change if the signal allows dispatch. */
export async function runAdminDdl(
  qc: QueryClient,
  connectionId: string,
  op: AdminDdl,
  signal?: AbortSignal,
  beforeDispatch?: () => Promise<void>,
  reservationId?: string,
  expectedDatabase?: string,
): Promise<AdminOutcome> {
  const label = ddlLabel(op);
  if (expectedDatabase !== undefined) {
    const problem = currentDatabaseProblem(connectionId, expectedDatabase);
    if (problem) return { status: "failed", error: errorInfo(new Error(problem)), result: null };
  }
  const outcome = await guarded(
    connectionId,
    expectedDatabase === undefined ? label : `${label} in database ${expectedDatabase}`,
    () => {
      if (expectedDatabase !== undefined) {
        const problem = currentDatabaseProblem(connectionId, expectedDatabase);
        if (problem) throw new Error(problem);
        return ipc.admin.applyDdl(connectionId, op, reservationId, expectedDatabase);
      }
      return reservationId === undefined
        ? ipc.admin.applyDdl(connectionId, op)
        : ipc.admin.applyDdl(connectionId, op, reservationId);
    },
    signal,
    beforeDispatch,
  );
  if (outcome.status !== "done") return outcome;
  if (op.op === "createSchema" || op.op === "dropSchema") {
    void qc.invalidateQueries({ queryKey: schemaKeys.schemas(connectionId) });
    invalidateSchema(qc, connectionId);
  } else {
    void qc.invalidateQueries({ queryKey: schemaKeys.databases(connectionId) });
  }
  if (
    op.op === "dropSchema" &&
    (expectedDatabase === undefined ||
      useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase === expectedDatabase)
  ) {
    forgetSchema(connectionId, op.name);
  }
  return outcome;
}

/**
 * After DROP SCHEMA: its tables' tabs close (nothing is left to show or commit), and the sidebar
 * falls back to the default schema if it showed the dropped one.
 */
function forgetSchema(connectionId: string, schema: string) {
  const tabs = useTabsStore.getState();
  const ids = tabs.tabs
    .filter((t) => isTableTab(t) && t.connectionId === connectionId && t.table.schema === schema)
    .map((t) => t.id);
  if (ids.length > 0) tabs.forceClose(ids);
  const conns = useConnectionsStore.getState();
  if (conns.byId[connectionId]?.currentSchema === schema)
    conns.setCurrentSchema(connectionId, null);
}
