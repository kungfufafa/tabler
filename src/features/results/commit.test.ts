import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { shownResultSource } from "@/features/editor/controller";
import { prepareQueryTabForReconnect } from "@/features/editor/lifecycle";
import type { ResultSetInfo, RunState } from "@/features/editor/runModel";
import { emptyStaging, insertRow, setCell, undo } from "@/features/staging/model";
import {
  type ColumnMeta,
  type ConnectionInfo,
  type ResultColumn,
  type RowResult,
  type TableMeta,
  type TableRef,
  type Value,
} from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { resetPrefsForTests } from "@/stores/prefs";
import { getQueryTab, updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { dropResults, resultData } from "@/stores/resultData";
import { useTableTabsStore } from "@/stores/tableTabs";
import { useTabsStore } from "@/stores/tabs";
import { bufferKey } from "./changes";
import {
  failResultCommit,
  finishResultCommit,
  hasPendingResultEdits,
  isReadOnlyQuery,
  planResultCommit,
  rerunOf,
  setResultRerun,
} from "./commit";
import type { ResultEditTarget } from "./editability";
import {
  canStageAgainst,
  discardResultEdits,
  installResultsLifecycle,
  pendingForTab,
  pinResult,
  pinsOf,
  setResultEditability,
  setResultStaging,
  stagedTargetOf,
  stagingOf,
  unpinResult,
  useResultsStore,
} from "./store";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn(), message: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const USERS: TableRef = { schema: "public", name: "users" };
const TAB = "q1";
const CONN = "c1";
const RESULT = "run1:0:0";

const int = (v: number): Value => ({ t: "int", v });
const text = (v: string): Value => ({ t: "text", v });

const columns: ResultColumn[] = ["id", "email"].map((name) => ({
  name,
  dataType: name === "id" ? "int4" : "text",
  kind: name === "id" ? "int" : "text",
  nullable: null,
  table: "users",
  origin: { table: USERS, column: name },
}));
const meta = (name: string): ColumnMeta =>
  ({
    name,
    isPk: name === "id",
    nullable: name !== "id",
    isAutoIncrement: name === "id",
  }) as ColumnMeta;
const target: ResultEditTarget = {
  table: USERS,
  meta: { table: USERS, primaryKey: ["id"], kind: "table" } as unknown as TableMeta,
  columns: [meta("id"), meta("email")],
  keyIndexes: [0],
};

const info: ResultSetInfo = {
  id: RESULT,
  statementIndex: 0,
  set: 0,
  columns,
  done: true,
  truncated: false,
  durationMs: 4,
};

function runState(sql = "select id, email from users"): RunState {
  return {
    id: "run1",
    sql,
    baseOffset: 3,
    startedAt: 0,
    finishedAt: 1,
    totalMs: 1,
    status: "done",
    statements: [
      {
        index: 0,
        sql,
        span: { start: 0, end: sql.length, line: 1 },
        status: "ok",
        result: null,
        error: null,
      },
    ],
    results: [info],
    error: null,
    cancelling: false,
  };
}

/** The row the server returned for the staged edit (its stored form). */
const stored: RowResult[] = [
  {
    rowId: "r1",
    op: "update",
    affected: 1,
    returned: { id: int(2), email: text("BO@Y") },
    error: null,
  },
];

beforeEach(() => {
  installResultsLifecycle();
  resetPrefsForTests();
  useResultsStore.setState({ edits: {}, editability: {}, pins: {} });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  const connections = useConnectionsStore.getState();
  connections.add({
    connectionId: CONN,
    profileId: "profile-1",
    driver: "postgres",
    currentDatabase: "app",
  } as ConnectionInfo);
  connections.setCurrentSchema(CONN, "public");
  useTabsStore.setState({
    tabs: [{ id: TAB, kind: "query", connectionId: CONN, title: "Query 1" }],
    activeId: TAB,
  });
  useQueryTabsStore.setState({ slices: {} });
  useTableTabsStore.setState({ slices: {} });
  updateQueryTab(TAB, {
    run: {
      ...runState(),
      scope: {
        connection: useConnectionsStore.getState().byId[CONN]!,
        schema: "public",
        databaseTarget: { database: "app" },
      },
    },
    pane: RESULT,
  });
  dropResults(() => true);
  resultData.setColumns(RESULT, columns);
  resultData.append(RESULT, [
    [int(1), text("ana@x")],
    [int(2), text("bo@x")],
  ]);
  setResultEditability(TAB, RESULT, CONN, { kind: "editable", target });
  setResultStaging(
    TAB,
    RESULT,
    (s) => setCell(s, bufferKey(1), 1, text("bo@y"), resultData.get(RESULT)!.rows[1]),
    target,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
  Object.values(toast).forEach((fn) => fn.mockReset());
  setResultRerun(null);
});

describe("planning and settling a result commit (part of the workspace commit)", () => {
  it("plans the staged edits against the target they were made on", () => {
    expect(hasPendingResultEdits(TAB)).toBe(true);
    expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(1);
    const plan = planResultCommit(TAB);
    expect(plan).toMatchObject({ ok: true });
    if (!plan?.ok) throw new Error("not planned");
    expect(plan.planned).toMatchObject({ tabId: TAB, resultId: RESULT, connectionId: CONN });
    expect(plan.planned.req).toEqual({
      table: USERS,
      changes: [
        {
          op: "update",
          rowId: "r1",
          key: { kind: "pk", value: { id: int(2) } },
          changes: { email: text("bo@y") },
        },
      ],
      returning: true,
    });
  });

  it("has nothing to plan without staged edits", () => {
    setResultStaging(TAB, RESULT, (s) => undo(s));
    expect(planResultCommit(TAB)).toBeNull();
  });

  it("keeps verified metadata when discarding and editing the same result again", () => {
    discardResultEdits(RESULT);
    expect(planResultCommit(TAB)).toBeNull();

    setResultStaging(
      TAB,
      RESULT,
      (s) => setCell(s, bufferKey(1), 1, text("bo@fresh"), resultData.get(RESULT)!.rows[1]),
      target,
    );
    expect(planResultCommit(TAB)).toMatchObject({
      ok: true,
      planned: { connectionId: CONN, req: { changes: [{ changes: { email: text("bo@fresh") } }] } },
    });
  });

  it.each(["query result", "pinned result"] as const)(
    "preserves staged edits on the background %s while waiting for metadata from the reconnected session",
    (source) => {
      const resultId =
        source === "pinned result"
          ? pinResult(TAB, info, "Pinned users", "select id, email from users")!
          : RESULT;
      if (resultId !== RESULT)
        setResultEditability(TAB, resultId, CONN, { kind: "editable", target });
      expect(planResultCommit(TAB)).toMatchObject({ ok: true });
      const staged = stagingOf(useResultsStore.getState(), resultId);
      const rows = resultData.get(resultId)?.rows;
      const tabs = useTabsStore.getState();
      tabs.open({
        id: "other-table",
        kind: "table",
        connectionId: CONN,
        table: { schema: "public", name: "posts" },
        title: "posts",
      });
      const replacement = "c2";
      const old = useConnectionsStore.getState().byId[CONN]!;
      tabs.retargetConnection(CONN, replacement);
      useConnectionsStore.setState({
        byId: { [replacement]: { ...old, info: { ...old.info, connectionId: replacement } } },
        order: [replacement],
        activeId: replacement,
      });

      expect(useTabsStore.getState().activeId).toBe("other-table");
      expect(planResultCommit(TAB)).toMatchObject({
        ok: false,
        problem: "The result's source table has not been verified on this session",
      });
      expect(stagingOf(useResultsStore.getState(), resultId)).toBe(staged);
      expect(resultData.get(resultId)?.rows).toBe(rows);

      setResultEditability(TAB, resultId, replacement, { kind: "pending" });
      expect(planResultCommit(TAB)).toMatchObject({
        ok: false,
        problem: "The result's source table is still loading",
      });
      setResultEditability(TAB, resultId, replacement, { kind: "editable", target: { ...target } });
      const verified = useResultsStore.getState().editability[resultId];
      setResultEditability(TAB, resultId, CONN, { kind: "readOnly", reason: "Old request" });
      expect(useResultsStore.getState().editability[resultId]).toBe(verified);
      expect(planResultCommit(TAB)).toMatchObject({
        ok: true,
        planned: { connectionId: replacement, resultId, staging: staged },
      });
    },
  );

  it("updates the rows in place once committed, clears the edits, and offers a re-run", () => {
    const rerun = vi.fn();
    setResultRerun(rerun);
    const plan = planResultCommit(TAB);
    if (!plan?.ok) throw new Error("not planned");
    finishResultCommit(plan.planned, stored);
    // The stored row (as the server returned it) replaces the edited one.
    expect(resultData.get(RESULT)!.rows[1]).toEqual([int(2), text("BO@Y")]);
    expect(hasPendingResultEdits(TAB)).toBe(false);
    const [message, opts] = toast.message.mock.calls[0]!;
    expect(message).toBe("The result's rows were updated in place");
    // The statement is a plain read: re-running it is offered.
    opts.action.onClick();
    expect(rerun).toHaveBeenCalledWith(TAB, {
      sql: "select id, email from users",
      baseOffset: 3,
      databaseTarget: { database: "app" },
    });
  });

  it.each(["resolved", "unavailable", "unknown"] as const)(
    "withholds one-click Re-run when a PostgreSQL script sets the search path (%s)",
    (path) => {
      const rerun = vi.fn();
      setResultRerun(rerun);
      const schemas = ["reporting", "public"];
      const prefix = "set search_path to reporting, public; ";
      const run = getQueryTab(TAB).run!;
      const [select] = run.statements;
      // The script read public.users. A replay can resolve staging.users first.
      const connections = useConnectionsStore.getState();
      connections.setCurrentSchema(CONN, "staging");
      updateQueryTab(TAB, {
        run: {
          ...run,
          sql: prefix + run.sql,
          scope: {
            ...run.scope!,
            connection: useConnectionsStore.getState().byId[CONN]!,
            schema: "staging",
          },
          statements: [
            {
              ...select!,
              index: 1,
              span: { start: prefix.length, end: prefix.length + run.sql.length, line: 1 },
              ...(path === "resolved" && {
                postgresReplayPath: { kind: "resolved", schemas },
              }),
              ...(path === "unavailable" && { postgresReplayPath: { kind: "unavailable" } }),
            },
          ],
          results: [{ ...info, statementIndex: 1 }],
        },
      });

      const plan = planResultCommit(TAB);
      if (!plan?.ok) throw new Error("Result commit did not plan");
      finishResultCommit(plan.planned, stored);

      const [message, options] = toast.message.mock.calls[0]!;
      expect(message).toBe("The result's rows were updated in place");
      expect(options?.action).toBeUndefined();
      expect(options?.description).toContain("original script");
      expect(resultData.get(RESULT)!.rows[1]).toEqual([int(2), text("BO@Y")]);
      expect(hasPendingResultEdits(TAB)).toBe(false);
    },
  );

  it.each(["schema", "database", "result", "connection"] as const)(
    "refuses to re-run a committed result after its %s changes",
    (changed) => {
      const rerun = vi.fn();
      setResultRerun(rerun);
      const connections = useConnectionsStore.getState();
      const plan = planResultCommit(TAB);
      if (!plan?.ok) throw new Error("Result commit did not plan");
      finishResultCommit(plan.planned, stored);
      const action = toast.message.mock.calls[0]![1].action;

      if (changed === "schema") connections.setCurrentSchema(CONN, "sales");
      if (changed === "database") {
        const { info } = useConnectionsStore.getState().byId[CONN]!;
        connections.setInfo({ ...info, currentDatabase: "reports" });
      }
      if (changed === "result") updateQueryTab(TAB, { run: { ...runState(), id: "new-run" } });
      if (changed === "connection") {
        const [tab] = useTabsStore.getState().tabs;
        useTabsStore.setState({ tabs: [{ ...tab!, connectionId: "replacement" }] });
      }

      action.onClick();
      expect(rerun).not.toHaveBeenCalled();
      expect(toast.message).toHaveBeenLastCalledWith(
        "This result can no longer be re-run",
        expect.objectContaining({ description: expect.stringContaining("Run the query again") }),
      );
    },
  );

  it("keeps the query's original schema when the current schema already changed before commit", () => {
    const rerun = vi.fn();
    setResultRerun(rerun);
    const { setCurrentSchema } = useConnectionsStore.getState();
    setCurrentSchema(CONN, "sales");
    const plan = planResultCommit(TAB);
    if (!plan?.ok) throw new Error("Result commit did not plan");
    finishResultCommit(plan.planned, stored);
    const action = toast.message.mock.calls[0]![1].action;

    action.onClick();
    expect(rerun).not.toHaveBeenCalled();
    setCurrentSchema(CONN, "public");
    action.onClick();
    expect(rerun).toHaveBeenCalledOnce();
  });

  it("offers a fresh Re-run after committing on a verified replacement session", () => {
    const rerun = vi.fn();
    setResultRerun(rerun);
    const connections = useConnectionsStore.getState();
    const previous = connections.byId[CONN]!;
    const replacement = { ...previous, info: { ...previous.info, connectionId: "replacement" } };
    prepareQueryTabForReconnect(TAB, { previous, replacement });
    useTabsStore.getState().retargetConnection(CONN, replacement.info.connectionId);
    useConnectionsStore.setState({ byId: { [replacement.info.connectionId]: replacement } });
    setResultEditability(TAB, RESULT, replacement.info.connectionId, { kind: "editable", target });
    const plan = planResultCommit(TAB);
    if (!plan?.ok) throw new Error("Result commit did not plan");
    finishResultCommit(plan.planned, stored);

    toast.message.mock.calls[0]![1].action.onClick();
    expect(rerun).toHaveBeenCalledOnce();
    expect(rerun.mock.calls[0]![1]).toMatchObject({ databaseTarget: { database: "app" } });
  });

  it("reloads the open table tabs of the written table, and only those", () => {
    // A table tab of `users` (shown elsewhere), one of another table, one of another connection.
    const open = (id: string, table: TableRef, connectionId = CONN) => {
      useTabsStore.getState().open({ id, kind: "table", connectionId, table, title: table.name });
      useTableTabsStore.getState().ensure(id);
    };
    open("users-tab", USERS);
    open("posts-tab", { schema: "public", name: "posts" });
    open("foreign-users", USERS, "c2");
    // One holding edits of its own keeps its page.
    open("held-users", USERS);
    useTableTabsStore.getState().update("held-users", {
      staging: insertRow(emptyStaging(), "new:1", []),
    });
    const token = (id: string) => useTableTabsStore.getState().slices[id]!.refreshToken;
    const before = ["users-tab", "posts-tab", "foreign-users", "held-users"].map(token);

    const plan = planResultCommit(TAB);
    if (!plan?.ok) throw new Error("not planned");
    finishResultCommit(plan.planned, stored);
    expect(["users-tab", "posts-tab", "foreign-users", "held-users"].map(token)).toEqual([
      before[0]! + 1,
      before[1]!,
      before[2]!,
      before[3]!,
    ]);
  });

  it("marks the failed row and keeps the edits and the rows as they were", () => {
    const plan = planResultCommit(TAB);
    if (!plan?.ok) throw new Error("not planned");
    const error = {
      code: "DB_ERROR",
      message: "duplicate key value",
      detail: null,
      hint: null,
      sqlstate: "23505",
      vendorCode: null,
      position: null,
      statementIndex: 0,
      data: null,
    };
    failResultCommit(plan.planned, [
      { rowId: "r1", op: "update", affected: 0, returned: null, error },
    ]);
    const staging = stagingOf(useResultsStore.getState(), RESULT);
    expect(staging.changes.get("r1")?.error).toBe("duplicate key value");
    expect(hasPendingResultEdits(TAB)).toBe(true);
    expect(resultData.get(RESULT)!.rows[1]).toEqual([int(2), text("bo@x")]);
  });

  it("refuses edits whose source table is no longer known", () => {
    setResultEditability(TAB, RESULT, CONN, {
      kind: "readOnly",
      reason: "The structure of public.users could not be loaded.",
    });
    const plan = planResultCommit(TAB);
    expect(plan).toMatchObject({
      ok: false,
      problem: "These changes cannot be committed",
      detail: "The structure of public.users could not be loaded.",
      recovery: "Open the result with staged edits to check its source table.",
    });
    expect(hasPendingResultEdits(TAB)).toBe(true);
  });

  it("refuses edits staged against another target than the result has now", () => {
    // The table's key changed (or its reload failed and another table took over): the staged
    // row keys name rows of the old target, so nothing is sent.
    const posts: ResultEditTarget = {
      ...target,
      table: { schema: "public", name: "posts" },
      meta: { ...target.meta, table: { schema: "public", name: "posts" } },
    };
    setResultEditability(TAB, RESULT, CONN, { kind: "editable", target: posts });
    expect(planResultCommit(TAB)).toMatchObject({
      ok: false,
      problem: "The result's source table changed; discard the edits and re-run",
    });
    expect(hasPendingResultEdits(TAB)).toBe(true);
    // Back to the target the edits were made against: they plan again.
    expect(stagedTargetOf(useResultsStore.getState(), RESULT)).toBe(target);
    expect(canStageAgainst(useResultsStore.getState(), RESULT, posts)).toBe(false);
    setResultEditability(TAB, RESULT, CONN, { kind: "editable", target: { ...target } });
    const plan = planResultCommit(TAB);
    if (!plan?.ok) throw new Error("not planned");
    // Committed: the next edit may record another target.
    finishResultCommit(plan.planned, stored);
    expect(stagedTargetOf(useResultsStore.getState(), RESULT)).toBeNull();
    expect(canStageAgainst(useResultsStore.getState(), RESULT, posts)).toBe(true);
  });
});

describe("the edit target of staged edits", () => {
  const posts: ResultEditTarget = { ...target, table: { schema: "public", name: "posts" } };
  const row0 = () => resultData.get(RESULT)!.rows[0];

  it("is recorded with the first edit and kept while edits (or their undo) remain", () => {
    expect(stagedTargetOf(useResultsStore.getState(), RESULT)).toBe(target);
    // Staging again with another target keeps the first one (callers check first).
    setResultStaging(TAB, RESULT, (s) => setCell(s, bufferKey(0), 1, text("x"), row0()), posts);
    expect(stagedTargetOf(useResultsStore.getState(), RESULT)).toBe(target);
    expect(canStageAgainst(useResultsStore.getState(), RESULT, posts)).toBe(false);
    // Everything undone: a new edit may be made against another target.
    expect(pendingForTab(useResultsStore.getState(), TAB)).toBe(2);
    setResultStaging(TAB, RESULT, (s) => undo(s));
    expect(canStageAgainst(useResultsStore.getState(), RESULT, posts)).toBe(false);
    setResultStaging(TAB, RESULT, (s) => undo(s));
    expect(hasPendingResultEdits(TAB)).toBe(false);
    expect(canStageAgainst(useResultsStore.getState(), RESULT, posts)).toBe(true);
    setResultStaging(TAB, RESULT, (s) => setCell(s, bufferKey(0), 1, text("y"), row0()), posts);
    expect(stagedTargetOf(useResultsStore.getState(), RESULT)).toBe(posts);
  });
});

describe("result lifecycle", () => {
  it("drops the edits of a result a new run replaced, saying so", () => {
    updateQueryTab(TAB, { run: { ...runState(), id: "run2", results: [] } });
    expect(hasPendingResultEdits(TAB)).toBe(false);
    expect(toast.message).toHaveBeenCalledWith(
      "1 uncommitted result change was discarded",
      expect.anything(),
    );
  });

  it("keeps a streaming result live until its complete rows can be pinned", () => {
    const run = runState();
    const streaming = { ...info, done: false, durationMs: null };
    updateQueryTab(TAB, { run: { ...run, status: "running", results: [streaming] } });

    expect(pinResult(TAB, streaming, "Result 1", run.sql)).toBeNull();
    expect(pinsOf(useResultsStore.getState(), TAB)).toEqual([]);
    expect(resultData.ids()).toEqual([RESULT]);
    expect(stagedTargetOf(useResultsStore.getState(), RESULT)).toBe(target);

    const lastRow = [int(3), text("cie@x")];
    resultData.append(RESULT, [lastRow]);
    updateQueryTab(TAB, { run });
    const pin = pinResult(TAB, info, "Result 1", run.sql)!;
    expect(resultData.get(pin)?.rows).toEqual(resultData.get(RESULT)?.rows);
    expect(resultData.get(pin)?.rows).toHaveLength(3);
    expect(resultData.get(pin)?.rows.at(-1)).toEqual(lastRow);
  });

  it("pins a result: its rows and edits survive the run being replaced", () => {
    const pin = pinResult(TAB, info, "Result 1", "select id, email from users")!;
    expect(pinsOf(useResultsStore.getState(), TAB).map((p) => p.sourceId)).toEqual([RESULT]);
    expect(resultData.get(pin)!.rows).toHaveLength(2);
    updateQueryTab(TAB, { run: { ...runState(), id: "run2", results: [] } });
    dropResults((id) => id.startsWith("run1:"));
    expect(resultData.get(pin)!.rows).toHaveLength(2);
    expect(hasPendingResultEdits(TAB)).toBe(true);
    unpinResult(TAB, pin);
    expect(resultData.get(pin)).toBeUndefined();
    expect(hasPendingResultEdits(TAB)).toBe(false);
  });

  it.each(["cancelled", "error"] as const)(
    "keeps the %s status with already received rows after pinning",
    (stopped) => {
      const run = runState();
      updateQueryTab(TAB, {
        run: {
          ...run,
          status: stopped === "cancelled" ? "running" : "error",
          statements: stopped === "cancelled" ? [{ ...run.statements[0]!, status: stopped }] : [],
        },
      });
      const pin = pinResult(TAB, info, "Result 1", run.sql)!;
      updateQueryTab(TAB, { run: { ...run, id: "run2", results: [] }, pane: pin });
      dropResults((id) => id === RESULT);

      expect(pinsOf(useResultsStore.getState(), TAB)).toEqual([
        expect.objectContaining({ id: pin, stopped }),
      ]);
      expect(resultData.rowCount(pin)).toBe(2);
      expect(shownResultSource(TAB)).toMatchObject({
        stopped,
        rows: resultData.get(pin)?.rows,
      });
    },
  );

  it("forgets the pins of a closed tab", () => {
    const pin = pinResult(TAB, info, "Result 1", null)!;
    useTabsStore.setState({ tabs: [], activeId: null });
    expect(pinsOf(useResultsStore.getState(), TAB)).toEqual([]);
    expect(resultData.get(pin)).toBeUndefined();
  });
});

describe("re-running after a commit", () => {
  it("is only offered for plain reads", () => {
    for (const sql of [
      "select * from users",
      "  -- latest\n SELECT 1",
      "with x as (select 1) select * from x",
      "table users",
      "select 'delete me' from t",
    ])
      expect(isReadOnlyQuery(sql, "postgres"), sql).toBe(true);
    for (const sql of [
      "insert into t select 1 returning *",
      "update t set a = 1 returning *",
      "with d as (delete from t returning *) select * from d",
      "select * into t2 from t",
      "select * from t for update",
      "call p()",
    ])
      expect(isReadOnlyQuery(sql, "postgres"), sql).toBe(false);
  });

  it("re-runs the statement that produced the result", () => {
    const run = runState("select 1;\nselect id from users");
    run.statements = [
      { ...run.statements[0]!, index: 0, span: { start: 0, end: 8, line: 1 } },
      { ...run.statements[0]!, index: 1, span: { start: 10, end: 30, line: 2 } },
    ];
    run.results = [{ ...info, statementIndex: 1 }];
    expect(rerunOf(run, RESULT, "postgres")).toEqual({
      sql: "select id from users",
      baseOffset: 13,
    });
    expect(rerunOf(run, "nope", "postgres")).toBeNull();
  });
});
