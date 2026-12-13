import { toast } from "sonner";
import { create } from "zustand";
import { ipc } from "@/lib/ipc";
import {
  cleanThemeName,
  MAX_CUSTOM_THEMES,
  newThemeId,
  sanitizeThemes,
  uniqueThemeName,
  type CustomTheme,
} from "./customTheme";

/**
 * The custom themes. One JSON list stored under the `themes` key of the app DB settings table,
 * mirrored to localStorage so the first paint already has the active theme (the same arrangement
 * as the preferences). The theme *choice* is `themePref` in the UI store (`custom:<id>`).
 */

/** App DB settings key holding the list. */
export const THEMES_KEY = "themes";
/** localStorage mirror (also how other windows hear about changes: `storage` events). */
export const THEMES_LOCAL_KEY = "tabler.themes";
export const THEMES_SAVE_DEBOUNCE_MS = 300;

interface ThemeMirror {
  scope: string | null;
  themes: CustomTheme[];
}

function settingsScope(): string | null {
  return (
    (globalThis as { __TABLER_SETTINGS_SESSION__?: string }).__TABLER_SETTINGS_SESSION__ ?? null
  );
}

function readLocalValue(): string | null {
  try {
    return globalThis.localStorage?.getItem(THEMES_LOCAL_KEY) ?? null;
  } catch {
    return null;
  }
}

function parseMirror(raw: string | null): ThemeMirror | null {
  if (raw === null) return null;
  try {
    const value: unknown = JSON.parse(raw);
    // Older versions and the browser mock use a plain array.
    if (Array.isArray(value)) return { scope: null, themes: sanitizeThemes(value) };
    if (value && typeof value === "object" && "scope" in value && "themes" in value) {
      if (typeof value.scope === "string" && Array.isArray(value.themes))
        return { scope: value.scope, themes: sanitizeThemes(value.themes) };
    }
  } catch {
    // Invalid or unreadable mirror.
  }
  return null;
}

function writeLocal(themes: readonly CustomTheme[]): void {
  try {
    const scope = settingsScope();
    globalThis.localStorage?.setItem(
      THEMES_LOCAL_KEY,
      JSON.stringify(scope ? { scope, themes } : themes),
    );
  } catch {
    // Storage unavailable or full: the app DB copy is the source of truth anyway.
  }
}

let saveTimer: ReturnType<typeof setTimeout> | null = null;
let saveQueue: Promise<boolean> = Promise.resolve(true);
let retryFailedSave = false;
let loadPromise: Promise<void> | null = null;
let changedBeforeLoad = false;

async function saveNow(): Promise<boolean> {
  try {
    await ipc.settings.set(THEMES_KEY, useThemes.getState().themes);
    return true;
  } catch (err) {
    console.warn("[themes] save failed", err);
    toast.error("Could not save themes", {
      id: "themes-save",
      description: err instanceof Error ? err.message : String(err),
    });
    return false;
  }
}

function queueSave(): void {
  // Read the theme list when its write starts, after earlier writes have finished.
  const queued = saveQueue.then(saveNow);
  saveQueue = queued;
  retryFailedSave = false;
  void queued.then((saved) => {
    if (queued === saveQueue) retryFailedSave = !saved;
  });
}

function scheduleSave(): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    saveTimer = null;
    queueSave();
  }, THEMES_SAVE_DEBOUNCE_MS);
}

/** Finishes outstanding writes and skips the debounce for edits waiting to be saved. */
export async function flushThemes(): Promise<boolean> {
  // A later flush can retry once. Callers already waiting for a failed write see its failure.
  if (saveTimer === null && retryFailedSave) queueSave();
  for (;;) {
    if (saveTimer !== null) {
      clearTimeout(saveTimer);
      saveTimer = null;
      queueSave();
    }
    const queued = saveQueue;
    const saved = await queued;
    if (queued === saveQueue && saveTimer === null) return saved;
  }
}

export interface ThemesState {
  themes: readonly CustomTheme[];
  loaded: boolean;
  /** Adds a theme (a unique name is made of `name`) and returns it as stored; null at the limit. */
  add: (theme: Omit<CustomTheme, "id">) => CustomTheme | null;
  /** Changes a theme. A renamed theme keeps its name unique. */
  update: (id: string, patch: Partial<Omit<CustomTheme, "id">>) => void;
  remove: (id: string) => void;
  /** Applies a list another window saved, without saving it again. */
  applyExternal: (raw: unknown) => void;
}

export const useThemes = create<ThemesState>()((set, get) => {
  const commit = (themes: readonly CustomTheme[]) => {
    if (!get().loaded) changedBeforeLoad = true;
    set({ themes });
    writeLocal(themes);
    scheduleSave();
  };
  return {
    themes: parseMirror(readLocalValue())?.themes ?? [],
    loaded: false,
    add: (theme) => {
      const { themes } = get();
      if (themes.length >= MAX_CUSTOM_THEMES) return null;
      const name = uniqueThemeName(
        cleanThemeName(theme.name) ?? "Theme",
        themes.map((t) => t.name),
      );
      const added: CustomTheme = { id: newThemeId(), name, base: theme.base, tokens: theme.tokens };
      commit([...themes, added]);
      return added;
    },
    update: (id, patch) => {
      const { themes } = get();
      const current = themes.find((t) => t.id === id);
      if (!current) return;
      const next: CustomTheme = { ...current, ...patch };
      if (patch.name !== undefined) {
        const clean = cleanThemeName(patch.name);
        next.name = clean
          ? uniqueThemeName(
              clean,
              themes.filter((t) => t.id !== id).map((t) => t.name),
            )
          : current.name;
      }
      commit(themes.map((t) => (t.id === id ? next : t)));
    },
    remove: (id) => {
      const { themes } = get();
      if (themes.some((t) => t.id === id)) commit(themes.filter((t) => t.id !== id));
    },
    applyExternal: (raw) => {
      if (!get().loaded) changedBeforeLoad = true;
      set({ themes: sanitizeThemes(raw) });
    },
  };
});

export const getCustomThemes = (): readonly CustomTheme[] => useThemes.getState().themes;

/** An already queued event can refer to an older value than the current shared mirror. */
export function followThemeMirror(event: StorageEvent): void {
  if (event.key !== THEMES_LOCAL_KEY || event.newValue === null) return;
  try {
    if (event.storageArea && event.storageArea !== globalThis.localStorage) return;
    const mirror = parseMirror(event.storageArea ? readLocalValue() : event.newValue);
    if (mirror) useThemes.getState().applyExternal(mirror.themes);
  } catch {
    // If the window cannot access storage, keep its last valid catalog.
  }
}

/**
 * Reads the app DB copy once per session (later calls return the same promise). Edits made before
 * it resolves win over the stored copy. A same-process mirror also carries edits from other
 * windows while their durable write is pending. A new process still uses its app DB first.
 */
export function loadThemes(): Promise<void> {
  loadPromise ??= (async () => {
    const localAtStart = readLocalValue();
    let stored: unknown;
    try {
      stored = (await ipc.settings.get())[THEMES_KEY];
    } catch (err) {
      console.warn("[themes] load failed; using local copy", err);
      useThemes.setState({ loaded: true });
      return;
    }
    const latestLocal = readLocalValue();
    const mirror = parseMirror(latestLocal);
    if (
      mirror &&
      (latestLocal !== localAtStart || (mirror.scope && mirror.scope === settingsScope()))
    ) {
      useThemes.setState({ themes: mirror.themes, loaded: true });
      return;
    }
    const { themes: local } = useThemes.getState();
    if (changedBeforeLoad || stored === undefined || stored === null) {
      useThemes.setState({ loaded: true });
      if (!changedBeforeLoad && local.length > 0) scheduleSave();
      return;
    }
    const themes = sanitizeThemes(stored);
    useThemes.setState({ themes, loaded: true });
    writeLocal(themes);
  })();
  return loadPromise;
}

/** Test-only: back to a fresh, unloaded store with no pending save. */
export function resetThemesForTests(themes: readonly CustomTheme[] = []): void {
  if (saveTimer !== null) clearTimeout(saveTimer);
  saveTimer = null;
  saveQueue = Promise.resolve(true);
  retryFailedSave = false;
  loadPromise = null;
  changedBeforeLoad = false;
  try {
    globalThis.localStorage?.removeItem(THEMES_LOCAL_KEY);
  } catch {
    // ignore
  }
  useThemes.setState({ themes, loaded: false });
}
