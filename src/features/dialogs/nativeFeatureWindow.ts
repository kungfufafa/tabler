import type { WebviewWindow as TauriWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { Window as TauriWindow } from "@tauri-apps/api/window";
import { isTauri } from "@/lib/ipc/transport";
import { isWindows, windowsChrome } from "@/lib/platform";
import { FEATURE_WINDOW_PREFIX } from "@/lib/windowKind";
import {
  sameConnectionDestination,
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";
import { fitNativeModalToWorkArea } from "./nativeModalLayout";
import {
  acquireNativeModalTurn,
  discardPendingNativeModal,
  waitForNativeModalStartup,
} from "./nativeModalQueue";
import {
  disableNativeOwnerInput,
  nativeWindowHasFocus,
  restoreNativeOwnerFocus,
  restoreNativeOwnerInput,
  retireNativeModal,
  verifyPreviousNativeModal,
  waitForNativeOwnerInput,
} from "./nativeOwnerFocus";

const CHANNEL_PREFIX = "tabler.native-feature.";
const STARTUP_TIMEOUT_MS = 10_000;
const OWNER_FRAGMENTS = { sync: "sync-workspace", connection: "feature-connection" } as const;
type OwnerScope = keyof typeof OWNER_FRAGMENTS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export const NATIVE_FEATURE_OWNER_TIMEOUT_MS = 5000;
// Leave time for a ping, the profile's maximum 300 s connect timeout, and source verification.
export const NATIVE_CONNECTION_CHECK_TIMEOUT_MS = 330_000;

/** The feature's guarded close, with a callback for refusing an app-wide quit. */
export type NativeFeatureClose = (onVeto?: () => void) => void;

export type NativeFeatureWindowSpec = {
  feature: "csv-import" | "diagram" | "sync" | "sync-schedules" | "sql-viewer";
  title: string;
  payload: unknown;
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
  resizable?: boolean;
  maximizable?: boolean;
};

export type DiagramOpenTableRequest = {
  kind: "open-table";
  connectionId: string;
  database: string | null;
  schema: string;
  name: string;
  view: "table" | "structure";
};

type FeatureAddress = { label: string; rendererId?: string; revision?: number };

type FeaturePayload =
  | { type: "hello" }
  | { type: "open"; spec: NativeFeatureWindowSpec; connection?: OpenConnection | null }
  | { type: "connection"; connectionId: string; connection: OpenConnection | null }
  | {
      type: "connection-replaced";
      revision: number;
      previousId: string;
      connection: OpenConnection;
    }
  | { type: "ready" }
  | { type: "active" }
  | { type: "result"; result: unknown }
  | { type: "owner-request"; requestId: string; request: unknown }
  | { type: "owner-reply"; requestId: string; ok: true; value: unknown }
  | { type: "owner-reply"; requestId: string; ok: false; error: string };

export type NativeFeatureWindowMessage = FeatureAddress & FeaturePayload;

/** The request pins one target. Its snapshot is used to identify it, even during delayed opens. */
export function nativeFeatureConnection(spec: NativeFeatureWindowSpec): OpenConnection | null {
  if (spec.feature !== "csv-import" && spec.feature !== "diagram") return null;
  const payload = spec.payload as {
    connection?: OpenConnection;
    request?: { connectionId?: string };
  } | null;
  const connection = payload?.connection;
  const id = payload?.request?.connectionId;
  return typeof id === "string" && connection?.info?.connectionId === id ? connection : null;
}

/** Compare the source of an already verified handoff without requiring the original ID. */
export function matchesFeatureReplacement(
  original: OpenConnection,
  replacement: OpenConnection | undefined,
): replacement is OpenConnection {
  return (
    sameConnectionDestination(original, replacement) &&
    typeof replacement.info.connectionId === "string" &&
    replacement.info.connectionId !== original.info.connectionId &&
    replacement.status === "connected" &&
    !replacement.switchingDatabase
  );
}

function retargetFeatureSpec(spec: NativeFeatureWindowSpec, connection: OpenConnection) {
  const payload = spec.payload as { request: { connectionId: string } };
  return {
    ...spec,
    payload: {
      ...payload,
      connection,
      request: { ...payload.request, connectionId: connection.info.connectionId },
    },
  };
}

export function nativeFeatureChannelName(label: string, workspaceToken?: string | null): string {
  return workspaceToken
    ? `${CHANNEL_PREFIX}${label}.${workspaceToken}`
    : `${CHANNEL_PREFIX}${label}`;
}

/** The private channel capability stays in the child URL fragment. */
export function nativeFeatureOwnerCapability(
  hash: string,
): { scope: OwnerScope; token: string } | null {
  const fragment = new URLSearchParams(hash.slice(1));
  const sync = fragment.getAll(OWNER_FRAGMENTS.sync);
  const connection = fragment.getAll(OWNER_FRAGMENTS.connection);
  if (!sync.length && !connection.length) return null;
  const scope = sync.length ? "sync" : "connection";
  const token = (sync[0] ?? connection[0])!;
  if (sync.length + connection.length !== 1 || !UUID.test(token)) {
    throw new Error(
      scope === "sync" ? "This Sync window has expired." : "This window has expired.",
    );
  }
  return { scope, token };
}

const workspaceName = (scope: OwnerScope) =>
  scope === "sync" ? "The Sync workspace" : "The workspace";

function isCheckConnectionRequest(request: unknown): boolean {
  return (
    typeof request === "object" &&
    request !== null &&
    !Array.isArray(request) &&
    "kind" in request &&
    request.kind === "check-connection" &&
    Object.keys(request).length === 1 &&
    Object.hasOwn(request, "kind")
  );
}

export function isDiagramOpenTableRequest(request: unknown): request is DiagramOpenTableRequest {
  return (
    typeof request === "object" &&
    request !== null &&
    !Array.isArray(request) &&
    Object.keys(request).length === 6 &&
    "kind" in request &&
    request.kind === "open-table" &&
    "connectionId" in request &&
    typeof request.connectionId === "string" &&
    "database" in request &&
    (typeof request.database === "string" || request.database === null) &&
    "schema" in request &&
    typeof request.schema === "string" &&
    "name" in request &&
    typeof request.name === "string" &&
    "view" in request &&
    (request.view === "table" || request.view === "structure")
  );
}

export function createNativeFeatureOwnerClient(
  channel: BroadcastChannel,
  address: FeatureAddress,
  scope: OwnerScope,
) {
  const pending = new Map<
    string,
    { revision?: number; resolve: (value: unknown) => void; reject: (reason: unknown) => void }
  >();
  const name = workspaceName(scope);
  let active = false;
  let revision: number | undefined;
  return {
    activate: () => {
      active = true;
    },
    setRevision: (next: number) => {
      revision = next;
    },
    close: () => {
      active = false;
      for (const waiter of pending.values()) waiter.reject(new Error(`${name} closed.`));
    },
    receive: (message: NativeFeatureWindowMessage) => {
      if (
        message.type !== "owner-reply" ||
        message.label !== address.label ||
        message.rendererId !== address.rendererId
      )
        return;
      const waiter = pending.get(message.requestId);
      if (!waiter || (scope === "connection" && message.revision !== waiter.revision)) return;
      if (message.ok === true && "value" in message) waiter.resolve(message.value);
      else if (message.ok === false && typeof message.error === "string")
        waiter.reject(new Error(message.error));
      else waiter.reject(new Error(`${name} returned an invalid reply.`));
    },
    request: (request: unknown, signal?: AbortSignal): Promise<unknown> =>
      new Promise((resolve, reject) => {
        if (signal?.aborted) {
          reject(signal.reason);
          return;
        }
        if (!active) {
          reject(new Error(`${name} is unavailable.`));
          return;
        }
        const requestId = crypto.randomUUID();
        const timeout =
          scope === "connection" && isCheckConnectionRequest(request)
            ? NATIVE_CONNECTION_CHECK_TIMEOUT_MS
            : NATIVE_FEATURE_OWNER_TIMEOUT_MS;
        const cleanup = () => {
          clearTimeout(timer);
          signal?.removeEventListener("abort", abort);
          pending.delete(requestId);
        };
        const fail = (reason: unknown) => {
          cleanup();
          reject(reason);
        };
        const abort = () => fail(signal?.reason);
        const timer = setTimeout(() => fail(new Error(`${name} did not respond.`)), timeout);
        pending.set(requestId, {
          revision,
          resolve: (value) => {
            cleanup();
            resolve(value);
          },
          reject: fail,
        });
        signal?.addEventListener("abort", abort, { once: true });
        try {
          channel.postMessage({
            ...address,
            type: "owner-request",
            ...(revision !== undefined && { revision }),
            requestId,
            request,
          } satisfies NativeFeatureWindowMessage);
        } catch (error) {
          fail(error);
        }
      }),
  };
}

export function supportsNativeFeatureWindows(): boolean {
  return isTauri() && windowsChrome;
}

/** Opens a full React feature surface in an owned Windows/Linux WebView window. */
export async function openNativeFeatureWindow(
  spec: NativeFeatureWindowSpec,
  signal?: AbortSignal,
  handleOwnerRequest?: (request: unknown) => Promise<unknown>,
  checkConnection?: (target: OpenConnection) => Promise<boolean>,
): Promise<unknown | null> {
  if (!supportsNativeFeatureWindows()) throw new Error("Native feature windows are unavailable");
  if (signal?.aborted) return null;

  const [{ getCurrentWindow, getAllWindows }, { WebviewWindow }] = await Promise.all([
    import("@tauri-apps/api/window"),
    import("@tauri-apps/api/webviewWindow"),
  ]);
  if (signal?.aborted) return null;

  const owner = getCurrentWindow();
  const releaseTurn = await acquireNativeModalTurn(owner.label, signal);
  if (!releaseTurn) return null;
  try {
    await verifyPreviousNativeModal(owner.label, getAllWindows);
    if (!(await waitForNativeOwnerInput(owner, () => !signal?.aborted))) return null;
    if (signal?.aborted) return null;
    return await showNativeFeatureWindow(
      spec,
      signal,
      handleOwnerRequest,
      checkConnection,
      owner,
      WebviewWindow,
      getAllWindows,
    );
  } finally {
    releaseTurn();
  }
}

async function showNativeFeatureWindow(
  spec: NativeFeatureWindowSpec,
  signal: AbortSignal | undefined,
  handleOwnerRequest: ((request: unknown) => Promise<unknown>) | undefined,
  checkConnection: ((target: OpenConnection) => Promise<boolean>) | undefined,
  owner: TauriWindow,
  WebviewWindow: typeof TauriWebviewWindow,
  getAllWindows: () => Promise<TauriWindow[]>,
): Promise<unknown | null> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const label = `${FEATURE_WINDOW_PREFIX}${suffix}`;
  const url = new URL(window.location.href);
  url.searchParams.set("view", "feature-window");
  const openingTarget = nativeFeatureConnection(spec);
  const scope =
    spec.feature === "sync" ? "sync" : openingTarget && checkConnection ? "connection" : null;
  const workspaceToken = scope ? crypto.randomUUID() : null;
  if (scope && workspaceToken) {
    url.hash = new URLSearchParams({ [OWNER_FRAGMENTS[scope]]: workspaceToken }).toString();
  } else {
    const fragment = new URLSearchParams(url.hash.slice(1));
    if (fragment.has(OWNER_FRAGMENTS.sync) || fragment.has(OWNER_FRAGMENTS.connection)) {
      fragment.delete(OWNER_FRAGMENTS.sync);
      fragment.delete(OWNER_FRAGMENTS.connection);
      url.hash = fragment.toString();
    }
  }
  const channel = new BroadcastChannel(nativeFeatureChannelName(label, workspaceToken));

  let readyResolve!: () => void;
  let resultResolve!: (result: unknown | null) => void;
  let settled = false;
  let disabled = false;
  let showRequested = false;
  let childCompleted = false;
  let destroyedTimer: ReturnType<typeof setTimeout> | null = null;
  let child: TauriWebviewWindow | null = null;
  let pendingCreation: Promise<void> | undefined;
  let rendererId: string | undefined;
  let ownerActive = false;
  let checkingConnection = false;
  let diagramNavigation: "pending" | "accepted" | null = null;
  let destroyed = false;
  let confirmDestroyed!: (seen: true) => void;
  const nativeDestroyed = new Promise<true>((resolve) => (confirmDestroyed = resolve));
  let sentOpen = false;
  let revision = 0;
  let target = openingTarget;
  const initialState = useConnectionsStore.getState();
  const initial =
    target && !initialState.disconnecting.includes(target.info.connectionId)
      ? initialState.byId[target.info.connectionId]
      : undefined;
  let connection = target && sameConnectionTarget(target, initial) ? initial : null;
  const address = (): FeatureAddress => ({
    label,
    ...(rendererId && { rendererId }),
    ...(scope === "connection" && { revision }),
  });
  const stopMirroring =
    target &&
    useConnectionsStore.subscribe(({ byId, disconnecting, verifiedReplacement }, previous) => {
      // Disconnect, removal or a different database ends this opening. A new opening picks a target.
      if (!target || !connection || settled || destroyed) return;
      const { connectionId } = target.info;
      if (
        scope === "connection" &&
        verifiedReplacement &&
        verifiedReplacement !== previous.verifiedReplacement &&
        verifiedReplacement.previousId === connectionId &&
        !disconnecting.includes(connectionId) &&
        !disconnecting.includes(verifiedReplacement.connectionId) &&
        !byId[connectionId]
      ) {
        const replacement = byId[verifiedReplacement.connectionId];
        if (matchesFeatureReplacement(target, replacement)) {
          target = replacement;
          connection = replacement;
          revision++;
          if (sentOpen)
            channel.postMessage({
              ...address(),
              type: "connection-replaced",
              revision,
              previousId: connectionId,
              connection,
            } satisfies NativeFeatureWindowMessage);
          return;
        }
      }
      const next = disconnecting.includes(connectionId) ? undefined : byId[connectionId];
      if (next === connection) return;
      connection = sameConnectionTarget(target, next) ? next : null;
      if (sentOpen)
        channel.postMessage({
          ...address(),
          type: "connection",
          connectionId,
          connection,
        } satisfies NativeFeatureWindowMessage);
    });
  const handledRequests = new Set<string>();
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    stopMirroring?.();
    if (destroyedTimer) clearTimeout(destroyedTimer);
    channel.close();
  };
  const finish = (result: unknown | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    resultResolve(result);
  };
  const onAbort = () => finish(null);

  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const result = new Promise<unknown | null>((resolve) => {
    resultResolve = resolve;
  });
  channel.addEventListener("message", (event: MessageEvent<NativeFeatureWindowMessage>) => {
    const message = event.data;
    if (settled || !message || message.label !== label) return;
    if (workspaceToken) {
      if (typeof message.rendererId !== "string" || !UUID.test(message.rendererId)) return;
      if (message.type === "hello") {
        if (rendererId && rendererId !== message.rendererId) {
          onAbort();
          return;
        }
        rendererId = message.rendererId;
      }
      if (message.rendererId !== rendererId) return;
    }
    if (message.type === "hello") {
      sentOpen = true;
      channel.postMessage({
        ...address(),
        type: "open",
        spec: target && target !== openingTarget ? retargetFeatureSpec(spec, target) : spec,
        ...(target && { connection }),
      } satisfies NativeFeatureWindowMessage);
    } else if (message.type === "ready") {
      readyResolve();
    } else if (message.type === "result") {
      const unavailable =
        target && (connection?.status !== "connected" || connection.switchingDatabase);
      const result = message.result;
      const outdated =
        scope === "connection" &&
        result != null &&
        (message.revision !== revision ||
          typeof result !== "object" ||
          !("connectionId" in result) ||
          result.connectionId !== target?.info.connectionId);
      childCompleted =
        Object.hasOwn(message, "result") &&
        !unavailable &&
        !outdated &&
        (scope !== "connection" || message.revision === revision);
      finish(unavailable || outdated ? null : result);
    } else if (
      message.type === "owner-request" &&
      scope &&
      ownerActive &&
      !destroyed &&
      typeof message.requestId === "string" &&
      UUID.test(message.requestId) &&
      "request" in message &&
      !handledRequests.has(message.requestId)
    ) {
      const { requestId, request } = message;
      handledRequests.add(requestId);
      const check = scope === "connection" && isCheckConnectionRequest(request);
      const openTable =
        scope === "connection" && spec.feature === "diagram" && isDiagramOpenTableRequest(request);
      const admitted = address();
      const checkTarget = check ? connection : null;
      const diagramTarget = openTable ? connection : null;
      if (scope === "connection" && (message.revision !== revision || (!check && !openTable)))
        return;
      if (check) {
        if (checkingConnection || checkTarget?.status !== "lost" || checkTarget.switchingDatabase)
          return;
        checkingConnection = true;
      }
      if (openTable) {
        const requestedSchema = (spec.payload as { request: { schema?: string | null } }).request
          .schema;
        if (
          diagramNavigation ||
          !handleOwnerRequest ||
          diagramTarget?.status !== "connected" ||
          diagramTarget.switchingDatabase ||
          request.connectionId !== diagramTarget.info.connectionId ||
          request.database !== diagramTarget.info.currentDatabase ||
          (requestedSchema != null && requestedSchema !== request.schema)
        )
          return;
        diagramNavigation = "pending";
      }
      const canRespond = () =>
        !settled &&
        !destroyed &&
        (!check || (connection && !connection.switchingDatabase)) &&
        (!openTable ||
          (admitted.revision === revision &&
            diagramTarget &&
            connection?.status === "connected" &&
            !connection.switchingDatabase &&
            sameConnectionTarget(diagramTarget, connection)));
      const reply = (payload: { ok: true; value: unknown } | { ok: false; error: string }) => {
        if (canRespond())
          channel.postMessage({
            ...admitted,
            type: "owner-reply",
            requestId,
            ...payload,
          } satisfies NativeFeatureWindowMessage);
      };
      void Promise.resolve()
        .then(() => {
          if (!canRespond()) throw new Error(`${workspaceName(scope)} is unavailable.`);
          if (checkTarget && checkConnection) {
            return admitted.revision === revision ? checkConnection(checkTarget) : false;
          }
          if (handleOwnerRequest) return handleOwnerRequest(request);
          throw new Error(`${workspaceName(scope)} is unavailable.`);
        })
        .then((value) => {
          if (openTable && value === true) diagramNavigation = "accepted";
          reply({ ok: true, value });
        })
        .catch((error: unknown) =>
          reply({
            ok: false,
            error:
              error instanceof Error ? error.message : `${workspaceName(scope)} request failed.`,
          }),
        )
        .finally(() => {
          if (check) checkingConnection = false;
          if (openTable && diagramNavigation === "pending") diagramNavigation = null;
        });
    }
  });
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    const size = {
      width: spec.width,
      height: spec.height,
      minWidth: spec.minWidth ?? 560,
      minHeight: spec.minHeight ?? 360,
    };
    child = new WebviewWindow(label, {
      url: url.href,
      title: spec.title,
      ...size,
      center: true,
      preventOverflow: isWindows,
      parent: owner,
      resizable: spec.resizable ?? true,
      minimizable: false,
      maximizable: spec.maximizable ?? false,
      decorations: true,
      skipTaskbar: true,
      visible: false,
      focus: false,
    });
    const created = new Promise<void>((resolve, reject) => {
      void child!.once("tauri://created", () => resolve()).catch(reject);
      void child!.once("tauri://error", (event) => reject(event.payload)).catch(reject);
    });
    void child
      .once("tauri://destroyed", () => {
        destroyed = true;
        confirmDestroyed(true);
        if (!settled) destroyedTimer = setTimeout(() => finish(null), 250);
      })
      .catch(() => undefined);

    pendingCreation = created;
    const didCreate = await waitForNativeModalStartup(
      created,
      result,
      STARTUP_TIMEOUT_MS,
      "Native feature window was not created",
    );
    if (didCreate) pendingCreation = undefined;
    if (!didCreate || settled) return await result;
    const hiddenChild = child;
    const didReady = await waitForNativeModalStartup(
      ready.then(() => fitNativeModalToWorkArea(hiddenChild, size, () => !settled && !destroyed)),
      result,
      STARTUP_TIMEOUT_MS,
      "Native feature window did not become ready",
    );
    if (!didReady || settled) return await result;
    disabled = await disableNativeOwnerInput(owner, () => !settled && !destroyed);
    if (settled || destroyed) return await result;
    showRequested = true;
    const windowToShow = child;
    // A late Show reply is harmless if the feature window is already visible.
    await waitForNativeModalStartup(
      windowToShow.show(),
      result,
      STARTUP_TIMEOUT_MS,
      "Native feature window was not shown",
      () => windowToShow.isVisible(),
    );
    // A visible child can use its workspace while native focus activation is pending.
    if (!settled && !destroyed) void child.setFocus().catch(() => undefined);
    if (workspaceToken && rendererId && !settled && !destroyed) {
      ownerActive = true;
      channel.postMessage({
        ...address(),
        type: "active",
      } satisfies NativeFeatureWindowMessage);
    }
    return await result;
  } catch (error) {
    if (settled) return await result;
    throw error;
  } finally {
    if (!settled) {
      settled = true;
      cleanup();
    }
    const isCurrent = () => {
      if (signal?.aborted) return false;
      if (!target) return true;
      const live = useConnectionsStore.getState().byId[target.info.connectionId];
      return (
        sameConnectionTarget(target, live) && live.status === "connected" && !live.switchingDatabase
      );
    };
    const childHadFocus =
      childCompleted &&
      showRequested &&
      disabled &&
      child &&
      !destroyed &&
      isCurrent() &&
      (await nativeWindowHasFocus(child));
    let retired = destroyed;
    if (child && !destroyed) {
      if (pendingCreation) {
        discardPendingNativeModal(child, pendingCreation, () => destroyed);
      } else {
        retired = await retireNativeModal(owner.label, child, nativeDestroyed, getAllWindows);
      }
    }
    if (disabled) {
      const enabled = await restoreNativeOwnerInput(owner, getAllWindows);
      if (enabled && (retired || destroyed) && childHadFocus)
        await restoreNativeOwnerFocus(owner, label, getAllWindows, isCurrent);
    }
  }
}
