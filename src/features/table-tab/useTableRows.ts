import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useMemo, useRef } from "react";
import {
  ipc,
  tableKey,
  type BrowseRequest,
  type FilterGroup,
  type RowCount,
  type TableRef,
} from "@/lib/ipc";

type TableReadToken = number | readonly [tabId: string, refreshToken: number];

export const rowKeys = {
  page: (
    connectionId: string,
    table: TableRef,
    req: Omit<BrowseRequest, "table">,
    token: TableReadToken,
  ) => ["rows", connectionId, tableKey(table), req, token] as const,
  count: (
    connectionId: string,
    table: TableRef,
    filter: FilterGroup | null,
    token: TableReadToken,
    estimate: CountEstimate = DEFAULT_ESTIMATE,
  ) => ["count", connectionId, tableKey(table), filter, token, estimate] as const,
  meta: (connectionId: string, table: TableRef) =>
    ["table", connectionId, table.schema ?? "", table.name] as const,
};

export function hasNextOffsetPage(
  offset: number,
  limit: number,
  pageRows: number,
  count: RowCount | null,
): boolean {
  // An estimate can describe the table while only the current page can guide navigation.
  return count?.exact ? offset + limit < count.count : pageRows === limit;
}

/**
 * The Stop of a table's loads (page and count). react-query aborts a query's `signal` when it is
 * abandoned (tab closed, other page / filter, switched away), which cancels the load on the server;
 * this adds the user's own Stop, which aborts what is loading now so the query fails with
 * `CANCELLED` ("Load cancelled") instead of reverting.
 */
export interface LoadStop {
  /** A signal that aborts with `signal` or on `stop()`; `release` once the load has ended. */
  link(signal: AbortSignal): { signal: AbortSignal; release(): void };
  stop(): void;
}

export function useLoadStop(): LoadStop {
  const live = useRef(new Set<AbortController>());
  return useMemo<LoadStop>(
    () => ({
      link(signal) {
        const ctl = new AbortController();
        const abort = () => ctl.abort();
        if (signal.aborted) abort();
        else signal.addEventListener("abort", abort, { once: true });
        live.current.add(ctl);
        return {
          signal: ctl.signal,
          release: () => {
            signal.removeEventListener("abort", abort);
            live.current.delete(ctl);
          },
        };
      },
      stop() {
        for (const ctl of [...live.current]) ctl.abort();
      },
    }),
    [],
  );
}

/** Runs `load` with the query's abort signal, also aborted by `stop` when there is one. */
async function linked<T>(
  signal: AbortSignal,
  stop: LoadStop | undefined,
  load: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  if (!stop) return load(signal);
  const linkedSignal = stop.link(signal);
  try {
    return await load(linkedSignal.signal);
  } finally {
    linkedSignal.release();
  }
}

export function useTableMeta(connectionId: string, table: TableRef) {
  return useQuery({
    queryKey: rowKeys.meta(connectionId, table),
    queryFn: () => ipc.schema.table(connectionId, table),
    staleTime: 5 * 60_000,
  });
}

/**
 * One page of rows. `hold`: the page carries staged edits, which name their columns by position in
 * it; it is then never refetched behind the user's back (remounting after switching to the
 * structure view, window focus, reconnect) nor garbage-collected, so a schema change cannot move
 * the edits onto other columns. Changing the request (paging, sorting, filtering, ⌘R) still goes
 * through the pending-edits guard.
 */
export function useTableRows(
  connectionId: string,
  table: TableRef,
  req: Omit<BrowseRequest, "table"> | null,
  token: TableReadToken,
  hold = false,
  stop?: LoadStop,
) {
  return useQuery({
    queryKey: rowKeys.page(
      connectionId,
      table,
      req ?? { columns: null, filter: null, sort: [], limit: 0, offset: 0 },
      token,
    ),
    queryFn: ({ signal }) =>
      linked(signal, stop, async (signal) => {
        const page = await ipc.browse.rows(connectionId, { table, ...req! }, { signal });
        // Equal BLOB previews can hide changed bytes. Keep a distinct snapshot even when
        // the query cache structurally shares every cell with the previous response.
        return { ...page, browseRevision: crypto.randomUUID() };
      }),
    enabled: req !== null,
    placeholderData: keepPreviousData,
    staleTime: hold ? Infinity : 15_000,
    gcTime: hold ? Infinity : 5 * 60_000,
    refetchOnMount: !hold,
    refetchOnWindowFocus: !hold,
    refetchOnReconnect: !hold,
  });
}

/**
 * "Estimate count when table has more than [N] rows": `above` is N, or null to always count
 * exactly (the preference unchecked).
 */
export interface CountEstimate {
  above: number | null;
}

export const DEFAULT_ESTIMATE: CountEstimate = { above: 500_000 };

export function useRowCount(
  connectionId: string,
  table: TableRef,
  filter: FilterGroup | null,
  token: TableReadToken,
  enabled: boolean,
  estimate: CountEstimate = DEFAULT_ESTIMATE,
  stop?: LoadStop,
) {
  return useQuery({
    queryKey: rowKeys.count(connectionId, table, filter, token, estimate),
    queryFn: ({ signal }) =>
      linked(signal, stop, (signal) =>
        ipc.browse.count(connectionId, table, filter, estimate.above === null, estimate.above, {
          signal,
        }),
      ),
    enabled,
    placeholderData: keepPreviousData,
    staleTime: 15_000,
  });
}
