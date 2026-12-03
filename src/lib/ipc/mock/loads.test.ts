import { describe, expect, it } from "vitest";
import { ipc } from "@/lib/ipc";
import { cancellableLoad } from "./loads";
import "./query";
import { mockInvoke, registerMock } from "./transport";

describe("mock table loads", () => {
  it("a load under a query id that cancel_query reaches fails with CANCELLED", async () => {
    let release: () => void = () => {};
    const slow = cancellableLoad(() => new Promise<string>((r) => (release = () => r("rows"))));
    registerMock("slow_load_for_test", slow);
    const queryId = crypto.randomUUID();
    const load = mockInvoke<string>("slow_load_for_test", { queryId });
    const settled = load.then(
      (v) => v,
      (e: { code: string }) => e.code,
    );
    await mockInvoke("cancel_query", { connectionId: "c", queryId });
    release();
    expect(await settled).toBe("CANCELLED");
    // The id is free again, and a load nobody cancels returns its result.
    const again = mockInvoke<string>("slow_load_for_test", { queryId });
    release();
    expect(await again).toBe("rows");
  });

  it("fetch_cell takes the id: cancelled through the facade's signal, answers otherwise", async () => {
    const info = await ipc.connections.connect("p-local-pg");
    const table = { schema: "public", name: "users" };
    const key = { kind: "pk", value: { id: { t: "int", v: 1 } } } as const;
    const ctl = new AbortController();
    const aborted = ipc.browse.cell(info.connectionId, table, key, "email", { signal: ctl.signal });
    const settled = aborted.then(
      () => "answered",
      (e: { code: string }) => e.code,
    );
    ctl.abort();
    expect(await settled).toBe("CANCELLED");
    const cell = await ipc.browse.cell(info.connectionId, table, key, "email", {
      signal: new AbortController().signal,
    });
    expect(cell.t).not.toBe("error");
  });

  it("browse_table and count_table_rows take the id and still answer", async () => {
    const info = await ipc.connections.connect("p-local-pg");
    const table = { schema: "public", name: "users" };
    const page = await mockInvoke<{ rows: unknown[] }>("browse_table", {
      connectionId: info.connectionId,
      req: { table, columns: null, filter: null, sort: [], limit: 10, offset: 0 },
      queryId: crypto.randomUUID(),
    });
    expect(page.rows.length).toBeGreaterThan(0);
    const count = await mockInvoke<{ count: number }>("count_table_rows", {
      connectionId: info.connectionId,
      table,
      filter: null,
      exact: true,
      queryId: crypto.randomUUID(),
    });
    expect(count.count).toBeGreaterThan(0);
    await ipc.connections.disconnect(info.connectionId);
  });
});
