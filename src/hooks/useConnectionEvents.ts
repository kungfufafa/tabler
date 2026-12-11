import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { blockWhileCommitting, isCommitting } from "@/features/commit/store";
import { useConnectionSessionChanges } from "@/features/connections/sessionChange";
import { profileKeys, useProfileChanges } from "@/features/connections/useConnections";
import { followDiagramReconnect } from "@/features/diagram/store";
import { DESCRIPTORS } from "@/features/drivers/catalog";
import { prepareQueryTabForReconnect } from "@/features/editor/lifecycle";
import { reconcileTablesExportReconnect } from "@/features/export/store";
import { followImportReconnect } from "@/features/import/store";
import { useAction } from "@/features/palette/actions";
import { verifyStagedResultsAfterReconnect } from "@/features/results/reconnect";
import { useDatabaseSwitchStore } from "@/features/sidebar/switchDatabase";
import {
  IpcError,
  ipc,
  isMock,
  onConnectionFailure,
  toIpcError,
  type ConnStatus,
  type ConnectionInfo,
  type TunnelStatusEvent,
} from "@/lib/ipc";
import { capsOf } from "@/lib/caps";
import { listenEvent } from "@/lib/ipc/events";
import {
  sameConnectionDestination,
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { getQueryTab, isBusy } from "@/stores/queryTabs";
import { retainedTabs, stageTabDrafts, useTabsStore } from "@/stores/tabs";

export const KEEPALIVE_INTERVAL_MS = 60_000;
/**
 * How long a ping may take before the connection counts as lost. A half-open socket (sleep, network
 * switch, a firewall dropping packets) leaves the backend's `SELECT 1` waiting for the kernel's TCP
 * retransmission timeout, which takes minutes.
 */
export const PING_TIMEOUT_MS = 8_000;

// The desktop backend times the driver, not the round trip through the WebView IPC bridge.
const rendererPingTimeoutMs = isMock ? PING_TIMEOUT_MS : null;

export function pingTimeoutError(ms: number = PING_TIMEOUT_MS): IpcError {
  return new IpcError({
    code: "TIMEOUT",
    message: `The server did not answer within ${Math.round(ms / 1000)} s.`,
  });
}

/** Gives the browser mock a deadline; native pings carry their own. */
export function pingWithDeadline(
  ping: Promise<ConnStatus>,
  ms: number | null = rendererPingTimeoutMs,
): Promise<ConnStatus> {
  if (ms === null) return ping;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(pingTimeoutError(ms)), ms);
  });
  return Promise.race([ping, deadline]).finally(() => clearTimeout(timer));
}

/**
 * After a connection comes back without a new session, the query keys stay the same, so whatever
 * failed while it was down would keep showing its error (retries and focus refetches are off).
 */
function refetchFailed(qc: QueryClient | undefined, connectionId: string): void {
  void qc?.invalidateQueries({
    predicate: (q) => q.state.status === "error" && q.queryKey.includes(connectionId),
  });
}

/** One toast slot per profile, so "lost" / "reconnected" replace each other instead of stacking. */
const statusToastId = (profileId: string) => `connection-status:${profileId}`;

// ---- SSH tunnel status ----------------------------------------------------------------------

/**
 * How long a tunnel that went down while its connection still looks healthy waits for the
 * connection's "lost" status before it is announced anyway. A deliberate disconnect also closes
 * the tunnel (and reports it) just before the connection leaves the store; waiting lets that case
 * stay silent.
 */
export const TUNNEL_DOWN_GRACE_MS = 1_500;

interface PendingTunnelDown {
  message: string | null;
  timer: ReturnType<typeof setTimeout>;
}

/** Tunnels reported down whose connection has not been marked lost yet, by connection id. */
const pendingTunnelDown = new Map<string, PendingTunnelDown>();
/** Connections whose tunnel failure was announced; cleared when the tunnel is up again. */
const tunnelAnnounced = new Set<string>();

function takePendingTunnel(connectionId: string): PendingTunnelDown | undefined {
  const pending = pendingTunnelDown.get(connectionId);
  if (pending) {
    clearTimeout(pending.timer);
    pendingTunnelDown.delete(connectionId);
  }
  return pending;
}

function announceTunnelDown(connectionId: string, message: string | null): void {
  const conn = useConnectionsStore.getState().byId[connectionId];
  if (!conn || conn.status === "disconnected" || tunnelAnnounced.has(connectionId)) return;
  tunnelAnnounced.add(connectionId);
  // Same slot as "Connection … lost", which it explains (the banner keeps the details).
  toast.error(`SSH tunnel to ${conn.info.name} closed`, {
    id: statusToastId(conn.info.profileId),
    description: message ?? undefined,
  });
}

/**
 * Handles a `tunnel:status` event: a tunnel that went down (or failed) under an open connection is
 * announced once; "up" (after a reconnect) only resets that. The backend flips the connection to
 * "lost" itself, which the banner shows.
 */
export function applyTunnelStatus(e: TunnelStatusEvent): void {
  const id = e.connectionId;
  if (e.status === "up") {
    takePendingTunnel(id);
    tunnelAnnounced.delete(id);
    return;
  }
  const conn = useConnectionsStore.getState().byId[id];
  if (!conn || conn.status === "disconnected") return;
  if (conn.status !== "connected") {
    takePendingTunnel(id);
    announceTunnelDown(id, e.message);
    return;
  }
  if (pendingTunnelDown.has(id)) return;
  const timer = setTimeout(() => {
    pendingTunnelDown.delete(id);
    announceTunnelDown(id, e.message);
  }, TUNNEL_DOWN_GRACE_MS);
  pendingTunnelDown.set(id, { message: e.message, timer });
}

/** Test helper: forget pending / announced tunnel failures. */
export function resetTunnelState(): void {
  for (const p of pendingTunnelDown.values()) clearTimeout(p.timer);
  pendingTunnelDown.clear();
  tunnelAnnounced.clear();
}

/**
 * Writes a status into the store and announces meaningful transitions. With `qc`, a recovery also
 * refetches the connection's queries that failed while it was down.
 */
export function applyStatus(
  connectionId: string,
  status: ConnStatus,
  message: string | null = null,
  qc?: QueryClient,
): void {
  const store = useConnectionsStore.getState();
  const conn = store.byId[connectionId];
  if (status === "disconnected") takePendingTunnel(connectionId);
  if (!conn || (conn.status === status && conn.message === message)) return;
  store.setStatus(connectionId, status, message);
  const id = statusToastId(conn.info.profileId);
  const tunnel = status === "lost" ? takePendingTunnel(connectionId) : undefined;
  if (tunnel) {
    // The SSH tunnel went first: say so instead of a generic "connection lost".
    announceTunnelDown(connectionId, tunnel.message);
  } else if (status === "lost" && conn.status === "connected") {
    if (tunnelAnnounced.has(connectionId)) return;
    toast.error(`Connection to ${conn.info.name} lost`, { id, description: message ?? undefined });
  } else if (status === "connected" && conn.status !== "connected") {
    toast.success(`Reconnected to ${conn.info.name}`, { id });
    refetchFailed(qc, connectionId);
  }
}

/**
 * Whether the app may ping a connection on its own (`LifecycleCaps.keepaliveSecs`): a session
 * whose ping would bill a query or wake a suspended warehouse reports none, and is left alone.
 */
export function pingsFreely(conn: OpenConnection | undefined): boolean {
  return conn !== undefined && capsOf(conn.info).session.keepaliveSecs !== null;
}

/** The open connections the health check pings (`pingsFreely`), in the store's order. */
export function healthCheckTargets(): string[] {
  const { order, byId } = useConnectionsStore.getState();
  return order.filter((id) => pingsFreely(byId[id]));
}

/** What a keepalive ping result means for a connection currently in `current`; null = no change. */
export function statusFromPing(current: ConnStatus, result: ConnStatus | null): ConnStatus | null {
  // A failed ping (error) or an id the backend no longer knows both mean the session is gone.
  const next: ConnStatus = result === null || result === "disconnected" ? "lost" : result;
  if (next === current) return null;
  // A reconnect is in flight; let it finish rather than flapping back to "lost".
  if (current === "reconnecting" && next === "lost") return null;
  return next;
}

function onPingResult(
  qc: QueryClient,
  connectionId: string,
  result: ConnStatus | null,
  error?: unknown,
): void {
  const conn = useConnectionsStore.getState().byId[connectionId];
  if (!conn) return;
  const next = statusFromPing(conn.status, result);
  if (!next) return;
  let message: string | null = null;
  if (next === "lost") {
    if (result === null) message = toIpcError(error).message;
    else if (result === "disconnected") message = "The session is no longer open on the server.";
  }
  applyStatus(connectionId, next, message, qc);
}

/** Checks the dialog's original session in its owning workspace without opening a replacement. */
export async function checkPinnedConnection(
  target: OpenConnection,
  qc: QueryClient,
): Promise<boolean> {
  const { connectionId } = target.info;
  const current = () => {
    const { byId, disconnecting } = useConnectionsStore.getState();
    const live = byId[connectionId];
    return sameConnectionTarget(target, live) &&
      !live.switchingDatabase &&
      !disconnecting.includes(connectionId)
      ? live
      : null;
  };
  const before = current();
  if (before?.status !== "lost") return before?.status === "connected";

  let targetChanged = false;
  const stop = useConnectionsStore.subscribe(() => {
    // Even a switch away and back replaces the server session being checked.
    if (!current()) targetChanged = true;
  });
  try {
    const status = await pingWithDeadline(ipc.connections.ping(connectionId));
    if (targetChanged) return false;
    const after = current();
    if (after?.status === "connected") return true;
    if (status !== "connected" || after?.status !== "lost") return false;

    // A ping can succeed while the backend already says connected and therefore emits no event.
    applyStatus(connectionId, status, null, qc);
    return true;
  } finally {
    stop();
  }
}

type VisibilityDoc = Pick<Document, "visibilityState" | "addEventListener" | "removeEventListener">;

export interface KeepaliveOptions {
  ping: (connectionId: string) => Promise<ConnStatus>;
  connectionIds: () => readonly string[];
  onResult: (connectionId: string, status: ConnStatus | null, error?: unknown) => void;
  intervalMs?: number;
  /** Mock deadline; null waits for the native ping to report its own result. */
  timeoutMs?: number | null;
  doc?: VisibilityDoc;
  now?: () => number;
}

/**
 * Pings every open connection each `intervalMs` while the document is visible, so a dropped
 * connection surfaces (banner) before the user's next query. Pauses while hidden and catches up
 * on return when a beat was missed. Each connection keeps one ping in flight. A mock deadline
 * may report a failure while the ping is pending; its late answer still counts.
 */
export function startKeepalive(opts: KeepaliveOptions): () => void {
  const intervalMs = opts.intervalMs ?? KEEPALIVE_INTERVAL_MS;
  const timeoutMs = opts.timeoutMs === undefined ? rendererPingTimeoutMs : opts.timeoutMs;
  const doc = opts.doc ?? document;
  const now = opts.now ?? Date.now;
  const inFlight = new Set<string>();
  const deadlines = new Set<ReturnType<typeof setTimeout>>();
  let timer: ReturnType<typeof setInterval> | null = null;
  let lastBeat = now();
  let stopped = false;

  const beat = () => {
    lastBeat = now();
    for (const id of opts.connectionIds()) {
      if (inFlight.has(id)) continue;
      inFlight.add(id);
      const deadline =
        timeoutMs === null
          ? null
          : setTimeout(() => {
              if (deadline !== null) deadlines.delete(deadline);
              if (!stopped) opts.onResult(id, null, pingTimeoutError(timeoutMs));
            }, timeoutMs);
      if (deadline !== null) deadlines.add(deadline);
      const settle = () => {
        if (deadline === null) return;
        clearTimeout(deadline);
        deadlines.delete(deadline);
      };
      opts
        .ping(id)
        .then(
          (status) => {
            settle();
            if (!stopped) opts.onResult(id, status);
          },
          (err: unknown) => {
            settle();
            if (!stopped) opts.onResult(id, null, err);
          },
        )
        .finally(() => inFlight.delete(id));
    }
  };
  const resume = () => {
    if (timer === null) timer = setInterval(beat, intervalMs);
  };
  const pause = () => {
    if (timer !== null) clearInterval(timer);
    timer = null;
  };
  const onVisibility = () => {
    if (doc.visibilityState === "hidden") {
      pause();
      return;
    }
    if (now() - lastBeat >= intervalMs) beat();
    resume();
  };

  if (doc.visibilityState !== "hidden") resume();
  doc.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    pause();
    for (const d of deadlines) clearTimeout(d);
    deadlines.clear();
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}

// ---- probing after a failed command ----------------------------------------------------------

/** A connection is probed at most this often after failing commands. */
export const FAILURE_PROBE_INTERVAL_MS = 5_000;

export interface FailureProbeOptions {
  ping: (connectionId: string) => Promise<ConnStatus>;
  /** The connection's current status (undefined once it is no longer open). */
  status: (connectionId: string) => ConnStatus | undefined;
  onResult: (connectionId: string, status: ConnStatus | null, error?: unknown) => void;
  intervalMs?: number;
  timeoutMs?: number;
  now?: () => number;
}

/**
 * Pings a connection right after one of its commands failed like a dropped connection would
 * (`onConnectionFailure`), so the "lost" banner shows at the first failing query instead of the
 * next keepalive beat. Same ping as the keepalive (`pingWithDeadline`): the backend's failed ping
 * emits `connection:status lost` itself. Only a connection still marked connected is probed, one
 * probe in flight per connection and at most one per `intervalMs`. `NOT_CONNECTED` from the ping
 * means the backend already forgot the connection (a disconnect raced the failure): ignored.
 * Returns the probe function (true when a ping was sent).
 */
export function createFailureProbe(opts: FailureProbeOptions): (connectionId: string) => boolean {
  const intervalMs = opts.intervalMs ?? FAILURE_PROBE_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const inFlight = new Set<string>();
  const lastProbe = new Map<string, number>();
  return (connectionId) => {
    if (opts.status(connectionId) !== "connected" || inFlight.has(connectionId)) return false;
    const at = now();
    const last = lastProbe.get(connectionId);
    if (last !== undefined && at - last < intervalMs) return false;
    lastProbe.set(connectionId, at);
    inFlight.add(connectionId);
    pingWithDeadline(opts.ping(connectionId), opts.timeoutMs)
      .then(
        (status) => opts.onResult(connectionId, status),
        (err: unknown) => {
          if (toIpcError(err).code !== "NOT_CONNECTED") opts.onResult(connectionId, null, err);
        },
      )
      .finally(() => inFlight.delete(connectionId));
    return true;
  };
}

// ---- connection-loss banner ------------------------------------------------------------------

export interface BannerState {
  title: string;
  message: string | null;
  /** Show a spinner instead of the warning icon. */
  spinning: boolean;
  canReconnect: boolean;
}

/** What the banner above the tabs shows for the active connection (null = hidden). */
export function bannerState(conn: OpenConnection | null, busy: boolean): BannerState | null {
  if (!conn || (conn.status !== "lost" && conn.status !== "reconnecting")) return null;
  const spinning = busy || conn.status === "reconnecting";
  const name = conn.info.name;
  return {
    title: spinning ? `Reconnecting to ${name}…` : `Connection to ${name} lost`,
    message: conn.message,
    spinning,
    canReconnect: !busy,
  };
}

/**
 * Swaps a dead connection for a freshly opened one: the new connection takes the old one's slot,
 * focus and schema, open tabs follow it, and caches keyed by the old id are dropped. A pending
 * commit or invalid cell draft keeps the old session and its tabs in place.
 */
export function migrateConnection(
  oldId: string,
  info: ConnectionInfo,
  qc: QueryClient,
  sameSource = false,
): boolean {
  const old = useConnectionsStore.getState().byId[oldId];
  if (!old || blockWhileCommitting(oldId)) return false;
  const tabs = retainedTabs(useTabsStore.getState()).filter((tab) => tab.connectionId === oldId);
  if (!stageTabDrafts(tabs.map((tab) => tab.id))) {
    toast.message("Finish editing the cell before reconnecting", {
      id: `reconnect-draft:${oldId}`,
    });
    return false;
  }
  const newId = info.connectionId;
  const replacement: OpenConnection = {
    info,
    status: "connected",
    message: null,
    currentSchema: old.currentSchema,
  };
  const verifiedReplacement =
    newId !== oldId && sameSource && sameConnectionDestination(old, replacement)
      ? { previousId: oldId, connectionId: newId }
      : null;

  if (newId !== oldId) {
    const verified = verifiedReplacement ? { previous: old, replacement } : undefined;
    for (const tab of tabs) if (tab.kind === "query") prepareQueryTabForReconnect(tab.id, verified);
  }
  // Tabs first, then one store update: the active-tab sync never sees the new connection active
  // without its tabs (it would clear the visible tab) nor focus jumping through it.
  useTabsStore.getState().retargetConnection(oldId, newId);
  useConnectionsStore.setState((s) => {
    const byId = { ...s.byId };
    delete byId[oldId];
    byId[newId] = replacement;
    const order = s.order.filter((id) => id !== newId);
    const position = order.indexOf(oldId);
    if (position < 0) order.push(newId);
    else order.splice(position, 1, newId);
    return {
      byId,
      order,
      activeId: s.activeId === oldId ? newId : s.activeId,
      verifiedReplacement,
    };
  });
  if (verifiedReplacement) {
    followImportReconnect(old, replacement);
    followDiagramReconnect(old, replacement);
    verifyStagedResultsAfterReconnect(qc, replacement);
  }
  if (newId !== oldId) {
    // The backend has compared the effective database or the configured remote SQLite file.
    const keepDraft = sameSource && info.profileId === old.info.profileId;
    reconcileTablesExportReconnect(oldId, keepDraft ? newId : null);
  }

  qc.removeQueries({ predicate: (q) => q.queryKey.includes(oldId) });
  void qc.invalidateQueries({ queryKey: profileKeys.all });
  // Best effort: release whatever the backend still holds for the dead session.
  if (newId !== oldId) ipc.connections.disconnect(oldId).catch(() => undefined);
  return true;
}

export type ReconnectOutcome = "alive" | "reconnected" | "failed" | "cancelled";

/** Reconnects in flight, by the id of the connection being recovered. */
const reconnects = new Map<string, Promise<ReconnectOutcome>>();
const reconnectListeners = new Set<() => void>();
const notifyReconnects = () => reconnectListeners.forEach((l) => l());
const subscribeReconnects = (onChange: () => void) => {
  reconnectListeners.add(onChange);
  return () => void reconnectListeners.delete(onChange);
};

/** Whether a `reconnectConnection` for this connection is still running. */
export function isReconnecting(connectionId: string): boolean {
  return reconnects.has(connectionId);
}

/** Reactive `isReconnecting`, shared by every banner instance (survives unmounts). */
export function useReconnectInFlight(connectionId: string | null): boolean {
  return useSyncExternalStore(
    subscribeReconnects,
    () => connectionId !== null && reconnects.has(connectionId),
  );
}

const openConnection = (id: string) => useConnectionsStore.getState().byId[id];
const switchingDatabase = (id: string) =>
  useDatabaseSwitchStore.getState().pending[id] !== undefined;
const changingEncoding = (id: string) =>
  useConnectionSessionChanges.getState().pending.get(id) === "encoding";

/** Best effort: closes a session we opened but will not use. */
function release(connectionId: string): void {
  ipc.connections.disconnect(connectionId).catch(() => undefined);
}

const DIFFERENT_SOURCE = "RECONNECT_SOURCE_CHANGED";
const UNKNOWN_SOURCE = "RECONNECT_SOURCE_UNVERIFIED";

function reconnectErrorMessage(error: IpcError): string {
  if (error.code === DIFFERENT_SOURCE)
    return "The connection settings changed. Create a separate connection to use the new settings while keeping this workspace open.";
  if (error.code === UNKNOWN_SOURCE || error.code === "NOT_CONNECTED")
    return "Tabler could not verify the original connection. Review this workspace before closing it and opening the profile again.";
  return error.message;
}

/** How many SQL editor tabs of the connection are executing a statement or an explain right now. */
function runningQueryCount(connectionId: string): number {
  return retainedTabs(useTabsStore.getState()).filter(
    (t) => t.kind === "query" && t.connectionId === connectionId && isBusy(getQueryTab(t.id)),
  ).length;
}

async function runReconnect(
  connectionId: string,
  qc: QueryClient,
  force: boolean,
): Promise<ReconnectOutcome> {
  const conn = openConnection(connectionId);
  if (!conn || useConnectionsStore.getState().disconnecting.includes(connectionId)) return "failed";
  if (blockWhileCommitting(connectionId)) return "failed";
  const { name, profileId } = conn.info;
  const id = statusToastId(profileId);
  if (switchingDatabase(connectionId) || conn.switchingDatabase) {
    if (force) toast.message("Wait for the database switch to finish", { id });
    return "failed";
  }
  if (changingEncoding(connectionId)) {
    if (force) toast.message("Wait for the encoding change to finish", { id });
    return "failed";
  }
  // A forced reconnect of a healthy session leaves its status alone until the new one is open
  // (the status pill shows the attempt): a failure then keeps the old session exactly as it was.
  const changedStatus = !(force && conn.status === "connected");
  const restoreStatus = (status = conn.status, message = conn.message) => {
    if (changedStatus && openConnection(connectionId)?.status === "reconnecting")
      useConnectionsStore.getState().setStatus(connectionId, status, message);
  };
  let targetChanged = false;
  const stopWatching = useConnectionsStore.subscribe(({ byId, disconnecting }) => {
    const live = byId[connectionId];
    if (
      !sameConnectionTarget(conn, live) ||
      live.switchingDatabase ||
      disconnecting.includes(connectionId)
    ) {
      targetChanged = true;
    }
  });
  let encodingChangeStarted = false;
  const stopWatchingEncoding = useConnectionSessionChanges.subscribe(({ pending }) => {
    // Encoding can replace the session without changing its ID or database.
    if (pending.get(connectionId) === "encoding") encodingChangeStarted = true;
  });
  const stillCurrent = () => {
    const latest = openConnection(connectionId);
    if (!latest || useConnectionsStore.getState().disconnecting.includes(connectionId))
      return false;
    const destinationChanged = !sameConnectionTarget(conn, latest);
    if (
      !targetChanged &&
      !destinationChanged &&
      !latest.switchingDatabase &&
      !switchingDatabase(connectionId) &&
      !encodingChangeStarted
    )
      return true;
    if (destinationChanged) restoreStatus("connected", null);
    else restoreStatus();
    if (force) {
      toast.message(
        encodingChangeStarted
          ? "Reconnect stopped for an encoding change"
          : "Reconnect stopped for a database switch",
        { id },
      );
    }
    return false;
  };
  if (changedStatus) {
    useConnectionsStore.getState().setStatus(connectionId, "reconnecting", conn.message);
  }
  /** A session opened here that has not been handed to the store yet. */
  let opened: string | null = null;
  try {
    if (!force) {
      const status = await pingWithDeadline(ipc.connections.ping(connectionId)).catch(
        (): ConnStatus => "lost",
      );
      if (!stillCurrent()) return "failed";
      if (status === "connected") {
        useConnectionsStore.getState().setStatus(connectionId, "connected", null);
        refetchFailed(qc, connectionId);
        toast.success(`Reconnected to ${name}`, { id });
        return "alive";
      }
    }
    if (!stillCurrent()) return "failed";
    const database = conn.info.currentDatabase;
    // The backend checks the captured source before sending credentials or running startup SQL.
    const fresh = await ipc.connections.connect(profileId, undefined, database, connectionId);
    opened = fresh.connectionId;
    const sameSource = await ipc.connections.sameSource(connectionId, opened).catch(() => null);
    if (!stillCurrent()) {
      release(opened);
      return "failed";
    }
    if (sameSource !== true) {
      throw new IpcError({
        code: sameSource === false ? DIFFERENT_SOURCE : UNKNOWN_SOURCE,
        message: "The replacement session could not be verified against this workspace",
      });
    }
    // A server-only workspace stays unselected after a maintenance login. A file session
    // opens the catalog of its configured file, including when an earlier UI left it unselected.
    const info =
      database === null &&
      DESCRIPTORS[fresh.driver].location !== "file" &&
      capsOf(fresh).namespaces.databases
        ? { ...fresh, currentDatabase: null }
        : fresh;
    // Only replacing the session stops the old queries. A successful ping keeps them running.
    const stopped = info.connectionId === connectionId ? 0 : runningQueryCount(connectionId);
    // `migrateConnection` also releases the old session on the server.
    if (!migrateConnection(connectionId, info, qc, true)) {
      restoreStatus();
      release(fresh.connectionId);
      return "failed";
    }
    opened = null;
    const kept = "Opened a new session; your tabs were kept.";
    toast.success(`Reconnected to ${name}`, {
      id,
      description:
        stopped > 0
          ? `${kept} ${stopped === 1 ? "The query that was running was" : `${stopped} running queries were`} stopped.`
          : kept,
    });
    return "reconnected";
  } catch (err) {
    if (opened) release(opened);
    if (!stillCurrent()) return "failed";
    const error = toIpcError(err);
    if (error.code === "CANCELLED") {
      restoreStatus();
      return "cancelled";
    }
    const message = reconnectErrorMessage(error);
    // A forced reconnect of a healthy session never touched its status: the old session stays as
    // it was (whatever the keepalive made of it meanwhile) and only the toast reports the failure.
    if (changedStatus) useConnectionsStore.getState().setStatus(connectionId, "lost", message);
    toast.error(`Could not reconnect to ${name}`, { id, description: message });
    return "failed";
  } finally {
    stopWatchingEncoding();
    stopWatching();
  }
}

export interface ReconnectOptions {
  /**
   * Force reconnect (⇧⌘R, Connection ▸ Reconnect): skip the ping and the "still alive" shortcut,
   * attempt to open a replacement for the current source and move the tabs onto it. A failed
   * forced reconnect leaves the old session as it was.
   */
  force?: boolean;
}

/**
 * Banner "Reconnect": a ping first (the server may simply be back), otherwise a fresh connection
 * from the same verified source directly on the current database, where the open tabs can follow.
 * With `force` the ping is skipped and a replacement session is attempted (see
 * `ReconnectOptions`). Calls for a connection that is already reconnecting share the attempt in
 * flight.
 */
export function reconnectConnection(
  connectionId: string,
  qc: QueryClient,
  options: ReconnectOptions = {},
): Promise<ReconnectOutcome> {
  const running = reconnects.get(connectionId);
  if (running) return running;
  const attempt = runReconnect(connectionId, qc, options.force === true).finally(() => {
    reconnects.delete(connectionId);
    notifyReconnects();
  });
  reconnects.set(connectionId, attempt);
  notifyReconnects();
  return attempt;
}

/** The dialog asks its workspace to recover this exact session or verify a replacement for it. */
export async function reconnectPinnedConnection(
  target: OpenConnection,
  qc: QueryClient,
  checkOnly = false,
): Promise<boolean> {
  if (checkOnly) return checkPinnedConnection(target, qc);
  const { connectionId } = target.info;
  const { byId, disconnecting } = useConnectionsStore.getState();
  const live = byId[connectionId];
  if (
    !sameConnectionTarget(target, live) ||
    live.switchingDatabase ||
    disconnecting.includes(connectionId)
  )
    return false;
  if (live.status === "connected") return true;
  if (live.status !== "lost" && live.status !== "reconnecting") return false;
  const outcome = await reconnectConnection(connectionId, qc);
  return outcome === "alive" || outcome === "reconnected";
}

// ---- auto-reconnect when the app becomes active ------------------------------------------------

/** A connection is checked / reconnected automatically at most this often. */
export const AUTO_RECONNECT_INTERVAL_MS = 15_000;

type ActivationTarget = Pick<Window, "addEventListener" | "removeEventListener">;

export interface AutoReconnectOptions {
  /** The open connections and their status. */
  connections: () => ReadonlyArray<{ id: string; status: ConnStatus }>;
  /** A connected connection's health check (rejects or answers non-"connected" when it is gone). */
  ping: (connectionId: string) => Promise<ConnStatus>;
  reconnect: (connectionId: string) => Promise<unknown>;
  /** Whether a reconnect of this connection is already running. */
  busy?: (connectionId: string) => boolean;
  /** An existing reconnect started outside the automatic check. */
  pendingReconnect?: (connectionId: string) => Promise<unknown> | undefined;
  target?: ActivationTarget;
  doc?: VisibilityDoc;
  intervalMs?: number;
  now?: () => number;
}

/**
 * TablePlus b308: lost connections reconnect by themselves when the app becomes active (the
 * window gains focus or becomes visible) and when the network comes back (`online`). Connected
 * ones are pinged then, and reconnected right away when the ping fails (a Mac back from sleep).
 * Focus and visibility events are throttled per connection. Network return gives lost sessions
 * another chance even if they were checked just before. Returns a stop function.
 */
export function startAutoReconnect(opts: AutoReconnectOptions): () => void {
  const target = opts.target ?? window;
  const doc = opts.doc ?? document;
  const intervalMs = opts.intervalMs ?? AUTO_RECONNECT_INTERVAL_MS;
  const now = opts.now ?? Date.now;
  const last = new Map<string, number>();
  const checking = new Set<string>();
  const retryAfterNetworkReturn = new Set<string>();
  let stopped = false;

  const due = (id: string) => {
    const at = last.get(id);
    if (at !== undefined && now() - at < intervalMs) return false;
    last.set(id, now());
    return true;
  };
  const reconnect = (id: string) => {
    if (stopped || opts.busy?.(id)) return;
    return opts.reconnect(id).catch(() => undefined);
  };
  const watch = (id: string, attempt: Promise<unknown> | undefined) => {
    const settled = (outcome: unknown) => {
      checking.delete(id);
      if (!retryAfterNetworkReturn.delete(id) || stopped || outcome === "cancelled") return;
      const live = opts.connections().find((connection) => connection.id === id);
      if (live?.status === "lost") {
        last.delete(id);
        check(id, live.status);
      }
    };
    void Promise.resolve(attempt).then(settled, () => settled(undefined));
  };
  const check = (id: string, status: ConnStatus) => {
    if (
      stopped ||
      (status !== "lost" && status !== "connected") ||
      checking.has(id) ||
      opts.busy?.(id) ||
      !due(id)
    )
      return;
    checking.add(id);
    const attempt =
      status === "lost"
        ? reconnect(id)
        : opts.ping(id).then(
            (result) => (result !== "connected" ? reconnect(id) : undefined),
            () => reconnect(id),
          );
    watch(id, attempt);
  };
  const activate = () => {
    for (const { id, status } of opts.connections()) check(id, status);
  };
  const onOnline = () => {
    for (const { id, status } of opts.connections()) {
      if (checking.has(id)) {
        retryAfterNetworkReturn.add(id);
        continue;
      }
      const pending = opts.pendingReconnect?.(id);
      if (pending) {
        checking.add(id);
        retryAfterNetworkReturn.add(id);
        watch(id, pending);
        continue;
      }
      last.delete(id);
      check(id, status);
    }
  };
  const onVisibility = () => {
    if (doc.visibilityState === "visible") activate();
  };
  target.addEventListener("focus", activate);
  target.addEventListener("online", onOnline);
  doc.addEventListener("visibilitychange", onVisibility);
  return () => {
    stopped = true;
    target.removeEventListener("focus", activate);
    target.removeEventListener("online", onOnline);
    doc.removeEventListener("visibilitychange", onVisibility);
  };
}

/** Keeps the connections store in sync with backend status events and runs the keepalive. Mount once. */
export function useConnectionEvents(): void {
  const qc = useQueryClient();
  const activeId = useConnectionsStore((s) => s.activeId);
  // ⇧⌘R / Connection ▸ Reconnect: a FORCED reconnect of the active connection (a new session even
  // when the old one still answers a ping). Registered here, not in the banner, so it also works
  // on the connection manager while a connection is open.
  const forceReconnect = useMemo(
    () => (activeId ? () => void reconnectConnection(activeId, qc, { force: true }) : null),
    [activeId, qc],
  );
  useAction("connection.reconnect", forceReconnect);
  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listenEvent("connection:status", (e) =>
      applyStatus(e.connectionId, e.status, e.message, qc),
    ).then((u) => {
      if (cancelled) u();
      else unlisten = u;
    });
    return () => {
      cancelled = true;
      unlisten?.();
    };
  }, [qc]);

  useProfileChanges();

  useEffect(() => {
    let unlisten: (() => void) | undefined;
    let cancelled = false;
    void listenEvent("tunnel:status", applyTunnelStatus).then((u) => {
      if (cancelled) u();
      else unlisten = u;
    });
    return () => {
      cancelled = true;
      unlisten?.();
      resetTunnelState();
    };
  }, []);

  useEffect(
    () =>
      startKeepalive({
        ping: (id) => ipc.connections.ping(id),
        connectionIds: healthCheckTargets,
        onResult: (id, status, error) => onPingResult(qc, id, status, error),
      }),
    [qc],
  );

  useEffect(() => {
    let stopped = false;
    const probe = createFailureProbe({
      ping: (id) => ipc.connections.ping(id),
      status: (id) => useConnectionsStore.getState().byId[id]?.status,
      onResult: (id, status, error) => {
        if (!stopped) onPingResult(qc, id, status, error);
      },
    });
    const unsubscribe = onConnectionFailure((id) => void probe(id));
    return () => {
      stopped = true;
      unsubscribe();
    };
  }, [qc]);

  useEffect(
    () =>
      startAutoReconnect({
        connections: () => {
          const { order, byId, disconnecting } = useConnectionsStore.getState();
          return order
            .filter((id) => !disconnecting.includes(id))
            .map((id) => ({ id, status: byId[id]?.status ?? "disconnected" }));
        },
        ping: (id) => pingWithDeadline(ipc.connections.ping(id)),
        reconnect: (id) => reconnectConnection(id, qc),
        busy: (id) => isReconnecting(id) || isCommitting(id),
        pendingReconnect: (id) => reconnects.get(id),
      }),
    [qc],
  );
}
