import { ArrowDownToLine, DatabaseBackup, FileUp } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { FormError } from "@/components/FormError";
import { Button } from "@/components/ui/button";
import { BackupForm } from "./BackupDialog";
import { ipc, toIpcError } from "@/lib/ipc";
import { BACKUP_WINDOW_PREFIX, currentWindowLabel } from "@/lib/windowKind";
import { openBackupWorkspace } from "./backupWorkspace";
import type { RestoreWorkspace } from "./restoreWorkspaceBridge";
import { closeBackup, openBackup, useBackupStore } from "./store";

// Startup, the close guard, and the form's Close button use the same native window handle.
let nativeWindow:
  Promise<ReturnType<typeof import("@tauri-apps/api/window").getCurrentWindow>> | undefined;
function currentWindow() {
  return (nativeWindow ??= import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
    getCurrentWindow(),
  ));
}

/** Standalone Backup / Restore surface, hosted in its own native Windows window. */
export function BackupWindow() {
  const request = useBackupStore((state) => state.request);
  const run = useBackupStore((state) => state.run);
  const copyInFlight = useBackupStore((state) => state.sqliteCopy !== null);
  const mode = useBackupStore((state) => state.request?.mode ?? state.shown?.mode ?? "backup");
  const [ready, setReady] = useState(false);
  const [startupError, setStartupError] = useState<string | null>(null);
  const [closeError, setCloseError] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const closeInFlight = useRef(false);
  const [workspace, setWorkspace] = useState<RestoreWorkspace>();
  const initialRequest = useRef<ReturnType<typeof ipc.windows.takeBackupRequest> | null>(null);

  useEffect(() => {
    let gone = false;
    let owner: ReturnType<typeof openBackupWorkspace> | undefined;
    // The backend consumes the request once. Keep it through StrictMode's effect replay.
    initialRequest.current ??= ipc.windows.takeBackupRequest();
    void initialRequest.current
      .then(async (initial) => {
        if (gone) return;
        if (!initial) throw new Error("This Backup or Restore window has expired.");
        if (initial.mode === "restore") {
          const child = currentWindowLabel();
          if (child?.startsWith(BACKUP_WINDOW_PREFIX)) {
            owner = openBackupWorkspace(child);
            setWorkspace(owner.workspace);
          }
        }
        openBackup(initial);
        setReady(true);
        const window = await currentWindow();
        if (gone) return;
        await window.show();
        // Windows may refuse a foreground request even when the window is already visible.
        if (!gone) void window.setFocus().catch(() => undefined);
      })
      .catch((error: unknown) => {
        if (gone) return;
        setStartupError(toIpcError(error).message);
        setReady(true);
        void currentWindow()
          .then((window) => {
            if (!gone) return window.show();
          })
          .catch(() => undefined);
      });
    return () => {
      gone = true;
      owner?.close();
    };
  }, []);

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let gone = false;
    void currentWindow()
      .then(async (window) => {
        if (gone) return;
        const stop = await window.onCloseRequested((event) => {
          const { run: current, sqliteCopy } = useBackupStore.getState();
          if (sqliteCopy) {
            event.preventDefault();
            toast.warning("SQLite backup is still running", {
              description: "Wait for the copy to finish before closing this window.",
            });
            return;
          }
          if (current?.status === "running") {
            event.preventDefault();
            if (current.refreshing)
              toast.warning("The workspace is refreshing", {
                description: "Wait for the refresh to finish before closing this window.",
              });
            else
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
      })
      .catch((error: unknown) =>
        console.warn("[backup] cannot guard the native window close", error),
      );
    return () => {
      gone = true;
      unlisten?.();
    };
  }, []);

  const closeWindow = useCallback(async () => {
    if (closeInFlight.current) return;
    closeInFlight.current = true;
    setClosing(true);
    try {
      const window = await currentWindow();
      await window.close();
      setCloseError(null);
    } catch (error) {
      setCloseError(toIpcError(error).message);
    } finally {
      closeInFlight.current = false;
      setClosing(false);
    }
  }, []);

  useEffect(() => {
    if (!ready || request || startupError) return;
    void closeWindow();
  }, [closeWindow, ready, request, startupError]);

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
          <DatabaseBackup aria-hidden className="text-brand-foreground size-4 shrink-0" />
        ) : (
          <FileUp aria-hidden className="text-brand-foreground size-4 shrink-0" />
        )}
        <h1 className="min-w-0 flex-1 truncate text-sm font-medium">
          {mode === "backup" ? "Backup database" : "Restore database"}
        </h1>
        <Button type="button" size="sm" variant="outline" onClick={() => void openSync()}>
          <ArrowDownToLine className="text-emerald-600" /> Sync Database
        </Button>
      </header>
      {request ? (
        <BackupForm request={request} workspace={workspace} requiresWorkspace />
      ) : closeError || startupError ? (
        <div className="text-muted-foreground flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-6 text-sm">
          {closeError ? (
            <FormError>Could not close the window. {closeError}</FormError>
          ) : (
            <p>{startupError}</p>
          )}
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => void closeWindow()}
            disabled={closing}
          >
            {closing ? "Closing…" : "Close window"}
          </Button>
        </div>
      ) : null}
      {(copyInFlight || run?.status === "running") && (
        <span className="sr-only" role="status">
          {copyInFlight || run?.mode === "backup" ? "Backup" : "Restore"} running
        </span>
      )}
    </main>
  );
}
