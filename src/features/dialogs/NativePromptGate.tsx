import {
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  openNativePrompt,
  supportsNativePromptWindows,
  type NativePromptFieldValue,
  type NativePromptSession,
  type NativePromptResult,
  type NativePromptSpec,
} from "./nativePrompt";
import { NativePromptOwner } from "./nativePromptOwner";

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
  onAction?: (
    buttonId: string,
    values: Record<string, NativePromptFieldValue>,
    complete: () => void,
  ) => void;
  children: ReactNode;
}) {
  const [failedFor, setFailedFor] = useState<string | number | null>(null);
  // Fall back for this opening only. A reopened dialog may reuse the same request ID.
  if (failedFor !== null && failedFor !== requestId) setFailedFor(null);
  const native = requestId !== null && supportsNativePromptWindows() && failedFor !== requestId;
  const trackPrompt = useContext(NativePromptOwner);
  const hasSpec = spec !== null;
  useLayoutEffect(() => {
    if (native && hasSpec) return trackPrompt?.();
  }, [native, requestId, hasSpec, trackPrompt]);
  const specKey = spec ? JSON.stringify(spec) : "";
  const stableSpec = useMemo(
    () => (specKey ? (JSON.parse(specKey) as NativePromptSpec) : null),
    [specKey],
  );
  const opening = {
    requestId,
    native,
    spec: stableSpec,
    onResult,
    onError,
    onValuesChange,
    onAction,
  };
  const committedOpening = useRef<typeof opening | null>(null);
  const sessionRef = useRef<NativePromptSession | null>(null);

  useLayoutEffect(() => {
    committedOpening.current = opening;
  });
  // Invalidate the old request during commit, before its passive cleanup can abort the child.
  useLayoutEffect(
    () => () => {
      committedOpening.current = null;
    },
    [native, requestId],
  );

  useEffect(() => {
    const opening = committedOpening.current;
    if (!native || requestId === null || opening?.requestId !== requestId || !opening.spec) return;
    let active = true;
    const currentOpening = () => {
      const current = committedOpening.current;
      return active && current?.native && current.requestId === requestId ? current : null;
    };
    const controller = new AbortController();
    void openNativePrompt(opening.spec, controller.signal, {
      onSession: (session) => {
        const latest = currentOpening()?.spec;
        if (!latest) return;
        sessionRef.current = session;
        session.update(latest);
      },
      onValuesChange: (values) => currentOpening()?.onValuesChange?.(values),
      onAction: (buttonId, values) => {
        const current = currentOpening();
        const button = current?.spec?.buttons.find((item) => item.id === buttonId);
        current?.onAction?.(buttonId, values, () => {
          if (button?.stayOpen && !button.disabled && currentOpening()) {
            sessionRef.current?.complete?.({ buttonId, values });
          }
        });
      },
    })
      .then((result) => currentOpening()?.onResult(result))
      .catch((error: unknown) => {
        const current = currentOpening();
        if (!current) return;
        console.warn("[native-prompt] native window unavailable", error);
        current.onError?.(error);
        if (currentOpening()) setFailedFor(requestId);
      });
    return () => {
      active = false;
      controller.abort();
      sessionRef.current = null;
    };
  }, [native, requestId]);

  useEffect(() => {
    const opening = committedOpening.current;
    if (!native || requestId === null || opening?.requestId !== requestId || !opening.spec) return;
    sessionRef.current?.update(opening.spec);
  }, [native, requestId, stableSpec]);

  return native ? null : children;
}
