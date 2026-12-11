import type { QueryClient } from "@tanstack/react-query";
import { toast } from "sonner";
import { MAIN_WINDOW, windowLabel } from "@/features/tabs/windowHandoff";
import { resolveUiLocale } from "@/lib/i18n/languages";
import { uiText } from "@/lib/i18n/messages";
import { ipc, toIpcError } from "@/lib/ipc";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs, loadPrefs } from "@/stores/prefs";
import { waitForProfileConnection } from "@/stores/sessionRestore";
import { startupOpening } from "@/stores/windowShape";
import { hasOpeningConnection } from "./openProfile";
import { openConnectionDialog } from "./store";
import { profileKeys } from "./useConnections";

/**
 * Opens the explicitly chosen startup connection, optionally showing its connection form first.
 * The session host reads remembered tabs before this runs.
 */

export type StartupOutcome =
  | "welcome"
  | "restored"
  | "missing"
  | "load-failed"
  | "opened"
  | "form"
  /** Not the main window: nothing opens by itself. */
  | "other-window";

export interface StartupDeps {
  qc: QueryClient;
  openProfile: (profileId: string) => void;
  /** Default: the app's preferences. */
  prefsLoaded?: () => Promise<void>;
  /** Default: this window's label (`windowLabel`). */
  windowLabel?: () => Promise<string>;
}

let started = false;

/** Runs the "At launch" preference once per app start. */
export async function openStartupConnection(deps: StartupDeps): Promise<StartupOutcome> {
  if (started) return "welcome";
  started = true;
  if ((await (deps.windowLabel ?? windowLabel)()) !== MAIN_WINDOW) return "other-window";
  await (deps.prefsLoaded ?? loadPrefs)().catch(() => undefined);
  const initial = getPrefs();
  if (initial.startupAction !== "connection" || initial.startupProfileId === "") return "welcome";
  const fetchProfiles = () =>
    deps.qc.fetchQuery({
      queryKey: profileKeys.all,
      queryFn: ipc.profiles.list,
      staleTime: 60_000,
      retry: false,
    });
  // The window can still be hidden. Retry now rather than waiting for query retry focus.
  const load = await fetchProfiles()
    .catch(fetchProfiles)
    .then(
      (profiles) => ({ profiles }),
      (error: unknown) => ({ error }),
    );
  // An explicit open takes priority even if it is still waiting for a connection.
  if (useConnectionsStore.getState().order.length > 0 || hasOpeningConnection()) return "restored";
  const prefs = getPrefs();
  if (prefs.startupAction !== "connection" || prefs.startupProfileId === "") return "welcome";
  if ("error" in load) {
    toast.error(uiText("Could not load saved connections.", resolveUiLocale(prefs.uiLanguage)), {
      description: toIpcError(load.error).message,
    });
    return "load-failed";
  }
  const profile = load.profiles.find((p) => p.id === prefs.startupProfileId);
  if (!profile) return "missing";
  if (prefs.startupPromptForm) {
    openConnectionDialog(profile);
    return "form";
  }
  // A workspace window while it connects, not a Welcome window that grows a moment later.
  startupOpening();
  deps.openProfile(profile.id);
  await waitForProfileConnection(profile.id);
  return "opened";
}

/** Test helper: lets `openStartupConnection` run again. */
export function resetStartupConnection(): void {
  started = false;
}
