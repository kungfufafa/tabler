import { describe, expect, it } from "vitest";
import {
  applyOverrides,
  fileNameOf,
  insertModesFor,
  loadCsvPrefs,
  matchColumns,
  matchedCount,
  saveCsvPrefs,
  statusLine,
  tableNameFromFile,
  DEFAULT_CSV_PREFS,
  QUOTES,
} from "./mapping";

const table = ["id", "email", "name", "created_at"];

describe("matchColumns", () => {
  it("matches by name and leaves unmatched headers unassigned by default", () => {
    expect(matchColumns(["email", "ID", "x", "y"], table, "nameAndOrder", true)).toEqual({
      targets: ["email", null, null, null],
      ambiguousIndexes: [],
    });
  });

  it("case-insensitive variants match ID to id", () => {
    expect(matchColumns(["email", "ID", "x"], table, "nameAndOrderCi", true)).toEqual({
      targets: ["email", "id", null],
      ambiguousIndexes: [],
    });
    expect(matchColumns(["EMAIL", "Name", "zzz"], table, "nameCi", true)).toEqual({
      targets: ["email", "name", null],
      ambiguousIndexes: [],
    });
  });

  it.each(["nameCi", "nameAndOrderCi"] as const)(
    "reserves both exact spellings before folding destination names with %s",
    (strategy) => {
      expect(
        matchColumns(["status", "ID", "Status"], ["id", "Status", "status"], strategy, true),
      ).toEqual({ targets: ["status", "id", "Status"], ambiguousIndexes: [] });
      expect(matchColumns(["ID", "id"], table, strategy, true)).toEqual({
        targets: [null, "id"],
        ambiguousIndexes: [],
      });
    },
  );

  it.each(["nameCi", "nameAndOrderCi"] as const)(
    "leaves a folded collision unassigned even after an exact match with %s",
    (strategy) => {
      expect(
        matchColumns(["STATUS", "Status", "ID"], ["status", "Status", "id"], strategy, true),
      ).toEqual({ targets: [null, "Status", "id"], ambiguousIndexes: [0] });
      expect(
        matchColumns(["Status", "Status", "ID"], ["Status", "status", "id"], strategy, true),
      ).toEqual({ targets: ["Status", null, "id"], ambiguousIndexes: [1] });
    },
  );

  it("does not use positional fallback for unmatched or duplicate headers", () => {
    expect(matchColumns(["ID", "ID", "other"], table, "nameAndOrderCi", true)).toEqual({
      targets: ["id", null, null],
      ambiguousIndexes: [],
    });
  });

  it("by name only leaves unknown columns out", () => {
    expect(matchColumns(["name", "nope", "id"], table, "name", true)).toEqual({
      targets: ["name", null, "id"],
      ambiguousIndexes: [],
    });
    // Without a header row there are no names to match.
    expect(matchColumns(["column_1"], table, "name", false)).toEqual({
      targets: [null],
      ambiguousIndexes: [],
    });
  });

  it("by order maps position to position, extra CSV columns are not imported", () => {
    expect(matchColumns(["a", "b", "c", "d", "e"], table, "order", true)).toEqual({
      targets: ["id", "email", "name", "created_at", null],
      ambiguousIndexes: [],
    });
    expect(matchColumns(["column_1", "column_2"], table, "nameAndOrder", false)).toEqual({
      targets: [null, null],
      ambiguousIndexes: [],
    });
    expect(matchColumns(["column_1", "column_2"], table, "order", false)).toEqual({
      targets: ["id", "email"],
      ambiguousIndexes: [],
    });
  });

  it("does not assign one table column to repeated headers twice", () => {
    expect(matchColumns(["id", "id", "x"], table, "nameAndOrder", true)).toEqual({
      targets: ["id", null, null],
      ambiguousIndexes: [],
    });
  });
});

describe("overrides and status", () => {
  it("moves a picked column away from the CSV column that had it", () => {
    const base = ["id", "email", "name"];
    expect(applyOverrides(base, { 2: "email" })).toEqual(["id", null, "email"]);
    expect(applyOverrides(base, { 0: null, 9: "x" })).toEqual([null, "email", "name"]);
    expect(matchedCount(applyOverrides(base, { 1: null }))).toBe(2);
  });

  it("words the status line like TablePlus", () => {
    expect(statusLine(5, 4, 4)).toBe("CSV 5 columns, table 4 columns, matched 4 columns");
    expect(statusLine(1, 1, 0)).toBe("CSV 1 column, table 1 column, matched 0 columns");
  });
});

describe("insert options and names", () => {
  it("hides REPLACE on PostgreSQL and keys for new tables", () => {
    expect(insertModesFor("postgres", false)).toEqual(["stopOnError", "updateOnDuplicate"]);
    expect(insertModesFor("mysql", false)).toEqual(["stopOnError", "replace", "updateOnDuplicate"]);
    expect(insertModesFor("sqlite", true)).toEqual(["stopOnError"]);
  });

  it("derives a table name from the file", () => {
    expect(tableNameFromFile("Sales Report 2026.csv")).toBe("sales_report_2026");
    expect(tableNameFromFile("2026-orders.csv")).toBe("t_2026_orders");
    expect(tableNameFromFile("Café.tsv")).toBe("cafe");
    expect(tableNameFromFile("...csv")).toBe("imported");
  });

  it("takes the file name from macOS and Windows paths", () => {
    expect(fileNameOf("/Users/me/Downloads/users.csv")).toBe("users.csv");
    expect(fileNameOf("C:\\Users\\me\\Downloads\\users.csv")).toBe("users.csv");
    expect(fileNameOf("users.csv")).toBe("users.csv");
  });

  it("offers the built-in quotes and remembers a custom printable quote", () => {
    expect(QUOTES.map((q) => q.value)).toEqual(['"', "'", " "]);
    // Space and custom printable quotes are remembered; invalid multi-character values fall back.
    const data = new Map<string, string>();
    const s = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
    saveCsvPrefs({ ...DEFAULT_CSV_PREFS, quote: " " }, s);
    expect(loadCsvPrefs(s).quote).toBe(" ");
    data.set("tabler.import.csv", '{"quote":"x"}');
    expect(loadCsvPrefs(s).quote).toBe("x");
  });

  it("remembers the wizard's options", () => {
    const data = new Map<string, string>();
    const s = {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
    };
    expect(loadCsvPrefs(s)).toEqual(DEFAULT_CSV_PREFS);
    saveCsvPrefs({ header: false, quote: "'", emptyAsNull: false, strategy: "order" }, s);
    expect(loadCsvPrefs(s)).toEqual({
      header: false,
      quote: "'",
      emptyAsNull: false,
      strategy: "order",
    });
    data.set("tabler.import.csv", '{"strategy":"bogus","quote":"xy"}');
    expect(loadCsvPrefs(s)).toEqual(DEFAULT_CSV_PREFS);
  });
});
