import { isTauri } from "@/lib/ipc/transport";
import { windowsChrome } from "@/lib/platform";
import { NATIVE_PROMPT_WINDOW_PREFIX } from "@/lib/windowKind";
import type { Dialect } from "@/lib/ipc";
import type { ThemeBase } from "@/features/appearance/builtinThemes";
import type { ThemeToken } from "@/features/appearance/tokens";

export type NativePromptButton = {
  id: string;
  label: string;
  variant?: "default" | "outline" | "destructive";
  disabled?: boolean;
  /** Runs an owner-side action and keeps the prompt open (for adding/removing dynamic fields). */
  stayOpen?: boolean;
};

export type NativePromptShortcut = { combo: string; buttonId: string };
export type NativePromptFieldValue = string | boolean;

export type NativePromptField = {
  id: string;
  label: string;
  type:
    | "text"
    | "textarea"
    | "sql"
    | "themeColor"
    | "themePreview"
    | "password"
    | "date"
    | "number"
    | "checkbox"
    | "file"
    | "select"
    | "color"
    | "ordered";
  value?: NativePromptFieldValue;
  placeholder?: string;
  required?: boolean;
  confirmValue?: string;
  confirmWithFieldId?: string;
  min?: string;
  max?: string;
  step?: string;
  maxLength?: number;
  accept?: string;
  rows?: number;
  dialect?: Dialect;
  themePreview?: { base: ThemeBase; tokens: Partial<Record<ThemeToken, string>> };
  options?: { value: string; label: string }[];
};

export type NativePromptDetail = {
  label?: string;
  text: string;
  copy?: boolean;
};

export type NativePromptResult = {
  buttonId: string | null;
  values: Record<string, NativePromptFieldValue>;
};

export type NativePromptSpec = {
  title: string;
  message: string;
  details?: NativePromptDetail[];
  /** Adds a live filter over detail labels and text (useful for history / log windows). */
  searchDetailsPlaceholder?: string;
  /** Prevents closing from the native title bar while a non-cancellable operation runs. */
  closeDisabled?: boolean;
  buttons: NativePromptButton[];
  fields?: NativePromptField[];
  defaultButtonId?: string;
  /** Bare Enter advances between text fields, submitting on the last one. */
  enterAdvances?: boolean;
  shortcuts?: NativePromptShortcut[];
  width?: number;
  height?: number;
  minWidth?: number;
  minHeight?: number;
  resizable?: boolean;
};

export type NativePromptChannelMessage =
  | { type: "hello"; label: string }
  | { type: "prompt"; label: string; spec: NativePromptSpec }
  | { type: "ready"; label: string }
  | { type: "values"; label: string; values: Record<string, NativePromptFieldValue> }
  | {
      type: "action";
      label: string;
      buttonId: string;
      values: Record<string, NativePromptFieldValue>;
    }
  | { type: "result"; label: string; result: NativePromptResult | null };

export type NativePromptSession = { update: (spec: NativePromptSpec) => void };
export type NativePromptHandlers = {
  onSession?: (session: NativePromptSession) => void;
  onValuesChange?: (values: Record<string, NativePromptFieldValue>) => void;
  onAction?: (buttonId: string, values: Record<string, NativePromptFieldValue>) => void;
};

const CHANNEL_PREFIX = "tabler.native-prompt.";
const queueByOwner = new Map<string, Promise<void>>();

export function nativePromptChannelName(label: string): string {
  return `${CHANNEL_PREFIX}${label}`;
}

/** Whether this desktop platform can show a feature as an owned native window. */
export function supportsNativePromptWindows(): boolean {
  return isTauri() && windowsChrome;
}

/**
 * Opens a serialized, owned WebView window for a confirmation or small form. BroadcastChannel
 * keeps prompt text and values in memory instead of writing them to local storage. The owner stays
 * disabled until the prompt returns a result or is dismissed from its title bar.
 */
export async function openNativePrompt(
  spec: NativePromptSpec,
  signal?: AbortSignal,
  handlers: NativePromptHandlers = {},
): Promise<NativePromptResult | null> {
  if (!supportsNativePromptWindows()) throw new Error("Native prompt windows are unavailable");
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
  let queueReleased = false;
  const releaseQueue = () => {
    if (queueReleased) return;
    queueReleased = true;
    releaseTurn();
  };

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
    releaseQueue();
    return null;
  }

  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const label = `${NATIVE_PROMPT_WINDOW_PREFIX}${suffix}`;
  const url = new URL(window.location.href);
  url.searchParams.set("view", "native-prompt");
  const channel = new BroadcastChannel(nativePromptChannelName(label));

  let readyResolve!: () => void;
  let resultResolve!: (result: NativePromptResult | null) => void;
  let currentSpec = spec;
  const session: NativePromptSession = {
    update: (nextSpec) => {
      currentSpec = nextSpec;
      channel.postMessage({
        type: "prompt",
        label,
        spec: nextSpec,
      } satisfies NativePromptChannelMessage);
    },
  };
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const result = new Promise<NativePromptResult | null>((resolve) => {
    resultResolve = resolve;
  });
  let settled = false;
  let disabled = false;
  let abortRequested = false;
  let destroyedTimer: ReturnType<typeof setTimeout> | null = null;
  let readyTimer: ReturnType<typeof setTimeout> | null = null;
  let child: InstanceType<typeof WebviewWindow> | null = null;
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    if (destroyedTimer) clearTimeout(destroyedTimer);
    if (readyTimer) clearTimeout(readyTimer);
    channel.close();
    releaseQueue();
  };
  const finish = (value: NativePromptResult | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    resultResolve(value);
    if (disabled) void owner.setEnabled(true).catch(() => undefined);
  };
  const onAbort = () => {
    abortRequested = true;
    finish(null);
    void child?.destroy().catch(() => undefined);
  };
  channel.addEventListener("message", (event: MessageEvent<NativePromptChannelMessage>) => {
    const message = event.data;
    if (!message || message.label !== label) return;
    if (message.type === "hello") {
      channel.postMessage({
        type: "prompt",
        label,
        spec: currentSpec,
      } satisfies NativePromptChannelMessage);
    } else if (message.type === "ready") {
      readyResolve();
    } else if (message.type === "values") {
      handlers.onValuesChange?.(message.values);
    } else if (message.type === "action") {
      handlers.onAction?.(message.buttonId, message.values);
    } else if (message.type === "result") {
      finish(message.result);
    }
  });
  handlers.onSession?.(session);
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    child = new WebviewWindow(label, {
      url: url.href,
      title: spec.title,
      width: spec.width ?? 520,
      height: spec.height ?? 260,
      minWidth: spec.minWidth ?? 420,
      minHeight: spec.minHeight ?? 200,
      center: true,
      parent: owner,
      resizable: spec.resizable ?? false,
      minimizable: false,
      maximizable: false,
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
        // Let a just-sent BroadcastChannel result arrive before treating a title-bar close as Cancel.
        if (!settled) destroyedTimer = setTimeout(() => finish(null), 250);
      })
      .catch(() => undefined);

    const didCreate = await Promise.race([created.then(() => true), result.then(() => false)]);
    if (!didCreate) return await result;
    if (abortRequested || settled) {
      await child.destroy().catch(() => undefined);
      return await result;
    }
    const hasReady = await Promise.race([
      ready.then(() => true),
      result.then(() => false),
      new Promise<never>((_, reject) => {
        readyTimer = setTimeout(
          () => reject(new Error("Native prompt window did not become ready")),
          8000,
        );
      }),
    ]);
    if (!hasReady || settled) return await result;
    try {
      await owner.setEnabled(false);
      disabled = true;
    } catch (error) {
      console.warn("[native-prompt] owner could not be disabled", error);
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
