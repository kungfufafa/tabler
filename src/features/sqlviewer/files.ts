import { toast } from "sonner";
import { writeLinkedSqlFile } from "@/features/editor/fileAutoSave";
import {
  baseName,
  headTitle,
  pickOpenPath,
  pickSavePath,
  readSqlFileGuarded,
  writeSqlBuffer,
} from "@/features/editor/files";
import { trackRecentFile } from "@/features/recent/track";
import { toIpcError, type SqlFileLink } from "@/lib/ipc";
import { useTabsStore } from "@/stores/tabs";
import {
  focusViewer,
  loadViewerText,
  markViewerSaved,
  viewerDocument,
  viewerText,
} from "./buffers";
import { viewerTabTitle } from "./labels";
import type { SqlViewerParams } from "./open";
import { currentViewerDoc, getDoc, patchDoc, STANDALONE, type ViewerDoc } from "./store";

const reads = new Map<string, symbol>();
const saves = new Map<string, Promise<string | null>>();
let openPickerPending = false;
const saveConflict =
  "This file changed on disk. Use Save As… to save your edits to a different file.";

/** Records the backing file for session restore and Reopen Closed Tab, even while hidden. */
function updateViewerTabPath(
  key: string,
  { path, headOf }: Pick<ViewerDoc, "path" | "headOf">,
): void {
  if (key === STANDALONE) return;
  useTabsStore.setState((state) => {
    const tab = state.tabs.find((candidate) => candidate.id === key);
    if (tab?.kind !== "tool") return state;
    const current = tab.params as SqlViewerParams | null;
    const source = path ? headOf : null;
    if (current?.path === path && (current.headOf ?? null) === source) return state;
    const params: SqlViewerParams = { path, ...(source ? { headOf: source } : {}) };
    return {
      tabs: state.tabs.map((candidate) =>
        candidate === tab ? { ...tab, title: viewerTabTitle(path), params } : candidate,
      ),
    };
  });
}

/**
 * Reads `path` into the viewer (replacing its buffer). Resolves false when the file could not be
 * read (the viewer shows why) or was not loaded: a big file asks first (`readSqlFileGuarded`) and
 * the user may cancel or send it to the SQL import wizard instead. The head of a big file opens
 * as a copy that is not linked to the file, so saving can never truncate the original.
 */
export async function loadViewerFile(
  key: string,
  path: string,
  restoredHeadOf?: string,
): Promise<boolean> {
  const doc = getDoc(key);
  if (!doc) return false;
  const request = Symbol();
  const before = viewerDocument(key);
  reads.set(doc.instanceId, request);
  const current = () => reads.get(doc.instanceId) === request && currentViewerDoc(key, doc);
  patchDoc(key, { loading: true, error: null, pendingPath: null });
  try {
    // `.sql.gz` files open decompressed. A viewer tab can send a big file to its workspace's
    // import wizard; the standalone viewer has no connection to import into.
    const connectionId = useTabsStore.getState().tabs.find((t) => t.id === key)?.connectionId;
    const file = await readSqlFileGuarded(path, { connectionId, isCurrent: () => !!current() });
    const live = current();
    if (!live) return false;
    if (!file) {
      // Cancelled, or handed to the import wizard: the viewer keeps what it had.
      patchDoc(key, { loading: false });
      return false;
    }
    if (!viewerDocument(key).eq(before)) {
      patchDoc(key, { loading: false, pendingPath: path });
      return false;
    }
    loadViewerText(key, file.text, live.dialect);
    patchDoc(key, {
      path: file.readOnlyHead ? null : path,
      fileRevision: file.readOnlyHead ? null : (file.revision ?? null),
      headOf: file.readOnlyHead
        ? path
        : (restoredHeadOf ?? (doc.path === path ? doc.headOf : null)),
      headNotice: file.headNotice,
      loading: false,
      error: null,
      revision: live.revision + 1,
    });
    trackRecentFile(path);
    return true;
  } catch (e) {
    if (!current()) return false;
    const message = toIpcError(e).message;
    patchDoc(key, { loading: false, error: message });
    toast.error("Could not open the file", { description: message });
    return false;
  } finally {
    if (reads.get(doc.instanceId) === request) {
      reads.delete(doc.instanceId);
      const live = getDoc(key);
      if (live?.instanceId === doc.instanceId) updateViewerTabPath(key, live);
    }
  }
}

/** Asks for a `.sql` file. Undefined means this window already has an Open picker. */
export async function pickViewerFile(): Promise<string | null | undefined> {
  if (openPickerPending) return undefined;
  openPickerPending = true;
  try {
    return await pickOpenPath();
  } catch (error) {
    toast.error("Could not open the file picker", { description: toIpcError(error).message });
    return null;
  } finally {
    openPickerPending = false;
  }
}

/** Keeps the current buffer when the user cancels replacing it with another file. */
export function cancelPendingViewerOpen(key: string): boolean {
  if (!getDoc(key)?.pendingPath) return false;
  patchDoc(key, { pendingPath: null });
  focusViewer(key);
  return true;
}

/**
 * Saves the buffer to its file, asking for a path when it has none (or always with `saveAs`).
 * Saves finish in request order. Each queued save reads the current buffer and file association
 * when its turn starts. Resolves with the path saved to, or null.
 */
export function saveViewer(key: string, opts: { saveAs?: boolean } = {}): Promise<string | null> {
  const doc = getDoc(key);
  if (!doc || doc.loading) return Promise.resolve(null);
  const run = () => writeViewerFile(key, doc, opts.saveAs === true);
  const previous = saves.get(doc.instanceId);
  const pending = (previous ? previous.then(run, run) : run()).finally(() => {
    if (saves.get(doc.instanceId) === pending) saves.delete(doc.instanceId);
  });
  saves.set(doc.instanceId, pending);
  return pending;
}

async function writeViewerFile(
  key: string,
  doc: ViewerDoc,
  saveAs: boolean,
): Promise<string | null> {
  const starting = currentViewerDoc(key, doc);
  if (!starting || starting.loading) return null;
  try {
    let path = starting.path;
    const picking = !path || saveAs;
    if (picking) {
      const suggested = path
        ? baseName(path)
        : starting.headOf
          ? headTitle(starting.headOf)
          : "Untitled.sql";
      path = await pickSavePath(suggested);
    }
    const live = currentViewerDoc(key, doc);
    if (!path || !live || live.loading) return null;
    const text = viewerText(key);
    const source = live.headOf ?? starting.headOf;
    // A `.sql.gz` path is written compressed.
    let fileRevision: string;
    if (picking && path !== live.path) {
      const linkedSources: SqlFileLink[] = [];
      if (live.path) linkedSources.push({ path: live.path, revision: live.fileRevision });
      if (starting.path && starting.path !== live.path) {
        linkedSources.push({ path: starting.path, revision: starting.fileRevision });
      }
      fileRevision = await writeSqlBuffer(path, text, null, source, linkedSources);
    } else {
      fileRevision = await writeLinkedSqlFile(path, text, live.fileRevision, source);
    }
    if (!currentViewerDoc(key, doc)) return null;
    // Saved: it follows its own file now (the head of a big file is a copy no more).
    patchDoc(key, { path, fileRevision, error: null, headNotice: null });
    updateViewerTabPath(key, { path, headOf: live.headOf });
    markViewerSaved(key, text);
    trackRecentFile(path);
    toast.success(`Saved ${baseName(path)}`);
    return path;
  } catch (e) {
    if (currentViewerDoc(key, doc)) {
      const error = toIpcError(e);
      if (error.code === "SQL_FILE_CHANGED") {
        patchDoc(key, { error: saveConflict });
      } else if (error.code === "SQL_PREVIEW_SOURCE") {
        patchDoc(key, { error: error.message });
      } else toast.error("Could not save the file", { description: error.message });
    }
    return null;
  }
}
