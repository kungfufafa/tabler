import { create } from "zustand";
import {
  createJSONStorage,
  persist,
  type PersistStorage,
  type StorageValue,
} from "zustand/middleware";
import { focusActiveGrid } from "@/features/palette/focus";
import { stageInspectorDrafts } from "./tabs";

/**
 * Settings ▸ Appearance ▸ Theme: Auto (follows macOS), the built-in themes, or one of the user's
 * custom themes (`custom:<id>`, see features/appearance).
 */
export const BUILTIN_THEME_PREFS = [
  "system",
  "light",
  "dark",
  "solarized-light",
  "solarized-dark",
] as const;
export type BuiltinThemePref = (typeof BUILTIN_THEME_PREFS)[number];
export type ThemePref = BuiltinThemePref | `custom:${string}`;

/** Whether `value` is a theme choice (the id of a custom theme is not checked against the list). */
export function isThemePref(value: unknown): value is ThemePref {
  if (typeof value !== "string") return false;
  if ((BUILTIN_THEME_PREFS as readonly string[]).includes(value)) return true;
  return /^custom:[A-Za-z0-9_-]{1,64}$/.test(value);
}
export type View = "launcher" | "workspace" | "metrics";

interface UiState {
  themePref: ThemePref;
  sidebarOpen: boolean;
  inspectorOpen: boolean;
  /** The console log (⇧⌘C) under the workspace's tab content. */
  consoleOpen: boolean;
  view: View;
  /**
   * The workspace rail's order (dragged by the user): workspace keys (`workspaceKey`: profile and
   * database), so it survives reconnects and restarts. Workspaces not listed follow, in the order
   * they were opened.
   */
  railOrder: string[];
  /** The rail's right-click toggles (TablePlus: Show/hide database name, connection name). */
  railShowDatabase: boolean;
  railShowConnection: boolean;
  setThemePref: (pref: ThemePref) => void;
  toggleSidebar: () => void;
  toggleInspector: () => boolean;
  toggleConsole: () => void;
  setView: (view: View) => void;
  setRailOrder: (keys: string[]) => void;
  toggleRailDatabase: () => void;
  toggleRailConnection: () => void;
}

/** The UI preferences shared between windows. The active view belongs to one window. */
export const UI_STORAGE_KEY = "tabler.ui";

function snapshotUi(state: UiState) {
  return {
    themePref: state.themePref,
    sidebarOpen: state.sidebarOpen,
    inspectorOpen: state.inspectorOpen,
    consoleOpen: state.consoleOpen,
    railOrder: state.railOrder,
    railShowDatabase: state.railShowDatabase,
    railShowConnection: state.railShowConnection,
  };
}

type UiSnapshot = ReturnType<typeof snapshotUi>;
let lastLocalSnapshot: UiSnapshot | undefined;
let choosingTheme = false;
let followTheme: (themePref: ThemePref) => void;

/** Updates this window from shared storage without publishing another write. */
export function followThemePref(themePref: ThemePref): void {
  followTheme(themePref);
}

function readSharedUi(key: string): StorageValue<Partial<UiSnapshot>> | null {
  try {
    const raw = localStorage.getItem(key);
    const stored = raw ? (JSON.parse(raw) as StorageValue<Partial<UiSnapshot>> | null) : null;
    return stored?.state && typeof stored.state === "object" && !Array.isArray(stored.state)
      ? stored
      : null;
  } catch {
    return null;
  }
}

function sameUiValue(a: UiSnapshot[keyof UiSnapshot], b: UiSnapshot[keyof UiSnapshot]): boolean {
  if (Array.isArray(a) && Array.isArray(b))
    return a.length === b.length && a.every((value, index) => value === b[index]);
  return a === b;
}

const jsonStorage = createJSONStorage<UiSnapshot>(() => localStorage);
const uiStorage: PersistStorage<UiSnapshot> | undefined = jsonStorage && {
  ...jsonStorage,
  setItem(key, next) {
    const previous = lastLocalSnapshot;
    const shared = readSharedUi(key);
    if (!previous || !shared || shared.version !== next.version) {
      jsonStorage.setItem(key, next);
    } else {
      // Store the preferences this window changed. The shared snapshot may already contain a
      // newer edit from a window whose storage event has yet to be delivered here.
      const changedKeys = (Object.keys(next.state) as (keyof UiSnapshot)[]).filter((field) =>
        field === "themePref" && choosingTheme
          ? shared.state.themePref !== next.state.themePref
          : !sameUiValue(previous[field], next.state[field]),
      );
      if (changedKeys.length > 0) {
        const changes = Object.fromEntries(changedKeys.map((field) => [field, next.state[field]]));
        jsonStorage.setItem(key, {
          ...next,
          state: { ...next.state, ...shared.state, ...changes },
        });
      }
    }
    lastLocalSnapshot = next.state;
  },
};

/**
 * Asked when the connection list is to show (`setView("launcher")`): true when it showed
 * somewhere else, so this window keeps what it shows. macOS: a workspace window's list is the
 * Welcome window (`app/WindowShapeHost`).
 */
let launcherElsewhere: (() => boolean) | null = null;

/** Sets (null: removes) who shows the connection list instead of this window. */
export function setLauncherElsewhere(show: (() => boolean) | null): void {
  launcherElsewhere = show;
}

const persistedUi = persist<UiState, [], [], UiSnapshot>(
  (set, get) => ({
    themePref: "system",
    sidebarOpen: true,
    // TablePlus opens the right sidebar (Details | Assistant) with the workspace.
    inspectorOpen: true,
    consoleOpen: false,
    view: "launcher",
    railOrder: [],
    // TablePlus's rail is the icons alone; the names are in the tooltip and the right-click menu.
    railShowDatabase: false,
    railShowConnection: false,
    setThemePref: (themePref) => {
      choosingTheme = true;
      try {
        set({ themePref });
      } finally {
        choosingTheme = false;
      }
    },
    toggleSidebar: () => set((s) => ({ sidebarOpen: !s.sidebarOpen })),
    toggleInspector: () => {
      const { inspectorOpen } = get();
      const detailsHadFocus =
        inspectorOpen && document.activeElement?.closest("[data-row-details]");
      if (inspectorOpen && !stageInspectorDrafts()) return false;
      set({ inspectorOpen: !inspectorOpen });
      if (detailsHadFocus) {
        // Let the panel and its menu unmount before returning control to the active grid.
        window.setTimeout(() => {
          const focused = document.activeElement;
          if (!get().inspectorOpen && (!focused || focused === document.body)) focusActiveGrid();
        }, 0);
      }
      return true;
    },
    toggleConsole: () => set((s) => ({ consoleOpen: !s.consoleOpen })),
    setView: (view) => {
      if (view === "launcher" && launcherElsewhere?.()) return;
      set({ view });
    },
    setRailOrder: (railOrder) => set({ railOrder }),
    toggleRailDatabase: () => set((s) => ({ railShowDatabase: !s.railShowDatabase })),
    toggleRailConnection: () => set((s) => ({ railShowConnection: !s.railShowConnection })),
  }),
  {
    name: UI_STORAGE_KEY,
    storage: uiStorage,
    version: 3,
    // v1 showed the database and connection names under the rail icons by default; v2 hides
    // them (TablePlus), and a v1 store takes the new default rather than keep the old one.
    migrate: (persisted, version) => {
      const stored = (persisted ?? {}) as Partial<UiState>;
      if (version < 2) {
        delete stored.railShowDatabase;
        delete stored.railShowConnection;
      }
      // v2 closed the right sidebar by default; v3 opens it (TablePlus), and an older store
      // takes the new default once. A later toggle is kept as usual.
      if (version < 3) delete stored.inspectorOpen;
      // `merge` below fills whatever a partial store lacks from the defaults.
      return stored as UiState;
    },
    // A stored theme choice that is not one (hand-edited, from a newer version) falls back to Auto.
    merge: (persisted, current) => {
      const stored = (persisted ?? {}) as Partial<UiState>;
      const merged = {
        ...current,
        ...stored,
        themePref: isThemePref(stored.themePref) ? stored.themePref : current.themePref,
      };
      lastLocalSnapshot = snapshotUi(merged);
      return merged;
    },
    partialize: snapshotUi,
  },
);

const createUi: typeof persistedUi = (set, get, api) => {
  // Use the original Zustand setter to keep a received theme change out of persistence.
  followTheme = (themePref) => {
    const current = get();
    if (themePref === current.themePref) return;
    lastLocalSnapshot = { ...(lastLocalSnapshot ?? snapshotUi(current)), themePref };
    set({ themePref });
  };
  return persistedUi(set, get, api);
};

export const useUiStore = create<UiState>()(createUi);
