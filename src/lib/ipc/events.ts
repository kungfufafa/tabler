import type { SyncRunNowRequest } from "@/features/backup/syncSchedule";
import type { ConnectionStatusEvent } from "./bindings/ConnectionStatusEvent";
import type { DatabaseKind } from "./bindings/DatabaseKind";
import type { LocationsInfo } from "./bindings/LocationsInfo";
import type { SettingsActivation } from "./bindings/SettingsActivation";
import type { SqliteSshEvent } from "./bindings/SqliteSshEvent";
import type { SshPromptDone } from "./bindings/SshPromptDone";
import type { SshPromptRequest } from "./bindings/SshPromptRequest";
import type { TableRef } from "./bindings/TableRef";
import type { TunnelStatusEvent } from "./bindings/TunnelStatusEvent";
import { ipc } from "./index";
import { isMock } from "./transport";

export type Unlisten = () => void;
export type SettingsSectionUpdate = SettingsActivation | string | null;

type EventMap = {
  "connection:status": ConnectionStatusEvent;
  "tunnel:status": TunnelStatusEvent;
  /** An SSH server asks a keyboard-interactive (2FA) question; answer with `answerSshPrompt`. */
  "ssh:prompt": SshPromptRequest;
  /** The backend no longer waits for the answer to that question (drop its dialog). */
  "ssh:prompt-done": SshPromptDone;
  /** A native menu item was chosen; the payload is its action id (see `useNativeMenu`). */
  "menu:action": string;
  /**
   * Quit was asked for (the app menu's Quit item, Dock Quit / logout / shutdown with unsaved work,
   * or an exit request while the window is open). A clean renderer answers with the attempt ID.
   */
  "app:quit-requested": string;
  "app:quit-cancelled": string;
  /** URLs or files to open are waiting (`ipc.deeplink.takePending`); sent to the focused window. */
  "deeplink:open": null;
  /** SQLite over SSH: changes uploaded, a remote change found (conflict), an upload failed. */
  "sqlite-ssh:status": SqliteSshEvent;
  /** The window that kept the session saved closed: this one does from now on. */
  "window:session-owner": null;
  /** Another workspace window asked the session owner to run a saved Sync schedule now. */
  "sync:run-scheduled": SyncRunNowRequest;
  /** Another workspace changed the saved Sync schedules or their run history. */
  "sync:schedules-changed": { from: string };
  /** A native Backup / Restore window asked its workspace host to open Sync Database. */
  "backup:open-sync": null;
  /** Workspace requests and replies between a registered Backup / Restore child and its owner. */
  "backup:message": { child: string; message: unknown };
  /** A Restore check or schema refresh requested from another live workspace. */
  "restore:workspace-request": { requestId: string; request: unknown };
  "restore:reservation-released": { reservationId: string };
  /** A connection was picked in the Welcome window: this (workspace) window opens the profile. */
  "window:open-profile": string;
  /** A connection profile was saved. Refresh it from the local store. */
  "profile:changed": string;
  /** Custom connection tags were saved. Read the committed catalog. */
  "connection-tags:changed": null;
  /** Another window saved the preferences (`changed`: the keys it changed, with their values). */
  "prefs:changed": { from: string; changed: Record<string, unknown> };
  /** Another window set, changed or turned off the passcode. */
  "lock:changed": { from: string; enabled: boolean };
  /** Settings was reopened from another window, with a section or with its current one. */
  "settings:section": SettingsSectionUpdate;
  "settings:quit-close": string;
  "mcp-activity:refresh": null;
  "export:message": { child: string; message: unknown };
  "export:pattern-result": { child: string; pattern: string | null };
  /** A native import committed rows or created a table. Refresh the workspace's cached data. */
  "import:committed": { connectionId: string; database: string | null; table: TableRef };
  "quick-look:message": { child: string; message: unknown };
  /** The Welcome window's native connection picker selected a database. */
  "connection:picker-selected":
    | { child: string; action: "select"; kind: DatabaseKind }
    | { child: string; action: "import" | "new-group" | "cancel" };
  /** A profile was saved in a native connection form; connect it when requested. */
  "connection:form-result": {
    child: string;
    profileId: string;
    connect: boolean;
    passwordTicket?: string;
  };
  /** Unsaved connection-form edits are counted by the owning window's close / quit guard. */
  "connection:form-dirty": { child: string; dirty: boolean; title: string; closed?: boolean };
  /** Settings ▸ Locations moved a folder in another window (`queries`: the saved queries' one). */
  "locations:changed": { from: string; info: LocationsInfo; queries: boolean };
  /** Settings ▸ AI Assistant stored or removed an API key in another window. */
  "assistant:keys-changed": { from: string };
  /** A window is about to restart the app: write what waits to be saved now. */
  "app:flush-saves": { from: string };
  /** A window checked for a release or downloaded the available package. */
  "update:availability-changed": null;
};

/** Subscribes to a global backend event (Tauri `listen`, or the mock emitter in the browser). */
export async function listenEvent<K extends keyof EventMap>(
  name: K,
  handler: (payload: EventMap[K]) => void,
): Promise<Unlisten> {
  if (isMock) {
    const { mockListen } = await import("./mock/transport");
    return mockListen(name, handler as (payload: unknown) => void);
  }
  const { listen } = await import("@tauri-apps/api/event");
  const unlisten = await listen<EventMap[K]>(name, (e) => handler(e.payload));
  return unlisten;
}

/** Subscribes first, then reconciles a quit that began while this window was mounting. */
export function listenForQuitRequests(
  requested: (attempt: string) => void,
  cancelled: (attempt: string) => void,
): Unlisten {
  let disposed = false;
  let observed = 0;
  let current: string | null = null;
  const onRequest = (attempt: string) => {
    if (disposed) return;
    observed++;
    current = attempt;
    requested(attempt);
  };
  const onCancel = (attempt: string) => {
    if (disposed) return;
    observed++;
    if (current === attempt) current = null;
    cancelled(attempt);
  };
  const listeners = [
    listenEvent("app:quit-requested", onRequest),
    listenEvent("app:quit-cancelled", onCancel),
  ];
  void Promise.all(listeners)
    .then(async () => {
      if (disposed) return;
      const before = observed;
      const attempt = await ipc.app.activeQuit();
      if (disposed || observed !== before || attempt === current) return;
      if (current !== null) onCancel(current);
      if (attempt !== null) onRequest(attempt);
    })
    .catch(() => undefined);
  return () => {
    disposed = true;
    for (const listener of listeners)
      void listener.then((unlisten) => unlisten()).catch(() => undefined);
  };
}

/** Identifies this window's renderer in the events it broadcasts (it ignores its own). */
export const RENDERER_ID: string =
  globalThis.crypto?.randomUUID?.() ?? `r-${Date.now()}-${Math.random().toString(36).slice(2)}`;

/**
 * Sends an event to every window (this one included: compare `from` with `RENDERER_ID`). Tauri
 * `emit`, or the mock emitter in the browser.
 */
export async function broadcastEvent<K extends keyof EventMap>(
  name: K,
  payload: EventMap[K],
): Promise<void> {
  if (isMock) {
    const { mockEmit } = await import("./mock/transport");
    mockEmit(name, payload);
    return;
  }
  const { emit } = await import("@tauri-apps/api/event");
  await emit(name, payload);
}

/**
 * Subscribes to a backend event sent to this window only (`emit_to` its label: native menu
 * actions go to the focused window). A global `listenEvent` would also hear the other windows'.
 */
export async function listenWindowEvent<K extends keyof EventMap>(
  name: K,
  handler: (payload: EventMap[K]) => void,
): Promise<Unlisten> {
  if (isMock) return listenEvent(name, handler);
  const { getCurrentWebviewWindow } = await import("@tauri-apps/api/webviewWindow");
  return getCurrentWebviewWindow().listen<EventMap[K]>(name, (e) => handler(e.payload));
}

/** Observes one native child, including a close that occurred before its label reached the owner. */
export function observeWindowClose(label: string, onClose: () => void): Unlisten {
  let disposed = false;
  let unlisten: Unlisten | undefined;
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    unlisten?.();
  };
  const closed = () => {
    if (disposed) return;
    dispose();
    onClose();
  };
  void (async () => {
    const [{ listen, TauriEvent }, { Window }] = await Promise.all([
      import("@tauri-apps/api/event"),
      import("@tauri-apps/api/window"),
    ]);
    if (disposed) return;
    const stop = await listen(TauriEvent.WINDOW_DESTROYED, closed, {
      target: { kind: "Window", label },
    });
    if (disposed) {
      stop();
      return;
    }
    unlisten = stop;
    if ((await Window.getByLabel(label)) === null) closed();
  })().catch((error: unknown) => {
    if (!disposed) console.warn("[window-focus] could not observe the child window", error);
  });
  return dispose;
}
