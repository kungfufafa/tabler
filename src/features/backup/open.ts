import { allowFeature } from "@/lib/caps";
import { toast } from "sonner";
import { ipc, isTauri, toIpcError } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { openBackup, type BackupMode } from "./store";

export async function openBackupWindow(request: {
  mode: BackupMode;
  profileId: string | null;
  database: string | null;
}): Promise<void> {
  if (isTauri()) {
    try {
      await ipc.windows.openBackup(request);
      return;
    } catch (error) {
      toast.error("Could not open a separate Backup or Restore window", {
        description: toIpcError(error).message,
      });
    }
  }
  // Browser mock and a failed native window creation keep the existing in-window fallback.
  openBackup(request);
}

/**
 * Opens the window on the active connection and its database (MySQL: the database chosen in the
 * sidebar); without one the first saved PostgreSQL / MySQL connection is preselected.
 */
export function openBackupForActive(mode: BackupMode): Promise<void> {
  const { activeId, byId } = useConnectionsStore.getState();
  const active = activeId ? byId[activeId] : undefined;
  if (!active) {
    return openBackupWindow({ mode, profileId: null, database: null });
  }
  const { info, currentSchema } = active;
  if (!allowFeature(info.connectionId, mode === "restore" ? "restore" : "backup"))
    return Promise.resolve();
  const database =
    info.driver === "mysql" ? (currentSchema ?? info.currentDatabase) : info.currentDatabase;
  return openBackupWindow({ mode, profileId: info.profileId, database: database ?? null });
}
