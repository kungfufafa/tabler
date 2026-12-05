import { isTauri } from "@/lib/ipc/transport";
import { windowsChrome } from "@/lib/platform";
import { FEATURE_WINDOW_PREFIX } from "@/lib/windowKind";

const CHANNEL_PREFIX = "tabler.native-feature.";
const queueByOwner = new Map<string, Promise<void>>();

export type NativeFeatureWindowSpec = {
  feature: "csv-import" | "diagram" | "sync" | "sync-schedules" | "sql-viewer";
  title: string;
  payload: unknown;
  width: number;
  height: number;
  minWidth?: number;
  minHeight?: number;
  resizable?: boolean;
  maximizable?: boolean;
};

export type NativeFeatureWindowMessage =
  | { type: "hello"; label: string }
  | { type: "open"; label: string; spec: NativeFeatureWindowSpec }
  | { type: "ready"; label: string }
  | { type: "result"; label: string; result: unknown };

export function nativeFeatureChannelName(label: string): string {
  return `${CHANNEL_PREFIX}${label}`;
}

export function supportsNativeFeatureWindows(): boolean {
  return isTauri() && windowsChrome;
}

/** Opens a full React feature surface in an owned Windows/Linux WebView window. */
export async function openNativeFeatureWindow(
  spec: NativeFeatureWindowSpec,
  signal?: AbortSignal,
): Promise<unknown | null> {
  if (!supportsNativeFeatureWindows()) throw new Error("Native feature windows are unavailable");
  if (signal?.aborted) return null;

  const [{ getCurrentWindow }, { WebviewWindow }] = await Promise.all([
    import("@tauri-apps/api/window"),
    import("@tauri-apps/api/webviewWindow"),
  ]);
  if (signal?.aborted) return null;

  const owner = getCurrentWindow();
  const previous = queueByOwner.get(owner.label) ?? Promise.resolve();
  let releaseTurn!: () => void;
  const turn = new Promise<void>((resolve) => {
    releaseTurn = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => turn);
  queueByOwner.set(owner.label, queued);
  void queued.then(() => {
    if (queueByOwner.get(owner.label) === queued) queueByOwner.delete(owner.label);
  });

  let removeQueueAbort: (() => void) | undefined;
  const abortedInQueue = new Promise<boolean>((resolve) => {
    const onAbort = () => resolve(false);
    signal?.addEventListener("abort", onAbort, { once: true });
    removeQueueAbort = () => signal?.removeEventListener("abort", onAbort);
  });
  const ownsTurn = await Promise.race([
    previous.catch(() => undefined).then(() => true),
    abortedInQueue,
  ]);
  removeQueueAbort?.();
  if (!ownsTurn || signal?.aborted) {
    releaseTurn();
    return null;
  }

  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const label = `${FEATURE_WINDOW_PREFIX}${suffix}`;
  const url = new URL(window.location.href);
  url.searchParams.set("view", "feature-window");
  const channel = new BroadcastChannel(nativeFeatureChannelName(label));

  let readyResolve!: () => void;
  let resultResolve!: (result: unknown | null) => void;
  let settled = false;
  let disabled = false;
  let abortRequested = false;
  let queueReleased = false;
  let destroyedTimer: ReturnType<typeof setTimeout> | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let child: InstanceType<typeof WebviewWindow> | null = null;
  const releaseQueue = () => {
    if (queueReleased) return;
    queueReleased = true;
    releaseTurn();
  };
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    if (destroyedTimer) clearTimeout(destroyedTimer);
    if (readyTimer) clearTimeout(readyTimer);
    channel.close();
    releaseQueue();
  };
  const finish = (result: unknown | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    resultResolve(result);
    if (disabled) void owner.setEnabled(true).catch(() => undefined);
  };
  const onAbort = () => {
    abortRequested = true;
    finish(null);
    void child?.destroy().catch(() => undefined);
  };

  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const result = new Promise<unknown | null>((resolve) => {
    resultResolve = resolve;
  });
  channel.addEventListener("message", (event: MessageEvent<NativeFeatureWindowMessage>) => {
    const message = event.data;
    if (!message || message.label !== label) return;
    if (message.type === "hello") {
      channel.postMessage({ type: "open", label, spec } satisfies NativeFeatureWindowMessage);
    } else if (message.type === "ready") {
      readyResolve();
    } else if (message.type === "result") {
      finish(message.result);
      void child?.destroy().catch(() => undefined);
    }
  });
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    child = new WebviewWindow(label, {
      url: url.href,
      title: spec.title,
      width: spec.width,
      height: spec.height,
      minWidth: spec.minWidth ?? 560,
      minHeight: spec.minHeight ?? 360,
      center: true,
      parent: owner,
      resizable: spec.resizable ?? true,
      minimizable: false,
      maximizable: spec.maximizable ?? false,
      decorations: true,
      skipTaskbar: true,
      visible: false,
      focus: false,
    });
    const created = new Promise<void>((resolve, reject) => {
      void child!.once("tauri://created", () => resolve()).catch(reject);
      void child!.once("tauri://error", (event) => reject(event.payload)).catch(reject);
    });
    void child
      .once("tauri://destroyed", () => {
        if (!settled) destroyedTimer = setTimeout(() => finish(null), 250);
      })
      .catch(() => undefined);

    const didCreate = await Promise.race([created.then(() => true), result.then(() => false)]);
    if (!didCreate) return await result;
    if (abortRequested || settled) {
      await child.destroy().catch(() => undefined);
      return await result;
    }
    const didReady = await Promise.race([
      ready.then(() => true),
      result.then(() => false),
      new Promise<never>((_, reject) => {
        readyTimer = setTimeout(
          () => reject(new Error("Native feature window did not become ready")),
          10_000,
        );
      }),
    ]);
    if (!didReady || settled) return await result;
    try {
      await owner.setEnabled(false);
      disabled = true;
    } catch (error) {
      console.warn("[native-feature] owner could not be disabled", error);
    }
    if (abortRequested || settled) {
      if (disabled) await owner.setEnabled(true).catch(() => undefined);
      return await result;
    }
    await child.show();
    await child.setFocus();
    return await result;
  } catch (error) {
    if (!settled) {
      settled = true;
      cleanup();
    }
    if (disabled) await owner.setEnabled(true).catch(() => undefined);
    await child?.destroy().catch(() => undefined);
    throw error;
  }
}
