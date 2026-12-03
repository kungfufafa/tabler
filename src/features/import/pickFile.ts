import { isMock } from "@/lib/ipc";
import type { ImportKind } from "./store";

/** What the browser mock offers in its prompt (see src/lib/ipc/mock/import.ts). */
export const MOCK_IMPORT_FILES: Record<ImportKind, string> = {
  csv: "/Users/me/Downloads/users.csv",
  json: "/Users/me/Downloads/users.json",
  sql: "/Users/me/Downloads/tabler_dev.sql",
};

const PROMPT_TITLES: Record<ImportKind, string> = {
  csv: "Import from CSV",
  json: "Import from JSON",
  sql: "Import from SQL Dump",
};

const FILTERS: Record<ImportKind, Array<{ name: string; extensions: string[] }>> = {
  csv: [{ name: "CSV files", extensions: ["csv", "tsv", "txt"] }],
  json: [{ name: "JSON files", extensions: ["json"] }],
  sql: [{ name: "SQL dump files", extensions: ["sql", "gz"] }],
};

/**
 * Asks for the file to import: the native Windows panel is titled "Open" like TablePlus (JSON's
 * filter is `*.json`; the parser also accepts NDJSON when selected through the system's other
 * files view); `window.prompt` in the browser mock. Null = cancelled.
 */
export async function pickImportFile(kind: ImportKind): Promise<string | null> {
  if (isMock) {
    const answer = window.prompt(
      PROMPT_TITLES[kind],
      MOCK_IMPORT_FILES[kind],
    );
    const path = answer?.trim();
    return path ? path : null;
  }
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    title: "Open",
    multiple: false,
    directory: false,
    filters: FILTERS[kind],
  });
  return typeof picked === "string" ? picked : null;
}
