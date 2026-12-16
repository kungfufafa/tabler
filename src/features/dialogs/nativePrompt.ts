import type { WebviewWindow as TauriWebviewWindow } from "@tauri-apps/api/webviewWindow";
import type { Window as TauriWindow } from "@tauri-apps/api/window";
import { isTauri } from "@/lib/ipc/transport";
import { isLinux, isWindows, windowsChrome } from "@/lib/platform";
import { NATIVE_PROMPT_WINDOW_PREFIX } from "@/lib/windowKind";
import type { Dialect } from "@/lib/ipc";
import type { ThemeBase } from "@/features/appearance/builtinThemes";
import type { ThemeToken } from "@/features/appearance/tokens";
import { fitNativeModalToWorkArea } from "./nativeModalLayout";
import {
  acquireNativeModalTurn,
  discardPendingNativeModal,
  waitForNativeModalStartup,
} from "./nativeModalQueue";
import {
  disableNativeOwnerInput,
  nativeWindowHasFocus,
  restoreNativeOwnerFocus,
  restoreNativeOwnerInput,
  retireNativeModal,
  verifyPreviousNativeModal,
  waitForNativeOwnerInput,
} from "./nativeOwnerFocus";

export type NativePromptButton = {
  id: string;
  label: string;
  variant?: "default" | "outline" | "destructive";
  disabled?: boolean;
  /** Runs an owner-side action and keeps the prompt open (for adding/removing dynamic fields). */
  stayOpen?: boolean;
  /** Formats the latest JSON textarea value locally and keeps the prompt open. */
  jsonFormat?: { fieldId: string; indent: number | null };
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
    | "multiSelect"
    | "ordered";
  value?: NativePromptFieldValue;
  /** Keep a locally edited value when an owner update changes this field's default. */
  preserveEditedValue?: boolean;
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
  options?: { value: string; label: string; searchText?: string; title?: string }[];
  selectSearch?: {
    placeholder: string;
    emptyMessage: string;
    pinnedValue?: string;
    numberedShortcuts?: boolean;
  };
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
  /** Present related fields as tabs while preserving their values when switching. */
  fieldTabs?: boolean;
  /** Keeps field values visible while the owner saves them. */
  fieldsDisabled?: boolean;
  defaultButtonId?: string;
  /** Focus the enabled default action on open and restore focus when the action changes. */
  focusDefaultButton?: boolean;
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

export type NativePromptSession = {
  update: (spec: NativePromptSpec) => void;
  /** A validated action completed in the owner while the child stayed visible. */
  complete?: (result: NativePromptResult) => void;
};
export type NativePromptHandlers = {
  onSession?: (session: NativePromptSession) => void;
  onValuesChange?: (values: Record<string, NativePromptFieldValue>) => void;
  onAction?: (buttonId: string, values: Record<string, NativePromptFieldValue>) => void;
};

const CHANNEL_PREFIX = "tabler.native-prompt.";
const STARTUP_TIMEOUT_MS = 8_000;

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

  const [{ getCurrentWindow, getAllWindows }, { WebviewWindow }] = await Promise.all([
    import("@tauri-apps/api/window"),
    import("@tauri-apps/api/webviewWindow"),
  ]);
  if (signal?.aborted) return null;

  const owner = getCurrentWindow();
  const releaseTurn = await acquireNativeModalTurn(owner.label, signal);
  if (!releaseTurn) return null;
  try {
    await verifyPreviousNativeModal(owner.label, getAllWindows);
    if (!(await waitForNativeOwnerInput(owner, () => !signal?.aborted))) return null;
    if (signal?.aborted) return null;
    return await showNativePrompt(spec, signal, handlers, owner, WebviewWindow, getAllWindows);
  } finally {
    releaseTurn();
  }
}

async function showNativePrompt(
  spec: NativePromptSpec,
  signal: AbortSignal | undefined,
  handlers: NativePromptHandlers,
  owner: TauriWindow,
  WebviewWindow: typeof TauriWebviewWindow,
  getAllWindows: () => Promise<TauriWindow[]>,
): Promise<NativePromptResult | null> {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const label = `${NATIVE_PROMPT_WINDOW_PREFIX}${suffix}`;
  const url = new URL(window.location.href);
  url.searchParams.set("view", "native-prompt");
  const channel = new BroadcastChannel(nativePromptChannelName(label));

  let readyResolve!: () => void;
  let resultResolve!: (result: NativePromptResult | null) => void;
  let currentSpec = spec;
  let settled = false;
  const session: NativePromptSession = {
    update: (nextSpec) => {
      if (settled) return;
      currentSpec = nextSpec;
      channel.postMessage({
        type: "prompt",
        label,
        spec: nextSpec,
      } satisfies NativePromptChannelMessage);
    },
    complete: (value) => {
      if (settled || destroyed || signal?.aborted) return;
      completedAction = true;
      childAnswered = true;
      finish(value);
    },
  };
  const ready = new Promise<void>((resolve) => {
    readyResolve = resolve;
  });
  const result = new Promise<NativePromptResult | null>((resolve) => {
    resultResolve = resolve;
  });
  let disabled = false;
  let destroyed = false;
  let confirmDestroyed!: (seen: true) => void;
  const nativeDestroyed = new Promise<true>((resolve) => (confirmDestroyed = resolve));
  let showRequested = false;
  let childAnswered = false;
  let completedAction = false;
  let destroyedTimer: ReturnType<typeof setTimeout> | null = null;
  let child: InstanceType<typeof WebviewWindow> | null = null;
  let pendingCreation: Promise<void> | undefined;
  const cleanup = () => {
    signal?.removeEventListener("abort", onAbort);
    if (destroyedTimer) clearTimeout(destroyedTimer);
    channel.close();
  };
  const finish = (value: NativePromptResult | null) => {
    if (settled) return;
    settled = true;
    cleanup();
    resultResolve(value);
  };
  const onAbort = () => finish(null);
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
      if (!settled) childAnswered = message.result !== null;
      finish(message.result);
    }
  });
  signal?.addEventListener("abort", onAbort, { once: true });

  try {
    handlers.onSession?.(session);
    if (settled) return await result;
    const size = {
      width: spec.width ?? 520,
      height: spec.height ?? 260,
      minWidth: spec.minWidth ?? 420,
      minHeight: spec.minHeight ?? 200,
    };
    child = new WebviewWindow(label, {
      url: url.href,
      title: spec.title,
      ...size,
      center: true,
      preventOverflow: isWindows,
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
        destroyed = true;
        confirmDestroyed(true);
        // Let a just-sent BroadcastChannel result arrive before treating a title-bar close as Cancel.
        if (!settled) destroyedTimer = setTimeout(() => finish(null), 250);
      })
      .catch(() => undefined);

    pendingCreation = created;
    const didCreate = await waitForNativeModalStartup(
      created,
      result,
      STARTUP_TIMEOUT_MS,
      "Native prompt window was not created",
    );
    if (didCreate) pendingCreation = undefined;
    if (!didCreate || settled) return await result;
    const hiddenChild = child;
    const hasReady = await waitForNativeModalStartup(
      ready.then(() => fitNativeModalToWorkArea(hiddenChild, size, () => !settled && !destroyed)),
      result,
      STARTUP_TIMEOUT_MS,
      "Native prompt window did not become ready",
    );
    if (!hasReady || settled) return await result;
    disabled = await disableNativeOwnerInput(owner, () => !settled && !destroyed);
    if (settled || destroyed) return await result;
    showRequested = true;
    const windowToShow = child;
    // A late Show reply is harmless if the prompt is already visible.
    await waitForNativeModalStartup(
      windowToShow.show(),
      result,
      STARTUP_TIMEOUT_MS,
      "Native prompt window was not shown",
      () => windowToShow.isVisible(),
    );
    // A visible prompt can finish while foreground activation is still pending.
    if (!settled) void child.setFocus().catch(() => undefined);
    return await result;
  } finally {
    if (!settled) {
      settled = true;
      cleanup();
    }
    const closing = child;
    const shouldRestoreFocus = () => completedAction || !signal?.aborted;
    const childHadFocus =
      childAnswered &&
      showRequested &&
      disabled &&
      closing &&
      !destroyed &&
      shouldRestoreFocus() &&
      (await nativeWindowHasFocus(closing));
    if (isWindows && disabled && completedAction && childHadFocus) {
      // Keep the foreground in Tabler while Windows still has the focused child.
      if (await restoreNativeOwnerInput(owner, getAllWindows)) {
        disabled = false;
        if (await nativeWindowHasFocus(closing))
          await restoreNativeOwnerFocus(owner, label, getAllWindows, shouldRestoreFocus);
      }
    }
    let retired = destroyed;
    if (closing && !destroyed) {
      if (pendingCreation) {
        discardPendingNativeModal(closing, pendingCreation, () => destroyed);
      } else {
        retired = await retireNativeModal(owner.label, closing, nativeDestroyed, getAllWindows);
      }
    }
    if (disabled) {
      const enabled = await restoreNativeOwnerInput(owner, getAllWindows);
      const restoreLinuxWebview = isLinux && completedAction;
      if (enabled && (retired || destroyed) && shouldRestoreFocus()) {
        // GTK can reactivate the owner before the closing child reports its focus state.
        const ownerAlreadyFocused =
          restoreLinuxWebview && !childHadFocus && (await nativeWindowHasFocus(owner));
        if (childHadFocus || ownerAlreadyFocused) {
          // Destroying an owned window while its owner is disabled can leave neither focused.
          await restoreNativeOwnerFocus(
            owner,
            label,
            getAllWindows,
            shouldRestoreFocus,
            restoreLinuxWebview
              ? async () => {
                  const { getCurrentWebview } = await import("@tauri-apps/api/webview");
                  await getCurrentWebview().setFocus();
                }
              : undefined,
          );
        }
      }
    }
  }
}
