import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { emitTo, type EventTarget } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PendingFileConnectionChoice } from "@/features/deeplink/store";
import { ipc, type ConnectionProfile } from "@/lib/ipc";
import { windowWork } from "@/stores/tabs";
import { ConnectionDialogHost } from "./ConnectionDialogHost";
import { openNativeConnectionForm, useConnectionDialog } from "./store";
import { profileKeys } from "./useConnections";

vi.mock("@/lib/ipc/transport", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc/transport")>()),
  isMock: false,
}));

const { openProfile } = vi.hoisted(() => ({
  openProfile: vi.fn<(profileId: string, fileChoice: PendingFileConnectionChoice | null) => void>(),
}));
vi.mock("./openProfile", () => ({ useOpenProfile: () => openProfile }));

type WebviewWindowTarget = Extract<EventTarget, { kind: "WebviewWindow" }>;
const thisWindow: WebviewWindowTarget = { kind: "WebviewWindow", label: "main" };
const otherWindow: WebviewWindowTarget = { kind: "WebviewWindow", label: "other-workspace" };
type Listener = { event: string; target: EventTarget; handler: number };
const listeners = new Map<number, Listener>();
const tauri = window as typeof window & {
  __TAURI_INTERNALS__: { runCallback: (id: number, payload: unknown) => void };
};

beforeEach(() => {
  openProfile.mockClear();
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", {});
  mockWindows(thisWindow.label, otherWindow.label);
  // The SDK mock does not implement emitTo. Keep the real JS adapter and reproduce the native
  // match for WebviewWindow emissions at the IPC boundary, including global listeners.
  mockIPC((command, args) => {
    if (command === "plugin:event|listen") {
      const listener = args as Listener;
      listeners.set(listener.handler, listener);
      return listener.handler;
    }
    if (command === "plugin:event|unlisten") {
      listeners.delete((args as { eventId: number }).eventId);
      return;
    }
    if (command === "plugin:event|emit_to") {
      const { event, payload, target } = args as {
        event: string;
        payload: unknown;
        target: WebviewWindowTarget;
      };
      for (const listener of listeners.values()) {
        const scope = listener.target;
        if (
          listener.event === event &&
          (scope.kind === "Any" ||
            ((scope.kind === "WebviewWindow" || scope.kind === "AnyLabel") &&
              scope.label === target.label))
        ) {
          tauri.__TAURI_INTERNALS__.runCallback(listener.handler, {
            event,
            id: listener.handler,
            payload,
          });
        }
      }
      return;
    }
    throw new Error(`Unexpected Tauri command ${command}`);
  });
  vi.spyOn(ipc.profiles, "list").mockResolvedValue([]);
  vi.spyOn(ipc.settings, "get").mockResolvedValue({});
  useConnectionDialog.setState({ savedId: null });
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
  listeners.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  useConnectionDialog.setState({ savedId: null });
});

async function renderOwner() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <ConnectionDialogHost />
    </QueryClientProvider>,
  );
  await waitFor(() =>
    expect([...listeners.values()].map(({ event }) => event)).toEqual(
      expect.arrayContaining(["connection:form-result", "connection:form-dirty"]),
    ),
  );
  return client;
}

it("opens saved connections only for a form result sent to its own window", async () => {
  await renderOwner();
  await act(() =>
    emitTo(otherWindow, "connection:form-result", {
      child: "foreign-form",
      profileId: "foreign-profile",
      connect: true,
    }),
  );
  expect(openProfile).not.toHaveBeenCalled();
  expect(useConnectionDialog.getState().savedId).toBeNull();

  await act(() =>
    emitTo(thisWindow, "connection:form-result", {
      child: "own-form",
      profileId: "own-profile",
      connect: true,
    }),
  );
  await waitFor(() => expect(openProfile).toHaveBeenCalledExactlyOnceWith("own-profile", null));
  expect(useConnectionDialog.getState().savedId).toBe("own-profile");
});

it("routes the native form password ticket only with its Connect action", async () => {
  await renderOwner();
  const result = { child: "own-form", profileId: "own-profile", passwordTicket: "test-ticket" };

  await act(() => emitTo(otherWindow, "connection:form-result", { ...result, connect: true }));
  await act(() => emitTo(thisWindow, "connection:form-result", { ...result, connect: false }));
  expect(openProfile).not.toHaveBeenCalled();

  await act(() => emitTo(thisWindow, "connection:form-result", { ...result, connect: true }));
  expect(openProfile).toHaveBeenCalledExactlyOnceWith("own-profile", null, "test-ticket");
});

it("adds only its own form draft to the window close guard and clears a clean report", async () => {
  await renderOwner();
  await act(() =>
    emitTo(otherWindow, "connection:form-dirty", {
      child: "foreign-form",
      dirty: true,
      title: "Other workspace draft",
    }),
  );
  expect(windowWork()).toEqual([]);

  const ownReport = { child: "own-form", dirty: true, title: "Own workspace draft" };
  await act(() => emitTo(thisWindow, "connection:form-dirty", ownReport));
  expect(windowWork()).toEqual([expect.objectContaining({ title: ownReport.title })]);

  await act(() => emitTo(thisWindow, "connection:form-dirty", { ...ownReport, dirty: false }));
  expect(windowWork()).toEqual([]);
});

it("starts Connect promptly while the saved profile list is still refreshing", async () => {
  const client = await renderOwner();
  await waitFor(() => expect(client.getQueryState(profileKeys.all)?.status).toBe("success"));
  let finishRefresh!: () => void;
  const pending = new Promise<ConnectionProfile[]>((resolve) => {
    finishRefresh = () => resolve([]);
  });
  const list = vi.mocked(ipc.profiles.list).mockClear().mockReturnValue(pending);
  const profileId = "own-profile";
  const child = "own-form";

  try {
    await act(() =>
      emitTo(thisWindow, "connection:form-result", { child, profileId, connect: false }),
    );
    expect(list).toHaveBeenCalled();
    expect(openProfile).not.toHaveBeenCalled();
    await act(() =>
      emitTo(thisWindow, "connection:form-result", { child, profileId, connect: true }),
    );
    expect(client.getQueryState(profileKeys.all)?.fetchStatus).toBe("fetching");
    expect(openProfile).toHaveBeenCalledExactlyOnceWith(profileId, null);
  } finally {
    await act(async () => finishRefresh());
  }
  expect(openProfile).toHaveBeenCalledExactlyOnceWith(profileId, null);
});

it("transfers the file choice only to the matching native form's Save & Connect", async () => {
  await renderOwner();
  const choice = { files: [{ path: "/tmp/waiting.sql", since: Date.now() }], finish: vi.fn() };
  const child = "sql-file-form";
  let resolveChild!: (label: string) => void;
  const pending = new Promise<string>((resolve) => (resolveChild = resolve));
  vi.spyOn(ipc.windows, "openConnectionForm").mockReturnValue(pending);
  const opening = openNativeConnectionForm("sqlite", null, null, choice);

  try {
    await act(async () => {
      await emitTo(thisWindow, "connection:form-result", {
        child: "unrelated-form",
        profileId: "unrelated-profile",
        connect: true,
      });
      await emitTo(thisWindow, "connection:form-result", {
        child,
        profileId: "created-profile",
        connect: false,
      });
      await emitTo(thisWindow, "connection:form-result", {
        child,
        profileId: "created-profile",
        connect: true,
      });
      await emitTo(thisWindow, "connection:form-dirty", {
        child,
        dirty: false,
        title: "",
        closed: true,
      });
      resolveChild(child);
      await opening;
    });
    expect(openProfile).toHaveBeenCalledTimes(2);
    expect(openProfile).toHaveBeenCalledWith("unrelated-profile", null);
    expect(openProfile).toHaveBeenCalledWith("created-profile", choice);
    expect(choice.finish).not.toHaveBeenCalled();
  } finally {
    resolveChild(child);
    await opening;
  }
});

it("releases a native form choice on close without Connect", async () => {
  await renderOwner();
  const choice = { files: [{ path: "/tmp/waiting.sql", since: Date.now() }], finish: vi.fn() };
  const child = "cancelled-sql-file-form";
  vi.spyOn(ipc.windows, "openConnectionForm").mockResolvedValue(child);
  await openNativeConnectionForm("sqlite", null, null, choice);
  await act(() =>
    emitTo(thisWindow, "connection:form-dirty", {
      child,
      dirty: false,
      title: "",
    }),
  );
  expect(choice.finish).not.toHaveBeenCalled();
  await act(() =>
    emitTo(thisWindow, "connection:form-dirty", {
      child,
      dirty: false,
      title: "",
      closed: true,
    }),
  );
  expect(choice.finish).toHaveBeenCalledOnce();
  expect(openProfile).not.toHaveBeenCalled();
});
