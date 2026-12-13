/** React Query keys of the admin surfaces. */
export const adminKeys = {
  databaseOptions: (c: string) => ["adminDatabaseOptions", c] as const,
  processes: (c: string) => ["adminProcesses", c] as const,
  /** Every user list of the connection (with and without NOLOGIN roles). */
  users: (c: string) => ["adminUsers", c] as const,
  userList: (c: string, includeNologin: boolean) => ["adminUsers", c, includeNologin] as const,
  /** The account baseline for this dialog and selection. */
  userDetail: (
    c: string,
    opening: string,
    selection: number,
    key: string | null,
    database?: string,
  ) => ["adminUser", c, opening, selection, key, database] as const,
  userMaintenanceDatabase: (c: string, opening: string) =>
    ["adminUserDatabase", c, opening] as const,
};

/** Auto-refresh period of Running Queries. */
export const PROCESS_REFRESH_MS = 2000;
