import { useEffect } from "react";
import { toast } from "sonner";
import { visibleKinds } from "@/features/drivers/catalog";
import { ipc } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { loadAppInfo, useAppInfoStore } from "@/stores/appInfo";
import { openGroupDialog, startImportConnections } from "./ioStore";
import { useConnectionDialog } from "./store";

/** Receives the selected database from the owned Welcome picker and opens its form here. */
export function ConnectionPickerHost() {
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    void listenWindowEvent("connection:picker-selected", (event) => {
      if (event.action === "cancel") {
        useConnectionDialog.setState({ pendingPickerPrefill: null });
        return;
      }
      if (event.action !== "select") {
        useConnectionDialog.setState({ pendingPickerPrefill: null });
        if (event.action === "import") void startImportConnections();
        else openGroupDialog({ kind: "new", parent: "", moveIds: [] });
        return;
      }
      const { kind } = event;
      const prefill = useConnectionDialog.getState().pendingPickerPrefill;
      useConnectionDialog.setState({ pendingPickerPrefill: null });
      void (async () => {
        if (!useAppInfoStore.getState().info) await loadAppInfo();
        const built = visibleKinds(useAppInfoStore.getState().info);
        if (!built.includes(kind)) {
          toast.error("That database is not available in this build");
          return;
        }
        void ipc.windows.openConnectionForm(kind, null, prefill).catch((error: unknown) => {
          toast.error("Could not open the connection form", {
            description: error instanceof Error ? error.message : String(error),
          });
        });
      })();
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
    };
  }, []);

  return null;
}
