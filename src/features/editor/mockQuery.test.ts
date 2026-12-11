import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type QueryEvent } from "@/lib/ipc";
import { resetMockQueryState } from "@/lib/ipc/mock/query";

let connectionId = "";

beforeAll(async () => {
  connectionId = (await ipc.connections.connect("p-local-pg")).connectionId;
});

beforeEach(() => resetMockQueryState({ emptyHistory: true }));

afterAll(async () => {
  await ipc.connections.disconnect(connectionId);
});

async function run(sql: string, options = {}) {
  const events: QueryEvent[] = [];
  const results = await ipc.query.run(connectionId, crypto.randomUUID(), sql, options, (e) =>
    events.push(e),
  );
  return { events, results };
}

it.each(["Run", "Explain Analyze"] as const)(
  "refuses %s on a different database with the same connection ID",
  async (command) => {
    const opening = await ipc.connections.connect("p-local-pg");
    const id = opening.connectionId;
    const events: QueryEvent[] = [];
    const submit = (database: string | null) => {
      const queryId = crypto.randomUUID();
      const expected = { database };
      return command === "Run"
        ? ipc.query.run(id, queryId, "select 42", {}, (e) => events.push(e), expected)
        : ipc.query.explain(id, "select 42", "analyze", queryId, undefined, expected);
    };
    try {
      const switched = await ipc.connections.switchDatabase(id, "qa_query_target_other");
      expect(switched.currentDatabase).not.toBe(opening.currentDatabase);
      await expect(submit(opening.currentDatabase)).rejects.toMatchObject({
        code: "INVALID_INPUT",
        message: expect.stringContaining("The database changed"),
      });
      expect(events).toEqual([]);
      expect(await ipc.history.list()).toEqual([]);

      await expect(submit(switched.currentDatabase)).resolves.toBeDefined();
      expect(await ipc.history.list()).toMatchObject([{ database: switched.currentDatabase }]);
    } finally {
      await ipc.connections.disconnect(id);
    }
  },
);

describe("mock run_sql", () => {
  it("streams table rows in chunks with spans and a done event", async () => {
    const { events, results } = await run("select 1;\nselect id, email from users limit 5");
    expect(events.map((e) => e.event)).toEqual([
      "started",
      "columns",
      "rows",
      "finished",
      "started",
      "columns",
      "rows",
      "finished",
      "done",
    ]);
    const second = events[4];
    expect(second).toEqual({
      event: "started",
      data: {
        index: 1,
        sql: "select id, email from users limit 5",
        span: { start: 10, end: 45, line: 2 },
      },
    });
    expect(results[1]).toMatchObject({ kind: "rows", rowCount: 5, truncated: false });
    expect(results[1]?.columns.map((c) => c.name)).toEqual(["id", "email"]);
  });

  it("caps rows at maxRows and marks the result truncated", async () => {
    const { events, results } = await run("select * from events_big", { maxRows: 1200 });
    const chunks = events.filter((e) => e.event === "rows");
    expect(chunks.map((e) => (e.event === "rows" ? e.data.rows.length : 0))).toEqual([
      500, 500, 200,
    ]);
    expect(results[0]).toMatchObject({ rowCount: 1200, truncated: true });
  });

  it("reports syntax errors with a position relative to the whole text and stops", async () => {
    const { events, results } = await run("select 1;\n  selec 2;\nselect 3");
    const failed = events.find((e) => e.event === "failed");
    expect(failed?.event === "failed" && failed.data.error).toMatchObject({
      code: "DB_ERROR",
      sqlstate: "42601",
      message: 'syntax error at or near "selec"',
      position: { offset: 12, line: 2, column: 3 },
      statementIndex: 1,
    });
    expect(results).toHaveLength(2);
  });

  it("reports unknown tables and affected rows", async () => {
    const missing = await run("select * from nope");
    expect(missing.results[0]?.error?.message).toBe('relation "nope" does not exist');
    const dml = await run(
      "update posts set views = 0 where id = 1; insert into tags (name) values ('a'), ('b')",
    );
    expect(dml.results.map((r) => [r.kind, r.affected])).toEqual([
      ["affected", 3],
      ["affected", 2],
    ]);
  });

  it("selects literals without FROM", async () => {
    const { events } = await run("select 1 as one, 'it''s', true");
    const cols = events.find((e) => e.event === "columns");
    const rows = events.find((e) => e.event === "rows");
    expect(cols?.event === "columns" && cols.data.columns.map((c) => c.name)).toEqual([
      "one",
      "?column?",
      "bool",
    ]);
    expect(rows?.event === "rows" && rows.data.rows[0]).toEqual([
      { t: "int", v: 1 },
      { t: "text", v: "it's" },
      { t: "bool", v: true },
    ]);
  });

  it("cancels a sleeping statement", async () => {
    const queryId = crypto.randomUUID();
    const events: QueryEvent[] = [];
    let started!: () => void;
    const registered = new Promise<void>((resolve) => {
      started = resolve;
    });
    const pending = ipc.query.run(
      connectionId,
      queryId,
      "select pg_sleep(5); select 2",
      {},
      (e) => {
        events.push(e);
        if (e.event === "started") started();
      },
    );
    await registered;
    await ipc.query.cancel(connectionId, queryId);
    const results = await pending;
    expect(results).toHaveLength(1);
    expect(results[0]?.error).toMatchObject({ code: "CANCELLED", sqlstate: "57014" });
    expect(events.at(-1)?.event).toBe("done");
  });

  it("consumes an early Cancel once for its exact connection and query ID", async () => {
    const other = (await ipc.connections.connect("p-local-pg")).connectionId;
    const queryId = crypto.randomUUID();
    try {
      await ipc.query.cancel(connectionId, queryId, true);
      await ipc.query.cancel(connectionId, queryId, true);
      await expect(ipc.query.run(other, queryId, "select 1", {}, () => {})).resolves.toMatchObject([
        { error: null },
      ]);
      const events: QueryEvent[] = [];
      await expect(
        ipc.query.run(connectionId, queryId, "select 1", {}, (event) => events.push(event)),
      ).rejects.toMatchObject({ payload: { code: "CANCELLED" } });
      expect(events).toEqual([]);
      await expect(ipc.query.explain(connectionId, "select 1", "plan", queryId)).resolves.toEqual(
        expect.objectContaining({ durationMs: expect.any(Number) }),
      );
    } finally {
      await ipc.connections.disconnect(other);
    }
  });

  it("only remembers an absent Cancel when requested for a UUID query ID", async () => {
    const absent = crypto.randomUUID();
    await ipc.query.cancel(connectionId, absent);
    await ipc.query.cancel(connectionId, "legacy-query", true);
    for (const id of [absent, "legacy-query"]) {
      await expect(
        ipc.query.run(connectionId, id, "select 1", {}, () => {}),
      ).resolves.toMatchObject([{ error: null }]);
    }
  });

  it("honours a remembered Cancel before looking up the connection", async () => {
    const missing = crypto.randomUUID();
    const queryId = crypto.randomUUID();
    await ipc.query.cancel(missing, queryId, true);
    await expect(ipc.query.explain(missing, "select 1", "plan", queryId)).rejects.toMatchObject({
      payload: { code: "CANCELLED" },
    });
  });

  it("bounds remembered cancellations and lets their entries expire", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const ids = Array.from({ length: 256 }, () => crypto.randomUUID());
      await Promise.all(ids.map((id) => ipc.query.cancel(connectionId, id, true)));
      vi.setSystemTime(Date.now() + 59_000);
      await ipc.query.cancel(connectionId, ids[0]!, true);
      const overflow = crypto.randomUUID();
      await expect(ipc.query.cancel(connectionId, overflow, true)).rejects.toThrow();

      vi.setSystemTime(Date.now() + 1_000);
      await ipc.query.cancel(connectionId, overflow, true);
      await expect(
        ipc.query.run(connectionId, ids[0]!, "select 1", {}, () => {}),
      ).resolves.toMatchObject([{ error: null }]);
      await expect(
        ipc.query.explain(connectionId, "select 1", "plan", overflow),
      ).rejects.toMatchObject({
        payload: { code: "CANCELLED" },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("records history, searchable, deletable and clearable", async () => {
    await run("select 1; select * from users limit 2");
    let list = await ipc.history.list({ search: "USERS" });
    expect(list.map((h) => h.sql)).toEqual(["select * from users limit 2"]);
    expect(list[0]).toMatchObject({ success: true, rowCount: 2, connectionName: "Local Postgres" });
    await ipc.history.delete([list[0]!.id]);
    list = await ipc.history.list();
    expect(list.map((h) => h.sql)).toEqual(["select 1"]);
    await ipc.history.clear();
    expect(await ipc.history.list()).toEqual([]);
  });
});

describe("mock explain and files", () => {
  it("returns a textual plan", async () => {
    const plan = await ipc.query.explain(connectionId, "select * from users limit 10", "analyze");
    expect(plan.text).toContain("Seq Scan on users");
    expect(plan.text).toContain("Execution Time");
    expect(plan.rows.length).toBeGreaterThan(1);
  });

  it("rejects explain of invalid SQL with a position", async () => {
    await expect(ipc.query.explain(connectionId, "  frob x", "plan")).rejects.toMatchObject({
      payload: { code: "DB_ERROR", position: { offset: 2, line: 1, column: 3 } },
    });
  });

  it("reads and writes text files in memory", async () => {
    await ipc.files.writeText("/tmp/a.sql", "select 42;");
    expect(await ipc.files.readText("/tmp/a.sql")).toBe("select 42;");
    await expect(ipc.files.readText("/tmp/missing.sql")).rejects.toMatchObject({
      code: "NOT_FOUND",
    });
  });
});
