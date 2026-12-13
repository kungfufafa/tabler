import { useEffect, useState } from "react";
import { toast, type Action } from "sonner";
import { useAction } from "@/features/palette/actions";
import { useLockStore } from "@/features/lock/store";
import { useConnectionsStore } from "@/stores/connections";
import { ExportDialog } from "./ExportDialog";
import { createJobToast } from "./jobToast";
import { useSingleHost } from "./singleHost";
import { isMock } from "@/lib/ipc/transport";
import { startExportWindowHost } from "./nativeWindow";
import {
  cancelExport,
  exportProgressToast,
  openExportTablesForActiveTab,
  releaseExportTarget,
  reopenExport,
  useExportStore,
} from "./store";

/** Name of the single-host slot `ExportHost` registers. */
const EXPORT_HOST = "export-dialog";

/** Toast id of the progress of an export whose dialog was closed. */
const EXPORT_PROGRESS_TOAST = "export-progress";

const openFromShortcut = () => void openExportTablesForActiveTab();
const cancelAction: Action = {
  label: "Cancel Export",
  onClick: (event) => {
    // The action is the only way to cancel a detached export. Keep it through IPC failures.
    event.preventDefault();
    void cancelExport();
  },
};

/**
 * Mounts the export dialog and the global `export.open` (⌘⇧E, File ▸ Export…) handler, which opens
 * the multi-table export ("Export tables") with the active table tab's table checked. Mount once
 * near the app root; extra instances stay inert. Views with their own source (the SQL editor)
 * register a more specific `export.open` handler, or call `openExport` directly; the table tab's
 * Export buttons export that one table's rows (`openExportForActiveTab`). While an export runs
 * with the dialog closed, a toast shows its progress, with "Show" to bring the dialog back.
 */
export function ExportHost() {
  const owner = useSingleHost(EXPORT_HOST);
  const [native, setNative] = useState(false);
  const locked = useLockStore((s) => s.status === "locked");
  useAction("export.open", owner ? openFromShortcut : null);
  useEffect(() => {
    if (!owner) return;
    const job = createJobToast({ id: EXPORT_PROGRESS_TOAST, onShow: reopenExport });
    const sync = () => {
      const state = useExportStore.getState();
      const content = exportProgressToast(state);
      const detached =
        state.run && useConnectionsStore.getState().disconnecting.includes(state.run.connectionId);
      job.sync(content && detached ? { ...content, action: cancelAction } : content);
    };
    sync();
    const off = useExportStore.subscribe((state, previous) => {
      if (
        !previous.open &&
        previous.tablesRecovery &&
        previous.tablesRecovery !== state.tablesRecovery
      )
        toast.dismiss(previous.tablesRecovery.id);
      sync();
    });
    const offConnections = useConnectionsStore.subscribe((s, previous) => {
      const state = useExportStore.getState();
      if (
        !state.open &&
        state.tablesRecovery &&
        (s.byId !== previous.byId || s.disconnecting !== previous.disconnecting)
      )
        releaseExportTarget();
      if (s.disconnecting !== previous.disconnecting) sync();
    });
    return () => {
      off();
      offConnections();
      job.sync(null);
    };
  }, [owner]);
  useEffect(() => {
    if (!owner || isMock) return;
    let gone = false;
    let dispose: (() => void) | undefined;
    void startExportWindowHost((active) => {
      if (!gone) setNative(active);
    })
      .then((stop) => {
        if (gone) stop();
        else dispose = stop;
      })
      .catch((error: unknown) => console.warn("[export] native window host failed", error));
    return () => {
      gone = true;
      dispose?.();
      setNative(false);
    };
  }, [owner]);
  return owner && !native && !locked ? <ExportDialog /> : null;
}
