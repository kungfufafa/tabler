import { useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useDisconnect } from "@/features/connections/useConnections";
import { actions, useAction } from "@/features/palette/actions";
import { disconnectGuarded } from "@/features/palette/commands";
import { capsOf } from "@/lib/caps";
import type { Feature } from "@/lib/ipc";
import { isShortcutDispatch } from "@/lib/keys/useShortcuts";
import { useActiveConnection, useConnectionsStore } from "@/stores/connections";
import { getQueryTab, isBusy } from "@/stores/queryTabs";
import { useTabsStore } from "@/stores/tabs";
import { CreateDatabaseDialog, DropDatabaseDialog, RenameDatabaseDialog } from "./DatabaseDialogs";
import { ProcessListDialog } from "./ProcessList";
import { CreateSchemaDialog, DropSchemaDialog } from "./SchemaDialogs";
import {
  closeAdmin,
  openCreateDatabase,
  openCreateSchema,
  openDropDatabase,
  openDropSchema,
  openProcessList,
  openUserManagement,
  useAdminStore,
} from "./store";
import { UserManagementDialog } from "./UserManagement";

/**
 * The Connection menu's actions (Process List… ⌘., User Management…, Disconnect) and the
 * database / schema commands of the active connection, plus the one admin window or dialog open
 * at a time. Mount once.
 */
export function AdminHost() {
  useAdminActions();
  const request = useAdminStore((s) => s.request);
  const session = useAdminStore((s) => s.session);
  const connection = useConnectionsStore((s) =>
    request ? (s.byId[request.connectionId] ?? null) : null,
  );
  const gone = request !== null && connection === null;
  const lifetime = useRef<AbortController | null>(null);

  useLayoutEffect(() => {
    if (!request || gone) return;
    const controller = new AbortController();
    lifetime.current = controller;
    // Approval can resolve before React commits a replacement dialog.
    const unwatch = useAdminStore.subscribe((state) => {
      if (state.request !== request || state.session !== session) controller.abort();
    });
    return () => {
      unwatch();
      controller.abort();
      lifetime.current = null;
    };
  }, [request, session, gone]);

  // The connection went away (disconnect, lost): nothing left to administer.
  useEffect(() => {
    const active = useAdminStore.getState();
    if (gone && active.request === request && active.session === session) closeAdmin();
  }, [gone, request, session]);

  if (!request || !connection) return null;
  const { connectionId, panel, target } = request;
  const info = connection.info;
  const key = `${panel}:${connectionId}:${target ?? ""}`;
  const ddlKey = `${key}:${session}`;
  const isCurrentRequest = () => {
    const active = useAdminStore.getState();
    return active.request === request && active.session === session;
  };
  const getSignal = () => (isCurrentRequest() ? lifetime.current?.signal : undefined);
  const closeCurrentRequest = () => {
    if (isCurrentRequest()) closeAdmin();
  };
  switch (panel) {
    case "processList":
      return (
        <ProcessListDialog
          key={key}
          connectionId={connectionId}
          driver={info.driver}
          connectionName={info.name}
          onClose={closeAdmin}
        />
      );
    case "users":
      return (
        <UserManagementDialog
          key={ddlKey}
          connectionId={connectionId}
          driver={info.driver}
          connectionName={info.name}
          currentDatabase={info.currentDatabase}
          currentUser={info.currentUser}
          getSignal={getSignal}
          onClose={closeCurrentRequest}
        />
      );
    case "createDatabase":
      return (
        <CreateDatabaseDialog
          key={ddlKey}
          connectionId={connectionId}
          driver={info.driver}
          getSignal={getSignal}
          onClose={closeCurrentRequest}
        />
      );
    case "renameDatabase":
      return (
        <RenameDatabaseDialog
          key={ddlKey}
          connectionId={connectionId}
          database={target ?? ""}
          currentDatabase={info.currentDatabase}
          getSignal={getSignal}
          onClose={closeCurrentRequest}
        />
      );
    case "dropDatabase":
      return (
        <DropDatabaseDialog
          key={ddlKey}
          connectionId={connectionId}
          database={target ?? null}
          currentDatabase={info.currentDatabase}
          getSignal={getSignal}
          onClose={closeCurrentRequest}
        />
      );
    case "createSchema":
      return (
        <CreateSchemaDialog
          key={ddlKey}
          connectionId={connectionId}
          currentUser={info.currentUser}
          getSignal={getSignal}
          onClose={closeCurrentRequest}
        />
      );
    case "dropSchema":
      return (
        <DropSchemaDialog
          key={ddlKey}
          connectionId={connectionId}
          schema={target ?? null}
          getSignal={getSignal}
          onClose={closeCurrentRequest}
        />
      );
  }
}

/**
 * ⌘. while the SQL tab on screen runs a query stops it instead of opening the Process List,
 * wherever the focus is in that tab (the editor has its own ⌘. Cancel; the results grid and the
 * rest reach this). Tools ▸ Process List… and the palette always open the list.
 */
function cancelsRunningQuery(): boolean {
  if (!isShortcutDispatch()) return false;
  const { tabs, activeId } = useTabsStore.getState();
  const tab = tabs.find((t) => t.id === activeId);
  if (tab?.kind !== "query" || !isBusy(getQueryTab(tab.id))) return false;
  if (!actions.has("query.cancel")) return false;
  void actions.run("query.cancel");
  return true;
}

/** Registers the admin actions while a connection is active (only those its driver supports). */
function useAdminActions() {
  const active = useActiveConnection();
  const connectionId = active?.info.connectionId ?? null;
  const driver = active?.info.driver ?? null;
  // What the session offers is ANDed in (every feature for the core sessions).
  const features = active ? capsOf(active.info).features : null;
  const { mutate: disconnect } = useDisconnect();
  const handlers = useMemo(() => {
    if (!connectionId || !features) return null;
    const offers = (f: Feature) => features.includes(f);
    const server = driver === "postgres" || driver === "mysql";
    const pg = driver === "postgres";
    return {
      processList: offers("processList")
        ? () => {
            if (!cancelsRunningQuery()) openProcessList(connectionId);
          }
        : null,
      users: offers("users") ? () => openUserManagement(connectionId) : null,
      newDatabase:
        server && offers("createDatabase") ? () => openCreateDatabase(connectionId) : null,
      dropDatabase: server && offers("dropDatabase") ? () => openDropDatabase(connectionId) : null,
      newSchema: pg && offers("createSchema") ? () => openCreateSchema(connectionId) : null,
      dropSchema: pg && offers("dropSchema") ? () => openDropSchema(connectionId) : null,
      disconnect: () => void disconnectGuarded(connectionId, disconnect),
    };
  }, [connectionId, driver, features, disconnect]);

  useAction("admin.process-list", handlers?.processList);
  useAction("admin.users", handlers?.users);
  useAction("admin.new-database", handlers?.newDatabase);
  useAction("admin.drop-database", handlers?.dropDatabase);
  useAction("admin.new-schema", handlers?.newSchema);
  useAction("admin.drop-schema", handlers?.dropSchema);
  useAction("connection.disconnect", handlers?.disconnect);
}
