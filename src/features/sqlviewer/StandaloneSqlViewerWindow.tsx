import { useCallback, useEffect, useRef, useState } from "react";
import { useAction } from "@/features/palette/actions";
import { focusViewer, hydrateViewerBuffer } from "./buffers";
import { saveViewer } from "./files";
import { viewerTitle } from "./labels";
import { SqlViewer, ViewerNotice } from "./SqlViewer";
import { STANDALONE, getDoc, useSqlViewerStore, type ViewerDoc } from "./store";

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
  onReady: () => void;
}) {
  const doc = useSqlViewerStore((state) => state.docs[STANDALONE]);
  const [confirmClose, setConfirmClose] = useState(false);
  const requestClose = useCallback(() => {
    if (getDoc(STANDALONE)?.dirty) setConfirmClose(true);
    else onClose();
  }, [onClose]);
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
          onReady();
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

  const saveAndClose = async () => {
    if (await saveViewer(STANDALONE)) onClose();
  };
  const notice = confirmClose ? (
    <ViewerNotice
      message={`Save the changes to ${viewerTitle(doc)} before closing?`}
      actions={[
        { label: "Cancel", run: () => (setConfirmClose(false), focusViewer(STANDALONE)) },
        { label: "Don't Save", run: onClose },
        { label: "Save", run: () => void saveAndClose(), primary: true },
      ]}
    />
  ) : null;

  return (
    <main
      className="bg-background h-dvh w-dvw overflow-hidden"
      aria-label="SQL Viewer"
      data-initial-path={payload.doc.path ?? "untitled"}
    >
      <SqlViewer viewerKey={STANDALONE} active notice={notice} />
      {!doc && (
        <div role="status" className="text-muted-foreground p-4 text-xs">
          Loading SQL Viewer…
        </div>
      )}
    </main>
  );
}
