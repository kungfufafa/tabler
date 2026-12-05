import { connectionDialect } from "@/lib/caps";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";

/**
 * The schema a query run resolves unqualified names against: the one selected in the sidebar,
 * where the session has a search path to set (PostgreSQL's; the backend applies it for the run
 * and puts the session's own path back). Null for everything else (MySQL's "schema" is the
 * database and `USE` is not a run option) and while no schema is selected.
 */
export function runSchemaOf(connection: OpenConnection | undefined): string | null {
  if (!connection || connection.currentSchema === null || connection.currentSchema === "") {
    return null;
  }
  return connectionDialect(connection.info) === "postgres" ? connection.currentSchema : null;
}

/** `runSchemaOf` outside React, by connection id. */
export function runSchemaFor(connectionId: string): string | null {
  return runSchemaOf(useConnectionsStore.getState().byId[connectionId]);
}

/** `runSchemaOf` as a hook. */
export function useRunSchema(connectionId: string | undefined): string | null {
  return useConnectionsStore((s) => (connectionId ? runSchemaOf(s.byId[connectionId]) : null));
}
