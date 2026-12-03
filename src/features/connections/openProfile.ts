import { useQueryClient } from "@tanstack/react-query";
import { useCallback } from "react";
import { usePaletteStore } from "@/features/palette/store";
import { isWelcomeWindow, routeProfileToWorkspace } from "@/features/tabs/windowHandoff";
import { connectionWorkspaceKey } from "@/features/tabs/workspaces";
import type { ConnectionProfile } from "@/lib/ipc";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";
import { workspaceKey } from "@/stores/session";
import { useUiStore } from "@/stores/ui";
import { dropHandedOverPassword, hasHandedOverPassword } from "./passwordPromptStore";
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

/**
 * Opens a saved profile: switches to its open connection when there is one (no second session,
 * pool and tunnel), otherwise connects, ignoring requests while that profile's connect is still in
 * flight (shared with the palette: one connect per profile at a time, whoever started it).
 *
 * macOS: in the Welcome window with a workspace window open, the profile opens there (a new
 * workspace in that window, like TablePlus) and the Welcome window closes. A password the
 * connection form handed over stays in this window, so that Connect is done here.
 */
export function useOpenProfile(): (profileId: string) => void {
  const { mutateAsync } = useConnect();
  const qc = useQueryClient();
  return useCallback(
    (profileId: string) => {
      const profile = qc
        .getQueryData<ConnectionProfile[]>(profileKeys.all)
        ?.find((p) => p.id === profileId);
      const open = openConnectionOf(profileId, profile?.database);
      if (open) {
        // No connect: a password the connection form handed over for it must not linger.
        dropHandedOverPassword(profileId);
        useConnectionsStore.getState().setActive(open);
        useUiStore.getState().setView("workspace");
        return;
      }
      if (!usePaletteStore.getState().beginConnect(profileId)) {
        dropHandedOverPassword(profileId);
        return;
      }
      const connectHere = () =>
        mutateAsync(profileId)
          .finally(() => usePaletteStore.getState().endConnect(profileId))
          // useConnect's onError already told the user.
          .catch(() => undefined);
      if (isWelcomeWindow() && !hasHandedOverPassword(profileId)) {
        void routeProfileToWorkspace(profileId).then((routed) => {
          if (routed) usePaletteStore.getState().endConnect(profileId);
          else void connectHere();
        });
        return;
      }
      void connectHere();
    },
    [mutateAsync, qc],
  );
}
