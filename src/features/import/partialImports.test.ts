import { afterEach, expect, it, vi } from "vitest";
import { partialImportKey, readPartialImport, rememberPartialImport } from "./partialImports";

const path = "/Downloads/users.csv";
const table = { schema: "public", name: "users" };

afterEach(() => {
  localStorage.clear();
  vi.useRealTimers();
});

it("sets distinct records for the reader, path, profile, database, schema, and table", () => {
  const first = partialImportKey("csv", path, "profile", "db", table);
  rememberPartialImport(first, 2);
  expect(readPartialImport(first)?.rows).toBe(2);
  for (const key of [
    partialImportKey("json", path, "profile", "db", table),
    partialImportKey("csv", `${path}.new`, "profile", "db", table),
    partialImportKey("csv", path, "new-profile", "db", table),
    partialImportKey("csv", path, "profile", "new-db", table),
    partialImportKey("csv", path, "profile", "db", { ...table, schema: "other" }),
    partialImportKey("csv", path, "profile", "db", { ...table, name: "other" }),
  ])
    expect(readPartialImport(key)).toBeNull();
});

it("keeps a stable attempt ID for legacy records and distinguishes retries in the same millisecond", () => {
  const key = partialImportKey("csv", path, "profile", "db", table);
  vi.useFakeTimers();
  const recordedAt = Date.now();
  localStorage.setItem(key, JSON.stringify({ rows: 2, recordedAt }));
  const legacy = readPartialImport(key);
  expect(legacy).toMatchObject({ rows: 2, recordedAt });
  expect(readPartialImport(key)?.attemptId).toBe(legacy?.attemptId);

  const first = rememberPartialImport(key, 2);
  const second = rememberPartialImport(key, 2);
  expect(first.attemptId).not.toBe(legacy?.attemptId);
  expect(second.attemptId).not.toBe(first.attemptId);
  expect(readPartialImport(key)).toEqual(second);
});

it("expires old outcomes and bounds retained records", () => {
  vi.useFakeTimers();
  const now = new Date("2026-12-08T00:00:00Z").getTime();
  const key = (index: number) =>
    partialImportKey("csv", `${path}/${index}`, "profile", "db", table);
  localStorage.setItem("unrelated", "keep");
  for (let index = 0; index < 65; index++) {
    vi.setSystemTime(now + index);
    rememberPartialImport(key(index), 2);
  }
  expect(readPartialImport(key(0))).toBeNull();
  expect(readPartialImport(key(1))?.rows).toBe(2);
  expect(localStorage.length).toBe(65);

  vi.setSystemTime(now + 8 * 24 * 60 * 60 * 1000);
  expect(readPartialImport(key(64))).toBeNull();
  rememberPartialImport(key(65), 3);
  expect(readPartialImport(key(65))?.rows).toBe(3);
  expect(localStorage.length).toBe(2);
  expect(localStorage.getItem("unrelated")).toBe("keep");
});
