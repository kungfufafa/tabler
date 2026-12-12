import { useEffect } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { NativeFeatureGate } from "@/features/dialogs/NativeFeatureGate";
import type { NativeFeatureWindowSpec } from "@/features/dialogs/nativeFeatureWindow";
import { LargeFileDialog } from "@/features/editor/LargeFileDialog";
import { actions, useAction } from "@/features/palette/actions";
import { useConnectionsStore } from "@/stores/connections";
import {
  registerUnsavedSource,
  registerWindowWork,
  retainedTabs,
  useTabsStore,
} from "@/stores/tabs";
import { viewerSavedText, viewerText } from "./buffers";
import { loadViewerFile, pickViewerFile } from "./files";
import { viewerTitle } from "./labels";
import {
  closeStandalone,
  dropClosedViewers,
  standaloneUnsavedWork,
  viewerUnsavedCount,
} from "./lifecycle";
import { openStandaloneViewer } from "./open";
import { SqlViewer, ViewerNotice } from "./SqlViewer";
import "./SqlViewerTab";
import { STANDALONE, getDoc, patchDoc, useSqlViewerStore } from "./store";
import { useViewerClose } from "./useViewerClose";

/**
 * The SQL Viewer with no connection open: the window's own viewer, over the welcome screen. ⌘W
 * and ⎋ close it, asking first when it holds unsaved changes.
 */
function StandaloneViewer() {
  const doc = useSqlViewerStore((s) => s.docs[STANDALONE]);
  const { confirmClose, requestClose, close, keepEditing, saveAndClose, cancelPrompt } =
    useViewerClose(closeStandalone);
  // ⌘W (allowed in dialogs) closes the viewer rather than a tab behind it.
  useAction("tab.close", requestClose);

  const notice = confirmClose ? (
    <ViewerNotice
      message={`Save the changes to ${viewerTitle(doc)} before closing?`}
      actions={[
        { label: "Cancel", run: keepEditing },
        { label: "Don't Save", run: close },
        { label: "Save", run: () => void saveAndClose(), primary: true },
      ]}
    />
  ) : null;

  return (
    <Dialog open onOpenChange={(open) => !open && requestClose()}>
      <DialogContent
        aria-label="SQL Viewer"
        className="flex h-[min(86dvh,calc(100dvh-2rem))] w-[92vw] max-w-[min(92vw,calc(100%-2rem))] flex-col gap-0 overflow-hidden p-0 sm:max-w-[min(92vw,calc(100%-2rem))]"
        showCloseButton={false}
        // The editor takes the focus itself once it mounts.
        onOpenAutoFocus={(e) => e.preventDefault()}
        onEscapeKeyDown={(event) => {
          if (event.isComposing || event.repeat) {
            event.preventDefault();
          } else if (cancelPrompt()) {
            event.preventDefault();
          }
        }}
      >
        <DialogTitle className="sr-only">SQL Viewer</DialogTitle>
        <DialogDescription className="sr-only">
          A SQL file viewer that is not connected to a database.
        </DialogDescription>
        {doc && <SqlViewer viewerKey={STANDALONE} active notice={notice} />}
      </DialogContent>
    </Dialog>
  );
}

/**
 * The SQL Viewer's app-wide part (mount once): the viewer tab kind, the standalone viewer, the
 * large-file question (`LargeFileDialog`, asked by every way to open an .sql file), the
 * unsaved-changes count of viewer tabs and of the standalone viewer (the window's close / quit
 * guard asks about both), and File ▸ Open… with no connection open (the file opens in
 * the viewer rather than nowhere).
 */
export function SqlViewerHost() {
  const open = useSqlViewerStore((s) => s.standaloneOpen);
  const doc = useSqlViewerStore((s) => s.docs[STANDALONE]);
  const connected = useConnectionsStore((s) => s.activeId !== null);

  useEffect(() => registerUnsavedSource(viewerUnsavedCount), []);
  useEffect(() => registerWindowWork(standaloneUnsavedWork, useSqlViewerStore.subscribe), []);
  useEffect(
    () =>
      useTabsStore.subscribe((s, prev) => {
        if (s.tabs === prev.tabs && s.transferring === prev.transferring) return;
        dropClosedViewers(new Set(retainedTabs(s).map((t) => t.id)));
      }),
    [],
  );
  useEffect(() => {
    if (connected) return;
    return actions.registerFallback("query.open", async () => {
      const path = await pickViewerFile();
      if (!path) return;
      openStandaloneViewer(null);
      const doc = getDoc(STANDALONE);
      if (doc?.dirty) patchDoc(STANDALONE, { pendingPath: path });
      else await loadViewerFile(STANDALONE, path);
    });
  }, [connected]);

  const requestId = open ? (doc?.loading ? "sql-viewer-pending" : "sql-viewer-standalone") : null;
  const spec: NativeFeatureWindowSpec | null =
    open && doc && !doc.loading
      ? {
          feature: "sql-viewer",
          title: viewerTitle(doc),
          payload: { doc, text: viewerText(STANDALONE), savedText: viewerSavedText(STANDALONE) },
          width: 1120,
          height: 820,
          minWidth: 800,
          minHeight: 560,
          resizable: true,
          maximizable: true,
        }
      : null;

  return (
    <>
      {/* The "this file is big" question of every way to open an .sql file (editor, viewer, links). */}
      <LargeFileDialog />
      <NativeFeatureGate requestId={requestId} spec={spec} onResult={() => closeStandalone()}>
        {open ? <StandaloneViewer /> : null}
      </NativeFeatureGate>
    </>
  );
}
