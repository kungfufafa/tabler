import { toast } from "sonner";
import { notAvailableFor, sessionKind } from "@/features/drivers/catalog";
import {
  readSqlFileGuarded,
  showSqlFileWorkspaceUnavailable,
  sqlFileWorkspace,
} from "@/features/editor/files";
import { editorOf } from "@/features/editor/language";
import {
  activateOpenQueryFileTab,
  openFileInNewQueryTab,
  withOpenQueryFileTab,
} from "@/features/editor/openSql";
import { useLockStore } from "@/features/lock/store";
import { toIpcError } from "@/lib/ipc";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { pendingLinkedTabRestore } from "@/stores/sessionPersist";
import { prepareNewQueryTab, useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { useDeepLinkStore, type PendingFileConnectionChoice } from "./store";

/** Opens a SQL file in its original workspace, waiting for unlock if the read is interrupted. */
export async function openSqlFile(
  connectionId: string,
  path: string,
  selected?: OpenConnection,
): Promise<void> {
  const connection = sqlFileWorkspace(connectionId);
  if (selected && !sameConnectionTarget(selected, connection)) {
    showSqlFileWorkspaceUnavailable(path);
    return;
  }
  const { activeId } = useConnectionsStore.getState();
  const activeTab = useTabsStore.getState().activeId;
  const { view } = useUiStore.getState();
  const restoring = pendingLinkedTabRestore(connectionId);
  if (restoring) await restoring.settled;
  const mayActivate = () => {
    const currentTab = useTabsStore.getState().activeId;
    return (
      (!selected || activeId === connectionId) &&
      useConnectionsStore.getState().activeId === activeId &&
      (currentTab === activeTab ||
        (restoring?.selectedTab === currentTab && currentTab !== null)) &&
      useUiStore.getState().view === view
    );
  };
  const attempt = async (): Promise<"pausedByLock" | void> => {
    const lock = useLockStore.getState();
    if (lock.status === "locked") return "pausedByLock";
    let invalidated = false;
    let pausedByLock = false;
    const isCurrent = () => {
      const currentLock = useLockStore.getState();
      pausedByLock ||= currentLock.status === "locked" || currentLock.lockCount !== lock.lockCount;
      invalidated ||=
        connection !== null && !sameConnectionTarget(connection, sqlFileWorkspace(connectionId));
      return !invalidated && !pausedByLock;
    };
    const stopped = () => {
      if (pausedByLock) return "pausedByLock" as const;
      if (invalidated || !connection) showSqlFileWorkspaceUnavailable(path);
    };
    const options = {
      isCurrent,
      openingConnectionId: connectionId,
      connectionId: selected ? connectionId : undefined,
    };
    const already = await withOpenQueryFileTab(path, options, (linked) => {
      if (!linked) return false;
      if (mayActivate() && activateOpenQueryFileTab(linked, path))
        useUiStore.getState().setView("workspace");
      return true;
    });
    if (already) return;
    if (!isCurrent() || !connection) return stopped();
    let file: Awaited<ReturnType<typeof readSqlFileGuarded>>;
    try {
      // The head of a large file opens as a detached copy.
      file = await readSqlFileGuarded(path, { connectionId, isCurrent });
    } catch (error) {
      if (!isCurrent()) return stopped();
      toast.error("Could not open the file", { description: toIpcError(error).message });
      return;
    }
    // A cancellation or a completed import handoff needs no retry.
    if (!file) return stopped();
    if (!isCurrent()) return stopped();
    const editor = editorOf(connection.info);
    if (!editor) {
      toast.error("Could not open the file", {
        description: notAvailableFor(sessionKind(connection.info), "The SQL editor"),
      });
      return;
    }
    const finish = (linked: string | null) => {
      if (linked) return;
      const activate = mayActivate() && prepareNewQueryTab(connectionId);
      openFileInNewQueryTab(connectionId, path, file, editor.dialect, { activate });
      if (activate) {
        useConnectionsStore.getState().setActive(connectionId);
        useUiStore.getState().setView("workspace");
      }
    };
    if (file.readOnlyHead) finish(null);
    else await withOpenQueryFileTab(path, options, finish);
    if (pausedByLock || invalidated) return stopped();
  };
  do {
    if (useLockStore.getState().status === "locked") await waitForUnlock();
  } while ((await attempt()) === "pausedByLock");
}

function waitForUnlock(): Promise<void> {
  return new Promise((resolve) => {
    const unsubscribe = useLockStore.subscribe(({ status }) => {
      if (status !== "unlocked") return;
      unsubscribe();
      resolve();
    });
  });
}

/** Completes the choice using one database and one large-file decision at a time. */
export async function openPendingSqlFiles(
  connectionId: string,
  choice: PendingFileConnectionChoice | null,
): Promise<void> {
  if (!choice || !useDeepLinkStore.getState().fileConnectionChoices.includes(choice)) return;
  choice.finish();
  const selected = sqlFileWorkspace(connectionId);
  if (!selected) {
    toast.error("Could not open the SQL files", {
      description: "Open them again when the database you want to use is ready.",
    });
    return;
  }
  for (const file of choice.files) {
    if (!sameConnectionTarget(selected, sqlFileWorkspace(connectionId))) {
      toast.error("Could not open the remaining SQL files", {
        description: "Open them again when the database you want to use is ready.",
      });
      return;
    }
    await openSqlFile(connectionId, file.path, selected);
  }
}
