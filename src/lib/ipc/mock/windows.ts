import type { WindowHandoff } from "../bindings/WindowHandoff";
import { mockEmit, mockError, registerMock } from "./transport";

/**
 * Mock windows (`pnpm dev:mock`): a new window is a new browser tab of the same app with
 * `?window=w-N`; its handoff waits in localStorage until that tab takes it, so "Open in New
 * Window" and "Move Tab to New Window" can be tried in a browser. Every tab has its own in-memory
 * backend, as every real window has its own renderer stores (and connects again).
 */

const HANDOFF_PREFIX = "tabler.mock.handoff.";
const COUNTER_KEY = "tabler.mock.window-counter";
const MOVE_PREFIX = "tabler.mock.tab-move.";

type MockTabMove = {
  source: string;
  child: string;
  phase: "opening" | "ready" | "commit" | "cancel" | "opened";
};

/** What each mock window last reported as its connections. */
export const mockWindowConnections = new Map<string, string[]>();
/** Windows opened in this tab (tests read it; `window.open` is skipped there). */
export const mockOpenedWindows: { label: string; handoff: WindowHandoff | null }[] = [];

/** This tab's window label: `?window=` of its URL, else the main window. */
export function mockWindowLabel(): string {
  try {
    return new URLSearchParams(globalThis.location?.search ?? "").get("window") || "main";
  } catch {
    return "main";
  }
}

function storage(): Storage | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}

function nextLabel(): string {
  const store = storage();
  const n = Number(store?.getItem(COUNTER_KEY) ?? "1") + 1;
  store?.setItem(COUNTER_KEY, String(n));
  return `w-${n}`;
}

function mockTabMove(moveId: string): MockTabMove | null {
  const raw = storage()?.getItem(MOVE_PREFIX + moveId);
  return raw ? (JSON.parse(raw) as MockTabMove) : null;
}

function setMockTabMove(moveId: string, move: MockTabMove): void {
  storage()?.setItem(MOVE_PREFIX + moveId, JSON.stringify(move));
}

function waitForMove(
  moveId: string,
  pending: MockTabMove["phase"],
  timeout: number,
): Promise<MockTabMove | null> {
  return new Promise((resolve) => {
    const finish = (move: MockTabMove | null) => {
      clearTimeout(timer);
      window.removeEventListener("storage", received);
      resolve(move);
    };
    const received = (e?: StorageEvent) => {
      if (e && e.key !== MOVE_PREFIX + moveId) return;
      const move = mockTabMove(moveId);
      if (move?.phase !== pending) finish(move);
    };
    const timer = setTimeout(() => finish(null), timeout);
    window.addEventListener("storage", received);
    received();
  });
}

registerMock("window_open", ({ handoff, moveId, sourceConnectionId }) => {
  const id = typeof moveId === "string" ? moveId : null;
  const source = mockWindowLabel();
  if (id) {
    if (typeof sourceConnectionId !== "string")
      mockError("INVALID_INPUT", "A tab move needs its source connection.");
    if (!mockWindowConnections.get(source)?.includes(sourceConnectionId))
      mockError("CANCELLED", "The source workspace no longer owns that connection.");
  }
  const label = nextLabel();
  const parked = handoff ? { ...(handoff as WindowHandoff), ...(id && { moveId: id }) } : null;
  if (parked) storage()?.setItem(HANDOFF_PREFIX + label, JSON.stringify(parked));
  mockOpenedWindows.push({ label, handoff: parked });
  if (id)
    setMockTabMove(id, {
      source,
      child: label,
      phase: import.meta.env.MODE === "test" ? "ready" : "opening",
    });
  if (import.meta.env.MODE === "test") return label;
  const url = new URL(globalThis.location.href);
  url.searchParams.set("window", label);
  const child = globalThis.open(url.toString(), "_blank");
  if (!id) return label;
  return (async () => {
    if (child && (await waitForMove(id, "opening", 75_000))?.phase === "ready") return label;
    storage()?.removeItem(MOVE_PREFIX + id);
    storage()?.removeItem(HANDOFF_PREFIX + label);
    child?.close();
    throw new Error("The new window could not open the tab.");
  })();
});

registerMock("window_prepare_tab_move", async ({ moveId, ready }) => {
  const id = String(moveId);
  const move = mockTabMove(id);
  if (!move || move.child !== mockWindowLabel() || move.phase !== "opening") return false;
  setMockTabMove(id, { ...move, phase: ready ? "ready" : "cancel" });
  if (!ready) return false;
  const decision = await waitForMove(id, "ready", 30_000);
  return decision?.phase === "commit";
});

registerMock("window_finish_tab_move", async ({ child, moveId, commit }) => {
  const id = String(moveId);
  const move = mockTabMove(id);
  if (move?.phase !== "ready" || move.child !== child || move.source !== mockWindowLabel())
    return false;
  if (import.meta.env.MODE === "test" || !commit) {
    storage()?.removeItem(MOVE_PREFIX + id);
    return true;
  }
  setMockTabMove(id, { ...move, phase: "commit" });
  const result = await waitForMove(id, "commit", 15_000);
  storage()?.removeItem(MOVE_PREFIX + id);
  return result?.phase === "opened";
});

registerMock("window_confirm_tab_move", ({ moveId, opened }) => {
  const id = String(moveId);
  const move = mockTabMove(id);
  if (!move || move.child !== mockWindowLabel() || move.phase !== "commit") return false;
  setMockTabMove(id, { ...move, phase: opened ? "opened" : "cancel" });
  return opened === true;
});

/** The label `window_route_profile` answers with (tests set it: a workspace window is open). */
export const mockWorkspaceWindow: { label: string | null } = { label: null };
/** Profiles the Welcome window sent to a workspace window. */
export const mockRoutedProfiles: string[] = [];

// Every mock window is its own app: no other window holds a connection.
registerMock("window_route_profile", ({ profileId }) => {
  if (mockWorkspaceWindow.label !== null) mockRoutedProfiles.push(String(profileId));
  return mockWorkspaceWindow.label;
});

registerMock("window_take_handoff", () => {
  const key = HANDOFF_PREFIX + mockWindowLabel();
  const raw = storage()?.getItem(key) ?? null;
  if (raw === null) return null;
  storage()?.removeItem(key);
  try {
    return JSON.parse(raw) as WindowHandoff;
  } catch {
    return null;
  }
});
registerMock("window_finish_handoff", () => undefined);

registerMock("window_set_connections", ({ connectionIds }) => {
  mockWindowConnections.set(mockWindowLabel(), [...((connectionIds as string[]) ?? [])]);
  return null;
});

registerMock("window_label", () => mockWindowLabel());

registerMock("window_save_close_state", () => null);

registerMock("window_session_instances", () =>
  Object.fromEntries(
    [mockWindowLabel(), mockWorkspaceWindow.label].flatMap((label) =>
      label && (label === "main" || label === "welcome" || label.startsWith("w-"))
        ? [[label, `mock-session-${label}`]]
        : [],
    ),
  ),
);

/** Every mock window is its own app: the main one keeps the session (tests may change it). */
export const mockSessionOwner = { label: "main" };

registerMock("window_is_session_owner", () => mockWindowLabel() === mockSessionOwner.label);

let quitAttempt: string | null = null;
registerMock("request_quit", () => {
  quitAttempt ??= crypto.randomUUID();
  mockEmit("app:quit-requested", quitAttempt);
});
registerMock("active_quit", () => quitAttempt);
registerMock("cancel_quit", ({ attempt }) => {
  if (quitAttempt !== null && attempt === quitAttempt) {
    quitAttempt = null;
    mockEmit("app:quit-cancelled", attempt);
  }
});

/**
 * Sections the Settings window was asked for (tests read it). In the browser mock Settings stays
 * the in-window dialog (`openSettings`), so nothing calls this but tests; a tab opened with
 * `?view=settings` shows the Settings window's own layout.
 */
export const mockSettingsOpens: (string | null)[] = [];

registerMock("window_open_settings", ({ section }) => {
  mockSettingsOpens.push((section as string | null | undefined) ?? null);
  return null;
});
registerMock("window_close_settings", () => null);

// The browser has no native child webview; the export host falls back to its in-page dialog.
registerMock("window_open_export", () => {
  throw new Error("Native export window unavailable");
});
registerMock("window_open_backup", () => {
  throw new Error("Native Backup or Restore window unavailable");
});
registerMock("window_take_backup_request", () => null);
registerMock("window_request_backup_sync", () => {
  throw new Error("Native Backup or Restore window unavailable");
});
registerMock("window_backup_message", () => {
  throw new Error("Native Backup or Restore window unavailable");
});
registerMock("window_restore_workspace_request", () => []);
registerMock("window_restore_workspace_reply", () => false);
registerMock("window_open_export_pattern", () => {
  throw new Error("Native filename editor unavailable");
});
registerMock("window_take_export_pattern", () => null);
registerMock("window_show_export_pattern", () => null);
registerMock("window_focus_export_pattern", () => false);
registerMock("window_finish_export_pattern", () => null);
registerMock("window_open_connection_picker", () => {
  throw new Error("Native connection picker unavailable");
});
registerMock("window_select_connection_kind", () => {
  throw new Error("Native connection picker unavailable");
});
registerMock("window_close_connection_picker", () => null);
registerMock("window_connection_picker_action", () => {
  throw new Error("Native connection picker unavailable");
});
registerMock("window_open_connection_form", () => {
  throw new Error("Native connection form unavailable");
});
registerMock("window_take_connection_form_kind", () => null);
registerMock("window_take_connection_form_profile_id", () => null);
registerMock("window_take_connection_form_prefill", () => null);
registerMock("window_close_connection_form", () => null);
registerMock("window_connection_form_result", () => null);
registerMock("window_connection_form_dirty", () => null);
registerMock("window_export_message", () => {
  throw new Error("Native export window unavailable");
});
registerMock("window_close_export", () => null);
registerMock("window_open_quick_look", () => {
  throw new Error("Native Quick Look window unavailable");
});
registerMock("window_take_quick_look", () => null);
registerMock("window_quick_look_message", () => {
  throw new Error("Native Quick Look window unavailable");
});
registerMock("window_close_quick_look", () => null);

let settingsSectionTaken = false;

/** A `?view=settings` tab's `?section=`, once (the parked section of the real window). */
registerMock("window_take_settings_section", () => {
  if (settingsSectionTaken) return null;
  settingsSectionTaken = true;
  try {
    return new URLSearchParams(globalThis.location?.search ?? "").get("section");
  } catch {
    return null;
  }
});

/** Test helper: the Settings window's section can be taken again. */
export function resetMockSettingsWindow(): void {
  settingsSectionTaken = false;
  mockSettingsOpens.length = 0;
}
