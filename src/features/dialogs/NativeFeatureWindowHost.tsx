import { useCallback, useEffect, useRef, useState } from "react";
import { AppearanceHost } from "@/features/appearance";
import { DiagramDialog } from "@/features/diagram/DiagramDialog";
import type { DiagramRequest } from "@/features/diagram/store";
import { CsvImportWizard } from "@/features/import/CsvImportWizard";
import type { ImportRequest } from "@/features/import/store";
import { SafetyHost } from "@/features/safety/SafetyHost";
import { LockHost } from "@/features/lock/LockHost";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";
import {
  nativeFeatureChannelName,
  type NativeFeatureWindowMessage,
  type NativeFeatureWindowSpec,
} from "./nativeFeatureWindow";
import { SyncDialog } from "@/features/backup/SyncDialog";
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
import { currentWindowLabel, FEATURE_WINDOW_PREFIX } from "@/lib/windowKind";
import { useConnectionsStore, type OpenConnection } from "@/stores/connections";

type DiagramPayload = { request: DiagramRequest; connection: OpenConnection };
type CsvPayload = { request: ImportRequest; path: string; connection: OpenConnection };
type SyncPayload = { initialProfileId: string | null; scheduledSync: ScheduledSyncRequest | null };
type DiagramResult = {
  kind: "open-table";
  schema: string;
  name: string;
  view: "table" | "structure";
};
type SyncResult =
  | { kind: "closed" }
  | { kind: "run-now"; schedule: SyncSchedule }
  | { kind: "scheduled-complete"; request: ScheduledSyncRequest; outcome: ScheduledSyncOutcome };

function connectionOf(spec: NativeFeatureWindowSpec): OpenConnection | null {
  const payload = spec.payload as { connection?: OpenConnection } | null;
  return payload && typeof payload === "object" && payload.connection ? payload.connection : null;
}

export function NativeFeatureWindowShell() {
  const [spec, setSpec] = useState<NativeFeatureWindowSpec | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [surfaceReady, setSurfaceReady] = useState(false);
  const channelRef = useRef<BroadcastChannel | null>(null);
  const finished = useRef(false);
  useUiStoreFollowsOtherWindows();

  useEffect(() => {
    const label = currentWindowLabel();
    if (!label?.startsWith(FEATURE_WINDOW_PREFIX)) {
      setFailed("This is not a native feature window.");
      return;
    }
    const channel = new BroadcastChannel(nativeFeatureChannelName(label));
    channelRef.current = channel;
    const onMessage = (event: MessageEvent<NativeFeatureWindowMessage>) => {
      const message = event.data;
      if (message?.label !== label || message.type !== "open") return;
      const connection = connectionOf(message.spec);
      if (connection) {
        useConnectionsStore.setState((state) => ({
          byId: { ...state.byId, [connection.info.connectionId]: connection },
          order: state.order.includes(connection.info.connectionId)
            ? state.order
            : [...state.order, connection.info.connectionId],
          activeId: connection.info.connectionId,
        }));
      }
      if (message.spec.feature === "sql-viewer") {
        hydrateStandaloneSqlViewer(message.spec.payload as StandaloneSqlViewerPayload);
      }
      setSurfaceReady(false);
      setSpec(message.spec);
    };
    channel.addEventListener("message", onMessage);
    channel.postMessage({ type: "hello", label } satisfies NativeFeatureWindowMessage);
    return () => {
      channel.removeEventListener("message", onMessage);
      channel.close();
      if (channelRef.current === channel) channelRef.current = null;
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
    const label = currentWindowLabel();
    if (label && spec && surfaceReady) {
      channelRef.current?.postMessage({
        type: "ready",
        label,
      } satisfies NativeFeatureWindowMessage);
    }
  }, [spec, surfaceReady]);

  const markSurfaceReady = useCallback(() => setSurfaceReady(true), []);

  const complete = useCallback((result: unknown = null) => {
    const label = currentWindowLabel();
    if (!label || finished.current) return;
    finished.current = true;
    channelRef.current?.postMessage({
      type: "result",
      label,
      result,
    } satisfies NativeFeatureWindowMessage);
  }, []);

  return (
    <main className="bg-background text-foreground h-screen w-screen overflow-hidden">
      <AppearanceHost />
      <LockHost />
      <SafetyHost />
      {spec?.feature === "sql-viewer" && <LargeFileDialog />}
      {spec?.feature === "diagram" ? (
        <DiagramWindow spec={spec} complete={complete} onReady={markSurfaceReady} />
      ) : spec?.feature === "csv-import" ? (
        <CsvWindow spec={spec} complete={complete} onReady={markSurfaceReady} />
      ) : spec?.feature === "sync" ? (
        <SyncWindow spec={spec} complete={complete} onReady={markSurfaceReady} />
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
}: {
  spec: NativeFeatureWindowSpec;
  complete: (result?: unknown) => void;
  onReady: () => void;
}) {
  const payload = spec.payload as DiagramPayload;
  useEffect(onReady, [onReady]);
  return (
    <DiagramDialog
      request={payload.request}
      onClose={() => complete(null)}
      windowed
      onTableOpen={(table, view) =>
        complete({
          kind: "open-table",
          schema: table.schema ?? payload.request.schema ?? "",
          name: table.name,
          view,
        } satisfies DiagramResult)
      }
    />
  );
}

function CsvWindow({
  spec,
  complete,
  onReady,
}: {
  spec: NativeFeatureWindowSpec;
  complete: (result?: unknown) => void;
  onReady: () => void;
}) {
  const payload = spec.payload as CsvPayload;
  return (
    <CsvImportWizard
      request={payload.request}
      path={payload.path}
      onClose={() => complete(null)}
      windowed
      onNativeReady={onReady}
    />
  );
}

function SyncWindow({
  spec,
  complete,
  onReady,
}: {
  spec: NativeFeatureWindowSpec;
  complete: (result?: unknown) => void;
  onReady: () => void;
}) {
  const payload = spec.payload as SyncPayload;
  return (
    <SyncDialog
      open
      initialProfileId={payload.initialProfileId}
      scheduledSync={payload.scheduledSync}
      windowed
      onNativeReady={onReady}
      onOpenChange={(open) => !open && complete({ kind: "closed" } satisfies SyncResult)}
      onScheduledComplete={(request, outcome) =>
        complete({ kind: "scheduled-complete", request, outcome } satisfies SyncResult)
      }
      onRunNowSchedule={(schedule) => complete({ kind: "run-now", schedule } satisfies SyncResult)}
    />
  );
}

function SyncSchedulesWindow({
  complete,
  onReady,
}: {
  complete: (result?: unknown) => void;
  onReady: () => void;
}) {
  return (
    <SyncSchedulesDialog
      open
      onOpenChange={(open) => !open && complete({ kind: "closed" })}
      onRunNow={(schedule) => complete({ kind: "run-now", schedule })}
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
  onReady: () => void;
}) {
  return (
    <StandaloneSqlViewerWindow
      payload={spec.payload as StandaloneSqlViewerPayload}
      onClose={() => complete({ kind: "closed" })}
      onReady={onReady}
    />
  );
}
