import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  filterMemoryKey,
  initialFilterState,
  rememberFilters,
  resetFilterMemoryForTests,
} from "@/features/table-tab/filterMemory";
import { isFilterOp } from "@/features/table-tab/filters";
import { ipc, type SortSpec } from "@/lib/ipc";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { useConnectionsStore } from "./connections";
import { parseSession, SESSION_KEY } from "./session";
import {
  currentSession,
  flushSession,
  installSessionPersistence,
  resetSessionForTests,
  SESSION_SAVE_DEBOUNCE_MS,
} from "./sessionPersist";
import { restoreWorkspaceTabs } from "./sessionRestore";
import { newFilterRow, useTableTabsStore } from "./tableTabs";
import { saveSessionBeforeClose, useTabsStore } from "./tabs";

const table = { schema: "public", name: "users" };
const profileId = "p-local-pg";

function resetWorkspace() {
  useTabsStore.setState({ tabs: [], activeId: null, closed: [], splits: {}, closeRequest: null });
  useTableTabsStore.setState({ slices: {} });
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
}

async function connect() {
  const info = await ipc.connections.connect(profileId);
  useConnectionsStore.getState().add(info);
  return info.connectionId;
}

beforeEach(() => {
  resetSessionForTests();
  resetWorkspace();
  resetMockSettings();
  resetFilterMemoryForTests();
});

afterEach(() => {
  resetSessionForTests();
  resetWorkspace();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("restores distinct filters and sorts on copies of the same table", async () => {
  const connectionId = await connect();
  const open = () =>
    useTabsStore.getState().openTable(connectionId, table, "table", { newTab: true });
  const first = open();
  const second = open();
  const cleared = open();
  const unopened = open();
  const firstFilters = [newFilterRow("id", "eq", "5"), newFilterRow("id", "eq", "7")];
  const secondFilters = [newFilterRow("id", "eq", "9")];
  const firstSort: SortSpec[] = [
    { column: "name", dir: "asc", nulls: "last" },
    { column: "id", dir: "desc", nulls: null },
  ];
  const secondSort: SortSpec[] = [{ column: "id", dir: "asc", nulls: null }];
  const firstDraft = { rows: [newFilterRow("id", "eq", "407")], conjunction: "and" as const };
  const secondDraft = { rows: [newFilterRow("id", "eq", "507")], conjunction: "or" as const };
  const expected = [
    {
      filters: firstFilters,
      conjunction: "or",
      filtersVisible: true,
      sort: firstSort,
      filterDraft: firstDraft,
    },
    {
      filters: secondFilters,
      conjunction: "and",
      filtersVisible: false,
      sort: secondSort,
      filterDraft: secondDraft,
    },
    { filters: [], conjunction: "and", filtersVisible: true, sort: [], filterDraft: null },
  ] as const;
  const { update } = useTableTabsStore.getState();
  update(first, { ...expected[0], filters: firstFilters, offset: 100 });
  update(second, { ...expected[1], filters: secondFilters });
  update(cleared, { sort: firstSort });
  update(cleared, { ...expected[2], filters: [], sort: [] });
  expect(useTableTabsStore.getState().slices[unopened]).toBeUndefined();

  const saved = parseSession(JSON.parse(JSON.stringify(currentSession()))).workspaces[0]!;
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  resetWorkspace();
  const restoredConnection = await connect();
  await restoreWorkspaceTabs(qc, restoredConnection, saved, { tables: true });

  const { tabs } = useTabsStore.getState();
  expect(tabs).toHaveLength(4);
  const sharedKey = filterMemoryKey(profileId, saved.database, table);
  rememberFilters(sharedKey, { filters: secondFilters, conjunction: "and", visible: false });
  const { ensure } = useTableTabsStore.getState();
  for (const [index, settings] of expected.entries()) {
    const slice = ensure(tabs[index]!.id, initialFilterState(sharedKey, "restore", isFilterOp));
    expect(slice).toMatchObject({ ...settings, offset: 0 });
  }
  const legacy = tabs[3]!.id;
  expect(useTableTabsStore.getState().slices[legacy]).toBeUndefined();
  expect(ensure(legacy, initialFilterState(sharedKey, "restore", isFilterOp)).filters).toEqual(
    secondFilters,
  );
  expect(ensure(legacy).sort).toEqual([]);
});

it("autosaves a tab's filter change without a tab switch or close", async () => {
  const connectionId = await connect();
  const tabId = useTabsStore.getState().openTable(connectionId, table);
  useTableTabsStore.getState().ensure(tabId);
  const write = vi.spyOn(ipc.settings, "set");
  vi.useFakeTimers();
  installSessionPersistence();
  await flushSession();
  write.mockClear();

  const filters = [newFilterRow("id", "eq", "14")];
  useTableTabsStore.getState().update(tabId, { filters, filtersVisible: true });
  await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);

  expect(write).toHaveBeenCalledExactlyOnceWith(
    SESSION_KEY,
    expect.objectContaining({
      workspaces: [
        expect.objectContaining({
          tabs: [expect.objectContaining({ filters, filtersVisible: true, conjunction: "and" })],
        }),
      ],
    }),
  );
});

it("autosaves an unapplied value separately from the active condition", async () => {
  const connectionId = await connect();
  const tabId = useTabsStore.getState().openTable(connectionId, table);
  const filters = [newFilterRow("id", "eq", "14")];
  useTableTabsStore.getState().ensure(tabId, { filters, filtersVisible: true });
  const write = vi.spyOn(ipc.settings, "set");
  vi.useFakeTimers();
  installSessionPersistence();
  await flushSession();
  write.mockClear();

  const filterDraft = { rows: [newFilterRow("id", "eq", "407")], conjunction: "and" as const };
  useTableTabsStore.getState().update(tabId, { filterDraft });
  await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);

  expect(write).toHaveBeenCalledExactlyOnceWith(
    SESSION_KEY,
    expect.objectContaining({
      workspaces: [
        expect.objectContaining({ tabs: [expect.objectContaining({ filters, filterDraft })] }),
      ],
    }),
  );
});

it("reports a failed Quit checkpoint until the latest filter draft is saved", async () => {
  const connectionId = await connect();
  const tabId = useTabsStore.getState().openTable(connectionId, table);
  const filters = [newFilterRow("id", "eq", "1")];
  useTableTabsStore.getState().ensure(tabId, { filters, filtersVisible: true });
  installSessionPersistence();
  await flushSession();
  const previous = (await ipc.settings.get())[SESSION_KEY];

  const filterDraft = { rows: [newFilterRow("id", "eq", "2")], conjunction: "and" as const };
  useTableTabsStore.getState().update(tabId, { filterDraft });
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(ipc.settings, "set").mockRejectedValueOnce(new Error("Could not write session"));

  await expect(saveSessionBeforeClose()).resolves.toBe(false);
  expect((await ipc.settings.get())[SESSION_KEY]).toEqual(previous);
  expect(useTableTabsStore.getState().slices[tabId]?.filterDraft).toEqual(filterDraft);

  await expect(saveSessionBeforeClose()).resolves.toBe(true);
  expect(
    parseSession((await ipc.settings.get())[SESSION_KEY]).workspaces[0]?.tabs[0],
  ).toMatchObject({ filters, filterDraft });
});

it("autosaves setting and clearing a sort without changing the active tab or its filters", async () => {
  const connectionId = await connect();
  const tabId = useTabsStore.getState().openTable(connectionId, table);
  const { ensure, update } = useTableTabsStore.getState();
  ensure(tabId);
  const write = vi.spyOn(ipc.settings, "set");
  vi.useFakeTimers();
  installSessionPersistence();
  await flushSession();
  write.mockClear();

  const sort: SortSpec[] = [{ column: "id", dir: "desc", nulls: "first" }];
  update(tabId, { sort });
  await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);

  expect(write).toHaveBeenCalledTimes(1);
  expect(
    parseSession((await ipc.settings.get())[SESSION_KEY]).workspaces[0]?.tabs[0],
  ).toMatchObject({
    sort,
  });

  update(tabId, { sort: [] });
  await vi.advanceTimersByTimeAsync(SESSION_SAVE_DEBOUNCE_MS);

  expect(write).toHaveBeenCalledTimes(2);
  expect(
    parseSession((await ipc.settings.get())[SESSION_KEY]).workspaces[0]?.tabs[0],
  ).not.toHaveProperty("sort");
});
