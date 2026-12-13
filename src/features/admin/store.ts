import { create } from "zustand";
import { allowFeature } from "@/lib/caps";
import type { Feature } from "@/lib/ipc";

/** Server-administration surfaces of a live connection. */
export type AdminPanel =
  | "processList"
  | "users"
  | "createDatabase"
  | "createSchema"
  | "renameDatabase"
  | "dropDatabase"
  | "dropSchema";

export interface AdminRequest {
  panel: AdminPanel;
  /** Live connection id. */
  connectionId: string;
  /**
   * Database (rename / drop) or schema (drop) the dialog acts on. Without one, the drop dialogs
   * let the user pick it.
   */
  target?: string;
}

interface AdminState {
  request: AdminRequest | null;
  session: number;
}

export const useAdminStore = create<AdminState>()(() => ({ request: null, session: 0 }));

/** What the session must offer for each panel. */
const PANEL_FEATURE: Record<AdminPanel, Feature> = {
  processList: "processList",
  users: "users",
  createDatabase: "createDatabase",
  createSchema: "createSchema",
  renameDatabase: "renameDatabase",
  dropDatabase: "dropDatabase",
  dropSchema: "dropSchema",
};

export function openAdmin(request: AdminRequest): void {
  if (!allowFeature(request.connectionId, PANEL_FEATURE[request.panel])) return;
  useAdminStore.setState((state) => ({ request, session: state.session + 1 }));
}

export function closeAdmin(): void {
  useAdminStore.setState({ request: null });
}

/** Tools ▸ Process List… */
export const openProcessList = (connectionId: string) =>
  openAdmin({ panel: "processList", connectionId });
/** Tools ▸ User Management… */
export const openUserManagement = (connectionId: string) => {
  const current = useAdminStore.getState().request;
  if (current?.panel === "users" && current.connectionId === connectionId) return;
  openAdmin({ panel: "users", connectionId });
};
/** ⌘K database list "+" / New Database… */
export const openCreateDatabase = (connectionId: string) => {
  const current = useAdminStore.getState().request;
  if (current?.panel === "createDatabase" && current.connectionId === connectionId) return;
  openAdmin({ panel: "createDatabase", connectionId });
};
/** Sidebar "+" ▸ New Schema… (PostgreSQL) */
export const openCreateSchema = (connectionId: string) =>
  openAdmin({ panel: "createSchema", connectionId });
/** ⌘K database list ▸ right-click ▸ Rename… (PostgreSQL) */
export const openRenameDatabase = (connectionId: string, database: string) =>
  openAdmin({ panel: "renameDatabase", connectionId, target: database });
/** ⌘K database list ▸ right-click ▸ Drop… / "−"; without a database, the dialog asks which. */
export const openDropDatabase = (connectionId: string, database?: string) =>
  openAdmin({ panel: "dropDatabase", connectionId, target: database });
/** Drop Schema… (PostgreSQL); without a schema, the dialog asks which. */
export const openDropSchema = (connectionId: string, schema?: string) =>
  openAdmin({ panel: "dropSchema", connectionId, target: schema });
