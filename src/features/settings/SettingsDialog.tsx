import { useLayoutEffect, useRef } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useAction } from "@/features/palette/actions";
import { useUiText } from "@/lib/i18n/messages";
import { isCapturingShortcut } from "@/lib/keys/useShortcuts";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { SettingsPanel, type SettingsKeys } from "./SettingsPanel";
import { closeSettings, openSettings, SETTINGS_LOCAL_SHORTCUTS, useSettingsDialog } from "./store";

const openFromAction = () => openSettings();

/**
 * Settings… (⌘,) in an app window. The app opens the Settings window (`openSettings`, like
 * TablePlus); this dialog shows the same panel where there is no other window to open (the
 * browser mock, the tests), or when the window could not be opened.
 */
export function SettingsDialog() {
  const t = useUiText();
  const open = useSettingsDialog((s) => s.open);
  const setOpen = useSettingsDialog((s) => s.setOpen);
  const query = useSettingsDialog((s) => s.query);
  const setQuery = useSettingsDialog((s) => s.setQuery);
  const searchRef = useRef<HTMLInputElement>(null);
  const keysRef = useRef<SettingsKeys>(null);
  const restoreOpener = useRef<(() => void) | null>(null);

  useAction("settings.open", openFromAction);
  // ⌘W closes the settings dialog instead of the tab behind it (macOS convention).
  useAction("tab.close", open ? closeSettings : null);
  useLayoutEffect(() => {
    if (!open) return;
    // The modal owns the keyboard while open, including Select options portaled to the page.
    const page = document.documentElement;
    page.dataset.localShortcuts = SETTINGS_LOCAL_SHORTCUTS;
    return () => {
      delete page.dataset.localShortcuts;
    };
  }, [open]);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent
        className="flex h-[min(40rem,calc(100dvh-4rem))] gap-0 overflow-hidden p-0 sm:max-w-[min(56rem,calc(100%-2rem))]"
        onOpenAutoFocus={() => {
          restoreOpener.current ??= capturePickerFocus(null);
        }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          if (useSettingsDialog.getState().open) return;
          const restore = restoreOpener.current;
          restoreOpener.current = null;
          restore?.();
        }}
        onKeyDown={(e) => keysRef.current?.(e.nativeEvent)}
        onEscapeKeyDown={(e) => {
          // A held Escape can outlast the search clear. Closing takes a fresh press.
          if (e.repeat || e.isComposing || isCapturingShortcut()) {
            e.preventDefault();
            return;
          }
          // Esc in a non-empty search clears it first, like a native search field.
          if (query && document.activeElement === searchRef.current) {
            e.preventDefault();
            setQuery("");
          }
        }}
      >
        <DialogDescription className="sr-only">Tabler preferences</DialogDescription>
        <SettingsPanel
          variant="dialog"
          keysRef={keysRef}
          searchRef={searchRef}
          title={
            <DialogTitle className="px-2 pt-1 pb-1.5 text-sm font-medium">
              {t("Settings")}
            </DialogTitle>
          }
        />
      </DialogContent>
    </Dialog>
  );
}
