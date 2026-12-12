import { toIpcError } from "@/lib/ipc";
import { SYNC_CONNECTION_CHANGED } from "./syncSchedule";

const PROFILE_REVISION_CHANGED =
  "The saved connection changed. Reload the Restore or Sync plan and try again.";

export function restoreSourceProblem(error: unknown): string | null {
  const { code, message } = toIpcError(error);
  if (code === "RESTORE_SOURCE_CHANGED")
    return "A selected dump file changed. Choose the file again before starting Restore.";
  return code === "RESTORE_SOURCE_CORRUPT" ? message : null;
}

/** The shared backend checks use plan wording even when they validate a standalone dump. */
export function describeBackupSourceError(error: unknown, action: "backup" | "sync"): string {
  const { code, message } = toIpcError(error);
  if (
    code !== "INVALID_INPUT" ||
    (message !== PROFILE_REVISION_CHANGED && message !== SYNC_CONNECTION_CHANGED)
  ) {
    return message;
  }
  return action === "backup"
    ? "The saved source connection changed. Reopen Backup and review the source before trying again."
    : "The saved source connection changed. Reopen Sync Database and review the source before saving a dump.";
}
