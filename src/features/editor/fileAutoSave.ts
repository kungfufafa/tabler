import { toast } from "sonner";
import { IpcError, toIpcError } from "@/lib/ipc";
import { formatCombo } from "@/lib/keys/combo";
import { shortcutFor } from "@/lib/keys/keymap";
import { getFileAutoSaveIntent, getPrefs, usePrefsStore } from "@/stores/prefs";
import { getQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { useTabsStore } from "@/stores/tabs";
import { useWindowShape } from "@/stores/windowShape";
import { editorTabIds, getEditorState, markSaved, onDocChanged } from "./editorStates";
import { baseName, writeSqlBuffer } from "./files";
import { isSplitKey } from "./split";

/**
 * "Automatically save queries while editing" (TablePlus, on by default): a query tab backed by a
 * `.sql` file (opened from it, or saved to it once) writes the file shortly after each edit, so
 * the tab never stays dirty. Off: ⌘S saves, as before.
 */

/** Quiet time after the last keystroke before the file is written. */
export const FILE_AUTOSAVE_DELAY_MS = 800;

interface AutoSaveRequest {
  signal: AbortSignal;
  intentId: string | null;
}

const timers = new Map<
  string,
  { handle: ReturnType<typeof setTimeout>; request: AutoSaveRequest }
>();
const tabAutoSaveControllers = new Map<string, AbortController>();
/** Paths whose last auto-save failed (warned once until a save works again). */
const failed = new Set<string>();
/** Per tab: the auto-save running now (with the passes that follow it) until it is done. */
const writing = new Map<string, Promise<boolean>>();
/** Tabs asked to save while one of their writes was running: they write once more after it. */
const rerun = new Map<string, AutoSaveRequest>();
/** The last queued disk write and its saved-state update, shared by both kinds of save. */
const fileWrites = new Map<string, Promise<boolean>>();
const pausedForMove = new Set<string>();
const closeHolds = new Set<{ tabIds: ReadonlySet<string> | null }>();

const fileWritesPaused = (tabId: string) =>
  pausedForMove.has(tabId) || useWindowShape.getState().preparingTabMove;

function autoSavePausedForClose(tabId: string): boolean {
  const request = useTabsStore.getState().closeRequest;
  if (request?.kind === "window" || request?.ids.includes(tabId)) return true;
  for (const hold of closeHolds) if (!hold.tabIds || hold.tabIds.has(tabId)) return true;
  return false;
}

function isDirty(tabId: string): boolean {
  return useTabsStore.getState().tabs.some((t) => t.id === tabId && t.kind === "query" && t.dirty);
}

function cancelPendingAutoSaves(): void {
  for (const id of tabAutoSaveControllers.keys()) cancelTabAutoSaves(id);
}

function clearAutoSaveTimer(tabId: string): void {
  const pending = timers.get(tabId);
  if (!pending) return;
  clearTimeout(pending.handle);
  timers.delete(tabId);
}

function cancelTabAutoSaves(tabId: string): void {
  clearAutoSaveTimer(tabId);
  rerun.delete(tabId);
  tabAutoSaveControllers.get(tabId)?.abort();
  tabAutoSaveControllers.delete(tabId);
}

/** Keeps automatic writes paused while an approved close still has its tabs. */
export function pauseFileAutoSavesForClose(tabIds?: readonly string[]): () => void {
  const hold = { tabIds: tabIds ? new Set(tabIds) : null };
  closeHolds.add(hold);
  for (const id of hold.tabIds ?? tabAutoSaveControllers.keys()) cancelTabAutoSaves(id);
  return () => {
    if (!closeHolds.delete(hold)) return;
    for (const id of hold.tabIds ?? editorTabIds()) if (isDirty(id)) scheduleFileAutoSave(id);
  };
}

function currentAutoSaveRequest(tabId: string): AutoSaveRequest | null {
  const intent = getFileAutoSaveIntent();
  if (!(intent?.enabled ?? getPrefs().editorAutoSaveFiles)) return null;
  let controller = tabAutoSaveControllers.get(tabId);
  if (!controller) {
    controller = new AbortController();
    tabAutoSaveControllers.set(tabId, controller);
  }
  return { signal: controller.signal, intentId: intent?.id ?? null };
}

function isCurrentAutoSaveRequest(request: AutoSaveRequest): boolean {
  if (request.signal.aborted) return false;
  const intent = getFileAutoSaveIntent();
  return (
    (intent?.enabled ?? getPrefs().editorAutoSaveFiles) && (intent?.id ?? null) === request.intentId
  );
}

export async function writeLinkedSqlFile(
  path: string,
  text: string,
  revision?: string | null,
  previewSource?: string | null,
): Promise<string> {
  if (!revision) {
    throw new IpcError({
      code: "SQL_FILE_CHANGED",
      message: "The linked file version could not be verified.",
    });
  }
  return writeSqlBuffer(path, text, revision, previewSource);
}

export function describeSqlFileWriteError(error: unknown, fallback?: string): string {
  const { code, message } = toIpcError(error);
  const recovery =
    code === "SQL_FILE_CHANGED"
      ? "Use Save SQL As… to keep your edits in a different file."
      : fallback;
  return recovery ? `${message} — ${recovery}` : message;
}

/**
 * Writes the tab's document to its file now, when it has one and has unsaved edits. A tab writes
 * one at a time: asked again while its write runs (a second timer, a flush), it writes once more
 * after that one ended, with the text the document has by then, so two writes of one file never
 * overlap and the last one holds the latest text. Resolves when the tab has nothing left to
 * write; true when anything was written.
 */
export function autoSaveFile(
  tabId: string,
  request = currentAutoSaveRequest(tabId),
): Promise<boolean> {
  clearAutoSaveTimer(tabId);
  if (
    !request ||
    fileWritesPaused(tabId) ||
    autoSavePausedForClose(tabId) ||
    !isCurrentAutoSaveRequest(request)
  )
    return Promise.resolve(false);
  const running = writing.get(tabId);
  if (running) {
    rerun.set(tabId, request);
    return running;
  }
  const writeCurrent = (queued: AutoSaveRequest) =>
    queueQueryFileWrite(tabId, async () => {
      // The editor can reach the front before it handles another WebView's storage event.
      return !autoSavePausedForClose(tabId) && isCurrentAutoSaveRequest(queued) && writeOnce(tabId);
    }) ?? false;
  const done = (async () => {
    let wrote = await writeCurrent(request);
    for (let next = rerun.get(tabId); next; next = rerun.get(tabId)) {
      rerun.delete(tabId);
      wrote = (await writeCurrent(next)) || wrote;
    }
    return wrote;
  })().finally(() => {
    writing.delete(tabId);
  });
  writing.set(tabId, done);
  return done;
}

/** One write of the tab's current document (nothing when it has no file or no unsaved edits). */
async function writeOnce(tabId: string): Promise<boolean> {
  const { filePath: path, fileRevision, headOf } = getQueryTab(tabId);
  const state = getEditorState(tabId);
  const tab = useTabsStore.getState().tabs.find((item) => item.id === tabId);
  if (!path || !state || tab?.kind !== "query" || !tab.dirty) return false;
  const doc = state.doc;
  const opening = watchQueryTabOpening(tabId, tab.connectionId);
  try {
    const revision = await writeLinkedSqlFile(path, doc.toString(), fileRevision, headOf);
    failed.delete(path);
    if (!opening.isOpen()) return false;
    // The text that was written; edits made meanwhile keep the tab dirty (and schedule again).
    const current = getQueryTab(tabId);
    if (current.filePath === path && current.fileRevision === fileRevision) {
      markSaved(tabId, doc);
      useQueryTabsStore.getState().update(tabId, { fileRevision: revision });
    }
    return true;
  } catch (e) {
    if (opening.isOpen() && !failed.has(path)) {
      failed.add(path);
      toast.error(`Could not auto-save ${baseName(path)}`, {
        description: describeSqlFileWriteError(
          e,
          `${formatCombo(shortcutFor("query.save") ?? "Mod+S")} saves (or Save As… elsewhere).`,
        ),
      });
    }
    return false;
  } finally {
    opening.stop();
  }
}

export function scheduleFileAutoSave(tabId: string, delay = FILE_AUTOSAVE_DELAY_MS): void {
  if (
    isSplitKey(tabId) ||
    fileWritesPaused(tabId) ||
    autoSavePausedForClose(tabId) ||
    !getQueryTab(tabId).filePath
  )
    return;
  const request = currentAutoSaveRequest(tabId);
  if (!request) return;
  clearAutoSaveTimer(tabId);
  const handle = setTimeout(() => {
    if (timers.get(tabId)?.handle === handle) void autoSaveFile(tabId, request);
  }, delay);
  timers.set(tabId, { handle, request });
}

/**
 * Tracks the opening that started a file operation. Reopen Closed Tab can reuse its ID.
 */
export function watchQueryTabOpening(tabId: string, connectionId: string) {
  let open = true;
  const stop = useTabsStore.subscribe(({ tabs }, previous) => {
    if (!open || tabs === previous.tabs) return;
    open = tabs.some(
      (tab) => tab.id === tabId && tab.kind === "query" && tab.connectionId === connectionId,
    );
  });
  return { stop, isOpen: () => open };
}

/**
 * Serializes disk writes and their saved-state updates for the tab. A queued save reads the
 * current document and file association when its turn starts.
 */
export function queueQueryFileWrite(
  tabId: string,
  write: () => Promise<boolean>,
): Promise<boolean> | null {
  if (fileWritesPaused(tabId)) return null;
  const run = async () => {
    if (fileWritesPaused(tabId) || !useTabsStore.getState().tabs.some((tab) => tab.id === tabId))
      return false;
    return write();
  };
  const previous = fileWrites.get(tabId);
  const pending = (previous ? previous.then(run, run) : run()).finally(() => {
    if (fileWrites.get(tabId) === pending) fileWrites.delete(tabId);
  });
  fileWrites.set(tabId, pending);
  return pending;
}

/** Pauses new saves and waits for writes already sent to the backend before moving the file tab. */
export function pauseQueryFileWrites(tabId: string): {
  drained: Promise<unknown>;
  resume: () => void;
} {
  pausedForMove.add(tabId);
  clearAutoSaveTimer(tabId);
  return {
    drained: Promise.allSettled([writing.get(tabId), fileWrites.get(tabId)]),
    resume: () => {
      pausedForMove.delete(tabId);
      if (isDirty(tabId)) scheduleFileAutoSave(tabId);
    },
  };
}

/** Writes every pending auto-save at once (the window is going away). */
export function flushFileAutoSaves(): void {
  for (const [tabId, { request }] of [...timers]) void autoSaveFile(tabId, request);
}

let installed = false;

/** Hooks the auto-save to every query tab's edits (once). */
export function installFileAutoSave(): void {
  if (installed) return;
  installed = true;
  onDocChanged((tabId) => scheduleFileAutoSave(tabId));
  useTabsStore.subscribe((s, prev) => {
    if (s.tabs !== prev.tabs && tabAutoSaveControllers.size > 0) {
      const open = new Set(s.tabs.map((tab) => tab.id));
      for (const id of tabAutoSaveControllers.keys()) if (!open.has(id)) cancelTabAutoSaves(id);
    }
    if (s.closeRequest === prev.closeRequest) return;
    for (const id of s.closeRequest?.ids ?? []) cancelTabAutoSaves(id);
    for (const id of prev.closeRequest?.ids ?? []) if (isDirty(id)) scheduleFileAutoSave(id);
  });
  usePrefsStore.subscribe((s, prev) => {
    if (
      s.prefs.editorAutoSaveFiles === prev.prefs.editorAutoSaveFiles &&
      s.fileAutoSaveIntentId === prev.fileAutoSaveIntentId
    )
      return;
    cancelPendingAutoSaves();
    if (!s.prefs.editorAutoSaveFiles) return;
    for (const tabId of editorTabIds()) if (isDirty(tabId)) scheduleFileAutoSave(tabId, 0);
  });
  // A tab that just got its file (Save As…, opened into it) has nothing pending.
  useQueryTabsStore.subscribe((s, prev) => {
    if (s.slices === prev.slices) return;
    for (const [tabId, slice] of Object.entries(s.slices))
      if (slice.filePath !== prev.slices[tabId]?.filePath && isDirty(tabId))
        scheduleFileAutoSave(tabId);
  });
  if (typeof window !== "undefined") window.addEventListener("pagehide", flushFileAutoSaves);
}

/** Test helper: forgets pending saves and warnings. */
export function resetFileAutoSaveForTests(): void {
  cancelPendingAutoSaves();
  failed.clear();
  writing.clear();
  fileWrites.clear();
  pausedForMove.clear();
  closeHolds.clear();
}
