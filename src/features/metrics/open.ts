import { isMock } from "@/lib/ipc";
export const METRICS_TITLE = "Metrics Board";

export const BOARD_FILE_EXTENSION = "tablerboard";
const FILTERS = [{ name: "Tabler board", extensions: [BOARD_FILE_EXTENSION] }];

/** Asks where to save a board file (save panel). */
export async function pickBoardSavePath(name: string): Promise<string | null> {
  const file = `${name.replace(/[/\\:*?"<>|]+/g, "-")}.${BOARD_FILE_EXTENSION}`;
  if (isMock) return window.prompt("Export board to", `/Users/me/Downloads/${file}`);
  const { save } = await import("@tauri-apps/plugin-dialog");
  const picked = await save({ title: "Export Board", defaultPath: file, filters: FILTERS });
  return typeof picked === "string" ? picked : null;
}

/** Asks for a board file to import (open panel). */
export async function pickBoardOpenPath(): Promise<string | null> {
  if (isMock) return window.prompt("Import board from", "/Users/me/Downloads/sales.tablerboard");
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    title: "Import Board",
    multiple: false,
    directory: false,
    filters: FILTERS,
  });
  return typeof picked === "string" ? picked : null;
}
