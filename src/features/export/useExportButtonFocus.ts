import { useLayoutEffect, useRef } from "react";
import { capturePickerFocus } from "@/lib/pickerFocus";
import { useExportStore } from "./store";

/** Restore focus when a progress or retry button replaces the focused footer button. */
export function useExportButtonFocus(readyForSubmit: boolean) {
  const open = useExportStore((s) => s.open);
  const running = useExportStore((s) => s.run !== null);
  const cancelling = useExportStore((s) => s.run?.cancelling ?? false);
  const exportButton = useRef<HTMLButtonElement>(null);
  const cancelExportButton = useRef<HTMLButtonElement>(null);
  const restoreAfterRun = useRef(false);

  useLayoutEffect(() => {
    if (!open) return;
    if (running) {
      restoreAfterRun.current = true;
      if (cancelling) return;
    } else {
      if (!restoreAfterRun.current || !readyForSubmit) return;
      restoreAfterRun.current = false;
    }
    const button = running ? cancelExportButton.current : exportButton.current;
    if (button && !button.disabled) capturePickerFocus(button, button.closest('[role="dialog"]'))();
  }, [open, running, cancelling, readyForSubmit]);

  return { exportButton, cancelExportButton };
}
