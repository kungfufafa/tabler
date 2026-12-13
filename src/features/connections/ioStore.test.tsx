import { mockIPC } from "@tauri-apps/api/mocks";
import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { startImportConnections, useConnectionsIo } from "./ioStore";

const pick = vi.fn<() => Promise<string | null>>();

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  isMock: false,
}));
vi.mock("sonner", () => ({ toast: { error: vi.fn() } }));

beforeEach(() => {
  pick.mockReset().mockResolvedValue(null);
  vi.mocked(toast.error).mockClear();
  useConnectionsIo.setState({ importPath: null });
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  mockIPC((command) => {
    if (command === "plugin:dialog|open") return pick();
    throw new Error(`Unexpected Tauri command ${command}`);
  });
});

afterEach(() => vi.unstubAllGlobals());

function focusOpener() {
  render(<button onClick={() => void startImportConnections()}>Import Connections…</button>);
  const opener = screen.getByRole("button", { name: "Import Connections…" });
  opener.focus();
  return opener;
}

it("keeps one direct import picker open and lets Enter retry after cancelling it", async () => {
  const opener = focusOpener();
  let cancel: (() => void) | undefined;
  pick.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        cancel = () => resolve(null);
      }),
  );
  const first = startImportConnections();
  try {
    await startImportConnections();
    await waitFor(() => expect(pick).toHaveBeenCalledOnce());
  } finally {
    opener.blur();
    cancel?.();
    await first;
  }

  expect(opener).toHaveFocus();
  expect(useConnectionsIo.getState().importPath).toBeNull();
  const path = "C:\\QA\\Team.tablerconnections";
  pick.mockResolvedValueOnce(path);
  await userEvent.setup().keyboard("{Enter}");
  await waitFor(() => expect(useConnectionsIo.getState().importPath).toBe(path));
  expect(pick).toHaveBeenCalledTimes(2);
});

it("reports a failing import picker and resets it for another attempt", async () => {
  const opener = focusOpener();
  pick.mockRejectedValueOnce(new Error("File picker unavailable"));
  const first = startImportConnections();
  opener.blur();
  await expect(first).resolves.toBeUndefined();

  expect(toast.error).toHaveBeenCalledExactlyOnceWith("Could not choose a connections file", {
    description: "File picker unavailable",
  });
  expect(opener).toHaveFocus();
  expect(useConnectionsIo.getState().importPath).toBeNull();

  const path = "C:\\QA\\Team.tableplusconnection";
  pick.mockResolvedValueOnce(path);
  await startImportConnections();
  expect(useConnectionsIo.getState().importPath).toBe(path);
});
