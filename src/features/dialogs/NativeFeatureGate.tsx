import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { OpenConnection } from "@/stores/connections";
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
  handleOwnerRequest,
  checkConnection,
  children,
}: {
  requestId: string | number | null;
  spec: NativeFeatureWindowSpec | null;
  onResult: (result: unknown | null) => void;
  onError?: (error: unknown) => void;
  handleOwnerRequest?: (request: unknown) => Promise<unknown>;
  checkConnection?: (target: OpenConnection) => Promise<boolean>;
  children: ReactNode;
}) {
  const [failedFor, setFailedFor] = useState<string | number | null>(null);
  // Fall back for this opening only. A reopened dialog may reuse the same request ID.
  if (failedFor !== null && failedFor !== requestId) setFailedFor(null);
  const native = requestId !== null && supportsNativeFeatureWindows() && failedFor !== requestId;
  const opening = {
    requestId,
    native,
    spec,
    onResult,
    onError,
    handleOwnerRequest,
    checkConnection,
  };
  const committedOpening = useRef<typeof opening | null>(null);

  useLayoutEffect(() => {
    committedOpening.current = opening;
  });
  // The native child can ask the workspace for work before passive cleanup aborts it.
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
    const requestOwner = async (request: unknown) => {
      const handle = currentOpening()?.handleOwnerRequest;
      if (!handle)
        throw new Error(
          opening.spec?.feature === "sync"
            ? "The Sync workspace is unavailable."
            : "The workspace is unavailable.",
        );
      return handle(request);
    };
    const requestConnectionCheck = async (target: OpenConnection) => {
      const check = currentOpening()?.checkConnection;
      if (!check) throw new Error("The workspace is unavailable.");
      return check(target);
    };
    const connectionCheck =
      opening.checkConnection &&
      (opening.spec.feature === "csv-import" || opening.spec.feature === "diagram");
    const window =
      opening.spec.feature === "sync"
        ? openNativeFeatureWindow(opening.spec, controller.signal, requestOwner)
        : connectionCheck
          ? openNativeFeatureWindow(
              opening.spec,
              controller.signal,
              opening.spec.feature === "diagram" ? requestOwner : undefined,
              requestConnectionCheck,
            )
          : openNativeFeatureWindow(opening.spec, controller.signal);
    void window
      .then((result) => currentOpening()?.onResult(result))
      .catch((error: unknown) => {
        const current = currentOpening();
        if (!current) return;
        console.warn("[native-feature] native window unavailable", error);
        current.onError?.(error);
        if (currentOpening()) setFailedFor(requestId);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [native, requestId]);

  return native ? null : children;
}
