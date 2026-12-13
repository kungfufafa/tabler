import { useEffect } from "react";
import { toast } from "sonner";
import { visibleKinds } from "@/features/drivers/catalog";
import { listenWindowEvent, observeWindowClose, type Unlisten } from "@/lib/ipc/events";
import { loadAppInfo, useAppInfoStore } from "@/stores/appInfo";
import { openGroupDialog, pickImportPath, useConnectionsIo } from "./ioStore";
import { finishConnectionPicker, openNativeConnectionForm } from "./store";

/** Receives the selected database from the owned Welcome picker and opens its form here. */
export function ConnectionPickerHost() {
  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const formObservers = new Map<string, Unlisten>();
    void listenWindowEvent("connection:picker-selected", (event) => {
      void (async () => {
        const finished = await finishConnectionPicker(event.child, () => !disposed);
        if (!finished) return;
        const { isCurrent, prefill, restoreFocus, fileChoice } = finished;
        if (disposed || !isCurrent()) {
          fileChoice?.finish();
          return;
        }
        if (event.action === "cancel") {
          fileChoice?.finish();
          restoreFocus();
          return;
        }
        if (event.action === "import") {
          fileChoice?.finish();
          try {
            const path = (await pickImportPath())?.trim();
            if (disposed || !isCurrent()) return;
            if (path) useConnectionsIo.setState({ importPath: path });
            else restoreFocus();
          } catch (error) {
            if (disposed || !isCurrent()) return;
            restoreFocus();
            toast.error("Could not choose a connections file", {
              description: error instanceof Error ? error.message : String(error),
            });
          }
          return;
        }
        if (event.action !== "select") {
          fileChoice?.finish();
          openGroupDialog({ kind: "new", parent: "", moveIds: [] });
          return;
        }
        const { kind } = event;
        if (!useAppInfoStore.getState().info) await loadAppInfo();
        if (disposed || !isCurrent()) {
          fileChoice?.finish();
          return;
        }
        const built = visibleKinds(useAppInfoStore.getState().info);
        if (!built.includes(kind)) {
          fileChoice?.finish();
          restoreFocus();
          toast.error("That database is not available in this build");
          return;
        }
        try {
          const child = await openNativeConnectionForm(kind, null, prefill, fileChoice);
          if (disposed || !isCurrent()) return;
          formObservers.set(
            child,
            observeWindowClose(child, () => {
              formObservers.delete(child);
              restoreFocus();
            }),
          );
        } catch (error) {
          if (disposed || !isCurrent()) return;
          restoreFocus();
          toast.error("Could not open the connection form", {
            description: error instanceof Error ? error.message : String(error),
          });
        }
      })();
    }).then((unlisten) => {
      if (disposed) unlisten();
      else stop = unlisten;
    });
    return () => {
      disposed = true;
      stop?.();
      for (const stopForm of formObservers.values()) stopForm();
    };
  }, []);

  return null;
}
