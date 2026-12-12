import { useLayoutEffect, useMemo, useRef } from "react";
import { create } from "zustand";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import { allowFeature, capsOf } from "@/lib/caps";
import type { Feature, TableRef } from "@/lib/ipc";
import {
  isConnectionTransitioning,
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";

/** CSV and JSON go through the import wizard; SQL dumps through their preview. */
export type ImportKind = "csv" | "json" | "sql";

export interface ImportRequest {
  connectionId: string;
  kind: ImportKind;
  /** Target table for a CSV / JSON import; null = chosen (or created) in the wizard. */
  table: TableRef | null;
}

/** What the session must offer for each kind of import. */
const IMPORT_FEATURE: Record<ImportKind, Feature> = {
  csv: "importCsv",
  json: "importJson",
  sql: "importSqlDump",
};
const IMPORT_KINDS: readonly ImportKind[] = ["csv", "json", "sql"];
const NO_IMPORT_KINDS: readonly ImportKind[] = [];

function availableImportKinds(
  target: OpenConnection | undefined,
  disconnecting: boolean,
  pendingSwitch: boolean,
): readonly ImportKind[] {
  if (
    !target ||
    target.status !== "connected" ||
    target.info.readOnly ||
    pendingSwitch ||
    isConnectionTransitioning(target, disconnecting)
  )
    return NO_IMPORT_KINDS;
  const { features } = capsOf(target.info);
  return IMPORT_KINDS.filter((kind) => features.includes(IMPORT_FEATURE[kind]));
}

export function useAvailableImportKinds(connectionId: string | null): readonly ImportKind[] {
  const target = useConnectionsStore((s) => (connectionId ? s.byId[connectionId] : undefined));
  const disconnecting = useConnectionsStore((s) =>
    connectionId ? s.disconnecting.includes(connectionId) : false,
  );
  const pendingSwitch = useDatabaseSwitchStore((s) =>
    connectionId ? s.pending[connectionId] !== undefined : false,
  );
  return useMemo(
    () => availableImportKinds(target, disconnecting, pendingSwitch),
    [target, disconnecting, pendingSwitch],
  );
}

/** The formats to enable when opening the native menu for this workspace. */
export function getImportFeatures(connectionId: string | null): readonly Feature[] {
  if (!connectionId) return [];
  const { byId, disconnecting } = useConnectionsStore.getState();
  const { pending } = useDatabaseSwitchStore.getState();
  return availableImportKinds(
    byId[connectionId],
    disconnecting.includes(connectionId),
    pending[connectionId] !== undefined,
  ).map((kind) => IMPORT_FEATURE[kind]);
}

interface ImportState {
  request: ImportRequest | null;
  /** The file picked for `request`; null while the file panel is up. */
  path: string | null;
  /** Database at the point the file picker was requested. Null is a valid session target. */
  pickerDatabase: string | null | undefined;
  /** Opening target for the native wizard, which stays open while its live target is unavailable. */
  openingConnection: OpenConnection | null;
  /** Bumped on every open, so a wizard starts afresh. */
  session: number;
}

export const useImportStore = create<ImportState>()(() => ({
  request: null,
  path: null,
  pickerDatabase: undefined,
  openingConnection: null,
  session: 0,
}));

/**
 * Opens the import wizard (File ▸ Import, sidebar "Import ▸", grid menu): asks for the file,
 * then shows the CSV wizard or the SQL dump preview. Pass `path` to skip the file panel.
 */
export function openImport(request: ImportRequest, path: string | null = null): void {
  if (!allowFeature(request.connectionId, IMPORT_FEATURE[request.kind])) return;
  const pickerDatabase = path === null ? importDatabase(request.connectionId) : undefined;
  const openingConnection =
    request.kind === "sql"
      ? null
      : (useConnectionsStore.getState().byId[request.connectionId] ?? null);
  useImportStore.setState((s) => ({
    request,
    path,
    pickerDatabase,
    openingConnection,
    session: s.session + 1,
  }));
}

export function closeImport(): void {
  useImportStore.setState({
    request: null,
    path: null,
    pickerDatabase: undefined,
    openingConnection: null,
  });
}

/** Keeps the open wizard's draft on an explicitly verified replacement of its original source. */
export function followImportReconnect(previous: OpenConnection, replacement: OpenConnection): void {
  const { request, path, openingConnection } = useImportStore.getState();
  if (
    !request ||
    request.kind === "sql" ||
    path === null ||
    !sameConnectionTarget(previous, openingConnection)
  )
    return;
  useImportStore.setState({
    request: { ...request, connectionId: replacement.info.connectionId },
    openingConnection: replacement,
  });
}

export function isCurrentImport(session: number): boolean {
  const state = useImportStore.getState();
  return state.request !== null && state.session === session;
}

/** Undefined while unavailable. A connected session can have no selected database. */
export function importDatabase(connectionId: string): string | null | undefined {
  if (useDatabaseSwitchStore.getState().pending[connectionId] !== undefined) return undefined;
  const { byId, disconnecting } = useConnectionsStore.getState();
  const target = byId[connectionId];
  return target?.status === "connected" &&
    !isConnectionTransitioning(target, disconnecting.includes(connectionId))
    ? target.info.currentDatabase
    : undefined;
}

/** Recheck after Safe Mode. Inline requests can be replaced before the old dialog unmounts. */
export function useImportActive(session?: number): () => boolean {
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return () => mounted.current && (session === undefined || isCurrentImport(session));
}

/** The file chosen for the open request. */
export function setImportPath(path: string): void {
  useImportStore.setState({ path });
}
