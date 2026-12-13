import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { openPendingSqlFiles } from "@/features/deeplink/openSqlFiles";
import {
  claimPendingFileConnection,
  useDeepLinkStore,
  type PendingFileConnectionChoice,
} from "@/features/deeplink/store";
import { usePaletteStore } from "@/features/palette/store";
import { isWelcomeWindow, routeProfileToWorkspace } from "@/features/tabs/windowHandoff";
import { connectionWorkspaceKey, showWorkspace } from "@/features/tabs/workspaces";
import type { ConnectionProfile } from "@/lib/ipc";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { workspaceKey } from "@/stores/session";
import { useWindowShape } from "@/stores/windowShape";
import { claimHandedOverPassword, dropHandedOverPassword } from "./passwordPromptStore";
import { profileKeys, useConnect } from "./useConnections";

/**
 * The open workspace a profile resolves to, when it has several (one per database): the active
 * connection if it belongs to the profile, then the workspace on `database` (the profile's own
 * database; the link's for a deep link), then the newest one. `preferDatabase` puts that
 * database first (a link to a database opens that workspace even when another one is active).
 * `open` lists the open connections oldest first.
 */
export function pickWorkspace(
  open: readonly OpenConnection[],
  activeId: string | null,
  profileId: string,
  database?: string | null,
  preferDatabase = false,
): string | null {
  const mine = open.filter((c) => c.info.profileId === profileId);
  if (mine.length === 0) return null;
  const active = mine.find((c) => c.info.connectionId === activeId);
  const key = database === undefined ? null : workspaceKey({ profileId, database });
  const exact = key === null ? undefined : mine.find((c) => connectionWorkspaceKey(c) === key);
  const first = preferDatabase ? (exact ?? active) : (active ?? exact);
  return (first ?? mine[mine.length - 1]!).info.connectionId;
}

/** The open connection of a profile (see `pickWorkspace`), if any. */
export function openConnectionOf(
  profileId: string,
  database?: string | null,
  preferDatabase = false,
): string | null {
  const s = useConnectionsStore.getState();
  const open = s.order.flatMap((id) => s.byId[id] ?? []);
  return pickWorkspace(open, s.activeId, profileId, database, preferDatabase);
}

/** A connection selected from the UI or supplied by a launch link is still opening. */
export function hasOpeningConnection(): boolean {
  const { pendingFiles, fileConnectionChoices } = useDeepLinkStore.getState();
  return (
    usePaletteStore.getState().connecting.length > 0 ||
    useWindowShape.getState().linking > 0 ||
    pendingFiles.length > 0 ||
    fileConnectionChoices.length > 0
  );
}

/**
 * Opens a saved profile: switches to its open connection when there is one (no second session,
 * pool and tunnel), otherwise connects, ignoring requests while that profile's connect is still in
 * flight (shared with the palette: one connect per profile at a time, whoever started it).
 *
 * macOS: in the Welcome window with a workspace window open, the profile opens there (a new
 * workspace in that window, like TablePlus) and the Welcome window closes. A password the
 * connection form handed over stays in this window, so that Connect is done here.
 */
export function useOpenProfile(
  openWaitingFiles = false,
  { foreground = true }: { foreground?: boolean } = {},
): (
  profileId: string,
  fileChoice?: PendingFileConnectionChoice | null,
  passwordTicket?: string,
) => void {
  const { mutateAsync } = useConnect({ foreground, chooseDatabase: true });
  const qc = useQueryClient();
  return useCallback(
    (
      profileId: string,
      fileChoice?: PendingFileConnectionChoice | null,
      passwordTicket?: string,
    ) => {
      const choice =
        fileChoice === undefined && openWaitingFiles
          ? claimPendingFileConnection()
          : (fileChoice ?? null);
      const profile = qc
        .getQueryData<ConnectionProfile[]>(profileKeys.all)
        ?.find((p) => p.id === profileId);
      const open = openConnectionOf(profileId, profile?.database);
      if (open) {
        // No connect: a password the connection form handed over for it must not linger.
        dropHandedOverPassword(profileId);
        if (foreground) showWorkspace(open, { focusTab: !choice });
        void openPendingSqlFiles(open, choice).finally(() => choice?.finish());
        return;
      }
      if (!usePaletteStore.getState().beginConnect(profileId)) {
        dropHandedOverPassword(profileId);
        choice?.finish();
        return;
      }
      const releasePassword = passwordTicket ? null : claimHandedOverPassword(profileId);
      const connectHere = () =>
        mutateAsync(passwordTicket ? { profileId, passwordTicket } : profileId)
          .finally(() => {
            releasePassword?.();
            usePaletteStore.getState().endConnect(profileId);
          })
          .then((info) => openPendingSqlFiles(info.connectionId, choice))
          .finally(() => choice?.finish())
          // useConnect's onError already told the user.
          .catch(() => undefined);
      if (foreground && isWelcomeWindow() && !releasePassword && !choice && !passwordTicket) {
        void routeProfileToWorkspace(profileId).then((routed) => {
          if (routed) usePaletteStore.getState().endConnect(profileId);
          else void connectHere();
        });
        return;
      }
      void connectHere();
    },
    [foreground, mutateAsync, openWaitingFiles, qc],
  );
}
