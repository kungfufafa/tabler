import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  openNativeFeatureWindow,
  supportsNativeFeatureWindows,
  type NativeFeatureWindowSpec,
} from "./nativeFeatureWindow";

/** Replaces a rich inline dialog with its original React surface in an owned native window. */
export function NativeFeatureGate({
  requestId,
  spec,
  onResult,
  onError,
  children,
}: {
  requestId: string | number | null;
  spec: NativeFeatureWindowSpec | null;
  onResult: (result: unknown | null) => void;
  onError?: (error: unknown) => void;
  children: ReactNode;
}) {
  const [failedFor, setFailedFor] = useState<string | number | null>(null);
  const native = requestId !== null && supportsNativeFeatureWindows() && failedFor !== requestId;
  const onResultRef = useRef(onResult);
  const onErrorRef = useRef(onError);
  onResultRef.current = onResult;
  onErrorRef.current = onError;

  useEffect(() => {
    if (!native || requestId === null || !spec) return;
    let active = true;
    const controller = new AbortController();
    void openNativeFeatureWindow(spec, controller.signal)
      .then((result) => {
        if (active) onResultRef.current(result);
      })
      .catch((error: unknown) => {
        console.warn("[native-feature] native window unavailable", error);
        if (!active) return;
        onErrorRef.current?.(error);
        setFailedFor(requestId);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [native, requestId]);

  return native ? null : children;
}
