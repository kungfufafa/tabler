import { create } from "zustand";

/** A connection opened from a URL and not saved: its URL passwords stay in memory for "Save". */
export interface TemporaryConnection {
  profileId: string;
  name: string;
  password: string | null;
  sshPassword: string | null;
  /** Once connected: when its last connection closes, the profile is removed. */
  seenConnected: boolean;
}

/** An `.sql` (`.sql.gz`) script waiting for the user to pick a connection. */
export interface PendingFile {
  path: string;
  /** When it was set: the wait for a connection ends after a while. */
  since: number;
}

/** The files assigned by one deliberate connection choice. */
export interface PendingFileConnectionChoice {
  readonly files: readonly PendingFile[];
  finish: () => void;
}

export const PENDING_FILE_TTL_MS = 5 * 60_000;
export const PENDING_SQL_FILES_NOTICE = "pending-sql-files";

/**
 * A link's raw SQL condition waiting for the user's yes (`FilterConfirmDialog`): the table opened
 * with it unchecked in the filter bar; "Apply Filter" checks it.
 */
export interface FilterRequest {
  id: number;
  /** The connection's and the table's names, as the dialog shows them. */
  connection: string;
  table: string;
  /** The link's SQL condition, verbatim. */
  sql: string;
}

interface DeepLinkState {
  temporary: Record<string, TemporaryConnection>;
  pendingFiles: readonly PendingFile[];
  /** A rejected connection choice returned these files to the picker. */
  pendingFileRetry: boolean;
  fileConnectionChoices: readonly PendingFileConnectionChoice[];
  /** Raw conditions to confirm, oldest first (the dialog shows the first). */
  filterRequests: FilterRequest[];
}

export const useDeepLinkStore = create<DeepLinkState>()(() => ({
  temporary: {},
  pendingFiles: [],
  pendingFileRetry: false,
  fileConnectionChoices: [],
  filterRequests: [],
}));

let nextFilterRequest = 0;
const filterResolvers = new Map<number, (apply: boolean) => void>();

/**
 * Asks whether to apply a link's raw SQL condition; resolves with the answer (false: "Not Now",
 * or the request was dropped).
 */
export function askApplyFilter(request: Omit<FilterRequest, "id">): Promise<boolean> {
  const id = ++nextFilterRequest;
  return new Promise((resolve) => {
    filterResolvers.set(id, resolve);
    useDeepLinkStore.setState((s) => ({
      filterRequests: [...s.filterRequests, { ...request, id }],
    }));
  });
}

/** Answers request `id`; a later answer for it is ignored. */
export function answerFilterRequest(id: number, apply: boolean): void {
  const resolve = filterResolvers.get(id);
  filterResolvers.delete(id);
  useDeepLinkStore.setState((s) =>
    s.filterRequests.some((r) => r.id === id)
      ? { filterRequests: s.filterRequests.filter((r) => r.id !== id) }
      : s,
  );
  resolve?.(apply);
}

export function rememberTemporary(t: TemporaryConnection): void {
  useDeepLinkStore.setState((s) => ({ temporary: { ...s.temporary, [t.profileId]: t } }));
}

export function forgetTemporary(profileId: string): void {
  useDeepLinkStore.setState((s) => {
    if (!(profileId in s.temporary)) return s;
    const temporary = { ...s.temporary };
    delete temporary[profileId];
    return { temporary };
  });
}

export function enqueuePendingFile(path: string): readonly PendingFile[] {
  const since = Date.now();
  const state = useDeepLinkStore.getState();
  const pendingFiles = unexpiredFiles(state.pendingFiles, since);
  const pendingFileRetry = state.pendingFileRetry && pendingFiles.length > 0;
  if (!pendingFiles.some((file) => file.path === path)) pendingFiles.push({ path, since });
  useDeepLinkStore.setState({ pendingFiles, pendingFileRetry });
  return pendingFiles;
}

function unexpiredFiles(files: readonly PendingFile[], now: number): PendingFile[] {
  return files.filter((file) => now - file.since < PENDING_FILE_TTL_MS);
}

/** Assigns the waiting files before the picker closes. Later requests get their own choice. */
export function claimPendingFileConnection(): PendingFileConnectionChoice | null {
  const { pendingFiles, fileConnectionChoices } = useDeepLinkStore.getState();
  if (pendingFiles.length === 0) return null;
  const now = Date.now();
  const files = unexpiredFiles(pendingFiles, now);
  if (files.length === 0) {
    clearPendingFiles();
    return null;
  }
  const choice: PendingFileConnectionChoice = {
    files,
    finish: () => {
      const state = useDeepLinkStore.getState();
      if (state.fileConnectionChoices.includes(choice))
        useDeepLinkStore.setState({
          fileConnectionChoices: state.fileConnectionChoices.filter((active) => active !== choice),
        });
    },
  };
  useDeepLinkStore.setState({
    pendingFiles: [],
    pendingFileRetry: false,
    fileConnectionChoices: [...fileConnectionChoices, choice],
  });
  return choice;
}

/** Returns a rejected choice so the same scripts can still be opened in a ready workspace. */
export function releasePendingFileConnection(choice: PendingFileConnectionChoice): void {
  const now = Date.now();
  useDeepLinkStore.setState((s) => {
    if (!s.fileConnectionChoices.includes(choice)) return s;
    const released = unexpiredFiles(choice.files, now);
    const files = new Map<string, PendingFile>();
    for (const file of [...released, ...unexpiredFiles(s.pendingFiles, now)])
      files.set(file.path, file);
    return {
      pendingFiles: [...files.values()],
      pendingFileRetry: files.size > 0 && (s.pendingFileRetry || released.length > 0),
      fileConnectionChoices: s.fileConnectionChoices.filter((active) => active !== choice),
    };
  });
}

export function expirePendingFiles(): void {
  const now = Date.now();
  useDeepLinkStore.setState((s) => {
    const pendingFiles = unexpiredFiles(s.pendingFiles, now);
    return pendingFiles.length === s.pendingFiles.length
      ? s
      : { pendingFiles, pendingFileRetry: s.pendingFileRetry && pendingFiles.length > 0 };
  });
}

export function clearPendingFiles(): void {
  useDeepLinkStore.setState((s) =>
    s.pendingFiles.length || s.pendingFileRetry ? { pendingFiles: [], pendingFileRetry: false } : s,
  );
}
