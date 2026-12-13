import { useEffect } from "react";
import { listenEvent, RENDERER_ID } from "@/lib/ipc/events";
import {
  applyPrefsFromOtherWindow,
  isFileAutoSaveIntentStorageKey,
  syncFileAutoSaveIntent,
} from "@/stores/prefs";
import {
  followThemePref,
  isThemePref,
  UI_STORAGE_KEY,
  useUiStore,
  type ThemePref,
} from "@/stores/ui";

export { UI_STORAGE_KEY };

/** The theme another window wrote to the UI store's localStorage copy, if valid. */
export function themeFromStorage(raw: string | null): ThemePref | null {
  if (!raw) return null;
  try {
    const theme = (JSON.parse(raw) as { state?: { themePref?: unknown } }).state?.themePref;
    return isThemePref(theme) ? theme : null;
  } catch {
    return null;
  }
}

/**
 * Other windows follow saved preferences via `prefs:changed`, and immediate file-autosave choices
 * and theme changes via localStorage. Returns the uninstall function.
 */
export function installCrossWindowSync(): () => void {
  let gone = false;
  let unlisten: (() => void) | null = null;
  void listenEvent("prefs:changed", ({ from, changed }) => {
    if (from !== RENDERER_ID) applyPrefsFromOtherWindow(changed);
  }).then((u) => {
    if (gone) u();
    else unlisten = u;
  });
  const onStorage = (e: StorageEvent) => {
    if (isFileAutoSaveIntentStorageKey(e.key)) syncFileAutoSaveIntent();
    if (e.key !== UI_STORAGE_KEY) return;
    try {
      if (e.storageArea && e.storageArea !== localStorage) return;
      const theme = themeFromStorage(
        e.storageArea ? localStorage.getItem(UI_STORAGE_KEY) : e.newValue,
      );
      if (theme) followThemePref(theme);
    } catch {
      // A window without access to the mirror keeps its last theme.
    }
  };
  window.addEventListener("storage", onStorage);
  syncFileAutoSaveIntent();
  return () => {
    gone = true;
    unlisten?.();
    window.removeEventListener("storage", onStorage);
  };
}

/**
 * Keeps this window's copy of the UI store (`tabler.ui`: the theme, the panels…) current when an
 * app window writes it, so a theme change here saves the panels as they are now, not as they were
 * when this window opened. For the windows that are not app windows (Settings, Export):
 * `installCrossWindowSync` only follows the theme, and an app window keeps its own panels.
 */
export function useUiStoreFollowsOtherWindows(): void {
  useEffect(() => {
    const onStorage = (e: StorageEvent) => {
      if (e.key === UI_STORAGE_KEY) void useUiStore.persist.rehydrate();
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);
}
