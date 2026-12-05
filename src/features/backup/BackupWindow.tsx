import { ArrowDownToLine, DatabaseBackup, FileUp } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { BackupForm } from "./BackupDialog";
import { ipc, toIpcError } from "@/lib/ipc";
import { closeBackup, openBackup, useBackupStore } from "./store";

/** Standalone Backup / Restore surface, hosted in its own native Windows window. */
export function BackupWindow() {
  const request = useBackupStore((state) => state.request);
  const run = useBackupStore((state) => state.run);
  const [ready, setReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const mode = request?.mode ?? "backup";

  useEffect(() => {
    let gone = false;
    void ipc.windows
      .takeBackupRequest()
      .then(async (initial) => {
        if (!initial) throw new Error("This Backup or Restore window has expired.");
        openBackup(initial);
        if (gone) return;
        setReady(true);
        const { getCurrentWindow } = await import("@tauri-apps/api/window");
        const window = getCurrentWindow();
        await window.show();
        await window.setFocus();
      })
      .catch((error: unknown) => {
        if (gone) return;
        setStartupError(toIpcError(error).message);
        setReady(true);
        void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
          getCurrentWindow()
            .show()
            .catch(() => undefined),
        );
      });
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/window").then(async ({ getCurrentWindow }) => {
      const window = getCurrentWindow();
      const stop = await window.onCloseRequested((event) => {
        const current = useBackupStore.getState().run;
        if (current?.status === "running") {
          event.preventDefault();
          toast.warning("Backup or restore is still running", {
            description:
              "Cancel the operation or wait for it to finish before closing this window.",
          });
          return;
        }
        closeBackup();
      });
      if (gone) stop();
      else unlisten = stop;
    });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!ready || request || startupError) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow()
        .close()
        .catch(() => undefined),
    );
  }, [ready, request, startupError]);

  const openSync = async () => {
    try {
      await ipc.windows.requestBackupSync();
    } catch (error) {
      toast.error("Could not open Sync Database", { description: toIpcError(error).message });
    }
  };

  return (
    <main className="bg-background flex h-dvh min-h-0 flex-col overflow-hidden">
      <header className="border-border flex h-12 shrink-0 items-center gap-2 border-b px-4">
        {mode === "backup" ? (
          <DatabaseBackup aria-hidden className="text-brand size-4 shrink-0" />
        ) : (
          <FileUp aria-hidden className="text-brand size-4 shrink-0" />
        )}
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
          {mode === "backup" ? "Backup database" : "Restore database"}
        </h1>
        <Button type="button" size="sm" variant="outline" onClick={() => void openSync()}>
          <ArrowDownToLine className="text-emerald-600" /> Sync Database
        </Button>
      </header>
      {request ? (
        <BackupForm request={request} />
      ) : startupError ? (
        <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-sm">
          <p>{startupError}</p>
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => {
              void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
                getCurrentWindow()
                  .close()
                  .catch(() => undefined),
              );
            }}
          >
            Close window
          </Button>
        </div>
      ) : null}
      {run?.status === "running" && (
        <span className="sr-only" role="status">
          {run.mode === "backup" ? "Backup" : "Restore"} running
        </span>
      )}
    </main>
  );
}
