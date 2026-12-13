import { create } from "zustand";
import type { ConnStatus, ConnectionInfo } from "@/lib/ipc";
import { setConnectionDriver } from "@/lib/ipc/transport";

export interface OpenConnection {
  info: ConnectionInfo;
  status: ConnStatus;
  message: string | null;
  /** Schema selected in the sidebar for this connection (PG schema / MySQL database / SQLite db). */
  currentSchema: string | null;
  /** This session is being switched in place. Its previous database is no longer safe to use. */
  switchingDatabase?: boolean;
}

/** Compares the visible destination. A replacement also needs the backend's source verification. */
export function sameConnectionDestination(
  target: OpenConnection,
  current: OpenConnection | null | undefined,
): current is OpenConnection {
  return (
    current?.info?.profileId === target.info.profileId &&
    current.info.driver === target.info.driver &&
    current.info.currentUser === target.info.currentUser &&
    current.info.currentDatabase === target.info.currentDatabase
  );
}

/** Matches the same open session without following a saved profile to another connection ID. */
export function sameConnectionTarget(
  target: OpenConnection,
  current: OpenConnection | null | undefined,
): current is OpenConnection {
  return (
    sameConnectionDestination(target, current) &&
    current.info.connectionId === target.info.connectionId
  );
}

interface ConnectionsState {
  byId: Record<string, OpenConnection>;
  order: string[];
  activeId: string | null;
  /** Connections closing in the backend, including those kept alive by an export. */
  disconnecting: string[];
  /** Published atomically with a source-verified replacement. Read only as a fresh store change. */
  verifiedReplacement: { previousId: string; connectionId: string } | null;
  add: (info: ConnectionInfo, options?: { activate?: boolean }) => void;
  remove: (connectionId: string) => void;
  setActive: (connectionId: string | null) => void;
  setStatus: (connectionId: string, status: ConnStatus, message?: string | null) => void;
  setInfo: (info: ConnectionInfo) => void;
  setCurrentSchema: (connectionId: string, schema: string | null) => void;
  setSwitchingDatabase: (connectionId: string, switchingDatabase: boolean) => void;
}

export type ConnectionAvailability = Pick<ConnectionsState, "byId" | "disconnecting">;

/** Tabs and workspace controls cannot target a session while it changes database or closes. */
export function isConnectionTransitioning(
  connection: OpenConnection | undefined,
  disconnecting: boolean,
): boolean {
  return disconnecting || connection?.switchingDatabase === true;
}

export const useConnectionsStore = create<ConnectionsState>()((set) => ({
  byId: {},
  order: [],
  activeId: null,
  disconnecting: [],
  verifiedReplacement: null,
  add: (info, { activate = true } = {}) =>
    set((s) => ({
      byId: {
        ...s.byId,
        [info.connectionId]: { info, status: "connected", message: null, currentSchema: null },
      },
      order: s.order.includes(info.connectionId) ? s.order : [...s.order, info.connectionId],
      activeId: activate ? info.connectionId : s.activeId,
    })),
  remove: (connectionId) =>
    set((s) => {
      const byId = { ...s.byId };
      delete byId[connectionId];
      const order = s.order.filter((id) => id !== connectionId);
      const activeId =
        s.activeId === connectionId
          ? (order.filter((id) => !s.disconnecting.includes(id)).at(-1) ?? order.at(-1) ?? null)
          : s.activeId;
      return { byId, order, activeId };
    }),
  setActive: (activeId) => set({ activeId }),
  setStatus: (connectionId, status, message = null) =>
    set((s) => {
      const c = s.byId[connectionId];
      if (!c) return s;
      return { byId: { ...s.byId, [connectionId]: { ...c, status, message } } };
    }),
  setInfo: (info) =>
    set((s) => {
      const c = s.byId[info.connectionId];
      if (!c) return s;
      return { byId: { ...s.byId, [info.connectionId]: { ...c, info } } };
    }),
  setCurrentSchema: (connectionId, currentSchema) =>
    set((s) => {
      const c = s.byId[connectionId];
      if (!c) return s;
      return { byId: { ...s.byId, [connectionId]: { ...c, currentSchema } } };
    }),
  setSwitchingDatabase: (connectionId, switchingDatabase) =>
    set((s) => {
      const c = s.byId[connectionId];
      if (!c) return s;
      return { byId: { ...s.byId, [connectionId]: { ...c, switchingDatabase } } };
    }),
}));

// The transport reads a failed command's error codes by the connection's driver
// (`isConnectionFailure`): it learns each open connection's driver here, whichever way the store
// changed.
useConnectionsStore.subscribe((s, prev) => {
  if (s.byId === prev.byId) return;
  for (const id of Object.keys(prev.byId)) if (!(id in s.byId)) setConnectionDriver(id, null);
  for (const [id, c] of Object.entries(s.byId)) setConnectionDriver(id, c.info.driver);
});

export function useActiveConnection(): OpenConnection | null {
  return useConnectionsStore((s) => (s.activeId ? (s.byId[s.activeId] ?? null) : null));
}
