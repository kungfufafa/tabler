import { useCallback, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { ipc, toIpcError, type Dialect } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { runsQuery, type BoardObject } from "./model";
import { defaultVariables, dropdownOptions, initialOption, scoreNumber, valueKey } from "./results";
import { runBoardQuery } from "./runner";
import { RefreshScheduler, type RunTrigger, type Scheduled } from "./scheduler";
import {
  boardRuntime,
  seedVariables,
  setRun,
  setVariable,
  useMetricsStore,
  type BoardScope,
  type ObjectRun,
} from "./store";

export interface BoardRuntime {
  /** An input or dropdown changed: its wired objects refresh. */
  fire: (sourceId: string) => void;
  /** Runs one object now. */
  refresh: (objectId: string) => void;
  /** Runs every object that has a query (⌘R). */
  refreshAll: () => void;
  /** A button: runs its SQL (if any), then refreshes the objects wired to it. */
  click: (buttonId: string) => Promise<void>;
}

const EMPTY: BoardObject[] = [];

interface PendingRun {
  queryId: string;
  previous: ObjectRun | undefined;
  state: ObjectRun;
}

function canQuery(scope: BoardScope): boolean {
  const { connectionId, database } = scope;
  return (
    useConnectionsStore.getState().byId[connectionId]?.info.currentDatabase === database &&
    useDatabaseSwitchStore.getState().pending[connectionId] === undefined
  );
}

/**
 * What the scheduler is told of the board. Buttons are in it too: `runsQuery` is false for them
 * (the scheduler never runs a button or arms a timer for it), but `fire` finds the objects wired
 * to a clicked button only through its entry.
 */
const scheduled = (objects: readonly BoardObject[]): Scheduled[] =>
  objects.map((o) => ({ id: o.id, refresh: o.refresh, runs: runsQuery(o), targets: o.targets }));

function errorText(err: unknown): string {
  return err instanceof Error && err.name === "BoardQueryError"
    ? err.message
    : toIpcError(err).message;
}

/**
 * Runs a board's objects on a connection while its tab is shown (`RefreshScheduler`): results,
 * errors and variables live in the metrics store, so they survive switching tabs. Running
 * queries are cancelled when the tab goes away.
 */
export function useBoardRuntime(scope: BoardScope, dialect: Dialect): BoardRuntime {
  const { boardId, connectionId } = scope;
  const objects = useMetricsStore((s) => s.boards[boardId]?.objects ?? EMPTY);
  const scheduler = useRef<RefreshScheduler | null>(null);
  const inflight = useRef(new Map<string, PendingRun>());

  const objectOf = useCallback(
    (id: string) => useMetricsStore.getState().boards[boardId]?.objects.find((o) => o.id === id),
    [boardId],
  );

  /** A dropdown got its options: keep its value if it is one of them, else take the first. */
  const settleDropdown = useCallback(
    (o: BoardObject) => {
      const state = boardRuntime(useMetricsStore.getState(), scope);
      const result = state.runs[o.id]?.result ?? null;
      const options = dropdownOptions(o, result);
      const current = state.vars[o.variable];
      if (current && options.some((opt) => valueKey(opt.value) === valueKey(current))) return;
      setVariable(scope, o.variable, initialOption(o, options));
      // Nobody chose that option: what it refreshes is an automatic run (a write is not run).
      scheduler.current?.fire(o.id, "open");
    },
    [scope],
  );

  const run = useCallback(
    async (id: string, trigger: RunTrigger) => {
      const o = objectOf(id);
      if (!o || !scheduler.current || inflight.current.has(id) || !canQuery(scope)) return false;
      const runtime = boardRuntime(useMetricsStore.getState(), scope);
      const before = runtime.runs[id];
      if (before?.status === "running") return false;
      const queryId = crypto.randomUUID();
      const pending: PendingRun = {
        queryId,
        previous: before,
        state: {
          result: before?.result ?? null,
          previous: before?.previous ?? null,
          at: before?.at ?? null,
          status: "running",
          error: null,
        },
      };
      inflight.current.set(id, pending);
      setRun(scope, id, pending.state);
      const ownsRun = () =>
        inflight.current.get(id) === pending &&
        boardRuntime(useMetricsStore.getState(), scope).runs[id] === pending.state;
      const isCurrent = () => ownsRun() && canQuery(scope);
      try {
        const result = await runBoardQuery({
          connectionId,
          dialect,
          sql: o.sql,
          values: runtime.vars,
          allowWrites: o.allowWrites,
          timeoutSecs: o.timeoutSecs,
          queryId,
          quiet: trigger !== "manual",
          automatic: trigger !== "manual" && trigger !== "button",
          isCurrent,
        });
        if (!isCurrent()) return false;
        const previous =
          o.kind === "scoreboard" ? scoreNumber(before?.result, o.valueColumn) : null;
        setRun(scope, id, { status: "ok", result, error: null, previous, at: Date.now() });
        if (o.kind === "dropdown" && o.variable) settleDropdown(o);
        if (o.kind === "button" && result.affected !== null)
          toast.success(
            `${o.title}: ${result.affected} row${result.affected === 1 ? "" : "s"} affected`,
          );
        return true;
      } catch (err) {
        if (isCurrent()) {
          const error = errorText(err);
          setRun(scope, id, {
            ...pending.state,
            status: "error",
            result: o.kind === "button" ? pending.state.result : null,
            error,
            at: Date.now(),
          });
          if (o.kind === "button") toast.error(`Could not run ${o.title}`, { description: error });
        }
        return false;
      } finally {
        if (ownsRun()) setRun(scope, id, before);
        if (inflight.current.get(id) === pending) inflight.current.delete(id);
      }
    },
    [connectionId, dialect, objectOf, scope, settleDropdown],
  );

  const objectsRef = useRef(objects);
  objectsRef.current = objects;

  useEffect(() => {
    const s = new RefreshScheduler(run);
    scheduler.current = s;
    const current = objectsRef.current;
    seedVariables(scope, defaultVariables(current));
    // Objects already showing a result (the tab was away) only refresh on their own schedule.
    const runs = boardRuntime(useMetricsStore.getState(), scope).runs;
    s.start(scheduled(current), (id) => {
      const last = runs[id];
      const o = current.find((x) => x.id === id);
      return !last || last.status !== "ok" || o?.refresh.mode === "interval";
    });
    const running = inflight.current;
    return () => {
      s.stop();
      if (scheduler.current === s) scheduler.current = null;
      const pending = [...running];
      running.clear();
      for (const [id, run] of pending) {
        if (boardRuntime(useMetricsStore.getState(), scope).runs[id] === run.state)
          setRun(scope, id, run.previous);
        void ipc.query.cancel(connectionId, run.queryId, true).catch(() => {});
      }
    };
  }, [connectionId, run, scope]);

  useEffect(() => {
    seedVariables(scope, defaultVariables(objects));
    scheduler.current?.update(scheduled(objects));
  }, [objects, scope]);

  const click = useCallback(
    async (buttonId: string) => {
      const o = objectOf(buttonId);
      const s = scheduler.current;
      if (!o || !s) return;
      if (o.sql.trim() !== "" && !(await run(buttonId, "manual"))) return;
      if (scheduler.current === s) s.fire(buttonId, "button");
    },
    [objectOf, run],
  );

  return useMemo(
    () => ({
      fire: (id) => scheduler.current?.fire(id),
      refresh: (id) => scheduler.current?.refresh(id),
      refreshAll: () => scheduler.current?.refreshAll(),
      click,
    }),
    [click],
  );
}
