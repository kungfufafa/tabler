import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  openNativePrompt,
  supportsNativePromptWindows,
  type NativePromptFieldValue,
  type NativePromptSession,
  type NativePromptResult,
  type NativePromptSpec,
} from "./nativePrompt";

/** Replaces an active in-webview prompt with its owned native window on Windows and Linux. */
export function NativePromptGate({
  requestId,
  spec,
  onResult,
  onError,
  onValuesChange,
  onAction,
  children,
}: {
  requestId: string | number | null;
  spec: NativePromptSpec | null;
  onResult: (result: NativePromptResult | null) => void;
  onError?: (error: unknown) => void;
  onValuesChange?: (values: Record<string, NativePromptFieldValue>) => void;
  onAction?: (buttonId: string, values: Record<string, NativePromptFieldValue>) => void;
  children: ReactNode;
}) {
  const [failedFor, setFailedFor] = useState<string | number | null>(null);
  const native = requestId !== null && supportsNativePromptWindows() && failedFor !== requestId;
  const specKey = spec ? JSON.stringify(spec) : "";
  const stableSpec = useMemo(
    () => (specKey ? (JSON.parse(specKey) as NativePromptSpec) : null),
    [specKey],
  );
  const onResultRef = useRef(onResult);
  const onErrorRef = useRef(onError);
  const onValuesChangeRef = useRef(onValuesChange);
  const onActionRef = useRef(onAction);
  const sessionRef = useRef<NativePromptSession | null>(null);
  const stableSpecRef = useRef(stableSpec);
  onResultRef.current = onResult;
  onErrorRef.current = onError;
  onValuesChangeRef.current = onValuesChange;
  onActionRef.current = onAction;
  stableSpecRef.current = stableSpec;

  useEffect(() => {
    const initialSpec = stableSpecRef.current;
    if (!native || requestId === null || !initialSpec) return;
    let active = true;
    const controller = new AbortController();
    void openNativePrompt(initialSpec, controller.signal, {
      onSession: (session) => {
        sessionRef.current = session;
        if (stableSpecRef.current) session.update(stableSpecRef.current);
      },
      onValuesChange: (values) => onValuesChangeRef.current?.(values),
      onAction: (buttonId, values) => onActionRef.current?.(buttonId, values),
    })
      .then((result) => {
        if (active) onResultRef.current(result);
      })
      .catch((error: unknown) => {
        console.warn("[native-prompt] native window unavailable", error);
        if (!active) return;
        onErrorRef.current?.(error);
        setFailedFor(requestId);
      });
    return () => {
      active = false;
      controller.abort();
      sessionRef.current = null;
    };
  }, [native, requestId]);

  useEffect(() => {
    if (!native || requestId === null || !stableSpec) return;
    sessionRef.current?.update(stableSpec);
  }, [native, requestId, stableSpec]);

  return native ? null : children;
}
