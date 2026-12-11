import { afterEach, describe, expect, it, vi } from "vitest";
import { newFilterRow } from "@/stores/tableTabs";
import {
  FILTER_MEMORY_KEY,
  FILTER_MEMORY_MAX,
  filterMemoryKey,
  initialFilterState,
  recallFilters,
  rememberFilters,
  resetFilterMemoryForTests,
} from "./filterMemory";
import { isFilterOp } from "./filters";

const users = { schema: "public", name: "users" };

afterEach(() => resetFilterMemoryForTests());

describe("filter memory", () => {
  it("keys tables by profile, database and table", () => {
    const a = filterMemoryKey("p1", "app", users);
    expect(filterMemoryKey("p1", "app", users)).toBe(a);
    expect(filterMemoryKey("p2", "app", users)).not.toBe(a);
    expect(filterMemoryKey("p1", "other", users)).not.toBe(a);
    expect(filterMemoryKey("p1", "app", { schema: "x", name: "users" })).not.toBe(a);
  });

  it("remembers, persists and forgets a table's filters", () => {
    const key = filterMemoryKey("p1", "app", users);
    const filters = [newFilterRow("name", "contains", "ann")];
    rememberFilters(key, { filters, conjunction: "or", visible: true }, 1);
    expect(recallFilters(key)).toEqual({ filters, conjunction: "or", visible: true, at: 1 });
    // Written to localStorage, read back after a restart.
    expect(localStorage.getItem(FILTER_MEMORY_KEY)).toContain("ann");
    const stored = localStorage.getItem(FILTER_MEMORY_KEY);
    resetFilterMemoryForTests();
    localStorage.setItem(FILTER_MEMORY_KEY, stored!);
    expect(recallFilters(key)?.filters).toEqual(filters);
    // Nothing left to remember: forgotten.
    rememberFilters(key, { filters: [], conjunction: "and", visible: false });
    expect(recallFilters(key)).toBeNull();
  });

  it("reads and preserves filters written by another window after the first read", () => {
    const first = {
      filters: [newFilterRow("id", "eq", "1")],
      conjunction: "and" as const,
      visible: true,
    };
    const second = {
      filters: [newFilterRow("id", "eq", "2")],
      conjunction: "or" as const,
      visible: false,
    };
    rememberFilters("first", first, 1);
    expect(recallFilters("second")).toBeNull();
    // A second window updated the shared settings while this window still had its first snapshot.
    localStorage.setItem(FILTER_MEMORY_KEY, JSON.stringify({ second: { ...second, at: 2 } }));

    expect(recallFilters("first")).toBeNull();
    expect(recallFilters("second")).toEqual({ ...second, at: 2 });
    rememberFilters("third", first, 3);
    expect(JSON.parse(localStorage.getItem(FILTER_MEMORY_KEY)!)).toEqual({
      second: { ...second, at: 2 },
      third: { ...first, at: 3 },
    });
  });

  it("keeps the current filters in memory when writing settings fails", () => {
    rememberFilters("table", { filters: [], conjunction: "and", visible: true });
    const filters = [newFilterRow("id", "eq", "7")];
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementationOnce(() => {
      throw new Error("Storage full");
    });
    try {
      rememberFilters("table", { filters, conjunction: "and", visible: true });
      expect(recallFilters("table")?.filters).toEqual(filters);
    } finally {
      write.mockRestore();
    }
  });

  it("drops the oldest tables past the cap and ignores broken storage", () => {
    for (let i = 0; i <= FILTER_MEMORY_MAX; i++)
      rememberFilters(`k${i}`, { filters: [], conjunction: "and", visible: true }, i);
    expect(recallFilters("k0")).toBeNull();
    expect(recallFilters(`k${FILTER_MEMORY_MAX}`)).not.toBeNull();
    resetFilterMemoryForTests();
    localStorage.setItem(FILTER_MEMORY_KEY, '{"k":{"filters":"nope"}');
    expect(recallFilters("k")).toBeNull();
  });

  it("restores per the Default filter state setting", () => {
    const key = filterMemoryKey("p1", null, users);
    const filters = [newFilterRow("id", "eq", "1"), { ...newFilterRow("id"), op: "gone" as never }];
    rememberFilters(key, { filters, conjunction: "and", visible: false });
    expect(initialFilterState(key, "restore", isFilterOp)).toEqual({
      filters: [filters[0]],
      conjunction: "and",
      filtersVisible: false,
    });
    expect(initialFilterState(key, "show", isFilterOp)).toEqual({ filtersVisible: true });
    expect(initialFilterState(key, "hide", isFilterOp)).toEqual({ filtersVisible: false });
    expect(initialFilterState("unknown", "restore", isFilterOp)).toEqual({});
    expect(initialFilterState(null, "restore", isFilterOp)).toEqual({});
  });
});
