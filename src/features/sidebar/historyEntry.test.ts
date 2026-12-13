import { describe, expect, it } from "vitest";
import { retentionCutoff } from "@/features/locations/historyRetention";
import { MAX_REGEX_LENGTH } from "./groups";
import { entriesSql, historyMatcher, NO_SEARCH_OPTIONS, yearsAgo } from "./historyEntry";

describe("history search", () => {
  const sql = ["SELECT * FROM users", "select * from users_archive", "update Users set x = 1"];
  const run = (term: string, o: Partial<typeof NO_SEARCH_OPTIONS>) => {
    const m = historyMatcher(term, { ...NO_SEARCH_OPTIONS, ...o });
    return typeof m === "function" ? sql.filter(m) : m;
  };

  it("matches literal text immediately, with Match Case and Whole Word", () => {
    expect(run("", {})).toBeNull();
    expect(run("USERS", {})).toHaveLength(3);
    expect(run("Users", { matchCase: true })).toEqual(["update Users set x = 1"]);
    expect(run("users", { wholeWord: true })).toEqual([sql[0], sql[2]]);
    expect(run("users", { wholeWord: true, matchCase: true })).toEqual([sql[0]]);
    expect(run("users.", { wholeWord: false })).toEqual([]);
  });

  it("delegates every nonempty regex to the backend, including syntax JavaScript treats differently", () => {
    const regex = { ...NO_SEARCH_OPTIONS, regex: true };
    expect(historyMatcher("", regex)).toBeNull();
    for (const pattern of [
      "^select .* users_\\w+$",
      "(?i)^SELECT",
      "^select(?=\\s)",
      "(",
      "(a+)+$",
      `a${"b".repeat(MAX_REGEX_LENGTH)}`,
    ]) {
      expect(historyMatcher(pattern, regex)).toBe("backend");
    }
    expect(historyMatcher("users", { ...regex, wholeWord: true, matchCase: true })).toBe("backend");
  });

  it("treats regex punctuation as literal text when Regex is off", () => {
    const text = historyMatcher("(a+)+", NO_SEARCH_OPTIONS) as (sql: string) => boolean;
    expect(text("select (a+)+ from t")).toBe(true);
    expect(text("select 1")).toBe(false);
    const word = historyMatcher("(a+)+", { ...NO_SEARCH_OPTIONS, matchCase: true }) as (
      sql: string,
    ) => boolean;
    expect(word("x (a+)+ y")).toBe(true);
    expect(word("aaa")).toBe(false);
  });

  it("copies several entries one statement per line", () => {
    expect(entriesSql([{ sql: "select 1" }, { sql: " select 2; " }])).toBe("select 1;\nselect 2;");
  });

  it("computes the Keep History For cutoff", () => {
    const now = new Date(2026, 9, 13, 12);
    expect(retentionCutoff("forever", now)).toBeNull();
    expect(retentionCutoff("2y", now)).toEqual(new Date(2024, 9, 13, 12));
    expect(yearsAgo(1, now).getFullYear()).toBe(2025);
  });
});
