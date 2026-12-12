import { onlineManager } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { resetStartupConnection } from "@/features/connections/startup";
import { resetWindowLabelForTests } from "@/features/tabs/windowHandoff";
import { ipc } from "@/lib/ipc";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { useConnectionsStore } from "@/stores/connections";
import { PREFS_KEY, resetPrefsForTests } from "@/stores/prefs";
import { SESSION_KEY, SESSION_VERSION, type Session } from "@/stores/session";
import { resetSessionForTests } from "@/stores/sessionPersist";
import { resetSessionRestoreForTests } from "@/stores/sessionRestore";
import { useTabsStore } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { useWindowShape } from "@/stores/windowShape";
import { AppShell } from "./AppShell";
import { Providers } from "./providers";

vi.mock("@/lib/platform", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/platform")>()),
  windowsChrome: true,
}));

const sqlite = "p-sample-sqlite";
const savedSession: Session = {
  version: SESSION_VERSION,
  activeProfileId: sqlite,
  workspaces: [
    {
      profileId: sqlite,
      open: true,
      database: null,
      schema: "main",
      activeTab: 0,
      tabs: [
        { kind: "table", table: { schema: "main", name: "users" }, title: "users", view: "table" },
      ],
    },
  ],
};

function launch() {
  render(
    <StrictMode>
      <Providers>
        <AppShell />
      </Providers>
    </StrictMode>,
  );
}

beforeEach(() => {
  resetMockSettings();
  vi.spyOn(navigator, "onLine", "get").mockReturnValue(false);
  onlineManager.setOnline(false);
});

afterEach(() => {
  cleanup();
  onlineManager.setOnline(true);
  resetSessionRestoreForTests();
  resetSessionForTests();
  resetStartupConnection();
  resetWindowLabelForTests();
  resetPrefsForTests();
  useConnectionsStore.setState(useConnectionsStore.getInitialState());
  useTabsStore.setState(useTabsStore.getInitialState());
  useUiStore.setState(useUiStore.getInitialState());
  useWindowShape.setState(useWindowShape.getInitialState());
  vi.restoreAllMocks();
});

it("finishes cold startup and lists saved connections while the WebView is offline", async () => {
  await ipc.settings.set(PREFS_KEY, { startupAction: "welcome", uiLanguage: "en-US" });
  const connect = vi.spyOn(ipc.connections, "connect");
  launch();

  await waitFor(() => expect(useWindowShape.getState().shape).toBe("welcome"), { timeout: 3000 });
  expect(await screen.findByRole("option", { name: /Tabler Sample/i })).toBeVisible();
  expect(connect).not.toHaveBeenCalled();
  expect(navigator.onLine).toBe(false);
});

it("reopens a saved SQLite workspace offline and accepts a retry after a database read error", async () => {
  await ipc.settings.set(PREFS_KEY, { startupAction: "workspaces", uiLanguage: "en-US" });
  await ipc.settings.set(SESSION_KEY, savedSession);
  const connect = vi.spyOn(ipc.connections, "connect");
  const rows = vi
    .spyOn(ipc.browse, "rows")
    .mockRejectedValueOnce(new Error("Could not read SQLite"));
  launch();

  await waitFor(() => expect(connect).toHaveBeenCalledExactlyOnceWith(sqlite), { timeout: 3000 });
  expect(await screen.findByText("Could not read SQLite")).toBeVisible();
  expect(useWindowShape.getState()).toMatchObject({ shape: "workspace", opening: false });
  expect(rows).toHaveBeenCalledTimes(1);
  const addRow = screen.getByRole("button", { name: "Add row" });
  expect(addRow).toBeDisabled();

  fireEvent.click(screen.getByRole("button", { name: "Try Again" }));

  await waitFor(() => expect(addRow).toBeEnabled());
  expect(screen.queryByText("Could not read SQLite")).not.toBeInTheDocument();
  expect(rows).toHaveBeenCalledTimes(2);
  expect(rows.mock.calls[1]?.[1].table).toEqual({ schema: "main", name: "users" });
  expect(navigator.onLine).toBe(false);
});
