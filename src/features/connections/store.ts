import { toast } from "sonner";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import type { PendingFileConnectionChoice } from "@/features/deeplink/store";
import {
  databaseKind,
  isCoreDriver,
  kindOf,
  KINDS,
  visibleKinds,
} from "@/features/drivers/catalog";
import { ipc, isMock, type ConnectionProfile, type DatabaseKind } from "@/lib/ipc";
import { useAppInfoStore } from "@/stores/appInfo";
import { liftPath, normalizePath, rebasePath } from "./groups";
import { CONNECTION_SORTS, type ConnectionSort } from "./list";
import type { ParsedConnectionUrl } from "./url";

interface ConnectionDialogState {
  open: boolean;
  /** Profile being edited, or null for a new connection. */
  profile: ConnectionProfile | null;
  /** Database chosen in the native Welcome picker, if this is a new connection. */
  initialKind: DatabaseKind | null;
  /** A new connection's starting values ("New connection from URL…"); null for the defaults. */
  prefill: ParsedConnectionUrl | null;
  /** The SQL files assigned specifically to the inline New Connection form. */
  fileChoice: PendingFileConnectionChoice | null;
  /** Restores the launcher's keyboard target after the inline editor releases its focus trap. */
  restoreInlineFocus: (() => void) | null;
  /** The "New connection from URL…" dialog. */
  urlOpen: boolean;
  /** The profile the form saved last (the welcome list selects it). */
  savedId: string | null;
  setOpen: (open: boolean) => void;
  setUrlOpen: (open: boolean) => void;
}

/**
 * Open state of the New/Edit connection dialog. The dialog is mounted app-wide
 * (`ConnectionDialogHost`), so ⌘N, the palette or the toolbar's lock open it over the workspace.
 */
export const useConnectionDialog = create<ConnectionDialogState>()((set, get) => ({
  open: false,
  profile: null,
  initialKind: null,
  prefill: null,
  fileChoice: null,
  restoreInlineFocus: null,
  urlOpen: false,
  savedId: null,
  // Keep `profile` while closing so the dialog's content doesn't change during the exit animation.
  setOpen: (open) => {
    const fileChoice = get().fileChoice;
    set((s) => ({
      open,
      initialKind: open ? s.initialKind : null,
      fileChoice: open ? fileChoice : null,
    }));
    if (!open) fileChoice?.finish();
  },
  setUrlOpen: (urlOpen) => set({ urlOpen }),
}));

/** Transfers the live inline choice to Save & Connect before the form closes. */
export function takeInlineFileChoice(choice: PendingFileConnectionChoice): boolean {
  const dialog = useConnectionDialog.getState();
  if (!dialog.open || dialog.fileChoice !== choice) return false;
  useConnectionDialog.setState({ fileChoice: null });
  return true;
}

interface PickerOpening {
  opening: number;
  opener: HTMLElement | null;
  prefill: ParsedConnectionUrl | null;
  fileChoice: PendingFileConnectionChoice | null;
  label: Promise<string>;
}

let pendingPicker: PickerOpening | null = null;
let pickerOpening = 0;

function takePicker(picker: PickerOpening) {
  if (pendingPicker !== picker) return null;
  const { opener, opening, prefill, fileChoice } = picker;
  pendingPicker = null;
  const isCurrent = () => opening === pickerOpening;
  return {
    prefill,
    fileChoice,
    isCurrent,
    restoreFocus: () => {
      if (!isCurrent() || !opener?.isConnected) return;
      const { activeElement, body } = opener.ownerDocument;
      if (!activeElement || activeElement === body) opener.focus({ preventScroll: true });
    },
  };
}

/** Takes the current child's defaults and restores its opener only after a matching completion. */
export async function finishConnectionPicker(child: string, isActive: () => boolean) {
  const picker = pendingPicker;
  if (!picker || !isActive()) return null;
  // The child can close or pick a database before the parent's open IPC reports its label.
  const label = await picker.label.catch(() => null);
  return label === child && isActive() ? takePicker(picker) : null;
}

/**
 * Opens the connection form: a new connection by default (starting with the driver picker), a new
 * one prefilled from a connection URL, or `profile` to edit it.
 */
export function openConnectionDialog(
  profile: ConnectionProfile | null = null,
  prefill: ParsedConnectionUrl | null = null,
  initialKind: DatabaseKind | null = null,
  fileChoice: PendingFileConnectionChoice | null = null,
  restoreInlineFocus: (() => void) | null = null,
): void {
  if (profile && fileChoice) {
    fileChoice.finish();
    fileChoice = null;
  }
  // The form has the fields of the core drivers (their flavors too) and of the databases this
  // build has (a newer or fuller Tabler may have saved another).
  if (profile && !isCoreDriver(profile.driver) && !builtKind(profile)) {
    toast.error(`“${profile.name}” cannot be edited in this version of Tabler`);
    return;
  }
  if (isDesktopNative()) {
    if (profile) {
      void openNativeConnectionForm(kindOf(profile), profile.id).catch(reportFormOpenError);
      return;
    }
    const prefillDriver = prefill?.values.driver;
    const kind = initialKind ?? (prefillDriver ? databaseKind(prefillDriver) : undefined);
    if (prefill && !kind) {
      openConnectionPicker(prefill, fileChoice);
      return;
    }
    if (kind) {
      void openNativeConnectionForm(kind, null, prefill, fileChoice).catch(reportFormOpenError);
      return;
    }
    openConnectionPicker(null, fileChoice);
    return;
  }
  const previousChoice = useConnectionDialog.getState().fileChoice;
  useConnectionDialog.setState({
    open: true,
    profile,
    prefill: profile ? null : prefill,
    initialKind: profile ? null : initialKind,
    fileChoice,
    restoreInlineFocus,
  });
  if (previousChoice !== fileChoice) previousChoice?.finish();
}

/** The Welcome window's Add Connection action: TablePlus opens its provider picker as a window. */
export function openConnectionPicker(
  prefill: ParsedConnectionUrl | null = null,
  fileChoice: PendingFileConnectionChoice | null = null,
): void {
  if (!isDesktopNative()) {
    openConnectionDialog(null, prefill, null, fileChoice);
    return;
  }
  const focused = document.activeElement;
  const opener =
    focused instanceof HTMLElement && focused !== document.body
      ? focused
      : (pendingPicker?.opener ?? null);
  const previousChoice = pendingPicker?.fileChoice;
  const picker = {
    opener,
    opening: ++pickerOpening,
    prefill,
    fileChoice,
    label: ipc.windows.openConnectionPicker(),
  };
  pendingPicker = picker;
  if (previousChoice !== fileChoice) previousChoice?.finish();
  void picker.label.catch((error: unknown) => {
    const finished = takePicker(picker);
    if (!finished) return;
    finished.fileChoice?.finish();
    finished.restoreFocus();
    toast.error("Could not open the connection picker", {
      description: error instanceof Error ? error.message : String(error),
    });
  });
}

function isDesktopNative(): boolean {
  const mobile =
    typeof navigator !== "undefined" && /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
  return !isMock && !mobile;
}

interface NativeFormOpening {
  label: Promise<string>;
  fileChoice: PendingFileConnectionChoice;
}

const nativeFileChoices = new Set<NativeFormOpening>();

/** Remembers who owns the SQL files before the child can report its label or save a profile. */
export function openNativeConnectionForm(
  kind: DatabaseKind,
  profileId: string | null = null,
  prefill: ParsedConnectionUrl | null = null,
  fileChoice: PendingFileConnectionChoice | null = null,
): Promise<string> {
  const label = ipc.windows.openConnectionForm(kind, profileId, prefill);
  if (fileChoice) {
    const form = { label, fileChoice };
    nativeFileChoices.add(form);
    void label.catch(() => {
      if (nativeFileChoices.delete(form)) fileChoice.finish();
    });
  }
  return label;
}

/** Matches the backend's form identity even when the result beats the open IPC response. */
export async function takeNativeFileChoice(
  child: string,
): Promise<PendingFileConnectionChoice | null> {
  if (!child || nativeFileChoices.size === 0) return null;
  const form = await Promise.any(
    Array.from(nativeFileChoices, async (form) => {
      if ((await form.label) !== child) throw new Error("Different connection form");
      return form;
    }),
  ).catch(() => null);
  return form && nativeFileChoices.delete(form) ? form.fileChoice : null;
}

function reportFormOpenError(error: unknown): void {
  toast.error("Could not open the connection form", {
    description: error instanceof Error ? error.message : String(error),
  });
}

/** Whether this build has the database of `profile` (`AppInfo.kinds`). */
function builtKind(profile: ConnectionProfile): boolean {
  return visibleKinds(useAppInfoStore.getState().info).includes(kindOf(profile));
}

/**
 * "New ▸ Connection in this group…" on a group header: a new connection with its Group field
 * set to `group` (a path). It starts on the form (MySQL), like any prefilled connection.
 */
export function openNewConnectionInGroup(group: string): void {
  openConnectionDialog(null, { values: { group: normalizePath(group) }, password: null });
}

/**
 * Opens "New connection from URL…": the welcome screen's action, and what "Import from URL…" in
 * an untouched New connection sheet calls after closing the sheet (the URL dialog then reopens the
 * form, prefilled, through `openConnectionDialog`). A sheet with typed input imports in place.
 */
export function openConnectionUrlDialog(): void {
  useConnectionDialog.setState({ urlOpen: true });
}

interface LauncherPrefsState {
  /**
   * Paths of the connection groups collapsed in the launcher list. Never "": the connections
   * without a group have no header and are always shown.
   */
  collapsedGroups: readonly string[];
  toggleGroup: (group: string) => void;
  /** "Sort by ▸" of the welcome screen (inside each group). */
  sortBy: ConnectionSort;
  setSortBy: (sort: ConnectionSort) => void;
  /**
   * Follows a renamed or moved group (`to`: its new path), subgroups included; for a deleted one
   * (`to` null) forgets it and moves its subgroups' state up one level.
   */
  renameCollapsed: (from: string, to: string | null) => void;
}

/** The collapsed paths after the group `from` became `to` (null: was deleted). */
export function remapCollapsed(
  collapsed: readonly string[],
  from: string,
  to: string | null,
): string[] {
  const out: string[] = [];
  for (const path of collapsed) {
    const next = to === null ? liftPath(path, from) : rebasePath(path, from, to);
    if (next && !out.includes(next)) out.push(next);
  }
  return out;
}

const isSort = (v: unknown): v is ConnectionSort =>
  (CONNECTION_SORTS as readonly unknown[]).includes(v);

const LAUNCHER_PREFS_KEY = "tabler.launcher";
const PICKER_PREFS_KEY = "tabler.launcher.kind";

interface StoredLauncherPrefs {
  collapsedGroups: readonly string[];
  sortBy: ConnectionSort;
}

interface StoredPickerPrefs {
  lastKind: DatabaseKind | null;
}

interface PickerPrefs extends StoredPickerPrefs {
  setLastKind: (kind: DatabaseKind) => void;
}

function readLegacyPickerKind(storage: Storage): DatabaseKind | null {
  try {
    const stored = JSON.parse(storage.getItem(LAUNCHER_PREFS_KEY) ?? "null") as {
      state?: { lastKind?: unknown };
    } | null;
    return KINDS.find(({ kind }) => kind === stored?.state?.lastKind)?.kind ?? null;
  } catch {
    return null;
  }
}

/** The picker and Welcome write independently, including when both native windows are open. */
export const useConnectionPickerPrefs = create<PickerPrefs>()(
  persist(
    (set) => ({
      lastKind: null,
      setLastKind: (lastKind) => set({ lastKind }),
    }),
    {
      name: PICKER_PREFS_KEY,
      partialize: ({ lastKind }): StoredPickerPrefs => ({ lastKind }),
      storage: createJSONStorage<StoredPickerPrefs>(() => {
        const storage = globalThis.localStorage;
        return {
          getItem: (key) => {
            const current = storage.getItem(key);
            if (current !== null) return current;
            const lastKind = readLegacyPickerKind(storage);
            if (lastKind === null) return null;
            const migrated = JSON.stringify({ state: { lastKind }, version: 0 });
            try {
              // Copy the old choice before the launcher next writes its list settings.
              storage.setItem(key, migrated);
            } catch {
              // The remembered choice still applies in this window if storage is full.
            }
            return migrated;
          },
          setItem: storage.setItem.bind(storage),
          removeItem: storage.removeItem.bind(storage),
        };
      }),
    },
  ),
);

/** Launcher list preferences, remembered across launches. */
export const useLauncherPrefs = create<LauncherPrefsState>()(
  persist(
    (set) => ({
      collapsedGroups: [],
      toggleGroup: (group) => {
        if (group === "") return;
        set((s) => ({
          collapsedGroups: s.collapsedGroups.includes(group)
            ? s.collapsedGroups.filter((g) => g !== group)
            : [...s.collapsedGroups, group],
        }));
      },
      sortBy: "manual",
      setSortBy: (sortBy) => set({ sortBy }),
      renameCollapsed: (from, to) =>
        set((s) => {
          const next = remapCollapsed(s.collapsedGroups, from, to);
          const changed =
            next.length !== s.collapsedGroups.length ||
            next.some((g, i) => g !== s.collapsedGroups[i]);
          return changed ? { collapsedGroups: next } : s;
        }),
    }),
    {
      name: LAUNCHER_PREFS_KEY,
      version: 3,
      partialize: (s): StoredLauncherPrefs => ({
        collapsedGroups: s.collapsedGroups,
        sortBy: s.sortBy,
      }),
      // v1 had an "Ungrouped" header that could collapse "": drop it, there is no header to undo it.
      // v3 added the sort order. The provider preference is migrated into its own key above.
      migrate: (persisted) => {
        const state = persisted as { collapsedGroups?: unknown; sortBy?: unknown } | null;
        const groups = Array.isArray(state?.collapsedGroups) ? state.collapsedGroups : [];
        return {
          collapsedGroups: groups.filter((g): g is string => typeof g === "string" && g !== ""),
          sortBy: isSort(state?.sortBy) ? state.sortBy : "manual",
        };
      },
    },
  ),
);
