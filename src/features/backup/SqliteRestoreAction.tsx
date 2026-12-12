import { FileUp } from "lucide-react";
import { useLayoutEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { ipc, toIpcError } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { pickSqliteBackupFile } from "./pickers";
import {
  beginBackupPreparation,
  closeBackup,
  endBackupPreparation,
  isBackupPreparationCurrent,
} from "./store";

export function SqliteRestoreAction({ session }: { session?: number }) {
  const [opening, setOpening] = useState(false);
  const pending = useRef<symbol | null>(null);

  useLayoutEffect(
    () => () => {
      if (session !== undefined && pending.current) endBackupPreparation(pending.current);
      pending.current = null;
    },
    [session],
  );

  const open = async (opener: HTMLButtonElement) => {
    if (pending.current) return;
    const restoreFocus = capturePickerFocus(opener);
    const preparation = session === undefined ? Symbol() : beginBackupPreparation(session);
    if (!preparation) return;
    pending.current = preparation;
    setOpening(true);

    const isCurrent = () =>
      pending.current === preparation &&
      (session === undefined || isBackupPreparationCurrent(preparation));
    try {
      const path = await pickSqliteBackupFile();
      if (!isCurrent()) return;
      if (!path) {
        restoreFocus();
        return;
      }
      await ipc.deeplink.openSqliteBackup(path);
      if (session !== undefined && isCurrent()) closeBackup();
    } catch (error: unknown) {
      if (isCurrent()) {
        toast.error("Could not open the backup file", { description: toIpcError(error).message });
        restoreFocus();
      }
    } finally {
      if (session !== undefined) endBackupPreparation(preparation);
      if (pending.current === preparation) {
        pending.current = null;
        setOpening(false);
      }
    }
  };

  return (
    <Button
      type="button"
      size="sm"
      onClick={(event) => void open(event.currentTarget)}
      aria-disabled={opening || undefined}
      className="aria-disabled:opacity-50"
    >
      <FileUp /> Open Backup File…
    </Button>
  );
}
