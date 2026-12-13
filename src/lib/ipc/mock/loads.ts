// The mock's table loads (browse_table / count_table_rows) that carry a query id: `cancel_query`
// flags them, and the load, which polls the flag while it "runs", fails with CANCELLED like the
// backend does.
import type { InvokeArgs } from "../transport";
import { mockError } from "./transport";

interface Load {
  cancelled: boolean;
}

const loads = new Map<string, Load>();

/** Registers the load under `queryId` (none: not cancellable); call `end` when it is over. */
export function startLoad(queryId: unknown): { check(): void; end(): void } {
  if (typeof queryId !== "string") return { check() {}, end() {} };
  const load: Load = { cancelled: false };
  loads.set(queryId, load);
  return {
    check() {
      if (load.cancelled) mockError("CANCELLED", "query cancelled");
    },
    end() {
      if (loads.get(queryId) === load) loads.delete(queryId);
    },
  };
}

/** `cancel_query` for a load: true when one was running under the id. */
export function cancelLoad(queryId: unknown): boolean {
  const load = loads.get(String(queryId));
  if (!load) return false;
  load.cancelled = true;
  return true;
}

/** Test helper: nothing is loading. */
export function resetMockLoads(): void {
  loads.clear();
}

/**
 * Makes a mock table load honour `cancel_query`: a `queryId` argument registers it while it
 * runs, and a load cancelled meanwhile fails with CANCELLED instead of returning its result.
 */
export function cancellableLoad(
  handler: (args: InvokeArgs) => unknown | Promise<unknown>,
): (args: InvokeArgs) => Promise<unknown> {
  return async (args) => {
    const load = startLoad(args.queryId);
    try {
      const result = await handler(args);
      load.check();
      return result;
    } finally {
      load.end();
    }
  };
}
