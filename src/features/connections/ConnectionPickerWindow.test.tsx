import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Providers } from "@/app/providers";
import { actions } from "@/features/palette/actions";
import { ipc } from "@/lib/ipc";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { useAppInfoStore } from "@/stores/appInfo";
import { PREFS_KEY, resetPrefsForTests } from "@/stores/prefs";
import { ConnectionPickerWindow } from "./ConnectionPickerWindow";
import { useConnectionPickerPrefs } from "./store";

const getCurrentWindow = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow }));

const orphanError = { code: "INTERNAL", message: "invalid connection picker window" };

function mockNativeWindow(label = "connection-picker-test") {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  const destroy = vi.fn<() => Promise<void>>().mockResolvedValue(undefined);
  getCurrentWindow.mockReturnValue({ label, destroy });
  return destroy;
}

beforeEach(() => {
  resetPrefsForTests();
  useAppInfoStore.setState({ info: null });
  useConnectionPickerPrefs.setState({ lastKind: null });
});
afterEach(() => {
  resetPrefsForTests();
  getCurrentWindow.mockReset();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("loads the saved language and follows another window without resetting the provider search", async () => {
  vi.spyOn(ipc.settings, "get").mockResolvedValue({ [PREFS_KEY]: { uiLanguage: "id" } });
  render(
    <Providers aux>
      <ConnectionPickerWindow />
    </Providers>,
  );
  const search = await screen.findByRole("textbox", { name: "Cari database" });
  expect(screen.getByRole("button", { name: "Buat" })).toBeInTheDocument();
  fireEvent.change(search, { target: { value: "SQLite" } });

  await waitFor(() => {
    act(() => mockEmit("prefs:changed", { from: "other-window", changed: { uiLanguage: "fr" } }));
    expect(screen.getByRole("textbox", { name: "Rechercher des bases de données" })).toBe(search);
  });
  expect(search).toHaveValue("SQLite");
  expect(screen.getByRole("radio", { name: "SQLite" })).toHaveAttribute("aria-checked", "true");
  expect(screen.getByRole("button", { name: "Créer" })).toBeInTheDocument();
});

it("focuses Search when the provider picker opens", () => {
  render(<ConnectionPickerWindow />);
  expect(screen.getByRole("textbox", { name: "Search databases" })).toHaveFocus();
});

it("opens the matching connection form with Enter from search", () => {
  const select = vi.spyOn(ipc.windows, "selectConnectionKind").mockResolvedValue(undefined);
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker").mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const search = screen.getByRole("textbox", { name: "Search databases" });

  fireEvent.change(search, { target: { value: "no such database" } });
  expect(screen.getByText("No matches")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(select).not.toHaveBeenCalled();

  fireEvent.change(search, { target: { value: "SQLite" } });
  fireEvent.keyDown(search, { key: "Enter", isComposing: true });
  expect(select).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(select).toHaveBeenCalledExactlyOnceWith("sqlite");
  fireEvent.keyDown(search, { key: "Escape" });
  expect(close).not.toHaveBeenCalled();
});

it("keeps the keyboard-selected provider when the full catalog arrives", async () => {
  const core = await ipc.appInfo();
  const select = vi.spyOn(ipc.windows, "selectConnectionKind").mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const mysql = screen.getByRole("radio", { name: "MySQL" });
  const mariadb = screen.getByRole("radio", { name: "MariaDB" });
  const sqlite = screen.getByRole("radio", { name: "SQLite" });
  mysql.focus();
  fireEvent.keyDown(mysql, { key: "ArrowRight" });
  fireEvent.keyDown(mariadb, { key: "ArrowRight" });
  expect(sqlite).toHaveFocus();
  expect(sqlite).toHaveAttribute("aria-checked", "true");

  act(() => useAppInfoStore.setState({ info: { ...core, kinds: [...core.kinds!, "duckdb"] } }));
  expect(screen.getByRole("radio", { name: "DuckDB" })).toBeInTheDocument();
  expect(sqlite).toHaveFocus();
  expect(sqlite).toHaveAttribute("aria-checked", "true");
  fireEvent.click(screen.getByRole("button", { name: "Create" }));
  expect(select).toHaveBeenCalledExactlyOnceWith("sqlite");
});

it("leaves composing Enter and arrows to the input method on a provider tile", () => {
  const select = vi.spyOn(ipc.windows, "selectConnectionKind").mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const tile = screen.getByRole("radio", { name: "MySQL" });
  tile.focus();

  fireEvent.keyDown(tile, { key: "ArrowRight", isComposing: true });
  fireEvent.keyDown(tile, { key: "Enter", isComposing: true });
  expect(tile).toHaveFocus();
  expect(tile).toHaveAttribute("aria-checked", "true");
  expect(select).not.toHaveBeenCalled();

  fireEvent.keyDown(tile, { key: "Enter" });
  expect(select).toHaveBeenCalledExactlyOnceWith("mysql");
});

it("reports a failed provider selection and retries on a new Enter press", async () => {
  const select = vi
    .spyOn(ipc.windows, "selectConnectionKind")
    .mockRejectedValueOnce(new Error("The picker could not send the selection"))
    .mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const search = screen.getByRole("textbox", { name: "Search databases" });
  fireEvent.change(search, { target: { value: "SQLite" } });
  await act(async () => fireEvent.keyDown(search, { key: "Enter" }));
  expect(search).toHaveValue("SQLite");
  expect(search).toHaveFocus();

  fireEvent.keyDown(search, { key: "Enter", repeat: true });
  expect(select).toHaveBeenCalledExactlyOnceWith("sqlite");
  expect(screen.getByRole("alert")).toHaveTextContent("The picker could not send the selection");

  await act(async () => fireEvent.keyDown(search, { key: "Enter" }));
  expect(select.mock.calls).toEqual([["sqlite"], ["sqlite"]]);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("tells the user to reopen an orphaned picker and leaves only its local close action", async () => {
  const destroy = mockNativeWindow();
  const select = vi.spyOn(ipc.windows, "selectConnectionKind").mockRejectedValue(orphanError);
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker");
  const action = vi.spyOn(ipc.windows, "connectionPickerAction");
  render(<ConnectionPickerWindow />);
  const search = screen.getByRole("textbox", { name: "Search databases" });
  fireEvent.change(search, { target: { value: "SQLite" } });
  fireEvent.click(screen.getByRole("button", { name: "Create" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(/open it again/i);
  expect(screen.getByRole("button", { name: "Close" })).toHaveFocus();
  expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Import Connection" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "New group" })).toBeDisabled();
  fireEvent.keyDown(search, { key: "Enter" });
  expect(select).toHaveBeenCalledExactlyOnceWith("sqlite");
  expect(action).not.toHaveBeenCalled();
  expect(destroy).not.toHaveBeenCalled();

  fireEvent.keyDown(search, { key: "Escape" });
  await waitFor(() => expect(destroy).toHaveBeenCalledOnce());
  expect(close).not.toHaveBeenCalled();
});

it.each(["Escape", "Close shortcut"] as const)(
  "routes immediate %s to the local close while orphan focus transfers",
  async (gesture) => {
    const destroy = mockNativeWindow();
    const select = vi.spyOn(ipc.windows, "selectConnectionKind").mockRejectedValue(orphanError);
    const close = vi.spyOn(ipc.windows, "closeConnectionPicker");
    render(
      <KeyboardProvider>
        <ConnectionPickerWindow />
      </KeyboardProvider>,
    );
    const search = screen.getByRole("textbox", { name: "Search databases" });
    const closeButton = screen.getByRole("button", { name: "Cancel" });
    fireEvent.change(search, { target: { value: "SQLite" } });
    expect(search).toHaveFocus();

    const repeatedEscape = new KeyboardEvent("keydown", {
      key: "Escape",
      repeat: true,
      bubbles: true,
      cancelable: true,
    });
    const pressed = new KeyboardEvent("keydown", {
      ...(gesture === "Escape"
        ? { key: "Escape" }
        : { key: "w", code: "KeyW", ctrlKey: !isMac, metaKey: isMac }),
      bubbles: true,
      cancelable: true,
    });
    // Observe actions synchronously in the focus transfer, before a later passive effect can
    // update the document listener or action registration.
    const focused = vi.fn(() => {
      closeButton.dispatchEvent(repeatedEscape);
      closeButton.dispatchEvent(pressed);
    });
    closeButton.addEventListener("focus", focused, { once: true });

    await act(async () => fireEvent.keyDown(search, { key: "Enter" }));

    expect(focused).toHaveBeenCalledOnce();
    expect(closeButton).toHaveAccessibleName("Close");
    expect(closeButton).toHaveFocus();
    expect(search).toHaveValue("SQLite");
    expect(repeatedEscape.defaultPrevented).toBe(false);
    expect(pressed.defaultPrevented).toBe(true);
    await waitFor(() => expect(destroy).toHaveBeenCalledOnce());
    expect(select).toHaveBeenCalledExactlyOnceWith("sqlite");
    expect(close).not.toHaveBeenCalled();
  },
);

it("closes an orphan discovered by Cancel and allows Escape to retry a failed destroy", async () => {
  const destroy = mockNativeWindow();
  destroy.mockRejectedValueOnce(new Error("The native window is busy"));
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker").mockRejectedValue(orphanError);
  render(<ConnectionPickerWindow />);

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  await waitFor(() => expect(destroy).toHaveBeenCalledOnce());
  expect(await screen.findByRole("alert")).toHaveTextContent("The native window is busy");

  fireEvent.keyDown(document.body, { key: "Escape" });
  await waitFor(() => expect(destroy).toHaveBeenCalledTimes(2));
  expect(close).toHaveBeenCalledOnce();
});

it("never destroys a workspace window while recovering an orphaned picker", async () => {
  const destroy = mockNativeWindow("main");
  vi.spyOn(ipc.windows, "closeConnectionPicker").mockRejectedValue(orphanError);
  render(<ConnectionPickerWindow />);

  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));

  expect(await screen.findByRole("alert")).toHaveTextContent(/open it again/i);
  expect(getCurrentWindow).toHaveBeenCalledOnce();
  expect(destroy).not.toHaveBeenCalled();
});

it("cancels from the document after Search loses focus and sends one close", () => {
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker").mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const search = screen.getByRole("textbox", { name: "Search databases" });
  expect(search).toHaveFocus();
  search.blur();
  expect(document.body).toHaveFocus();

  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("clears the provider filter on Escape before closing the picker", () => {
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker").mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const search = screen.getByRole("textbox", { name: "Search databases" });

  fireEvent.change(search, { target: { value: "sqlite" } });
  expect(screen.queryByRole("radio", { name: "MySQL" })).not.toBeInTheDocument();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(search).toHaveValue("");
  expect(search).toHaveFocus();
  expect(screen.getByRole("radio", { name: "MySQL" })).toBeInTheDocument();
  expect(close).not.toHaveBeenCalled();

  fireEvent.keyDown(search, { key: "Escape", repeat: true });
  expect(close).not.toHaveBeenCalled();
  fireEvent.keyDown(search, { key: "Escape" });
  expect(close).toHaveBeenCalledOnce();
});

it("leaves Escape to an input method or a control that already handled it", () => {
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker").mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);
  const search = screen.getByRole("textbox", { name: "Search databases" });
  const handled = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
  handled.preventDefault();
  fireEvent(search, handled);
  fireEvent.keyDown(search, { key: "Escape", isComposing: true });
  fireEvent.keyDown(search, { key: "Escape", repeat: true });
  expect(close).not.toHaveBeenCalled();
});

it("allows Cancel to retry a rejected close request", async () => {
  const close = vi
    .spyOn(ipc.windows, "closeConnectionPicker")
    .mockRejectedValueOnce(new Error("Window still open"))
    .mockResolvedValue(undefined);
  render(<ConnectionPickerWindow />);

  await act(async () => {
    fireEvent.keyDown(document.body, { key: "Escape" });
  });
  expect(screen.getByRole("alert")).toHaveTextContent("Window still open");
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(close).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("shares the registered Close shortcut and Escape without consuming composing keys", async () => {
  const close = vi.spyOn(ipc.windows, "closeConnectionPicker").mockResolvedValue(undefined);
  render(
    <KeyboardProvider>
      <ConnectionPickerWindow />
    </KeyboardProvider>,
  );
  const search = screen.getByRole("textbox", { name: "Search databases" });
  const shortcut = { key: "w", code: "KeyW", ctrlKey: !isMac, metaKey: isMac };
  fireEvent.keyDown(search, { ...shortcut, isComposing: true });
  const handled = new KeyboardEvent("keydown", { ...shortcut, bubbles: true, cancelable: true });
  handled.preventDefault();
  fireEvent(search, handled);
  expect(close).not.toHaveBeenCalled();

  fireEvent.keyDown(search, shortcut);
  expect(close).toHaveBeenCalledOnce();
  fireEvent.keyDown(search, { key: "Escape" });
  await act(() => actions.run("tab.close"));
  expect(close).toHaveBeenCalledOnce();
});
