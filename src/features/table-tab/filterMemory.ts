import type { Conjunction, FilterOp, TableRef } from "@/lib/ipc";
import type { FilterDefaultState } from "@/stores/prefs";
import type { FilterRowSpec, TableTabState } from "@/stores/tableTabs";
import { createTableMemory } from "./tableMemory";

/**
 * Filters are remembered per table (TablePlus): the applied rows, the draft and whether the bar
 * was shown, keyed by connection profile + database + table. Kept in localStorage (per
 * viewer, survives restarts) with an in-memory copy for when storage is unavailable.
 */
export const FILTER_MEMORY_KEY = "tabler.filters";
/** Most tables remembered; the least recently saved ones are dropped first. */
export const FILTER_MEMORY_MAX = 200;

type FilterDraft = NonNullable<TableTabState["filterDraft"]>;

export interface RememberedFilters {
  filters: FilterRowSpec[];
  conjunction: Conjunction;
  visible: boolean;
  draft?: FilterDraft;
  /** Save time (ms), for dropping the oldest entries. */
  at: number;
}

type StoredFilters = Omit<RememberedFilters, "draft"> & { draft?: unknown };

export function filterMemoryKey(
  profileId: string,
  database: string | null | undefined,
  table: TableRef,
): string {
  return [profileId, database ?? "", table.schema ?? "", table.name].join("\u0000");
}

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

function validRow(v: unknown): v is FilterRowSpec {
  return (
    isObject(v) &&
    typeof v.id === "string" &&
    typeof v.column === "string" &&
    typeof v.op === "string" &&
    typeof v.value === "string" &&
    typeof v.value2 === "string" &&
    typeof v.enabled === "boolean"
  );
}

function validDraft(v: unknown): v is FilterDraft {
  return (
    isObject(v) &&
    Array.isArray(v.rows) &&
    v.rows.every(validRow) &&
    (v.conjunction === "and" || v.conjunction === "or")
  );
}

function validEntry(v: unknown): v is StoredFilters {
  return (
    isObject(v) &&
    Array.isArray(v.filters) &&
    v.filters.every(validRow) &&
    (v.conjunction === "and" || v.conjunction === "or") &&
    typeof v.visible === "boolean" &&
    typeof v.at === "number"
  );
}

const { load, save, reset } = createTableMemory(FILTER_MEMORY_KEY, validEntry);

/** The remembered filters of a table, or null. */
export function recallFilters(key: string): RememberedFilters | null {
  const remembered = load()[key];
  if (!remembered) return null;
  const { draft, ...saved } = remembered;
  return validDraft(draft) ? { ...saved, draft } : saved;
}

/** Remembers a table's filters. Clearing the rows and the draft and hiding the bar forgets it. */
export function rememberFilters(
  key: string,
  state: Omit<RememberedFilters, "at">,
  now: number = Date.now(),
): void {
  const store = { ...load() };
  const prev = store[key];
  if (state.filters.length === 0 && !state.draft && !state.visible) {
    if (!prev) return;
    delete store[key];
  } else {
    if (
      prev &&
      prev.visible === state.visible &&
      prev.conjunction === state.conjunction &&
      JSON.stringify(prev.filters) === JSON.stringify(state.filters) &&
      JSON.stringify(prev.draft) === JSON.stringify(state.draft)
    )
      return;
    store[key] = { ...state, at: now };
    const keys = Object.keys(store);
    if (keys.length > FILTER_MEMORY_MAX) {
      keys
        .sort((a, b) => store[a]!.at - store[b]!.at)
        .slice(0, keys.length - FILTER_MEMORY_MAX)
        .forEach((k) => delete store[k]);
    }
  }
  save(store);
}

/** Remembers the filter state produced by a table view action. */
export function rememberFilterState(
  key: string,
  state: Pick<TableTabState, "filters" | "conjunction" | "filtersVisible" | "filterDraft">,
): void {
  rememberFilters(key, {
    filters: state.filters,
    conjunction: state.conjunction,
    visible: state.filtersVisible,
    ...(state.filterDraft ? { draft: state.filterDraft } : {}),
  });
}

/**
 * A new table tab's filter state for the "Default filter state" setting: the table's last state
 * (applied filters, draft input, and visibility), or an empty bar always shown / hidden.
 * Remembered rows whose operator is unknown (an older version) are dropped.
 */
export function initialFilterState(
  key: string | null,
  mode: FilterDefaultState,
  knownOp: (op: string) => op is FilterOp,
): Partial<TableTabState> {
  if (mode === "show") return { filtersVisible: true };
  if (mode === "hide") return { filtersVisible: false };
  const remembered = key ? recallFilters(key) : null;
  if (!remembered) return {};
  const { draft } = remembered;
  return {
    filters: remembered.filters.filter((r) => knownOp(r.op)),
    conjunction: remembered.conjunction,
    filtersVisible: remembered.visible,
    ...(draft
      ? {
          filterDraft: {
            rows: draft.rows.filter((r) => knownOp(r.op)),
            conjunction: draft.conjunction,
          },
        }
      : {}),
  };
}

/** Test-only: forget everything (memory and storage). */
export function resetFilterMemoryForTests(): void {
  reset();
}
