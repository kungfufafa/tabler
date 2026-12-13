import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { AppearanceHost } from "@/features/appearance";
import { useProfileChanges } from "@/features/connections/useConnections";
import { DiagramDialog } from "@/features/diagram/DiagramDialog";
import type { DiagramRequest } from "@/features/diagram/store";
import { CsvImportWizard } from "@/features/import/CsvImportWizard";
import type { ImportRequest } from "@/features/import/store";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { LockHost } from "@/features/lock/LockHost";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";
import {
  createNativeFeatureOwnerClient,
  matchesFeatureReplacement,
  nativeFeatureChannelName,
  nativeFeatureConnection,
  nativeFeatureOwnerCapability,
  type DiagramOpenTableRequest,
  type NativeFeatureClose,
  type NativeFeatureWindowMessage,
  type NativeFeatureWindowSpec,
} from "./nativeFeatureWindow";
import { SyncDialog } from "@/features/backup/SyncDialog";
import { restoreWorkspaceClient } from "@/features/backup/restoreWorkspaceBridge";
import { SyncSchedulesDialog } from "@/features/backup/SyncScheduleDialogs";
import { LargeFileDialog } from "@/features/editor/LargeFileDialog";
import {
  hydrateStandaloneSqlViewer,
  StandaloneSqlViewerWindow,
  type StandaloneSqlViewerPayload,
} from "@/features/sqlviewer/StandaloneSqlViewerWindow";
import type {
  ScheduledSyncOutcome,
  ScheduledSyncRequest,
  SyncSchedule,
} from "@/features/backup/syncSchedule";
import { useSyncScheduleStore } from "@/features/backup/syncScheduleStore";
import { ipc, type TableRef } from "@/lib/ipc";
import { listenForQuitRequests } from "@/lib/ipc/events";
import { currentWindowLabel, FEATURE_WINDOW_PREFIX } from "@/lib/windowKind";
import {
  sameConnectionTarget,
  useConnectionsStore,
  type OpenConnection,
} from "@/stores/connections";

type DiagramPayload = { request: DiagramRequest; connection: OpenConnection };
type CsvPayload = { request: ImportRequest; path: string; connection: OpenConnection };
type SyncPayload = {
  initialProfileId: string | null;
  initialSourceDatabase?: string | null;
  scheduledSync: ScheduledSyncRequest | null;
  reviewSchedule?: SyncSchedule | null;
};
type SyncResult =
  | { kind: "closed" }
  | { kind: "run-now"; schedule: SyncSchedule }
  | { kind: "review-schedule"; scheduleId: string }
  | { kind: "scheduled-complete"; request: ScheduledSyncRequest; outcome: ScheduledSyncOutcome };

export function NativeFeatureWindowShell() {
  const [spec, setSpec] = useState<NativeFeatureWindowSpec | null>(null);
  const [session, setSession] = useState<{ connectionId: string; revision?: number } | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [surfaceReady, setSurfaceReady] = useState(false);
  const [activeScope, setActiveScope] = useState<"sync" | "connection" | null>(null);
  const endpoint = useRef<{
    channel: BroadcastChannel;
    address: { label: string; rendererId?: string };
    owner: ReturnType<typeof createNativeFeatureOwnerClient> | null;
    revision?: number;
  } | null>(null);
  const rendererId = useRef<string | null>(null);
  const opened = useRef(false);
  const finished = useRef(false);
  const closeSurface = useRef<NativeFeatureClose | null>(null);
  const quit = useRef<{ attempt: string; requested: boolean } | null>(null);
  useUiStoreFollowsOtherWindows();

  const requestQuitClose = useCallback(() => {
    const pending = quit.current;
    const close = closeSurface.current;
    if (finished.current || !pending || pending.requested || !close) return;
    pending.requested = true;
    close(() => {
      if (quit.current !== pending) return;
      void ipc.windows.cancelQuit(pending.attempt).catch((error: unknown) => {
        console.warn("[native-feature] could not cancel quit", error);
      });
    });
  }, []);

  useEffect(
    () =>
      listenForQuitRequests(
        (attempt) => {
          if (quit.current?.attempt !== attempt) quit.current = { attempt, requested: false };
          requestQuitClose();
        },
        (attempt) => {
          if (quit.current?.attempt === attempt) quit.current = null;
        },
      ),
    [requestQuitClose],
  );

  useEffect(() => {
    const label = currentWindowLabel();
    if (!label?.startsWith(FEATURE_WINDOW_PREFIX)) {
      setFailed("This is not a native feature window.");
      return;
    }
    let capability: ReturnType<typeof nativeFeatureOwnerCapability>;
    let channel: BroadcastChannel;
    try {
      capability = nativeFeatureOwnerCapability(window.location.hash);
      channel = new BroadcastChannel(nativeFeatureChannelName(label, capability?.token));
    } catch {
      setFailed("The window could not contact its workspace.");
      return;
    }
    const address = capability
      ? { label, rendererId: (rendererId.current ??= crypto.randomUUID()) }
      : { label };
    const scope = capability?.scope ?? null;
    const owner = scope ? createNativeFeatureOwnerClient(channel, address, scope) : null;
    const current: NonNullable<typeof endpoint.current> = { channel, address, owner };
    endpoint.current = current;
    let target: OpenConnection | null = null;
    const mirrorConnection = (connection: OpenConnection | null | undefined) => {
      if (!target) return;
      const { connectionId } = target.info;
      if (!sameConnectionTarget(target, connection)) {
        target = null;
        owner?.close();
        setActiveScope(null);
        useConnectionsStore.getState().remove(connectionId);
        return;
      }
      useConnectionsStore.setState((state) => ({
        byId: { ...state.byId, [connectionId]: connection },
        order: state.order.includes(connectionId) ? state.order : [...state.order, connectionId],
        activeId: connectionId,
      }));
    };
    const onMessage = (event: MessageEvent<NativeFeatureWindowMessage>) => {
      const message = event.data;
      if (message?.label !== label || message.rendererId !== address.rendererId) return;
      if (message.type === "owner-reply") {
        owner?.receive(message);
        return;
      }
      if (
        message.type === "active" &&
        scope &&
        owner &&
        opened.current &&
        !finished.current &&
        (scope === "sync" || (target && message.revision === current.revision))
      ) {
        owner.activate();
        setActiveScope(scope);
        return;
      }
      if (message.type === "connection") {
        if (
          !finished.current &&
          message.connectionId === target?.info.connectionId &&
          (scope !== "connection" || message.revision === current.revision)
        )
          mirrorConnection(message.connection);
        return;
      }
      if (message.type === "connection-replaced") {
        if (
          scope !== "connection" ||
          finished.current ||
          !target ||
          current.revision === undefined ||
          message.revision !== current.revision + 1 ||
          message.previousId !== target.info.connectionId ||
          !matchesFeatureReplacement(target, message.connection)
        )
          return;
        const { previousId, connection, revision } = message;
        const { connectionId } = connection.info;
        target = connection;
        current.revision = revision;
        owner?.setRevision(revision);
        useConnectionsStore.setState((state) => {
          const byId = { ...state.byId, [connectionId]: connection };
          delete byId[previousId];
          const order = state.order.map((id) => (id === previousId ? connectionId : id));
          return { byId, order, activeId: connectionId };
        });
        setSession({ connectionId, revision });
        return;
      }
      if (message.type !== "open" || opened.current) return;
      if (!message.spec || (message.spec.feature === "sync") !== (scope === "sync")) {
        setFailed("This Sync window has expired.");
        return;
      }
      target = nativeFeatureConnection(message.spec);
      if (scope === "connection") {
        const revision = message.revision;
        if (
          !target ||
          typeof revision !== "number" ||
          !Number.isSafeInteger(revision) ||
          revision < 0
        ) {
          setFailed("This window has expired.");
          return;
        }
        current.revision = revision;
        owner?.setRevision(revision);
      }
      opened.current = true;
      if (target)
        setSession({ connectionId: target.info.connectionId, revision: current.revision });
      mirrorConnection(message.connection);
      if (message.spec.feature === "sql-viewer") {
        hydrateStandaloneSqlViewer(message.spec.payload as StandaloneSqlViewerPayload);
      }
      setSpec(message.spec);
    };
    channel.addEventListener("message", onMessage);
    channel.postMessage({ ...address, type: "hello" } satisfies NativeFeatureWindowMessage);
    return () => {
      owner?.close();
      channel.removeEventListener("message", onMessage);
      channel.close();
      if (endpoint.current?.channel === channel) endpoint.current = null;
    };
  }, []);

  useEffect(() => {
    if (spec?.feature !== "sync" && spec?.feature !== "sync-schedules") return;
    void useSyncScheduleStore
      .getState()
      .hydrate()
      .catch((error: unknown) => {
        console.warn("[native-feature] could not load Sync schedules", error);
      });
  }, [spec]);

  useEffect(() => {
    const current = endpoint.current;
    if (current && spec && surfaceReady) {
      current.channel.postMessage({
        ...current.address,
        type: "ready",
      } satisfies NativeFeatureWindowMessage);
    }
  }, [spec, surfaceReady]);

  const markSurfaceReady = useCallback(
    (requestClose: NativeFeatureClose) => {
      closeSurface.current = requestClose;
      setSurfaceReady(true);
      requestQuitClose();
    },
    [requestQuitClose],
  );

  const complete = useCallback((result: unknown = null, revision?: number) => {
    const current = endpoint.current;
    if (!current || finished.current) return;
    if ((result !== null || revision !== undefined) && revision !== current.revision) return;
    finished.current = true;
    current.owner?.close();
    current.channel.postMessage({
      ...current.address,
      type: "result",
      ...(current.revision !== undefined && { revision: current.revision }),
      result,
    } satisfies NativeFeatureWindowMessage);
  }, []);

  const requestOwner = useCallback((request: unknown, signal?: AbortSignal) => {
    const owner = endpoint.current?.owner;
    return owner
      ? owner.request(request, signal)
      : Promise.reject(new Error("The Sync workspace is unavailable."));
  }, []);
  const revision = session?.revision;
  const checkConnection = useCallback(async () => {
    const current = endpoint.current;
    if (!current?.owner) throw new Error("The workspace is unavailable.");
    if (revision !== current.revision) throw new Error("The connection changed.");
    const checked = await current.owner.request({ kind: "check-connection" });
    if (typeof checked !== "boolean") throw new Error("The workspace returned an invalid reply.");
    return checked;
  }, [revision]);
  const openDiagramTable = useCallback(
    async (request: DiagramOpenTableRequest, signal: AbortSignal) => {
      const current = endpoint.current;
      if (
        finished.current ||
        !current?.owner ||
        revision === undefined ||
        revision !== current.revision
      )
        return false;
      const opened = await current.owner.request(request, signal);
      if (finished.current || endpoint.current !== current || revision !== current.revision)
        return false;
      if (typeof opened !== "boolean") throw new Error("The workspace returned an invalid reply.");
      return opened;
    },
    [revision],
  );
  const nativeCheck = activeScope === "connection" ? checkConnection : undefined;

  return (
    <main className="bg-background text-foreground h-screen w-screen overflow-hidden">
      <AppearanceHost />
      <LockHost />
      <SafetyHost />
      {spec?.feature === "sql-viewer" && <LargeFileDialog />}
      {spec?.feature === "diagram" ? (
        <DiagramWindow
          spec={spec}
          complete={complete}
          onReady={markSurfaceReady}
          checkConnection={nativeCheck}
          requestOpenTable={activeScope === "connection" ? openDiagramTable : undefined}
          session={session}
        />
      ) : spec?.feature === "csv-import" ? (
        <CsvWindow
          spec={spec}
          complete={complete}
          onReady={markSurfaceReady}
          checkConnection={nativeCheck}
          connectionId={session?.connectionId}
        />
      ) : spec?.feature === "sync" ? (
        <SyncWindow
          spec={spec}
          active={activeScope === "sync"}
          requestOwner={requestOwner}
          complete={complete}
          onReady={markSurfaceReady}
        />
      ) : spec?.feature === "sync-schedules" ? (
        <SyncSchedulesWindow complete={complete} onReady={markSurfaceReady} />
      ) : spec?.feature === "sql-viewer" ? (
        <SqlViewerWindow spec={spec} complete={complete} onReady={markSurfaceReady} />
      ) : failed ? (
        <div role="alert" className="grid h-full place-items-center p-6 text-sm">
          {failed}
        </div>
      ) : (
        <div className="text-muted-foreground grid h-full place-items-center p-6 text-sm">
          Loading window…
        </div>
      )}
    </main>
  );
}

function DiagramWindow({
  spec,
  complete,
  onReady,
  checkConnection,
  requestOpenTable,
  session,
}: {
  spec: NativeFeatureWindowSpec;
  complete: (result?: unknown, revision?: number) => void;
  onReady: (requestClose: NativeFeatureClose) => void;
  checkConnection?: () => Promise<boolean>;
  requestOpenTable?: (request: DiagramOpenTableRequest, signal: AbortSignal) => Promise<boolean>;
  session: { connectionId: string; revision?: number } | null;
}) {
  const payload = spec.payload as DiagramPayload;
  const connectionId = session?.connectionId ?? payload.request.connectionId;
  const revision = session?.revision;
  const request = useMemo(
    () => ({ ...payload.request, connectionId }),
    [payload.request, connectionId],
  );
  useEffect(() => onReady(() => complete(null)), [complete, onReady]);
  const pendingOpen = useRef<AbortController | null>(null);
  const [openError, setOpenError] = useState<{
    revision: number | undefined;
    message: string;
  } | null>(null);
  useLayoutEffect(
    () => () => {
      pendingOpen.current?.abort();
      pendingOpen.current = null;
    },
    [revision],
  );
  const openTable = async (table: TableRef, view: "table" | "structure") => {
    if (!requestOpenTable || pendingOpen.current) return;
    const attempt = new AbortController();
    pendingOpen.current = attempt;
    setOpenError(null);
    let accepted = false;
    try {
      const opened = await requestOpenTable(
        {
          kind: "open-table",
          connectionId,
          database: payload.connection.info.currentDatabase,
          schema: table.schema ?? payload.request.schema ?? "",
          name: table.name,
          view,
        },
        attempt.signal,
      );
      if (attempt.signal.aborted) return;
      if (opened) {
        accepted = true;
        complete(null, revision);
      } else
        setOpenError({
          revision,
          message: "Could not open the table. Check for an unfinished edit in the workspace.",
        });
    } catch (error) {
      if (!attempt.signal.aborted)
        setOpenError({
          revision,
          message: error instanceof Error ? error.message : "Could not open the table.",
        });
    } finally {
      if (!accepted && pendingOpen.current === attempt) pendingOpen.current = null;
    }
  };
  return (
    <DiagramDialog
      request={request}
      onClose={() => complete(null)}
      windowed
      checkConnection={checkConnection}
      navigationError={
        requestOpenTable && openError && openError.revision === revision ? openError.message : null
      }
      onTableOpen={requestOpenTable ? openTable : null}
    />
  );
}

function CsvWindow({
  spec,
  complete,
  onReady,
  checkConnection,
  connectionId: targetId,
}: {
  spec: NativeFeatureWindowSpec;
  complete: (result?: unknown) => void;
  onReady: (requestClose: NativeFeatureClose) => void;
  checkConnection?: () => Promise<boolean>;
  connectionId?: string;
}) {
  const payload = spec.payload as CsvPayload;
  const connectionId = targetId ?? payload.request.connectionId;
  const request = useMemo(
    () => ({ ...payload.request, connectionId }),
    [payload.request, connectionId],
  );
  return (
    <CsvImportWizard
      request={request}
      path={payload.path}
      onClose={() => complete(null)}
      windowed
      onNativeReady={onReady}
      checkConnection={checkConnection}
    />
  );
}

function SyncWindow({
  spec,
  active,
  requestOwner,
  complete,
  onReady,
}: {
  spec: NativeFeatureWindowSpec;
  active: boolean;
  requestOwner: (request: unknown, signal?: AbortSignal) => Promise<unknown>;
  complete: (result?: unknown) => void;
  onReady: (requestClose: NativeFeatureClose) => void;
}) {
  useProfileChanges();
  const payload = spec.payload as SyncPayload;
  const workspace = useMemo(() => restoreWorkspaceClient(requestOwner), [requestOwner]);
  return (
    <SyncDialog
      open={active}
      initialProfileId={payload.initialProfileId}
      initialSourceDatabase={payload.initialSourceDatabase}
      scheduledSync={payload.scheduledSync}
      reviewSchedule={payload.reviewSchedule}
      workspace={workspace}
      windowed
      onNativeReady={onReady}
      onOpenChange={(open) => !open && complete({ kind: "closed" } satisfies SyncResult)}
      onScheduledComplete={(request, outcome) =>
        complete({ kind: "scheduled-complete", request, outcome } satisfies SyncResult)
      }
      onRunNowSchedule={(schedule) => complete({ kind: "run-now", schedule } satisfies SyncResult)}
      onReviewSchedule={(schedule) =>
        complete({ kind: "review-schedule", scheduleId: schedule.id } satisfies SyncResult)
      }
    />
  );
}

function SyncSchedulesWindow({
  complete,
  onReady,
}: {
  complete: (result?: unknown) => void;
  onReady: (requestClose: NativeFeatureClose) => void;
}) {
  return (
    <SyncSchedulesDialog
      open
      onOpenChange={(open) => !open && complete({ kind: "closed" })}
      onRunNow={(schedule) => complete({ kind: "run-now", schedule })}
      onReview={(schedule) =>
        complete({ kind: "review-schedule", scheduleId: schedule.id } satisfies SyncResult)
      }
      windowed
      onNativeReady={onReady}
    />
  );
}

function SqlViewerWindow({
  spec,
  complete,
  onReady,
}: {
  spec: NativeFeatureWindowSpec;
  complete: (result?: unknown) => void;
  onReady: (requestClose: NativeFeatureClose) => void;
}) {
  return (
    <StandaloneSqlViewerWindow
      payload={spec.payload as StandaloneSqlViewerPayload}
      onClose={() => complete({ kind: "closed" })}
      onReady={onReady}
    />
  );
}
