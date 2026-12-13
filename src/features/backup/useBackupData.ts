import { useQueries, useQuery } from "@tanstack/react-query";
import { withHostKeyTrust } from "@/features/connections/useConnections";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import type { DumpDriver } from "./options";

export const backupKeys = {
  binaries: (driver: DumpDriver) => ["backup", "binaries", driver] as const,
  target: (profileId: string, profileRevision?: string) =>
    profileRevision === undefined
      ? (["backup", "target", profileId] as const)
      : (["backup", "target", profileId, { profileRevision }] as const),
  tables: (profileId: string, database: string, profileRevision?: string) =>
    [
      "backup",
      "tables",
      profileId,
      database,
      ...(profileRevision ? [{ profileRevision }] : []),
    ] as const,
  dependencies: (profileId: string, database: string, profileRevision?: string) =>
    [
      "backup",
      "dependencies",
      profileId,
      database,
      ...(profileRevision ? [{ profileRevision }] : []),
    ] as const,
};

/** The driver's dump / restore binaries on this Mac (rescanned when the window reopens). */
export function useDumpBinaries(driver: DumpDriver | null) {
  return useQuery({
    queryKey: backupKeys.binaries(driver ?? "postgres"),
    queryFn: () => ipc.backup.binaries(driver!),
    enabled: driver !== null,
    staleTime: 60_000,
    retry: false,
  });
}

/**
 * The server version and databases of a saved PostgreSQL / MySQL connection: through its open
 * connection, or a temporary one (SSH host keys are confirmed like on connect).
 */
export function useBackupTarget(
  profile: ConnectionProfile | null,
  approvedConnectionStamp?: string,
) {
  const enabled = profile !== null && profile.driver !== "sqlite";
  const key = backupKeys.target(profile?.id ?? "", profile?.updatedAt);
  return useQuery({
    queryKey: approvedConnectionStamp === undefined ? key : [...key, approvedConnectionStamp],
    queryFn: () =>
      withHostKeyTrust(profile!.id, "connect", profile!.name, () =>
        approvedConnectionStamp === undefined
          ? ipc.backup.inspectTarget(profile!.id)
          : ipc.backup.inspectTarget(profile!.id, approvedConnectionStamp),
      ),
    enabled,
    staleTime: 30_000,
    retry: false,
  });
}

/** The table inventory used by Sync Database's source/target comparison. */
export function useBackupTables(
  profile: ConnectionProfile | null,
  database: string | null,
  approvedConnectionStamp?: string,
) {
  const key = backupKeys.tables(profile?.id ?? "", database ?? "", profile?.updatedAt);
  return useQuery({
    queryKey: approvedConnectionStamp === undefined ? key : [...key, approvedConnectionStamp],
    queryFn: () => inspectBackupTableInventory(profile!, database!, approvedConnectionStamp),
    enabled: profile !== null && database !== null,
    staleTime: 30_000,
    retry: false,
  });
}

export async function inspectBackupTableInventory(
  profile: ConnectionProfile,
  database: string,
  approvedConnectionStamp?: string,
) {
  return withHostKeyTrust(profile.id, "connect", profile.name, () =>
    approvedConnectionStamp === undefined
      ? ipc.backup.inspectDatabaseTables(profile.id, database)
      : ipc.backup.inspectDatabaseTables(profile.id, database, approvedConnectionStamp),
  );
}

/** Table inventories for every destination in a saved or proposed schedule. */
export function useBackupTableInventories(
  profile: ConnectionProfile | null,
  databases: readonly string[],
  approvedConnectionStamp?: string,
) {
  return useQueries({
    queries: databases.map((database) => {
      const key = backupKeys.tables(profile?.id ?? "", database, profile?.updatedAt);
      return {
        queryKey: approvedConnectionStamp === undefined ? key : [...key, approvedConnectionStamp],
        queryFn: () => inspectBackupTableInventory(profile!, database, approvedConnectionStamp),
        enabled: profile !== null,
        staleTime: 30_000,
        refetchOnMount: "always",
        retry: false,
      };
    }),
  });
}

/** Foreign-key, view and partition relationships inspected for a Sync Database plan. */
export function useBackupTableDependencies(
  profile: ConnectionProfile | null,
  database: string | null,
  enabled = true,
) {
  return useQuery({
    queryKey: backupKeys.dependencies(profile?.id ?? "", database ?? "", profile?.updatedAt),
    queryFn: () =>
      withHostKeyTrust(profile!.id, "connect", profile!.name, () =>
        ipc.backup.inspectDatabaseDependencies(profile!.id, database!),
      ),
    enabled: enabled && profile !== null && database !== null,
    staleTime: 30_000,
    retry: false,
  });
}
