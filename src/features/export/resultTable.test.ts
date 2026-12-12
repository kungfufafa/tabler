import { describe, expect, it } from "vitest";
import type { ResultColumn } from "@/lib/ipc";
import { resultTable } from "./resultTable";

const col = (name: string, table: string | null): ResultColumn => ({
  name,
  dataType: "int",
  kind: "int",
  nullable: true,
  table,
});

const sourceColumn = (name: string, originName: string, schema = "public"): ResultColumn => ({
  ...col(name, "users"),
  origin: {
    table: { schema, name: "users" },
    column: originName,
  },
});

describe("resultTable", () => {
  it("names the table the result was selected from", () => {
    const cols = [col("id", "users"), col("email", "users")];
    expect(resultTable(cols, "select id, email from users")).toBe("users");
    expect(resultTable(cols, "SELECT id, email\nFROM `tabler_dev`.`users` WHERE id > 1")).toBe(
      "users",
    );
    expect(resultTable(cols, "select * from posts p join users on users.id = p.user_id")).toBe(
      "users",
    );
  });

  it("keeps the default for a complete, unaliased result with known origins", () => {
    const columns = [sourceColumn("id", "id"), sourceColumn("manager_id", "manager_id")];
    expect(resultTable(columns, "SELECT id, manager_id FROM public.users")).toBe("users");
  });

  it.each([
    {
      schema: 'Region "QA"',
      name: 'Team\'s "users"',
      sql: `SELECT id FROM "Region ""QA"""."Team's ""users"""`,
    },
    {
      schema: "Region`QA",
      name: "Team`users",
      sql: "SELECT id FROM `Region``QA`.`Team``users`",
    },
  ])("recognizes escaped identifier quotes in the source of $name", ({ schema, name, sql }) => {
    const column: ResultColumn = {
      ...col("id", name),
      origin: { table: { schema, name }, column: "id" },
    };
    expect(resultTable([column], sql)).toBe(name);
  });

  it("does not infer a destination for projected aliases, even when aliases are real columns", () => {
    const columns = [sourceColumn("id", "manager_id"), sourceColumn("manager_id", "id")];
    expect(resultTable(columns, "SELECT manager_id AS id, id AS manager_id FROM users")).toBeNull();
  });

  it("does not infer when the result combines the same table name across schemas", () => {
    const columns = [sourceColumn("id", "id"), sourceColumn("manager_id", "manager_id", "archive")];
    expect(
      resultTable(
        columns,
        "SELECT current.id, history.manager_id FROM public.users current JOIN archive.users history ON current.id = history.id",
      ),
    ).toBeNull();
  });

  it("does not infer when only part of the result has an origin", () => {
    const columns = [sourceColumn("id", "id"), col("manager_id", "users")];
    expect(resultTable(columns, "SELECT id, manager_id FROM users")).toBeNull();
  });

  it("refuses MySQL table aliases and derived tables (the server reports those names)", () => {
    expect(
      resultTable([col("id", "u"), col("email", "u")], "SELECT u.id, u.email FROM users u"),
    ).toBe(null);
    expect(resultTable([col("id", "u")], "SELECT u.id FROM users AS u")).toBeNull();
    expect(
      resultTable([col("id", "t")], "SELECT t.id FROM (SELECT id FROM users) AS t"),
    ).toBeNull();
  });

  it("needs every column from that one table", () => {
    expect(
      resultTable([col("id", "users"), col("title", "posts")], "select * from users join posts"),
    ).toBeNull();
    // A computed column has no table to be inserted into.
    expect(
      resultTable([col("id", "users"), col("n", null)], "select id, 1 + 1 as n from users"),
    ).toBeNull();
    expect(resultTable([col("id", null)], "select 1")).toBeNull();
    expect(resultTable([], "select 1")).toBeNull();
    expect(resultTable([col("id", "users")], null)).toBeNull();
  });

  it("ignores names in comments and strings", () => {
    expect(resultTable([col("id", "u")], "select u.id from users u -- from u")).toBeNull();
    expect(resultTable([col("id", "u")], "select u.id /* from u */ from users u")).toBeNull();
    expect(
      resultTable([col("id", "u")], "select u.id from users u where u.note = 'from u'"),
    ).toBeNull();
  });

  it("ignores a MySQL comment that names a derived table alias", () => {
    expect(
      resultTable([col("id", "t")], "SELECT t.id FROM (SELECT 1 AS id) AS t # FROM t", "mysql"),
    ).toBeNull();
  });

  it.each(["2026_users", "$logs$"])("recognizes the unquoted MySQL table name %s", (name) => {
    expect(resultTable([col("id", name)], `SELECT id FROM ${name}`, "mysql")).toBe(name);
  });

  it("can find a PostgreSQL source after a JSON operator that starts with #", () => {
    expect(
      resultTable(
        [sourceColumn("id", "id")],
        `WITH ignored AS (SELECT '{"name":"A"}'::jsonb #>> '{name}') SELECT id FROM users`,
        "postgres",
      ),
    ).toBe("users");
  });
});
