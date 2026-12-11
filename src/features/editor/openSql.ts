import { ipc } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { updateQueryTab, useQueryTabsStore } from "@/stores/queryTabs";
import { pendingLinkedTabRestore } from "@/stores/sessionPersist";
import { useTabsStore } from "@/stores/tabs";
import { seedEditor } from "./editorStates";
import {
  baseName,
  headTitle,
  showSqlFileWorkspaceUnavailable,
  sqlFileWorkspace,
  type SqlFileRead,
} from "./files";
import type { SqlDialect } from "./scanner";

/**
 * Opens `sql` in a new query tab of the connection (e.g. a table's CREATE statement from the
 * structure view) and returns the tab id. The editor is seeded right after the tab is created,
 * before it mounts, so it shows the text from its first render (as `openQueryFile` does).
 */
export function openSqlInNewQueryTab(
  connectionId: string,
  sql: string,
  dialect: SqlDialect | null,
  title?: string,
): string {
  const tabs = useTabsStore.getState();
  const id = tabs.newQuery(connectionId);
  // A lane's language (null) is set when the editor mounts.
  seedEditor(id, sql, dialect ? { dialect } : undefined);
  if (title) tabs.rename(id, title);
  return id;
}

/**
 * The query tab each sidebar object (a routine, a sequence) was last opened in, by `objectKey`.
 * A single click opens the object, so clicking it again while browsing must show that tab rather
 * than pile up copies of it.
 */
const objectTabs = new Map<string, string>();

/**
 * Finds the open query tab of the connection that `objectKey` was opened in (`openSqlInObjectTab`).
 */
export function findOpenObjectTab(connectionId: string, objectKey: string): string | null {
  const key = `${connectionId}\u0000${objectKey}`;
  const id = objectTabs.get(key);
  if (id === undefined) return null;
  const tabs = useTabsStore.getState();
  const tab = tabs.tabs.find((t) => t.id === id);
  if (!tab || tab.kind !== "query" || tab.connectionId !== connectionId) {
    objectTabs.delete(key);
    return null;
  }
  return id;
}

/**
 * `openSqlInNewQueryTab` for a sidebar object: remembers the tab under `objectKey` so the next
 * open of the same object can show it again (`findOpenObjectTab`).
 */
export function openSqlInObjectTab(
  connectionId: string,
  objectKey: string,
  sql: string,
  dialect: SqlDialect | null,
  title?: string,
): string {
  const id = openSqlInNewQueryTab(connectionId, sql, dialect, title);
  objectTabs.set(`${connectionId}\u0000${objectKey}`, id);
  return id;
}

function linkedQueryFiles(connectionId?: string) {
  const preferred = connectionId ?? useConnectionsStore.getState().activeId;
  const { slices } = useQueryTabsStore.getState();
  return useTabsStore
    .getState()
    .tabs.flatMap((tab) => {
      const path = slices[tab.id]?.filePath;
      return tab.kind === "query" && path && (!connectionId || tab.connectionId === connectionId)
        ? [{ id: tab.id, path, connectionId: tab.connectionId }]
        : [];
    })
    .sort((a, b) => Number(b.connectionId === preferred) - Number(a.connectionId === preferred));
}

/**
 * Matches a linked tab in the chosen workspace, or prefers the active workspace for a regular
 * Open. Existing paths can be aliases, so ask the filesystem. An open completed during the
 * lookup can add or relink tabs. Recheck that list before calling `choose`, which can link a new
 * tab synchronously without yielding to a competing Open.
 */
export async function withOpenQueryFileTab<T>(
  path: string,
  {
    connectionId,
    openingConnectionId,
    isCurrent,
  }: { connectionId?: string; openingConnectionId: string; isCurrent: () => boolean },
  choose: (tabId: string | null) => T,
): Promise<T | undefined> {
  while (isCurrent()) {
    const restoring = pendingLinkedTabRestore(openingConnectionId);
    if (restoring) {
      await restoring.settled;
      continue;
    }
    const linked = linkedQueryFiles(connectionId);
    const exactIndex = linked.findIndex((file) => file.path === path);
    const exact = linked[exactIndex]?.id ?? null;
    // An exact spelling wins unless a more preferred tab might have opened an alias.
    const earlier = exactIndex === -1 ? linked : linked.slice(0, exactIndex);
    if (earlier.length === 0) return choose(exact);
    const alias = await ipc.sqlFiles
      .matchOpenPath(
        path,
        earlier.map((file) => file.path),
      )
      .catch(() => null);
    if (!isCurrent()) return;
    if (pendingLinkedTabRestore(openingConnectionId)) continue;
    const live = linkedQueryFiles(connectionId);
    if (
      live.length !== linked.length ||
      live.some((file, i) => {
        const previous = linked[i]!;
        return (
          file.id !== previous.id ||
          file.path !== previous.path ||
          file.connectionId !== previous.connectionId
        );
      })
    )
      continue;
    return choose(earlier.find((file) => file.path === alias)?.id ?? exact);
  }
}

/** An open file can stay linked to its original tab while its workspace is switching. */
export function activateOpenQueryFileTab(tabId: string, path: string): boolean {
  const tabs = useTabsStore.getState();
  const owner = tabs.tabs.find((tab) => tab.id === tabId && tab.kind === "query");
  if (!owner || !sqlFileWorkspace(owner.connectionId)) {
    showSqlFileWorkspaceUnavailable(path);
    return false;
  }
  return tabs.navigate(tabId);
}

function fileTabTitle(path: string, file: SqlFileRead): string {
  return file.readOnlyHead ? headTitle(path) : baseName(path);
}

/**
 * Links a query tab to the file it was read from: the tab is titled after it and saves to it. The
 * head of a big file (`readOnlyHead`) is a copy instead: no file behind the tab, a notice above
 * the editor and a title of its own, so saving can never truncate the original.
 */
export function linkTabToFile(tabId: string, path: string, file: SqlFileRead): void {
  updateQueryTab(tabId, {
    filePath: file.readOnlyHead ? null : path,
    fileRevision: file.readOnlyHead ? null : (file.revision ?? null),
    headOf: file.readOnlyHead ? path : null,
    headNotice: file.headNotice,
  });
  useTabsStore.getState().rename(tabId, fileTabTitle(path, file));
}

/** Opens the text read from `path` (`readSqlFileGuarded`) in a new query tab of the connection. */
export function openFileInNewQueryTab(
  connectionId: string,
  path: string,
  file: SqlFileRead,
  dialect: SqlDialect | null,
  { activate = true }: { activate?: boolean } = {},
): string {
  const tabs = useTabsStore.getState();
  const id = activate ? tabs.newQuery(connectionId) : crypto.randomUUID();
  seedEditor(id, file.text, dialect ? { dialect } : undefined);
  if (!activate) {
    tabs.restoreTabs([{ id, kind: "query", connectionId, title: fileTabTitle(path, file) }]);
  }
  linkTabToFile(id, path, file);
  return id;
}
