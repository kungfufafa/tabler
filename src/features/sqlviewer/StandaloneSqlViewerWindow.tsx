import { useEffect, useRef } from "react";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import { LargeFileDialog } from "@/features/editor/LargeFileDialog";
import { useAction } from "@/features/palette/actions";
import { hydrateViewerBuffer } from "./buffers";
import { viewerTitle } from "./labels";
import { SqlViewer, ViewerNotice } from "./SqlViewer";
import { STANDALONE, useSqlViewerStore, type ViewerDoc } from "./store";
import { useViewerClose } from "./useViewerClose";

export type StandaloneSqlViewerPayload = {
  doc: ViewerDoc;
  text: string;
  savedText: string;
};

/** Copies the owner window's standalone editor state into this native child window. */
export function hydrateStandaloneSqlViewer(payload: StandaloneSqlViewerPayload): void {
  useSqlViewerStore.setState((state) => ({
    docs: { ...state.docs, [STANDALONE]: payload.doc },
    standaloneOpen: true,
  }));
  hydrateViewerBuffer(STANDALONE, payload.text, payload.savedText, payload.doc.dialect);
}

/** Standalone SQL editor surface with its own native title bar and dirty-close guard. */
export function StandaloneSqlViewerWindow({
  payload,
  onClose,
  onReady,
}: {
  payload: StandaloneSqlViewerPayload;
  onClose: () => void;
  onReady: (requestClose: NativeFeatureClose) => void;
}) {
  const doc = useSqlViewerStore((state) => state.docs[STANDALONE]);
  const { confirmClose, requestClose, close, keepEditing, saveAndClose, cancelPrompt } =
    useViewerClose(onClose);
  const viewerRef = useRef<HTMLElement>(null);
  const requestCloseRef = useRef(requestClose);
  requestCloseRef.current = requestClose;

  useAction("tab.close", requestClose);

  useEffect(() => {
    let gone = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/window")
      .then(async ({ getCurrentWindow }) => {
        const window = getCurrentWindow();
        const stop = await window.onCloseRequested((event) => {
          event.preventDefault();
          requestCloseRef.current();
        });
        if (gone) stop();
        else {
          unlisten = stop;
          onReady((onVeto) => {
            if (!gone) requestCloseRef.current(onVeto);
          });
        }
      })
      .catch((error: unknown) => {
        console.warn("[sql-viewer] could not install the native close guard", error);
      });
    return () => {
      gone = true;
      unlisten?.();
    };
  }, [onReady]);

  useEffect(() => {
    void import("@tauri-apps/api/window")
      .then(({ getCurrentWindow }) => getCurrentWindow().setTitle(viewerTitle(doc)))
      .catch(() => undefined);
  }, [doc]);

  useEffect(() => {
    const cancelOnEscape = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing || event.repeat)
        return;
      const target = event.target;
      // Window chrome can leave focus on the document. Dialogs in portals handle their own Escape.
      if (
        target !== document.body &&
        target !== document.documentElement &&
        !(target instanceof Node && viewerRef.current?.contains(target))
      )
        return;
      if (cancelPrompt()) event.preventDefault();
    };
    window.addEventListener("keydown", cancelOnEscape);
    return () => window.removeEventListener("keydown", cancelOnEscape);
  }, [cancelPrompt]);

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
    <main
      ref={viewerRef}
      className="bg-background h-dvh w-dvw overflow-hidden"
      aria-label="SQL Viewer"
      data-initial-path={payload.doc.path ?? "untitled"}
    >
      <SqlViewer viewerKey={STANDALONE} active notice={notice} />
      <LargeFileDialog />
      {!doc && (
        <div role="status" className="text-muted-foreground p-4 text-xs">
          Loading SQL Viewer…
        </div>
      )}
    </main>
  );
}
