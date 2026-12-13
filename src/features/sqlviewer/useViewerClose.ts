import { useCallback, useEffect, useRef, useState } from "react";
import type { NativeFeatureClose } from "@/features/dialogs/nativeFeatureWindow";
import { focusViewer } from "./buffers";
import { cancelPendingViewerOpen, saveViewer } from "./files";
import { getDoc, STANDALONE } from "./store";

interface CloseIntent {
  saving: boolean;
  veto?: () => void;
}

/** Holds a standalone close request until the user confirms it or the latest draft is saved. */
export function useViewerClose(onClose: () => void) {
  const [confirmClose, setConfirmClose] = useState(false);
  const intent = useRef<CloseIntent | null>(null);
  useEffect(
    () => () => {
      intent.current = null;
    },
    [],
  );

  const close = useCallback(() => {
    intent.current = null;
    onClose();
  }, [onClose]);
  const requestClose = useCallback<NativeFeatureClose>(
    (veto) => {
      if (!getDoc(STANDALONE)?.dirty) {
        close();
        return;
      }
      const pending = (intent.current ??= { saving: false });
      if (veto) pending.veto = veto;
      setConfirmClose(true);
    },
    [close],
  );
  const keepEditing = useCallback(() => {
    const pending = intent.current;
    intent.current = null;
    pending?.veto?.();
    setConfirmClose(false);
    focusViewer(STANDALONE);
  }, []);
  const cancelPrompt = useCallback(() => {
    if (!intent.current) return cancelPendingViewerOpen(STANDALONE);
    keepEditing();
    return true;
  }, [keepEditing]);
  const saveAndClose = async () => {
    const pending = intent.current;
    if (!pending || pending.saving) return;
    pending.saving = true;
    const saved = await saveViewer(STANDALONE);
    if (intent.current !== pending) return;
    pending.saving = false;
    if (saved && getDoc(STANDALONE)?.dirty === false) close();
    else if (pending.veto) keepEditing();
  };

  return { confirmClose, requestClose, close, keepEditing, saveAndClose, cancelPrompt };
}
