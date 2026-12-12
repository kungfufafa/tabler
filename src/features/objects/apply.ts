import type { QueryClient } from "@tanstack/react-query";
import { guardExecution } from "@/features/safety/guard";
import { errorInfo, payloadInfo, type DdlErrorInfo } from "@/features/structure/previewState";
import { ipc, type DatabaseTarget, type DdlPlan, type ObjectOp } from "@/lib/ipc";
import { OBJECT_PLAN_CHANGED, sameDdlPlan } from "@/lib/ipc/ddlPlan";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";

export const objectPreviewKey = (
  connectionId: string,
  op: ObjectOp | null,
  target: DatabaseTarget | undefined,
) => ["objectPreview", connectionId, target, op] as const;

export const OBJECT_DATABASE_CHANGED =
  "The database changed. Reopen the object operation in the database you want to change.";

export function objectTargetAvailable(source: OpenConnection): boolean {
  const id = source.info.connectionId;
  const { byId, disconnecting } = useConnectionsStore.getState();
  const current = byId[id];
  return (
    !disconnecting.includes(id) &&
    !source.switchingDatabase &&
    !current?.switchingDatabase &&
    sameConnectionTarget(source, current) &&
    current.info.readOnly === source.info.readOnly
  );
}

/** Plans `op`, asks the connection's safe mode about its statements, then runs it. */
export async function guardedApply(
  qc: QueryClient,
  connectionId: string,
  op: ObjectOp,
  source: OpenConnection | undefined,
  expectedPlan?: DdlPlan,
): Promise<
  | { status: "done"; plan: DdlPlan }
  | { status: "cancelled" }
  | { status: "failed"; error: DdlErrorInfo }
> {
  const changed = () => ({
    status: "failed" as const,
    error: errorInfo(new Error(OBJECT_DATABASE_CHANGED)),
  });
  if (!source || source.info.connectionId !== connectionId || !objectTargetAvailable(source))
    return changed();
  const target = { database: source.info.currentDatabase };
  const queryKey = objectPreviewKey(connectionId, op, target);
  const pending = new AbortController();
  const stopWatching = useConnectionsStore.subscribe(() => {
    if (!objectTargetAvailable(source)) pending.abort();
  });
  const failed = (error: DdlErrorInfo) => {
    if (error.code === OBJECT_PLAN_CHANGED.code) {
      void qc.invalidateQueries({ queryKey, exact: true });
    }
    return { status: "failed" as const, error };
  };
  try {
    const plan = await qc.fetchQuery({
      queryKey,
      queryFn: () => ipc.objects.preview(connectionId, op, target),
      staleTime: Infinity,
    });
    if (pending.signal.aborted) return changed();
    if (expectedPlan && !sameDdlPlan(expectedPlan, plan)) {
      return { status: "failed", error: errorInfo(OBJECT_PLAN_CHANGED) };
    }
    const approved = await guardExecution(
      connectionId,
      { kind: "commit", statements: plan.statements },
      pending.signal,
    );
    if (pending.signal.aborted) return changed();
    if (!approved) return { status: "cancelled" };
    stopWatching();
    const r = await ipc.objects.apply(connectionId, op, target, plan);
    if (r.error) return failed(payloadInfo(r.error));
    return { status: "done", plan };
  } catch (e) {
    if (pending.signal.aborted) return changed();
    return failed(errorInfo(e));
  } finally {
    stopWatching();
  }
}
