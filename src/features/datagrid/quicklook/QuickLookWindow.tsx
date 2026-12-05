import { useCallback, useEffect, useRef, useState } from "react";
import { UnsavedChangesDialog } from "@/features/tabs/UnsavedChangesDialog";
import { AppearanceHost } from "@/features/appearance";
import { LockHost } from "@/features/lock/LockHost";
import { useAction } from "@/features/palette/actions";
import {
  referencedColumns,
  referencedFilter,
  qualifiedName,
} from "@/features/table-tab/gridActions";
import { useUiStoreFollowsOtherWindows } from "@/features/settings/crossWindow";
import { PrefsLoader } from "@/features/settings/SettingsPanel";
import { attachQuitShortcut, requestWindowClose, useUnsavedGuard } from "@/hooks/useUnsavedGuard";
import { ipc, type Value } from "@/lib/ipc";
import { listenWindowEvent } from "@/lib/ipc/events";
import { currentWindowLabel } from "@/lib/windowKind";
import { hasUnsaved } from "@/stores/tabs";
import { QuickLook } from "./QuickLook";
import type { QuickLookWindowContext, QuickLookWindowMessage } from "./windowContext";

/** TablePlus's Open in Window surface: the workspace owns the row and stages any saved edit. */
export function QuickLookWindow() {
  const [context, setContext] = useState<QuickLookWindowContext | null>(null);
  const [shownValue, setShownValue] = useState<Value | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [contentVersion, setContentVersion] = useState(0);
  const [replacement, setReplacement] = useState<{
    requestId: string;
    context: QuickLookWindowContext;
  } | null>(null);
  const [listenerReady, setListenerReady] = useState(false);
  const replacementRef = useRef<typeof replacement>(null);
  const pendingStages = useRef(new Map<string, (ok: boolean) => void>());
  useUnsavedGuard();
  useUiStoreFollowsOtherWindows();

  const close = useCallback(() => void requestWindowClose(), []);
  useAction("tab.close", close);
  const tell = useCallback((message: unknown) => {
    const child = currentWindowLabel();
    if (!child) return;
    void ipc.windows.quickLookMessage(child, message).catch(() => undefined);
  }, []);
  const reportDirty = useCallback(
    (dirty: boolean) => {
      if (context) tell({ type: "dirty", dirty, title: `Edit of ${context.column.name}` });
    },
    [context, tell],
  );
  const saveValue = useCallback((value: Value) => {
    const child = currentWindowLabel();
    if (!child) return Promise.resolve(false);
    const requestId = crypto.randomUUID();
    return new Promise<boolean>((resolve) => {
      let timeout = 0;
      const finish = (ok: boolean) => {
        window.clearTimeout(timeout);
        pendingStages.current.delete(requestId);
        resolve(ok);
      };
      timeout = window.setTimeout(() => finish(false), 10_000);
      pendingStages.current.set(requestId, finish);
      void ipc.windows
        .quickLookMessage(child, { type: "stage", requestId, value })
        .catch(() => finish(false));
    });
  }, []);

  useEffect(() => {
    let disposed = false;
    let stop: (() => void) | undefined;
    const child = currentWindowLabel();
    void listenWindowEvent("quick-look:message", ({ child: from, message }) => {
      if (from !== child || !message || typeof message !== "object" || !("type" in message)) return;
      const result = message as QuickLookWindowMessage;
      if (result.type === "replace") {
        if (replacementRef.current) {
          tell({ type: "replace-result", requestId: result.requestId, ok: false });
          return;
        }
        replacementRef.current = result;
        setReplacement(result);
        return;
      }
      if (result.type !== "stage-result" || typeof result.requestId !== "string") return;
      pendingStages.current.get(result.requestId)?.("ok" in result && result.ok === true);
    }).then((unlisten) => {
      if (disposed) unlisten();
      else {
        stop = unlisten;
        setListenerReady(true);
      }
    });
    return () => {
      disposed = true;
      stop?.();
      for (const finish of pendingStages.current.values()) finish(false);
    };
  }, [tell]);

  useEffect(() => {
    let gone = false;
    void ipc.windows
      .takeQuickLook()
      .then((value) => {
        if (!value || typeof value !== "object")
          throw new Error("The cell value is no longer available.");
        if (!gone) {
          const initial = value as QuickLookWindowContext;
          setContext(initial);
          setShownValue(initial.value);
        }
      })
      .catch((error: unknown) => {
        if (!gone) setLoadError(error instanceof Error ? error.message : String(error));
      });
    return () => {
      gone = true;
    };
  }, []);

  useEffect(() => {
    if (listenerReady && context) tell({ type: "ready" });
  }, [listenerReady, context, tell]);

  const finishReplacement = useCallback(
    (requestId: string, ok: boolean) => {
      const pending = replacementRef.current;
      if (!pending || pending.requestId !== requestId) return;
      replacementRef.current = null;
      setReplacement(null);
      if (ok) {
        setContext(pending.context);
        setShownValue(pending.context.value);
        setContentVersion((version) => version + 1);
      }
      tell({ type: "replace-result", requestId, ok });
    },
    [tell],
  );

  useEffect(() => {
    return attachQuitShortcut(window, {
      ownTitleBar: true,
      isDirty: hasUnsaved,
      fallback: () => undefined,
    });
  }, []);

  return (
    <div className="bg-background text-foreground flex h-screen w-screen flex-col overflow-hidden">
      {context ? (
        <QuickLook
          key={contentVersion}
          column={context.column}
          value={context.value}
          rowNumber={context.rowNumber}
          windowMode
          replacementRequestId={replacement?.requestId}
          onReplacementReady={finishReplacement}
          onSave={(value) =>
            saveValue(value).then((ok) => {
              if (ok) setShownValue(value);
              return ok;
            })
          }
          onClose={close}
          onDirtyChange={reportDirty}
          loadReferenced={
            context.column.fk && (shownValue ?? context.value).t !== "null"
              ? async () => {
                  const fk = context.column.fk!;
                  const filter = referencedFilter(context.column, shownValue ?? context.value);
                  if (!filter) return { table: fk.table, columns: [], rows: [] };
                  const table = { schema: fk.schema ?? context.table.schema, name: fk.table };
                  const page = await ipc.browse.rows(context.connectionId, {
                    table,
                    columns: null,
                    filter,
                    sort: [],
                    limit: 5,
                    offset: 0,
                  });
                  return {
                    table: qualifiedName(table),
                    columns: referencedColumns(page.columns),
                    rows: page.rows,
                  };
                }
              : undefined
          }
          onOpenReferenced={
            context.column.fk ? (value) => tell({ type: "open-referenced", value }) : undefined
          }
          loadFull={
            context.backendKey
              ? (signal) =>
                  ipc.browse.cell(
                    context.connectionId,
                    context.table,
                    context.backendKey!,
                    context.column.name,
                    { signal },
                  )
              : undefined
          }
        />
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
      <PrefsLoader />
      <AppearanceHost />
      <LockHost />
    </div>
  );
}
