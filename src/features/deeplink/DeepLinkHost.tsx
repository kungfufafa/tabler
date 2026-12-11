import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { toast } from "sonner";
import { baseName } from "@/features/connections/rows/files";
import { useLockStore } from "@/features/lock/store";
import { usePaletteStore } from "@/features/palette/store";
import { ipc, toIpcError, type OpenRequest } from "@/lib/ipc";
import { listenWindowEvent, type Unlisten } from "@/lib/ipc/events";
import { useConnectionsStore } from "@/stores/connections";
import { linkOpening } from "@/stores/windowShape";
import { FilterConfirmDialog } from "./FilterConfirmDialog";
import { dropTemporary, runPlan } from "./open";
import { isSqliteFilePath, planOpen, planSqlFile, planSqliteFile } from "./route";
import {
  clearPendingFiles,
  expirePendingFiles,
  PENDING_FILE_TTL_MS,
  PENDING_SQL_FILES_NOTICE,
  useDeepLinkStore,
  type PendingFile,
} from "./store";

/** How long the palette may stay closed with no connect running before a waiting file is
 * dropped (the user did not pick a connection). */
const PICK_GRACE_MS = 2000;

interface PendingOpen {
  request: OpenRequest;
  canRetry: boolean;
}

function reportFailedRequest(request: OpenRequest, error?: unknown): void {
  if (request.kind === "file") {
    const missingCommand =
      error !== undefined &&
      toIpcError(error).message === "Command match_sqlite_file_profile not found";
    toast.error("Could not open the file", {
      description:
        import.meta.env.DEV && missingCommand
          ? "Restart the local preview with the current Tabler backend and try opening the file again."
          : `Try opening “${baseName(request.path)}” again.`,
    });
  } else {
    toast.error("Could not open the link", {
      description: "Try opening the connection link again.",
    });
  }
}

async function planRequest(request: OpenRequest) {
  const active = () => useConnectionsStore.getState().activeId;
  const sql = planSqlFile(request, active());
  if (sql) return sql;
  if (request.kind === "file" && isSqliteFilePath(request.path)) {
    const profile = await ipc.deeplink.matchSqliteFileProfile(request.path);
    const plan = planSqliteFile(request.path, profile);
    return profile && plan.kind === "profile" ? { ...plan, resolvedProfile: profile } : plan;
  }
  // A profile retired between these reads is already absent from the second snapshot.
  const temporary = await ipc.deeplink.temporaryProfiles();
  const profiles = await ipc.profiles.list();
  const plan = planOpen(request, {
    profiles,
    temporary: new Set(temporary),
    activeConnectionId: active(),
  });
  if (plan.kind !== "profile") return plan;
  return { ...plan, resolvedProfile: profiles.find((profile) => profile.id === plan.profileId) };
}

/**
 * Opens what Tabler was asked to open from outside (connection URLs, `tabler://` links, SQLite
 * and SQL files): takes the backend's queue on start and on every `deeplink:open`, routes each
 * request (`route.ts`) and carries it out (`open.ts`). Also removes a temporary connection's
 * profile once its last connection closes, keeps the waiting-file notice in step with the
 * connection picker, and asks before applying a link's raw SQL condition. Mount once per window.
 *
 * The backend keeps requests queued until the passcode check settles and the app is unlocked.
 * This covers startup when the local passcode flag is missing or out of date.
 */
export function DeepLinkHost() {
  const qc = useQueryClient();
  // Taking the backend queue consumes it. The active effect must receive the same response
  // after Strict Mode cleans up the first effect, even if the app is still locked on remount.
  const pendingTake = useRef<Promise<OpenRequest[]> | null>(null);

  useEffect(() => {
    let gone = false;
    let unlisten: Unlisten | null = null;
    let running: Promise<void> | null = null;
    let drainAgain = false;
    // Requests taken from the queue just before the lock engaged: opened after the unlock.
    let held: PendingOpen[] = [];
    const ready = ({ checked, status } = useLockStore.getState()) =>
      checked && status === "unlocked";
    const canOpen = () => !gone && ready();
    const openRequest = async (pending: PendingOpen): Promise<"hold" | void> => {
      while (canOpen()) {
        const { request } = pending;
        const resolution = await planRequest(request)
          .then((plan) => ({ plan, error: undefined }))
          .catch((error: unknown) => ({ plan: null, error }));
        if (!canOpen()) break;
        if (!resolution.plan) {
          reportFailedRequest(request, resolution.error);
          return;
        }
        const outcome = await runPlan(qc, resolution.plan, {
          allowMissingProfileRetry: pending.canRetry,
        }).catch(() => {
          if (!gone) reportFailedRequest(request);
        });
        if (outcome !== "profileMissing") return;
        pending.canRetry = false;
      }
      return "hold";
    };
    const takePending = async () => {
      const take = (pendingTake.current ??= ipc.deeplink.takePending());
      try {
        return await take;
      } finally {
        if (!gone) pendingTake.current = null;
      }
    };
    const drain = () => {
      if (gone || !ready()) return;
      if (running) {
        drainAgain = true;
        return;
      }
      running = (async () => {
        try {
          while (!gone && ready()) {
            drainAgain = false;
            const requests =
              held.length > 0
                ? held.splice(0)
                : (await takePending()).map((request) => ({ request, canRetry: true }));
            if (gone) break;
            if (requests.length === 0) {
              // A new notification can arrive after this empty snapshot was taken.
              if (drainAgain) continue;
              break;
            }
            // Connecting from a file or link: a workspace window already, not the Welcome window
            // first (marked before the profiles load, which the startup may not wait for).
            const linked = linkOpening();
            try {
              for (const [i, pending] of requests.entries()) {
                if (gone) break;
                if ((await openRequest(pending)) === "hold") {
                  if (!gone) held = requests.slice(i);
                  break;
                }
              }
            } finally {
              linked();
            }
          }
        } catch (e) {
          if (!gone) console.warn("[deeplink] could not open a request", e);
        } finally {
          running = null;
          if (drainAgain) drain();
        }
      })();
    };
    drain();
    void listenWindowEvent("deeplink:open", drain).then((fn) => {
      if (gone) fn();
      else {
        unlisten = fn;
        drain();
      }
    });
    const unsubscribeLock = useLockStore.subscribe((s, prev) => {
      if (ready(s) && !ready(prev)) drain();
    });
    return () => {
      gone = true;
      unlisten?.();
      unsubscribeLock();
    };
  }, [qc]);

  // A temporary connection's profile goes away with its last connection (in any window).
  useEffect(
    () =>
      useConnectionsStore.subscribe((s, prev) => {
        const closed = prev.order
          .filter((id) => !s.byId[id])
          .map((id) => prev.byId[id]?.info.profileId)
          .filter((p): p is string => p !== undefined)
          .filter((p) => !Object.values(s.byId).some((c) => c.info.profileId === p));
        if (closed.length === 0) return;
        void (async () => {
          try {
            const temporary = await ipc.deeplink.temporaryProfiles();
            for (const profileId of new Set(closed)) {
              if (!temporary.includes(profileId)) continue;
              await dropTemporary(qc, profileId);
            }
          } catch (e) {
            console.warn("[deeplink] could not check temporary connections", e);
          }
        })();
      }),
    [qc],
  );

  // Only a rejected choice may outlive the picker. It keeps each file's original expiry.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    let retryNotice: readonly PendingFile[] | null = null;
    const check = () => {
      if (timer) clearTimeout(timer);
      timer = null;
      const { open, connecting } = usePaletteStore.getState();
      const { pendingFiles, pendingFileRetry } = useDeepLinkStore.getState();
      const { checked, status } = useLockStore.getState();
      if (pendingFileRetry && !open && checked && status === "unlocked") {
        if (retryNotice !== pendingFiles) {
          retryNotice = pendingFiles;
          toast.info("SQL files are waiting for a connection", {
            id: PENDING_SQL_FILES_NOTICE,
            duration: Infinity,
            action: {
              label: "Choose connection",
              onClick: () => {
                if (retryNotice !== pendingFiles || useLockStore.getState().status !== "unlocked")
                  return;
                expirePendingFiles();
                if (useDeepLinkStore.getState().pendingFileRetry)
                  usePaletteStore.getState().openPalette("connections");
              },
            },
          });
        }
      } else if (retryNotice) {
        retryNotice = null;
        toast.dismiss(PENDING_SQL_FILES_NOTICE);
      }

      if (pendingFileRetry && pendingFiles.length > 0) {
        const firstExpiry = pendingFiles.reduce(
          (expiry, file) => Math.min(expiry, file.since + PENDING_FILE_TTL_MS),
          Infinity,
        );
        timer = setTimeout(
          () => {
            expirePendingFiles();
            check();
          },
          Math.max(0, firstExpiry - Date.now()),
        );
        return;
      }
      if (pendingFiles.length === 0 || open || connecting.length > 0) return;
      timer = setTimeout(() => {
        const now = usePaletteStore.getState();
        if (
          !now.open &&
          now.connecting.length === 0 &&
          pendingFiles === useDeepLinkStore.getState().pendingFiles
        )
          clearPendingFiles();
      }, PICK_GRACE_MS);
    };
    const unsubscribe = usePaletteStore.subscribe(check);
    const unsubscribeFiles = useDeepLinkStore.subscribe((state, previous) => {
      if (
        state.pendingFiles === previous.pendingFiles &&
        state.pendingFileRetry === previous.pendingFileRetry
      )
        return;
      if (state.pendingFiles.length === 0 && !retryNotice) toast.dismiss(PENDING_SQL_FILES_NOTICE);
      check();
    });
    const unsubscribeLock = useLockStore.subscribe((state, previous) => {
      if (state.checked !== previous.checked || state.status !== previous.status) check();
    });
    check();
    return () => {
      unsubscribe();
      unsubscribeFiles();
      unsubscribeLock();
      if (timer) clearTimeout(timer);
      if (retryNotice) toast.dismiss(PENDING_SQL_FILES_NOTICE);
    };
  }, []);

  // A link's raw SQL condition asks before it applies.
  return <FilterConfirmDialog />;
}
