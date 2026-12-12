import { describe, expect, it } from "vitest";
import { ipc, type ApplyRequest, type RowKey, type Value } from "@/lib/ipc";
import { tableMetaFor } from "./fixtures";
import { cancellableLoad } from "./loads";
import "./query";
import { rowsFor } from "./rows";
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

  it("reads a full binary value only from a unique remaining match and refuses unsafe writes", async () => {
    const { connectionId } = await ipc.connections.connect("p-local-pg");
    const table = { schema: "public", name: "types_zoo" };
    const meta = tableMetaFor("postgres", table.schema, table.name)!;
    const rows = rowsFor("postgres:public.types_zoo", meta.columns, meta.rowEstimate ?? 25);
    const first = rows[0]!;
    const second = rows[1]!;
    const numberColumn = meta.columns.findIndex((c) => c.name === "c_smallint");
    const binaryColumn = meta.columns.findIndex((c) => c.name === "c_bytea");
    const marker: Value = { t: "int", v: -20_031 };
    const prefix = "a".repeat(65_536);
    const suffix = "b".repeat(4_464);
    const full: Value = {
      t: "bytes",
      v: { base64: btoa(prefix + suffix), len: 70_000, truncated: false },
    };
    const preview: Value = {
      t: "bytes",
      v: { base64: btoa(prefix), len: 70_000, truncated: true },
    };
    const key: RowKey = { kind: "allColumns", value: { c_smallint: marker, c_bytea: preview } };

    try {
      rows[0] = first.slice();
      rows[0]![numberColumn] = marker;
      rows[0]![binaryColumn] = full;
      await expect(ipc.browse.cell(connectionId, table, key, "c_bytea")).resolves.toEqual(full);

      for (const changed of [prefix, "c" + prefix.slice(1) + suffix]) {
        rows[0]![binaryColumn] = {
          t: "bytes",
          v: { base64: btoa(changed), len: changed.length, truncated: false },
        };
        await expect(ipc.browse.cell(connectionId, table, key, "c_bytea")).rejects.toMatchObject({
          code: "INVALID_INPUT",
          message: expect.stringContaining("Refresh the table"),
        });
      }
      rows[0]![binaryColumn] = full;

      rows[1] = second.slice();
      rows[1]![numberColumn] = marker;
      await expect(ipc.browse.cell(connectionId, table, key, "c_bytea")).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("single row"),
      });

      const missing: RowKey = { kind: "allColumns", value: { c_smallint: marker } };
      for (const unsafe of [key, missing]) {
        const req: ApplyRequest = {
          table,
          changes: [{ op: "delete", rowId: "row", key: unsafe }],
          returning: false,
        };
        for (const command of ["preview_changes", "apply_changes"])
          await expect(mockInvoke(command, { connectionId, req })).rejects.toMatchObject({
            code: "INVALID_INPUT",
          });
      }
      expect(rows[0]?.[binaryColumn]).toEqual(full);
      expect(rows[1]?.[numberColumn]).toEqual(marker);
    } finally {
      rows[0] = first;
      rows[1] = second;
      await ipc.connections.disconnect(connectionId);
    }
  });

  it("refuses a stale primary-key map even when it selects exactly one existing row", async () => {
    const { connectionId } = await ipc.connections.connect("p-local-pg");
    const table = { schema: "public", name: "users" };
    const meta = tableMetaFor("postgres", table.schema, table.name)!;
    const rows = rowsFor("postgres:public.users", meta.columns, meta.rowEstimate ?? 25);
    const first = rows[0]!;
    const email = first[meta.columns.findIndex((column) => column.name === "email")]!;
    const id = first[meta.columns.findIndex((column) => column.name === "id")]!;
    const name = { t: "text", v: "Verified edit" } as const;
    const request = (key: RowKey): ApplyRequest => ({
      table,
      changes: [{ op: "update", rowId: "row", key, changes: { name } }],
      returning: true,
    });

    try {
      const stale = request({ kind: "pk", value: { email } });
      const rejected = await Promise.allSettled([
        ipc.mutate.preview(connectionId, stale),
        ipc.mutate.apply(connectionId, stale),
      ]);
      for (const outcome of rejected)
        expect(outcome).toMatchObject({
          status: "rejected",
          reason: {
            code: "INVALID_INPUT",
            message:
              "The table's primary key changed. Refresh the data and stage the changes again.",
          },
        });
      expect(rows[0]).toBe(first);

      const valid = request({ kind: "pk", value: { id } });
      expect(await ipc.mutate.preview(connectionId, valid)).toEqual([
        expect.stringContaining('WHERE "id" ='),
      ]);
      expect(await ipc.mutate.apply(connectionId, valid)).toMatchObject({
        success: true,
        results: [{ affected: 1, returned: { name } }],
      });
    } finally {
      rows[0] = first;
      await ipc.connections.disconnect(connectionId);
    }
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

  it.each(["rows", "cell"] as const)(
    "%s refuses a stale database target after the same connection switches databases",
    async (command) => {
      const { connectionId, currentDatabase } = await ipc.connections.connect("p-local-pg");
      const table = { schema: "public", name: "users" };
      const key = { kind: "pk", value: { id: { t: "int", v: 1 } } } as const;
      const load = (database: string | null) => {
        const opts = { databaseTarget: { database } };
        return command === "rows"
          ? ipc.browse.rows(
              connectionId,
              { table, columns: null, filter: null, sort: [], limit: 1, offset: 0 },
              opts,
            )
          : ipc.browse.cell(connectionId, table, key, "email", opts);
      };
      try {
        await expect(load(currentDatabase)).resolves.toBeDefined();
        const switched = await ipc.connections.switchDatabase(connectionId, "another_db");
        expect(switched.connectionId).toBe(connectionId);
        expect(switched.currentDatabase).not.toBe(currentDatabase);

        await expect(load(currentDatabase)).rejects.toMatchObject({ code: "INVALID_INPUT" });
        await expect(load(null)).rejects.toMatchObject({ code: "INVALID_INPUT" });
        await expect(load(switched.currentDatabase)).resolves.toBeDefined();
      } finally {
        await ipc.connections.disconnect(connectionId);
      }
    },
  );
});
