import { isMock } from "@/lib/ipc";
import { joinFilePath } from "@/lib/filePaths";
import { capturePickerFocus } from "@/lib/pickerFocus";

/** Where the browser mock pretends exports land. */
export const MOCK_EXPORT_DIR = "/Users/me/Downloads";

let activePicker: { isCurrent: () => boolean } | null = null;

export function exportDestinationPending(): boolean {
  return activePicker?.isCurrent() === true;
}

/** Gives keyboard control back to the form when a picker is dismissed and focus was lost. */
export async function pickExportDestination(
  pick: () => Promise<string | null>,
  isCurrent: () => boolean,
  exportButton: HTMLButtonElement | null,
): Promise<string | null> {
  const restoreFocus = capturePickerFocus(exportButton, exportButton?.closest('[role="dialog"]'));
  const picker = { isCurrent };
  activePicker = picker;
  let destination: string | null = null;
  try {
    destination = await pick();
    return destination;
  } finally {
    if (activePicker === picker) activePicker = null;
    if (!destination && isCurrent()) restoreFocus();
  }
}

/**
 * Asks where to save the export: the native save panel in Tauri, `window.prompt` in the browser
 * mock. `lastDir` (the folder of the previous export) seeds the panel. Null = cancelled.
 */
export async function pickExportPath(
  fileName: string,
  filter: { name: string; extensions: string[] },
  lastDir: string | null,
): Promise<string | null> {
  if (isMock) {
    const answer = window.prompt(
      "Save export as",
      joinFilePath(lastDir ?? MOCK_EXPORT_DIR, fileName),
    );
    const path = answer?.trim();
    return path ? path : null;
  }
  const { save } = await import("@tauri-apps/plugin-dialog");
  const picked = await save({
    title: "Export",
    defaultPath: lastDir ? joinFilePath(lastDir, fileName) : fileName,
    filters: [filter],
    canCreateDirectories: true,
  });
  return picked ?? null;
}

/**
 * Asks for the folder a multi-file export writes into: the native folder panel in
 * Tauri, `window.prompt` in the browser mock. Null = cancelled.
 */
export async function pickExportFolder(
  lastDir: string | null,
  title?: string,
): Promise<string | null> {
  if (isMock) {
    const answer = window.prompt(
      title ?? "Export the tables into folder",
      lastDir ?? MOCK_EXPORT_DIR,
    );
    const path = answer?.trim().replace(/\/+$/, "");
    return path ? path : null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    title: title ?? "Export Tables To",
    directory: true,
    multiple: false,
    canCreateDirectories: true,
    defaultPath: lastDir ?? undefined,
  });
  return typeof picked === "string" ? picked : null;
}
