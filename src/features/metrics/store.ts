import { create } from "zustand";
import { ipc, toIpcError, type MetricsBoard, type MetricsResult, type Value } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { normalizeObjects, type BoardObject } from "./model";

/** A board as the metrics workspace shows it: the saved board plus the edits not saved yet. */
export interface BoardDraft {
  id: string;
  /** The connection profile it belongs to; null = every connection. */
  profileId: string | null;
  name: string;
  objects: BoardObject[];
  createdAt: string;
  updatedAt: string;
  /** Edits wait for the (debounced) save. */
  dirty: boolean;
  /** The last save failed with this message. */
  saveError: string | null;
}

/** The last run of one object. */
export interface ObjectRun {
  status: "running" | "ok" | "error";
  result: MetricsResult | null;
  error: string | null;
  /** Scoreboard: its number before the latest refresh (the change is shown against it). */
  previous: number | null;
  /** When the last run finished (ms since the epoch). */
  at: number | null;
}

export interface BoardScope {
  boardId: string;
  connectionId: string;
  database: string | null;
}

interface RuntimeData {
  runs: Record<string, ObjectRun>;
  vars: Record<string, Value>;
  texts: Record<string, string>;
}

interface ScopedRuntime extends RuntimeData {
  scope: BoardScope;
}

const EMPTY_RUNTIME: RuntimeData = { runs: {}, vars: {}, texts: {} };

export function boardScopeKey(scope: BoardScope): string {
  return JSON.stringify([scope.boardId, scope.connectionId, scope.database]);
}

interface MetricsState {
  boards: Record<string, BoardDraft>;
  /** Board ids in list order. */
  order: string[];
  /** Board lists loaded per profile id: "ok", "loading" or the error. */
  loaded: Record<string, string>;
  selectedByConnection: Record<string, string>;
  /** Result and input state for each board, database, and connection. */
  runtimes: Record<string, ScopedRuntime>;
}

export const useMetricsStore = create<MetricsState>()(() => ({
  boards: {},
  order: [],
  loaded: {},
  selectedByConnection: {},
  runtimes: {},
}));

/** Debounce of the automatic save after an edit (ms). */
export const SAVE_DELAY = 600;

function draftOf(board: MetricsBoard): BoardDraft {
  return {
    id: board.id,
    profileId: board.profileId,
    name: board.name,
    objects: normalizeObjects(board.objects),
    createdAt: board.createdAt,
    updatedAt: board.updatedAt,
    dirty: false,
    saveError: null,
  };
}

/** Takes boards from the backend; drafts with unsaved edits keep them. */
function absorb(list: readonly MetricsBoard[]): void {
  useMetricsStore.setState((s) => {
    const boards = { ...s.boards };
    for (const b of list) {
      const current = boards[b.id];
      if (current?.dirty) continue;
      boards[b.id] = draftOf(b);
    }
    const order = [...s.order];
    for (const b of list) if (!order.includes(b.id)) order.push(b.id);
    return { boards, order };
  });
}

/** The boards a connection lists: its profile's and those of every connection. */
export function boardsFor(
  state: Pick<MetricsState, "boards" | "order">,
  profileId: string,
): BoardDraft[] {
  return state.order.flatMap((id) => {
    const b = state.boards[id];
    return b && (b.profileId === null || b.profileId === profileId) ? [b] : [];
  });
}

export function shownBoard(boards: readonly BoardDraft[], selectedId?: string): BoardDraft | null {
  return boards.find((board) => board.id === selectedId) ?? boards[0] ?? null;
}

export function selectMetricsBoard(connectionId: string, boardId: string): void {
  if (!useConnectionsStore.getState().byId[connectionId]) return;
  useMetricsStore.setState((s) => ({
    selectedByConnection: { ...s.selectedByConnection, [connectionId]: boardId },
  }));
}

/** Loads (or reloads) the board list of a profile. */
export async function loadBoards(profileId: string): Promise<void> {
  useMetricsStore.setState((s) => ({ loaded: { ...s.loaded, [profileId]: "loading" } }));
  try {
    absorb(await ipc.metrics.listBoards(profileId));
    useMetricsStore.setState((s) => ({ loaded: { ...s.loaded, [profileId]: "ok" } }));
  } catch (err) {
    const message = toIpcError(err).message;
    useMetricsStore.setState((s) => ({ loaded: { ...s.loaded, [profileId]: message } }));
  }
}

/** Creates a board (saved at once) and returns it. */
export async function createBoard(
  profileId: string | null,
  name: string,
  objects: readonly BoardObject[] = [],
): Promise<BoardDraft> {
  const saved = await ipc.metrics.saveBoard({ id: null, profileId, name, objects });
  absorb([saved]);
  return useMetricsStore.getState().boards[saved.id] ?? draftOf(saved);
}

const timers = new Map<string, ReturnType<typeof setTimeout>>();
/** Saves in flight, so a later save waits for an earlier one (they never cross). */
const saving = new Map<string, Promise<void>>();

/** Saves a board's edits now (no-op without any). */
export function flushSave(boardId: string): Promise<void> {
  const timer = timers.get(boardId);
  if (timer) clearTimeout(timer);
  timers.delete(boardId);
  const previous = saving.get(boardId) ?? Promise.resolve();
  const next = previous.then(async () => {
    const draft = useMetricsStore.getState().boards[boardId];
    if (!draft?.dirty) return;
    const sent = draft;
    try {
      const saved = await ipc.metrics.saveBoard({
        id: sent.id,
        profileId: sent.profileId,
        name: sent.name,
        objects: sent.objects,
      });
      useMetricsStore.setState((s) => {
        const now = s.boards[boardId];
        if (!now) return s;
        // Edits made while saving stay dirty (and get saved next).
        const same = now.objects === sent.objects && now.name === sent.name;
        return {
          boards: {
            ...s.boards,
            [boardId]: { ...now, updatedAt: saved.updatedAt, dirty: !same, saveError: null },
          },
        };
      });
    } catch (err) {
      const message = toIpcError(err).message;
      useMetricsStore.setState((s) => {
        const now = s.boards[boardId];
        return now ? { boards: { ...s.boards, [boardId]: { ...now, saveError: message } } } : s;
      });
    }
  });
  saving.set(boardId, next);
  void next.finally(() => {
    if (saving.get(boardId) === next) saving.delete(boardId);
  });
  return next;
}

function scheduleSave(boardId: string): void {
  const timer = timers.get(boardId);
  if (timer) clearTimeout(timer);
  timers.set(
    boardId,
    setTimeout(() => void flushSave(boardId), SAVE_DELAY),
  );
}

function patchBoard(boardId: string, patch: (b: BoardDraft) => Partial<BoardDraft>): void {
  useMetricsStore.setState((s) => {
    const b = s.boards[boardId];
    if (!b) return s;
    return { boards: { ...s.boards, [boardId]: { ...b, ...patch(b), dirty: true } } };
  });
  scheduleSave(boardId);
}

/** Edits a board's objects (saved shortly after). */
export function updateObjects(
  boardId: string,
  fn: (objects: BoardObject[]) => BoardObject[],
): void {
  patchBoard(boardId, (b) => ({ objects: fn(b.objects) }));
}

/** Edits one object. */
export function updateObject(boardId: string, objectId: string, patch: Partial<BoardObject>): void {
  updateObjects(boardId, (objects) =>
    objects.map((o) => (o.id === objectId ? { ...o, ...patch } : o)),
  );
}

export async function renameBoard(boardId: string, name: string): Promise<void> {
  patchBoard(boardId, () => ({ name }));
  await flushSave(boardId);
}

/** Show on every connection (profile null) or only on this profile's. */
export async function setBoardProfile(boardId: string, profileId: string | null): Promise<void> {
  patchBoard(boardId, () => ({ profileId }));
  await flushSave(boardId);
}

export async function deleteBoard(boardId: string): Promise<void> {
  const timer = timers.get(boardId);
  if (timer) clearTimeout(timer);
  timers.delete(boardId);
  await ipc.metrics.deleteBoard(boardId);
  useMetricsStore.setState((s) => {
    const boards = { ...s.boards };
    delete boards[boardId];
    const runtimes = Object.fromEntries(
      Object.entries(s.runtimes).filter(([, runtime]) => runtime.scope.boardId !== boardId),
    );
    return { boards, order: s.order.filter((id) => id !== boardId), runtimes };
  });
}

// ---- runtime: variables and runs --------------------------------------------------------------

export function boardRuntime(
  state: Pick<MetricsState, "runtimes">,
  scope: BoardScope,
): RuntimeData {
  return state.runtimes[boardScopeKey(scope)] ?? EMPTY_RUNTIME;
}

function updateRuntime(scope: BoardScope, update: (runtime: RuntimeData) => RuntimeData): void {
  const key = boardScopeKey(scope);
  useMetricsStore.setState((s) => {
    if (!s.boards[scope.boardId]) return s;
    const previous = s.runtimes[key] ?? EMPTY_RUNTIME;
    const next = update(previous);
    if (next === previous) return s;
    return { runtimes: { ...s.runtimes, [key]: { ...next, scope } } };
  });
}

export function setVariable(scope: BoardScope, name: string, value: Value): void {
  updateRuntime(scope, (runtime) => ({ ...runtime, vars: { ...runtime.vars, [name]: value } }));
}

/** Sets the variables that are not set yet (the board's inputs' defaults). */
export function seedVariables(scope: BoardScope, defaults: Readonly<Record<string, Value>>): void {
  updateRuntime(scope, (runtime) => {
    if (Object.keys(defaults).every((name) => name in runtime.vars)) return runtime;
    return { ...runtime, vars: { ...defaults, ...runtime.vars } };
  });
}

export function setInputText(
  scope: BoardScope,
  objectId: string,
  text: string,
  binding?: { name: string; value: Value },
): void {
  updateRuntime(scope, (runtime) => ({
    ...runtime,
    texts: { ...runtime.texts, [objectId]: text },
    vars: binding ? { ...runtime.vars, [binding.name]: binding.value } : runtime.vars,
  }));
}

export function setRun(scope: BoardScope, objectId: string, run: ObjectRun | undefined): void {
  updateRuntime(scope, (runtime) => {
    const runs = { ...runtime.runs };
    if (run) runs[objectId] = run;
    else delete runs[objectId];
    return { ...runtime, runs };
  });
}

export function clearConnectionRuntime(connectionId: string, replacementId?: string): void {
  useMetricsStore.setState((s) => {
    const kept = Object.entries(s.runtimes).filter(
      ([, r]) => r.scope.connectionId !== connectionId,
    );
    const selected = s.selectedByConnection[connectionId];
    if (kept.length === Object.keys(s.runtimes).length && !selected) return s;
    const selectedByConnection = { ...s.selectedByConnection };
    delete selectedByConnection[connectionId];
    if (replacementId && selected) selectedByConnection[replacementId] = selected;
    return { runtimes: Object.fromEntries(kept), selectedByConnection };
  });
}

/** Test-only: forget everything (and pending saves). */
export function resetMetricsStoreForTests(): void {
  for (const t of timers.values()) clearTimeout(t);
  timers.clear();
  saving.clear();
  useMetricsStore.setState({
    boards: {},
    order: [],
    loaded: {},
    runtimes: {},
    selectedByConnection: {},
  });
}
