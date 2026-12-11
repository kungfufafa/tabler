import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderHook, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ipc, type BrowsePage, type RowCount } from "@/lib/ipc";
import { useLoadStop, useRowCount, useTableRows } from "./useTableRows";

const table = { schema: "public", name: "users" };
const req = { columns: null, filter: null, sort: [], limit: 100, offset: 0 };

function wrapper() {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={qc}>{children}</QueryClientProvider>
  );
}

/** A browse that never answers until its signal aborts (then fails like the backend does). */
function hangingRows() {
  const signals: AbortSignal[] = [];
  const spy = vi.spyOn(ipc.browse, "rows").mockImplementation(
    (_c, _r, opts) =>
      new Promise<BrowsePage>((_, reject) => {
        const signal = opts?.signal;
        if (!signal) return;
        signals.push(signal);
        signal.addEventListener("abort", () =>
          reject({ code: "CANCELLED", message: "Load cancelled" }),
        );
      }),
  );
  return { signals, spy };
}

afterEach(() => vi.restoreAllMocks());

describe("table loads and their cancel", () => {
  it("abandoning the page (the tab closes) aborts the load, which cancels it on the server", async () => {
    const { signals, spy } = hangingRows();
    const view = renderHook(() => useTableRows("c1", table, req, 0), { wrapper: wrapper() });
    await waitFor(() => expect(signals).toHaveLength(1));
    expect(signals[0]!.aborted).toBe(false);
    view.unmount();
    await waitFor(() => expect(signals[0]!.aborted).toBe(true));
    expect(spy).toHaveBeenCalledTimes(1);
  });

  it("another page or filter abandons the load still running", async () => {
    const { signals } = hangingRows();
    const view = renderHook(({ offset }) => useTableRows("c1", table, { ...req, offset }, 0), {
      wrapper: wrapper(),
      initialProps: { offset: 0 },
    });
    await waitFor(() => expect(signals).toHaveLength(1));
    view.rerender({ offset: 100 });
    await waitFor(() => expect(signals).toHaveLength(2));
    expect(signals[0]!.aborted).toBe(true);
    expect(signals[1]!.aborted).toBe(false);
  });

  it("Stop aborts the page and the count together and they fail as CANCELLED", async () => {
    const { signals } = hangingRows();
    const counts: AbortSignal[] = [];
    vi.spyOn(ipc.browse, "count").mockImplementation(
      (_c, _t, _f, _e, _a, opts) =>
        new Promise<RowCount>((_, reject) => {
          counts.push(opts!.signal!);
          opts!.signal!.addEventListener("abort", () =>
            reject({ code: "CANCELLED", message: "Load cancelled" }),
          );
        }),
    );
    const view = renderHook(
      () => {
        const stop = useLoadStop();
        return {
          stop,
          rows: useTableRows("c1", table, req, 0, false, stop),
          count: useRowCount("c1", table, null, 0, true, undefined, stop),
        };
      },
      { wrapper: wrapper() },
    );
    await waitFor(() => expect(signals).toHaveLength(1));
    await waitFor(() => expect(counts).toHaveLength(1));
    view.result.current.stop.stop();
    await waitFor(() => expect(view.result.current.rows.isError).toBe(true));
    await waitFor(() => expect(view.result.current.count.isError).toBe(true));
    expect(signals[0]!.aborted && counts[0]!.aborted).toBe(true);
    expect(view.result.current.rows.error).toMatchObject({ code: "CANCELLED" });
  });
});
