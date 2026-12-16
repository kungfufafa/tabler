import { X } from "lucide-react";
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
  type RefObject,
} from "react";
import { flushSync } from "react-dom";
import { flushThemes } from "@/features/appearance/themesStore";
import { NativePromptOwner } from "@/features/dialogs/nativePromptOwner";
import { useAction } from "@/features/palette/actions";
import { ipc, isTauri, toIpcError } from "@/lib/ipc";
import { useUiText } from "@/lib/i18n/messages";
import { listenWindowEvent, type SettingsSectionUpdate } from "@/lib/ipc/events";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { isWindows, windowsChrome } from "@/lib/platform";
import { flushPrefs } from "@/stores/prefs";
import { SETTINGS_DRAG_ATTR, SettingsPanel, type SettingsKeys } from "./SettingsPanel";
import {
  isSettingsSection,
  SETTINGS_LOCAL_SHORTCUTS,
  useSettingsDialog,
  type SettingsSection,
} from "./store";

async function currentWindow() {
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  return getCurrentWindow();
}

/** The section list's button of the section on screen. */
function activeSectionTrigger(): HTMLElement | null {
  return document.querySelector<HTMLElement>(
    "[data-slot='settings-panel'] [role='tab'][data-state='active']",
  );
}

/** How long the window waits for the section it was opened on before it shows anyway. */
const SECTION_WAIT_MS = 400;

/** Writes what waits to be saved (preferences, custom themes): the window is going away. */
async function flushSettings(): Promise<boolean> {
  // The native webview can be destroyed with a field still focused. Commit its edit first,
  // because neither blur nor React's unmount cleanup is guaranteed during native destruction.
  const active = document.activeElement;
  const field = active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement;
  const restoreFocus = field ? capturePickerFocus(active) : undefined;
  if (field) active.blur();
  const writes = await Promise.allSettled([flushPrefs(), flushThemes()]);
  const saved = writes.every((write) => write.status === "fulfilled" && write.value);
  if (!saved) restoreFocus?.();
  return saved;
}

interface SettingsCloseRequest {
  quit: string | null;
  manual: boolean;
  write: { pending: boolean; result: Promise<boolean> };
  dispatchingClose: boolean;
}

type CloseRevision = number | null | undefined;
type CloseRevisionAtIntent = CloseRevision | Promise<CloseRevision>;

interface PostedSettingsClose {
  revision: CloseRevisionAtIntent;
  superseded: boolean;
}

interface SettingsLifecycle {
  close: SettingsCloseRequest | null;
  postedClose: PostedSettingsClose | null;
  revision: number | undefined;
  startupRevision: Promise<CloseRevision> | undefined;
  acceptActivation: ((update: SettingsSectionUpdate, live: boolean) => CloseRevision) | null;
}

function keepSettingsOpen(lifecycle: SettingsLifecycle): void {
  if (lifecycle.postedClose) lifecycle.postedClose.superseded = true;
  const request = lifecycle.close;
  if (request?.manual && request.quit === null && !request.dispatchingClose) lifecycle.close = null;
}

/**
 * Takes the section the window was opened on (parked by the backend) and follows the ones asked
 * for later (`settings:section`). Resolves `ready` once the first answer is in (or after a short
 * wait), so the window shows on the right section.
 */
function useRequestedSection(lifecycleRef: RefObject<SettingsLifecycle>) {
  const [ready, setReady] = useState(false);
  const initialTake = useRef<Promise<SettingsSectionUpdate> | null>(null);
  const nativePrompts = useRef(0);
  const retrySection = useRef<(() => void) | null>(null);
  const trackPrompt = useCallback(() => {
    nativePrompts.current++;
    return () => {
      nativePrompts.current--;
      retrySection.current?.();
    };
  }, []);
  useEffect(() => {
    const lifecycle = lifecycleRef.current;
    let gone = false;
    let unlisten: (() => void) | undefined;
    let newerSection = false;
    let locallyChanged = false;
    let applyingSection = false;
    let lastSectionRevision = 0;
    let pending: SettingsSection | null = null;
    let frame: number | null = null;
    const show = (section: SettingsSection, focusTab = false) => {
      const active = document.activeElement;
      const onList = !active || active === document.body || active === activeSectionTrigger();
      applyingSection = true;
      try {
        flushSync(() => useSettingsDialog.getState().setSection(section));
      } finally {
        applyingSection = false;
      }
      // The focus follows from the list (not from a field the user is typing in).
      if (onList || focusTab) activeSectionTrigger()?.focus();
    };
    const hasChild = () =>
      nativePrompts.current > 0 || document.querySelector("[role='dialog'], [role='alertdialog']");
    const retry = () => {
      if (pending === null || frame !== null) return;
      frame = requestAnimationFrame(() => {
        frame = null;
        if (gone || pending === null || hasChild()) return;
        const section = pending;
        pending = null;
        observer.disconnect();
        show(section, true);
      });
    };
    const observer = new MutationObserver(retry);
    retrySection.current = retry;
    const clearPending = () => {
      pending = null;
      observer.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    };
    // A local change supersedes an earlier request that still waits for a child or for startup.
    const stopTrackingSection = useSettingsDialog.subscribe((next, previous) => {
      if (next.section === previous.section) return;
      newerSection = true;
      if (!applyingSection) {
        locallyChanged = true;
        lastSectionRevision = Math.max(lastSectionRevision, lifecycle.revision ?? 0);
      }
      clearPending();
    });
    const request = (section: SettingsSection) => {
      clearPending();
      if (section === useSettingsDialog.getState().section) return;
      if (!hasChild()) {
        show(section);
        return;
      }
      pending = section;
      observer.observe(document.body, { childList: true, subtree: true });
    };
    const acceptActivation = (update: SettingsSectionUpdate, live: boolean): CloseRevision => {
      if (gone) return undefined;
      if (update !== null && typeof update === "object") {
        const { section, revision } = update;
        if (!Number.isInteger(revision) || revision < 1 || revision > 0xffff_ffff) return undefined;
        const previousRevision = lifecycle.revision;
        if (previousRevision === undefined || revision > previousRevision) {
          lifecycle.revision = revision;
          if (live || previousRevision !== undefined) keepSettingsOpen(lifecycle);
        }
        // A no-section activation supersedes a close, while the last explicit section
        // may still be in flight. A newer local section choice supersedes that as well.
        if (!live && locallyChanged) lastSectionRevision = Math.max(lastSectionRevision, revision);
        if (isSettingsSection(section) && revision > lastSectionRevision) {
          lastSectionRevision = revision;
          request(section);
        }
        return revision;
      }
      if (lifecycle.revision !== undefined) return lifecycle.revision;
      if (live) {
        if (update !== null && !isSettingsSection(update)) return undefined;
        keepSettingsOpen(lifecycle);
        if (update === null) return null;
        newerSection = true;
        request(update);
      } else if (!newerSection && isSettingsSection(update)) {
        request(update);
      }
      return null;
    };
    lifecycle.acceptActivation = acceptActivation;
    const timer = setTimeout(() => setReady(true), SECTION_WAIT_MS);
    lifecycle.startupRevision = (async (): Promise<CloseRevision> => {
      try {
        const off = await listenWindowEvent("settings:section", (section) => {
          acceptActivation(section, true);
        });
        if (gone) off();
        else unlisten = off;
      } catch (e) {
        console.warn("[settings] cannot follow the requested section", e);
      }
      // The parked section can only be taken once. Let the live StrictMode effect consume it.
      if (gone) return undefined;
      try {
        initialTake.current ??= ipc.windows.takeSettingsSection();
        return acceptActivation(await initialTake.current, false);
      } catch (e) {
        console.warn("[settings] could not read the requested section", e);
        // Older preview builds have no revision to check.
        if (toIpcError(e).message === "Command window_take_settings_section not found") return null;
        return undefined;
      } finally {
        if (!gone) {
          clearTimeout(timer);
          setReady(true);
        }
      }
    })();
    return () => {
      gone = true;
      clearTimeout(timer);
      clearPending();
      retrySection.current = null;
      if (lifecycle.acceptActivation === acceptActivation) lifecycle.acceptActivation = null;
      stopTrackingSection();
      unlisten?.();
    };
  }, [lifecycleRef]);
  return { ready, trackPrompt };
}

/**
 * Shows the window (built hidden, so it never shows half laid out) once its section is on screen,
 * and puts the focus on the section list, so ⌘1…⌘9 and the arrow keys work at once.
 */
function useReveal(ready: boolean): void {
  useLayoutEffect(() => {
    if (!ready) return;
    activeSectionTrigger()?.focus();
    if (!isTauri()) return;
    const frame = requestAnimationFrame(() => {
      void currentWindow()
        .then(async (w) => {
          await w.show();
          await w.setFocus();
        })
        .catch((e: unknown) => console.warn("[settings] could not show the window", e));
    });
    return () => cancelAnimationFrame(frame);
  }, [ready]);
}

/**
 * Closing the window (its close button, ⌘W, Alt+F4, the title bar's) writes the preferences and
 * themes still waiting for their debounced save first: a change made just before closing is kept
 * and reaches the other windows. App Quit carries its attempt ID separately so a late request
 * cannot close Settings after that quit was cancelled.
 */
function useFlushOnClose(lifecycleRef: RefObject<SettingsLifecycle>): void {
  useEffect(() => {
    if (!isTauri()) return;
    const lifecycle = lifecycleRef.current;
    let gone = false;
    let acceptedQuit: string | null = null;
    const unlisteners: (() => void)[] = [];
    const keep = (off: () => void) => {
      if (gone) off();
      else unlisteners.push(off);
    };
    void (async () => {
      const win = await currentWindow();
      if (gone) return;
      const close = async (quit: string | null, expectedRevision?: CloseRevisionAtIntent) => {
        if (gone) return;
        try {
          if (quit !== null) {
            const current = await ipc.app.activeSettingsQuit();
            if (gone || current !== quit || acceptedQuit === quit) return;
            acceptedQuit = quit;
          }
          const previous = lifecycle.close;
          if (quit === null && previous?.manual) return;

          const previousWrite = previous?.write;
          const write = previousWrite?.pending
            ? previousWrite
            : { pending: true, result: flushSettings() };
          if (write !== previousWrite) {
            const settled = () => {
              write.pending = false;
            };
            void write.result.then(settled, settled);
          }
          const request: SettingsCloseRequest = {
            quit: quit ?? previous?.quit ?? null,
            manual: quit === null || previous?.manual === true,
            write,
            dispatchingClose: false,
          };
          lifecycle.close = request;
          const isCurrent = () => !gone && lifecycle.close === request;
          try {
            const saved = await request.write.result;
            if (!isCurrent()) return;
            if (!saved) {
              if (request.quit !== null) await ipc.windows.cancelQuit(request.quit);
              return;
            }
            if (!request.manual && (await ipc.app.activeSettingsQuit()) !== request.quit) return;
            if (!isCurrent()) return;
            if (isWindows && request.manual && request.quit === null) {
              const revision = await expectedRevision;
              if (!isCurrent()) return;
              if (revision === undefined)
                throw new Error("The active Settings revision is unavailable.");
              request.dispatchingClose = true;
              try {
                const activation =
                  revision === null
                    ? await ipc.windows.closeSettings()
                    : await ipc.windows.closeSettings(revision);
                if (activation) lifecycle.acceptActivation?.(activation, true);
                return;
              } catch (error) {
                // A local preview may still be running a backend without the close command.
                if (toIpcError(error).message !== "Command window_close_settings not found")
                  throw error;
                if (!isCurrent()) return;
              }
            }
            request.dispatchingClose = true;
            await win.destroy();
          } finally {
            if (lifecycle.close === request) lifecycle.close = null;
          }
        } catch (error) {
          console.warn("[settings] could not close the window", error);
        }
      };
      keep(
        await win.onCloseRequested(async (event) => {
          event.preventDefault();
          const posted = lifecycle.postedClose;
          lifecycle.postedClose = null;
          if (posted?.superseded) return;
          await close(
            null,
            posted ? posted.revision : (lifecycle.revision ?? lifecycle.startupRevision),
          );
        }),
      );
      if (gone) return;
      keep(await listenWindowEvent("settings:quit-close", (quit) => void close(quit)));
      if (gone) return;
      // A Settings window still mounting may have missed the targeted event.
      const quit = await ipc.app.activeSettingsQuit();
      if (quit !== null) await close(quit);
    })().catch((e: unknown) => console.warn("[settings] cannot guard the close", e));
    return () => {
      gone = true;
      lifecycle.close = null;
      lifecycle.postedClose = null;
      unlisteners.forEach((off) => off());
    };
  }, [lifecycleRef]);
}

/** Areas that start a window drag must not swallow clicks on the controls inside them. */
const INTERACTIVE =
  "button, input, select, textarea, a, [role='button'], [role='combobox'], [role='switch'], [role='tab'], [role='radio'], [role='menuitem']";

/**
 * Windows: the section list's free space and the section headers drag the window (it has no
 * title bar, like TablePlus's), but not the controls in them.
 */
function startDragFrom(e: MouseEvent<HTMLDivElement>): void {
  if (e.button !== 0 || e.detail > 1) return;
  const target = e.target instanceof Element ? e.target : null;
  if (!target?.closest(`[${SETTINGS_DRAG_ATTR}]`) || target.closest(INTERACTIVE)) return;
  e.preventDefault();
  void currentWindow()
    .then((w) => w.startDragging())
    .catch(() => undefined);
}

/**
 * The Settings window (TablePlus: "The Settings window holds the settings"): the settings panel
 * filling a window of its own, opened by Settings… (⌘,) in any window. One at most: asking again
 * brings it to the front on the section asked for. ⌘W and its close button close it; Esc does not.
 * Windows: no native title bar, so it draws its close button and drags by its headers.
 */
export function SettingsWindow() {
  const t = useUiText();
  const lifecycle = useRef<SettingsLifecycle>({
    close: null,
    postedClose: null,
    revision: undefined,
    startupRevision: undefined,
    acceptActivation: null,
  });
  const { ready, trackPrompt } = useRequestedSection(lifecycle);
  const keysRef = useRef<SettingsKeys>(null);
  useReveal(ready);
  useFlushOnClose(lifecycle);
  const stayOpen = useCallback(() => keepSettingsOpen(lifecycle.current), []);
  const closeSettingsWindow = useCallback(() => {
    const state = lifecycle.current;
    if (!isTauri() || state.postedClose) return;
    // The close-request event goes through the native queue. Snapshot the revision
    // from this click or shortcut before another window's activation can arrive.
    const posted = { revision: state.revision ?? state.startupRevision, superseded: false };
    state.postedClose = posted;
    void currentWindow()
      .then((window) => window.close())
      .catch((error: unknown) => {
        if (state.postedClose === posted) state.postedClose = null;
        console.warn("[settings] could not close the window", error);
      });
  }, []);
  useAction("settings.open", stayOpen);
  useAction("tab.close", closeSettingsWindow);
  useEffect(() => {
    document.title = "Settings";
    // This window also handles its navigation keys from the page and its portaled controls.
    const page = document.documentElement;
    page.dataset.localShortcuts = SETTINGS_LOCAL_SHORTCUTS;
    // Keys with nothing focused (after a click on empty space) still reach the panel: ⌘1…⌘9.
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.target === document.body || e.target === page) keysRef.current?.(e);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      delete page.dataset.localShortcuts;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, []);
  const ownTitleBar = windowsChrome && isTauri();

  return (
    <div
      className="bg-background text-foreground relative flex h-screen w-screen overflow-hidden"
      onMouseDown={ownTitleBar ? startDragFrom : undefined}
      onKeyDown={(e) => keysRef.current?.(e.nativeEvent)}
    >
      <NativePromptOwner.Provider value={trackPrompt}>
        <SettingsPanel
          variant="window"
          keysRef={keysRef}
          title={<h1 className="px-2 pt-1 pb-1.5 text-sm font-medium">{t("Settings")}</h1>}
        />
      </NativePromptOwner.Provider>
      {ownTitleBar && (
        <button
          type="button"
          aria-label={t("Close")}
          onClick={closeSettingsWindow}
          className="text-muted-foreground focus-visible:ring-ring/50 absolute top-0 right-0 flex h-11 w-11 items-center justify-center transition-colors outline-none hover:bg-[#c42b1c] hover:text-white focus-visible:ring-2 focus-visible:ring-inset"
        >
          <X aria-hidden className="size-4" strokeWidth={1.25} />
        </button>
      )}
    </div>
  );
}
