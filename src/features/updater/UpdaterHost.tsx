import { useEffect, useLayoutEffect, useRef } from "react";
import { actions } from "@/features/palette/actions";
import { listenEvent, type Unlisten } from "@/lib/ipc/events";
import { usePrefs, usePrefsStore } from "@/stores/prefs";
import { checkAtLaunch, checkForUpdates, dismissUpdateNotice, refreshAvailability } from "./store";
import { UpdateDialog } from "./UpdateDialog";

/** The quiet check waits this long after the window opened, out of the way of the startup. */
export const LAUNCH_CHECK_DELAY_MS = 3000;

/**
 * In-app updates: Check for Updates… (the app menu on macOS, Help elsewhere; Settings ▸ General),
 * the update dialog, and the quiet check at launch behind "Automatically check for updates"
 * (once the preferences are loaded; of several windows only the first one's check is made).
 * Mount once.
 */
export function UpdaterHost({ showLaunchNotice = true }: { showLaunchNotice?: boolean }) {
  const loaded = usePrefsStore((s) => s.loaded);
  const auto = usePrefs((p) => p.autoCheckUpdates);
  const asked = useRef(false);
  const launchNotice = useRef(showLaunchNotice);

  useEffect(() => actions.register("app.check-updates", checkForUpdates), []);

  useLayoutEffect(() => {
    if (launchNotice.current && !showLaunchNotice) dismissUpdateNotice();
    launchNotice.current = showLaunchNotice;
  }, [showLaunchNotice]);

  useEffect(() => {
    let disposed = false;
    let unlisten: Unlisten | undefined;
    const refresh = () => {
      void refreshAvailability().catch((error: unknown) => {
        if (!disposed) console.warn("[updater] could not read the available release", error);
      });
    };
    void listenEvent("update:availability-changed", refresh)
      .then((off) => {
        if (disposed) off();
        else {
          unlisten = off;
          refresh();
        }
      })
      .catch((error: unknown) => {
        if (!disposed) console.warn("[updater] could not subscribe to release changes", error);
      });
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  useEffect(() => {
    if (!loaded || !auto || asked.current) return;
    const timer = setTimeout(() => {
      asked.current = true;
      void checkAtLaunch(() => launchNotice.current);
    }, LAUNCH_CHECK_DELAY_MS);
    return () => clearTimeout(timer);
  }, [loaded, auto]);

  return <UpdateDialog />;
}
