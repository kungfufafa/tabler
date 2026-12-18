import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { AppearanceHost } from "@/features/appearance";
import {
  holdRestoreEdits,
  releaseRestoreEdits,
  RESTORE_BUSY_REASON,
  workspaceBusyReason,
} from "@/features/commit/store";
import { LockHost } from "@/features/lock/LockHost";
import { useLockStore } from "@/features/lock/store";
import { useAction } from "@/features/palette/actions";
import { LacksFieldsContext } from "@/features/datagrid/lacksFields";
import {
  referencedColumns,
  referencedFilter,
  qualifiedName,
} from "@/features/table-tab/gridActions";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";
import { requestWindowClose, useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { useUiText } from "@/lib/i18n/messages";
import { ipc, IpcError, type Value } from "@/lib/ipc";
import { CANCELLED } from "@/lib/ipc/cancellable";
import { listenEvent, listenWindowEvent } from "@/lib/ipc/events";
import { currentWindowLabel } from "@/lib/windowKind";
import { CellDraftTableContext } from "../useDraftWork";
import { QuickLook, type QuickLookRestoreRefresh, type QuickLookRestoreStatus } from "./QuickLook";
import {
  QUICK_LOOK_HANDSHAKE_MS,
  type QuickLookRowPosition,
  type QuickLookSnapshot,
  type QuickLookWindowMessage,
} from "./windowContext";

/** TablePlus's Open in Window surface: the workspace owns the row and stages any saved edit. */
export function QuickLookWindow() {
  const t = useUiText();
  const [rendererId] = useState(() => crypto.randomUUID());
  const [snapshot, setSnapshot] = useState<QuickLookSnapshot | null>(null);
  const snapshotRef = useRef<QuickLookSnapshot | null>(null);
  const mountedSnapshotId = useRef<string | null>(null);
  const restoreStatusRef = useRef<(() => QuickLookRestoreStatus) | null>(null);
  const [restoreRefresh, setRestoreRefresh] = useState<QuickLookRestoreRefresh | null>(null);
  const restoreRefreshRef = useRef<QuickLookRestoreRefresh | null>(null);
  const updateRestoreRefresh = useCallback((status: QuickLookRestoreRefresh | null) => {
    restoreRefreshRef.current = status;
    setRestoreRefresh(status);
  }, []);
  const context = snapshot?.context;
  const snapshotId = snapshot?.id;
  const isRestoreRefreshBlocked = useCallback(
    () => restoreRefreshRef.current !== null || snapshotRef.current?.id !== snapshotId,
    [snapshotId],
  );
  const [rowPosition, setRowPosition] = useState<QuickLookRowPosition | undefined>();
  const [loadError, setLoadError] = useState<string | null>(null);
  const [replacement, setReplacement] = useState<string | null>(null);
  const replacementRef = useRef<string | null>(null);
  const acceptedReplacement = useRef<string | null>(null);
  const dirtyRevision = useRef(0);
  const pendingStages = useRef(new Map<string, (ok: boolean, cellChanged?: boolean) => void>());
  useUnsavedGuard();
  useUiStoreFollowsOtherWindows();

  const close = useCallback(() => void requestWindowClose(), []);
  useAction("tab.close", close);
  useEffect(() => {
    const closeFromPage = (event: KeyboardEvent) => {
      // Read-only previews and a just-dismissed Discard button can leave focus on the page.
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.repeat ||
        event.isComposing ||
        (event.target !== document.body && event.target !== document.documentElement) ||
        useLockStore.getState().status === "locked"
      )
        return;
      event.preventDefault();
      close();
    };
    window.addEventListener("keydown", closeFromPage);
    return () => window.removeEventListener("keydown", closeFromPage);
  }, [close]);

  const tell = useCallback((message: QuickLookWindowMessage) => {
    const child = currentWindowLabel();
    if (!child) return;
    void ipc.windows.quickLookMessage(child, message).catch(() => undefined);
  }, []);
  useLayoutEffect(() => {
    if (!snapshot) return;
    mountedSnapshotId.current = snapshot.id;
    tell({ type: "ready", rendererId, contextId: snapshot.id });
    return () => {
      mountedSnapshotId.current = null;
    };
  }, [rendererId, snapshot, tell]);
  const reportDirty = useCallback(
    (dirty: boolean) => {
      if (snapshot) {
        tell({
          type: "dirty",
          rendererId,
          contextId: snapshot.id,
          dirty,
          revision: ++dirtyRevision.current,
        });
      }
    },
    [rendererId, snapshot, tell],
  );
  const saveValue = useCallback(
    (value: Value) => {
      const child = currentWindowLabel();
      if (
        !child ||
        !snapshot ||
        isRestoreRefreshBlocked() ||
        workspaceBusyReason(snapshot.context.connectionId) === RESTORE_BUSY_REASON
      )
        return Promise.resolve(false);
      const requestId = crypto.randomUUID();
      const pending = pendingStages.current;
      return new Promise<boolean>((resolve, reject) => {
        let timeout = 0;
        const finish = (ok: boolean, cellChanged?: boolean) => {
          window.clearTimeout(timeout);
          pending.delete(requestId);
          if (cellChanged) {
            reject(
              new Error(
                t("The workspace value changed. Copy your draft before reopening Quick Look."),
              ),
            );
          } else resolve(ok);
        };
        timeout = window.setTimeout(() => finish(false), QUICK_LOOK_HANDSHAKE_MS);
        pending.set(requestId, finish);
        const message: QuickLookWindowMessage = {
          type: "stage",
          rendererId,
          contextId: snapshot.id,
          requestId,
          value,
        };
        void ipc.windows.quickLookMessage(child, message).catch(() => finish(false));
      });
    },
    [isRestoreRefreshBlocked, rendererId, snapshot, t],
  );

  useEffect(() => {
    let disposed = false;
    const unlisten: Array<() => void> = [];
    const child = currentWindowLabel();
    const pending = pendingStages.current;
    const initialTimeout = window.setTimeout(
      () => setLoadError("The workspace did not provide the cell."),
      QUICK_LOOK_HANDSHAKE_MS,
    );
    const installSnapshot = (next: QuickLookSnapshot) => {
      window.clearTimeout(initialTimeout);
      snapshotRef.current = next;
      updateRestoreRefresh(next.waitingForRestore ? "waiting" : null);
      setSnapshot(next);
      setRowPosition(next.rowPosition);
      setLoadError(null);
    };
    const onMessage = ({ child: from, message }: { child: string; message: unknown }) => {
      if (
        disposed ||
        from !== child ||
        !message ||
        typeof message !== "object" ||
        !("type" in message)
      )
        return;
      const result = message as QuickLookWindowMessage;
      if (!("rendererId" in result) || result.rendererId !== rendererId) return;
      if (result.type === "restore-check") {
        const { contextId, requestId, reservationId } = result;
        if (
          typeof contextId !== "string" ||
          typeof requestId !== "string" ||
          typeof reservationId !== "string"
        )
          return;
        const current = snapshotRef.current;
        const readStatus = restoreStatusRef.current;
        let status: QuickLookRestoreStatus = "unavailable";
        if (
          current?.id === contextId &&
          mountedSnapshotId.current === contextId &&
          !replacementRef.current &&
          !acceptedReplacement.current &&
          readStatus &&
          holdRestoreEdits(reservationId, [current.context.connectionId])
        )
          status = pending.size === 0 ? readStatus() : "unavailable";
        if (status === "clean") updateRestoreRefresh("waiting");
        tell({
          type: "restore-check-result",
          rendererId,
          contextId,
          requestId,
          reservationId,
          status,
        });
        return;
      }
      if (result.type === "restore-refresh") {
        if (
          snapshotRef.current?.id !== result.contextId ||
          mountedSnapshotId.current !== result.contextId ||
          restoreRefreshRef.current !== "waiting" ||
          replacementRef.current ||
          acceptedReplacement.current
        )
          return;
        const next = result.snapshot;
        if (!next || pending.size > 0 || restoreStatusRef.current?.() !== "clean") {
          updateRestoreRefresh("unavailable");
        } else if (typeof next.id === "string" && next.id !== result.contextId) {
          installSnapshot(next);
        }
        return;
      }
      if (result.type === "context") {
        if (
          result.requestId === null
            ? snapshotRef.current !== null
            : acceptedReplacement.current !== result.requestId
        )
          return;
        acceptedReplacement.current = null;
        installSnapshot(result.snapshot);
        return;
      }
      if (result.type === "row-position") {
        if (snapshotRef.current?.id !== result.contextId) return;
        setRowPosition((current) =>
          !current || result.position.revision > current.revision ? result.position : current,
        );
        return;
      }
      if (result.type === "replace") {
        const current = snapshotRef.current;
        if (
          !current ||
          replacementRef.current ||
          workspaceBusyReason(current.context.connectionId) === RESTORE_BUSY_REASON ||
          (restoreRefreshRef.current !== null &&
            (mountedSnapshotId.current !== current.id ||
              pending.size > 0 ||
              restoreStatusRef.current?.() !== "clean"))
        ) {
          tell({ type: "replace-result", rendererId, requestId: result.requestId, ok: false });
          return;
        }
        replacementRef.current = result.requestId;
        setReplacement(result.requestId);
        return;
      }
      if (result.type !== "stage-result" || typeof result.requestId !== "string") return;
      pending.get(result.requestId)?.(result.ok === true, result.cellChanged === true);
    };
    // A released reservation must be remembered before this renderer can receive a check.
    void listenEvent("restore:reservation-released", ({ reservationId }) => {
      if (!disposed) releaseRestoreEdits(reservationId);
    })
      .then(async (stop) => {
        if (disposed) {
          stop();
          return;
        }
        unlisten.push(stop);
        return listenWindowEvent("quick-look:message", onMessage);
      })
      .then((stop) => {
        if (!stop) return;
        if (disposed) return stop();
        unlisten.push(stop);
        tell({ type: "context-request", rendererId });
      })
      .catch((error: unknown) => {
        if (!disposed) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      disposed = true;
      window.clearTimeout(initialTimeout);
      for (const stop of unlisten) stop();
      for (const finish of pending.values()) finish(false);
    };
  }, [rendererId, tell, updateRestoreRefresh]);

  const finishReplacement = useCallback(
    (requestId: string, ok: boolean) => {
      if (replacementRef.current !== requestId) return;
      replacementRef.current = null;
      setReplacement(null);
      acceptedReplacement.current = ok ? requestId : null;
      tell({ type: "replace-result", rendererId, requestId, ok });
    },
    [rendererId, tell],
  );

  const readFromSnapshot = async <T,>(id: string, read: () => Promise<T>): Promise<T> => {
    const requireCurrent = () => {
      if (snapshotRef.current?.id !== id)
        throw new IpcError({ code: CANCELLED, message: "Quick Look is showing a different cell." });
    };
    requireCurrent();
    const result = await read();
    requireCurrent();
    return result;
  };

  const readKey = context?.readKey === undefined ? context?.backendKey : context.readKey;
  return (
    <div className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden">
      {context && snapshot ? (
        <LacksFieldsContext.Provider value={context.lacksFields === true}>
          <CellDraftTableContext.Provider value={context}>
            <QuickLook
              key={snapshot.id}
              column={context.column}
              value={context.value}
              rowNumber={rowPosition ? (rowPosition.rowNumber ?? undefined) : context.rowNumber}
              windowMode
              replacementRequestId={replacement}
              onReplacementReady={finishReplacement}
              onSave={context.editable && context.column.editable ? saveValue : undefined}
              onClose={close}
              onDirtyChange={reportDirty}
              restoreStatusRef={restoreStatusRef}
              restoreRefresh={restoreRefresh}
              isRestoreRefreshBlocked={isRestoreRefreshBlocked}
              loadReferenced={
                context.column.fk
                  ? async (value) => {
                      const fk = context.column.fk!;
                      const filter = referencedFilter(context.column, value);
                      if (!filter) return { table: fk.table, columns: [], rows: [] };
                      const table = { schema: fk.schema ?? context.table.schema, name: fk.table };
                      const page = await readFromSnapshot(snapshot.id, () =>
                        ipc.browse.rows(
                          context.connectionId,
                          { table, columns: null, filter, sort: [], limit: 5, offset: 0 },
                          { databaseTarget: { database: context.database } },
                        ),
                      );
                      return {
                        table: qualifiedName(table),
                        columns: referencedColumns(page.columns),
                        rows: page.rows,
                      };
                    }
                  : undefined
              }
              onOpenReferenced={
                context.column.fk
                  ? (value) =>
                      tell({ type: "open-referenced", rendererId, contextId: snapshot.id, value })
                  : undefined
              }
              loadFull={
                readKey
                  ? (signal) =>
                      readFromSnapshot(snapshot.id, () =>
                        ipc.browse.cell(
                          context.connectionId,
                          context.table,
                          readKey,
                          context.column.name,
                          { signal, databaseTarget: { database: context.database } },
                        ),
                      )
                  : undefined
              }
            />
          </CellDraftTableContext.Provider>
        </LacksFieldsContext.Provider>
      ) : (
        <main className="p-4 text-sm">
          {loadError ? (
            <p role="alert">Could not open Quick Look: {loadError}</p>
          ) : (
            "Loading Quick Look…"
          )}
        </main>
      )}
      <UnsavedChangesDialog />
      <AppearanceHost />
      <LockHost />
    </div>
  );
}
