import { toast } from "sonner";
import { create } from "zustand";
import { isMock, toIpcError } from "@/lib/ipc";
import { capturePickerFocus } from "@/lib/pickerFocus";

/** "Export Connections ▸ …": what is exported. */
export interface ExportScope {
  /** Dialog title, e.g. "Export all connections" or "Export “Staging”". */
  title: string;
  profileIds: string[];
  /** Group paths written to the file (empty groups and subgroups included). */
  groups: string[];
  /** Suggested file name, without the extension. */
  fileName: string;
}

/** "New Group…" / "New Subgroup…", "Rename Group…" or "Change Icon…" (`group`: a path). */
export type GroupDialogRequest =
  | {
      kind: "new";
      /** The group the new one goes into ("" = top level). */
      parent: string;
      /** Profiles to move into the new group once created. */
      moveIds: string[];
    }
  | { kind: "rename"; group: string }
  | { kind: "icon"; group: string };

interface ConnectionsIoState {
  exportScope: ExportScope | null;
  /** The connections file being imported (picked before the dialog opens). */
  importPath: string | null;
  groupDialog: GroupDialogRequest | null;
}

/** Open state of the export / import / group-name dialogs (mounted by `ConnectionDialogHost`). */
export const useConnectionsIo = create<ConnectionsIoState>()(() => ({
  exportScope: null,
  importPath: null,
  groupDialog: null,
}));

export const CONNECTIONS_FILE_EXTENSION = "tablerconnections";
/** What TablePlus's "Export Connections ▸ …" writes (macOS and Windows alike). */
export const TABLEPLUS_FILE_EXTENSION = "tableplusconnection";
const TABLER_FILTER = { name: "Tabler connections", extensions: [CONNECTIONS_FILE_EXTENSION] };
const FILTERS = [TABLER_FILTER];
const TABLEPLUS_FILTER = { name: "TablePlus connections", extensions: [TABLEPLUS_FILE_EXTENSION] };
const ANY_IMPORT_FILTER = {
  name: "Connections (Tabler, TablePlus)",
  extensions: [CONNECTIONS_FILE_EXTENSION, TABLEPLUS_FILE_EXTENSION],
};

export function openExportConnections(scope: ExportScope): void {
  useConnectionsIo.setState({ exportScope: scope });
}

export function openGroupDialog(request: GroupDialogRequest): void {
  useConnectionsIo.setState({ groupDialog: request });
}

/** Asks where to save a connections file (save panel). */
export async function pickExportPath(defaultName: string): Promise<string | null> {
  const name = `${defaultName}.${CONNECTIONS_FILE_EXTENSION}`;
  if (isMock) return window.prompt("Export connections to", `/Users/me/Downloads/${name}`);
  const { save } = await import("@tauri-apps/plugin-dialog");
  const picked = await save({ title: "Export Connections", defaultPath: name, filters: FILTERS });
  return typeof picked === "string" ? picked : null;
}

/**
 * Asks for a connections file to import (open panel): a Tabler or a TablePlus export, both under
 * one filter (the backend tells the two apart by their content, not by their name).
 */
export async function pickImportPath(): Promise<string | null> {
  if (isMock)
    return window.prompt("Import connections from", "/Users/me/Downloads/team.tablerconnections");
  const { open } = await import("@tauri-apps/plugin-dialog");
  const picked = await open({
    title: "Import Connections",
    multiple: false,
    directory: false,
    filters: [ANY_IMPORT_FILTER, TABLER_FILTER, TABLEPLUS_FILTER],
  });
  return typeof picked === "string" ? picked : null;
}

let choosingImportFile = false;

/** "Import Connections…": picks the file, then opens the import dialog on it. */
export async function startImportConnections(): Promise<void> {
  if (choosingImportFile) return;
  const restoreFocus = capturePickerFocus(null);
  choosingImportFile = true;
  try {
    const path = (await pickImportPath())?.trim();
    if (path) useConnectionsIo.setState({ importPath: path });
    else restoreFocus();
  } catch (error) {
    restoreFocus();
    toast.error("Could not choose a connections file", { description: toIpcError(error).message });
  } finally {
    choosingImportFile = false;
  }
}
