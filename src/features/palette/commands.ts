import { useQueryClient, type QueryClient, type QueryKey } from "@tanstack/react-query";
import { DatabaseZap, Keyboard, Plus, Unplug } from "lucide-react";
import { useMemo } from "react";
import { toast } from "sonner";
import type { CustomTheme } from "@/features/appearance/customTheme";
import { closeConnectionTabs } from "@/features/connections/closeGuard";
import { openConnectionDialog } from "@/features/connections/store";
import { useConnect, useDisconnect } from "@/features/connections/useConnections";
import { openPendingSqlFiles } from "@/features/deeplink/openSqlFiles";
import {
  claimPendingFileConnection,
  releasePendingFileConnection,
  type PendingFileConnectionChoice,
} from "@/features/deeplink/store";
import { openSettings } from "@/features/settings/store";
import { openDatabaseWorkspace, switchDatabase } from "@/features/sidebar/switchDatabase";
import { schemaKeys } from "@/features/sidebar/useSchemaTree";
import {
  isSelectableWorkspace,
  showWorkspace as activateWorkspace,
} from "@/features/tabs/workspaces";
import { ipc, type ConnectionProfile, type TableRef } from "@/lib/ipc";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { useTabsStore, type OpenTableOptions, type Tab } from "@/stores/tabs";
import { useUiStore, type ThemePref } from "@/stores/ui";
import { actions, type ActionId } from "./actions";
import { actionIcon, type PaletteItem } from "./items";
import { usePaletteStore } from "./store";
import { themeCommandItems } from "./themeItems";

/** Side effects the palette items trigger. Built once by the always-mounted palette shell. */
export interface PaletteCommands {
  /** Shows the table and returns false when a pending edit needs attention first. */
  openTable: (connectionId: string, table: TableRef, options?: OpenTableOptions) => boolean;
  activateTab: (tab: Tab) => boolean;
  /** Resolves once the connect settled (the hook reports failures itself). */
  connect: (
    profile: ConnectionProfile,
    choice?: PendingFileConnectionChoice | null,
  ) => Promise<void>;
  switchConnection: (
    connectionId: string,
    choice?: PendingFileConnectionChoice | null,
    expected?: OpenConnection,
  ) => boolean;
  /** Shows another schema (PostgreSQL) / attached database (SQLite) in the sidebar. */
  selectSchema: (connectionId: string, schema: string) => void;
  /**
   * Points the connection at another database (asks first when its tabs hold unsaved work).
   * Resolves once the switch settled; failures are reported as a toast.
   */
  switchDatabase: (connectionId: string, database: string) => Promise<void>;
  /**
   * ⌘K ↩ / double-click: opens another database in a new workspace (TablePlus), or shows its
   * workspace when it is open already. Failures are reported as a toast.
   */
  openDatabase: (connectionId: string, database: string) => Promise<void>;
  /** Resolves true when the connection was disconnected, false when the user kept it. */
  disconnect: (connectionId: string) => Promise<boolean>;
  reloadSchema: (connectionId: string) => Promise<void>;
  setTheme: (pref: ThemePref) => void;
  /** Shows the connection manager with the New connection form open. */
  newConnection: (choice?: PendingFileConnectionChoice | null) => void;
  openShortcuts: () => void;
  runAction: (id: ActionId) => Promise<unknown>;
}

/**
 * Drops every cached piece of schema metadata for a connection (backend cache + react-query).
 * Rejects when the backend cache could not be dropped or an observed query failed to refetch, so
 * callers never report a reload that did not happen.
 */
export async function reloadSchema(qc: QueryClient, connectionId: string): Promise<void> {
  let backendError: unknown = null;
  try {
    await ipc.schema.invalidate(connectionId);
  } catch (e) {
    // Refresh the renderer caches regardless, then report the failure.
    backendError = e;
  }
  const keys: QueryKey[] = [
    ["tables", connectionId],
    schemaKeys.schemas(connectionId),
    schemaKeys.databases(connectionId),
    ["table", connectionId],
    schemaKeys.completion(connectionId),
  ];
  // invalidateQueries swallows refetch errors; inspect what the visible queries ended up with.
  await Promise.all(keys.map((queryKey) => qc.invalidateQueries({ queryKey })));
  const failed = keys
    .flatMap((queryKey) => qc.getQueryCache().findAll({ queryKey, type: "active" }))
    .find((q) => q.state.status === "error");
  if (failed) throw failed.state.error ?? new Error("The schema could not be refreshed");
  if (backendError !== null) throw backendError;
}

/**
 * Disconnects only after the connection's tabs went through the regular close guard, so staged
 * edits and unsaved queries get the "Discard changes?" prompt first. Cancelling (or reviewing)
 * keeps the connection open. Resolves true when `disconnect` was called.
 */
export function disconnectGuarded(
  connectionId: string,
  disconnect: (connectionId: string) => void,
): Promise<boolean> {
  return closeConnectionTabs(connectionId, () => disconnect(connectionId));
}

const errorMessage = (e: unknown) => (e instanceof Error ? e.message : String(e));

function showWorkspace() {
  useUiStore.getState().setView("workspace");
}

/** A displayed connection can change database without changing its connection ID. */
export function isPaletteConnectionCurrent(expected: OpenConnection): boolean {
  const { byId, disconnecting } = useConnectionsStore.getState();
  const id = expected.info.connectionId;
  const live = byId[id];
  return (
    isSelectableWorkspace(live, disconnecting.includes(id)) && sameConnectionTarget(expected, live)
  );
}

export function usePaletteCommands(): PaletteCommands {
  const qc = useQueryClient();
  // mutateAsync, not mutate + per-call callbacks: a second mutate detaches the observer from the
  // first mutation, whose per-call callbacks then never run.
  const { mutateAsync: connect } = useConnect();
  const { mutate: disconnect } = useDisconnect();
  return useMemo<PaletteCommands>(
    () => ({
      openTable: (connectionId, table, options) => {
        const opened = useTabsStore
          .getState()
          .navigateTable(
            connectionId,
            { schema: table.schema, name: table.name },
            "table",
            options,
          );
        if (opened === null) return false;
        showWorkspace();
        return true;
      },
      activateTab: (tab) => {
        if (!useTabsStore.getState().navigate(tab.id)) return false;
        // Keep the sidebar in sync with the tab's connection.
        const conns = useConnectionsStore.getState();
        if (conns.byId[tab.connectionId] && conns.activeId !== tab.connectionId)
          conns.setActive(tab.connectionId);
        showWorkspace();
        return true;
      },
      connect: async (profile, choice = claimPendingFileConnection()) => {
        const palette = usePaletteStore.getState();
        // A connect for this profile is already on its way; another would open a second session.
        if (!palette.beginConnect(profile.id)) {
          choice?.finish();
          return;
        }
        const id = toast.loading(`Connecting to ${profile.name}…`);
        let connectionId: string | undefined;
        try {
          connectionId = (await connect(profile.id)).connectionId;
        } catch {
          choice?.finish();
          // useConnect's onError already shows what went wrong.
        } finally {
          toast.dismiss(id);
          palette.endConnect(profile.id);
        }
        if (connectionId) await openPendingSqlFiles(connectionId, choice);
      },
      switchConnection: (connectionId, choice, expected) => {
        if (
          (expected && !isPaletteConnectionCurrent(expected)) ||
          !activateWorkspace(connectionId)
        ) {
          if (choice) releasePendingFileConnection(choice);
          return false;
        }
        void openPendingSqlFiles(
          connectionId,
          choice === undefined ? claimPendingFileConnection() : choice,
        );
        return true;
      },
      selectSchema: (connectionId, schema) => {
        useConnectionsStore.getState().setCurrentSchema(connectionId, schema);
        showWorkspace();
      },
      switchDatabase: async (connectionId, database) => {
        const startedInLauncher = useUiStore.getState().view === "launcher";
        const { activeId, byId } = useConnectionsStore.getState();
        const previousDatabase = byId[connectionId]?.info.currentDatabase;
        const paletteSession = usePaletteStore.getState().session;
        const switched = await switchDatabase(qc, connectionId, database);
        if (!switched) return;
        if (startedInLauncher) {
          if (
            useUiStore.getState().view === "launcher" &&
            useConnectionsStore.getState().activeId === activeId
          )
            showWorkspace();
          return;
        }
        if (activeId !== connectionId || previousDatabase === database) return;
        // The switch unmounts the source tab. Give the keyboard a way back into the picker.
        requestAnimationFrame(() => {
          const palette = usePaletteStore.getState();
          const connections = useConnectionsStore.getState();
          if (
            palette.open ||
            palette.session !== paletteSession ||
            useUiStore.getState().view !== "workspace" ||
            connections.activeId !== connectionId ||
            connections.byId[connectionId]?.info.currentDatabase !== database ||
            document.activeElement !== document.body
          )
            return;
          document
            .querySelector<HTMLButtonElement>(
              '[data-slot="toolbar"] button[data-action="palette.databases"]:enabled',
            )
            ?.focus({ preventScroll: true });
        });
      },
      openDatabase: async (connectionId, database) => {
        await openDatabaseWorkspace(qc, connectionId, database);
      },
      disconnect: (connectionId) => disconnectGuarded(connectionId, disconnect),
      reloadSchema: async (connectionId) => {
        try {
          await reloadSchema(qc, connectionId);
        } catch (e) {
          toast.error("Could not reload the schema", { description: errorMessage(e) });
          return;
        }
        toast.success("Schema reloaded");
      },
      setTheme: (pref) => useUiStore.getState().setThemePref(pref),
      newConnection: (choice = claimPendingFileConnection()) => {
        useUiStore.getState().setView("launcher");
        if (choice) openConnectionDialog(null, null, null, choice);
        else openConnectionDialog();
      },
      openShortcuts: () => openSettings("shortcuts"),
      runAction: (id) => actions.run(id),
    }),
    [qc, connect, disconnect],
  );
}

/**
 * Registered actions without a keyboard shortcut that the palette lists as commands (the
 * Connection menu and the ⌘K database list's commands). Shown only while they have a handler,
 * i.e. when the active connection's driver supports them.
 */
export const PALETTE_ONLY_ACTIONS = [
  "admin.users",
  "connection.encoding",
  "admin.new-database",
  "admin.drop-database",
  "admin.new-schema",
  "admin.drop-schema",
  "backup.open",
  "restore.open",
  "sync.open",
  "sync.schedules",
  "sync.task-history",
  "mcp.activity",
  "diagram.open",
  "import.csv",
  "import.json",
  "import.sql",
  "metrics.open",
  // Connection Manager lost its key (⇧⌘O is New SQL Viewer), so the palette is its only listing.
  "ui.launcher",
  "assistant.ask",
] as const satisfies readonly ActionId[];

const ADMIN_COMMANDS: Record<
  (typeof PALETTE_ONLY_ACTIONS)[number],
  { label: string; keywords: string; noRecent?: boolean; noDetail?: boolean }
> = {
  "admin.users": {
    label: "User Management…",
    keywords: "users roles accounts privileges grants permissions password",
  },
  "connection.encoding": {
    label: "View Using Encoding…",
    keywords: "encoding charset character set names client_encoding latin1 utf8 mojibake",
  },
  "admin.new-database": { label: "New Database…", keywords: "create add database" },
  "admin.drop-database": {
    label: "Drop Database…",
    keywords: "delete remove database",
    noRecent: true,
  },
  "admin.new-schema": { label: "New Schema…", keywords: "create add schema namespace" },
  "admin.drop-schema": {
    label: "Drop Schema…",
    keywords: "delete remove schema namespace cascade",
    noRecent: true,
  },
  "backup.open": { label: "Backup…", keywords: "dump pg_dump mysqldump export database file" },
  "restore.open": { label: "Restore…", keywords: "load dump pg_restore psql mysql import file" },
  "sync.open": {
    label: "Sync Database…",
    keywords: "compare copy replace transfer database tables connection",
  },
  "sync.schedules": {
    label: "Scheduled Sync Tasks…",
    keywords: "backups schedules scheduled jobs tasks database sync",
  },
  "sync.task-history": {
    label: "Schedule Task History…",
    keywords: "schedule task history sync database runs jobs recent",
  },
  "mcp.activity": {
    label: "MCP Activity…",
    keywords: "mcp model context protocol client agent sql queries history activity",
  },
  "diagram.open": {
    label: "Generate Diagram…",
    keywords: "er erd diagram entity relationship foreign keys relations schema plugin",
  },
  "import.csv": { label: "Import from CSV…", keywords: "import csv load file wizard rows" },
  "import.json": {
    label: "Import from JSON…",
    keywords: "import json ndjson jsonl objects array load file wizard rows",
  },
  "import.sql": { label: "Import from SQL Dump…", keywords: "import sql dump load file script" },
  "metrics.open": {
    label: "Metrics Board",
    keywords: "metrics board dashboard charts scoreboard kpi widgets",
  },
  "ui.launcher": {
    label: "Connection Manager",
    keywords: "connections launcher welcome saved profiles servers open connect new window",
    noDetail: true,
  },
  "assistant.ask": {
    label: "Ask Assistant…",
    keywords: "ai assistant chat claude gpt ollama sql helper question explain generate query",
  },
};

/** Actions that only exist in the palette (no keyboard shortcut). */
export function paletteCommandItems(ctx: {
  themePref: ThemePref;
  /** The user's own themes (Settings ▸ Appearance): each one is listed as a theme command. */
  customThemes?: readonly CustomTheme[];
  /** The active connection, if any. */
  active: { connectionId: string; name: string; schema: string | null } | null;
  commands: Pick<
    PaletteCommands,
    "setTheme" | "newConnection" | "openShortcuts" | "disconnect" | "reloadSchema"
  > &
    Partial<Pick<PaletteCommands, "runAction">>;
  /** Whether an action is available in this context; none are listed without this check. */
  has?: (id: ActionId) => boolean;
}): PaletteItem[] {
  const { commands, active } = ctx;
  // Every theme of Settings ▸ Appearance: Auto, Light, Dark, Solarized Light / Dark, custom themes.
  const items: PaletteItem[] = themeCommandItems({
    themePref: ctx.themePref,
    customThemes: ctx.customThemes,
    setTheme: commands.setTheme,
  });
  items.push({
    key: "cmd:connection.new",
    group: "actions",
    label: "New Connection…",
    keywords: ["add create connection profile launcher manager"],
    icon: { type: "action", icon: Plus },
    run: () => commands.newConnection(),
    verb: "Run",
  });
  items.push({
    key: "cmd:settings.shortcuts",
    group: "actions",
    label: "Settings: Shortcuts",
    keywords: ["keyboard keymap key bindings hotkeys preferences"],
    icon: { type: "action", icon: Keyboard },
    run: () => commands.openShortcuts(),
    verb: "Open",
  });
  if (active) {
    items.push(
      {
        key: "cmd:schema.reload",
        group: "actions",
        label: "Reload Schema",
        detail: active.schema ?? undefined,
        keywords: ["refresh tables metadata cache"],
        icon: { type: "action", icon: DatabaseZap },
        run: () => commands.reloadSchema(active.connectionId),
        verb: "Run",
      },
      {
        key: "cmd:connection.disconnect",
        group: "actions",
        label: "Disconnect",
        detail: active.name,
        keywords: ["close connection"],
        icon: { type: "action", icon: Unplug },
        run: () => commands.disconnect(active.connectionId),
        verb: "Run",
        noRecent: true,
      },
    );
  }
  const run = commands.runAction;
  if (ctx.has && run)
    for (const id of PALETTE_ONLY_ACTIONS) {
      if (!ctx.has(id)) continue;
      const c = ADMIN_COMMANDS[id];
      items.push({
        key: `action:${id}`,
        group: "actions",
        label: c.label,
        detail: c.noDetail ? undefined : active?.name,
        keywords: [c.keywords],
        icon: { type: "action", icon: actionIcon(id) },
        run: () => run(id),
        verb: "Run",
        ...(c.noRecent ? { noRecent: true } : {}),
      });
    }
  return items;
}
