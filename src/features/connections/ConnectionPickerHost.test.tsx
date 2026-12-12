import { emit, TauriEvent } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ipc } from "@/lib/ipc";
import { broadcastEvent } from "@/lib/ipc/events";
import { useAppInfoStore } from "@/stores/appInfo";
import { ConnectionPickerHost } from "./ConnectionPickerHost";
import { useConnectionsIo } from "./ioStore";
import { openConnectionPicker, takeNativeFileChoice } from "./store";

vi.mock("@/lib/ipc", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/ipc")>()),
  isMock: false,
}));

const getAllWindows = vi.fn<() => string[]>();
const pickImport = vi.fn<() => Promise<string | null>>();
const tauri = window as unknown as {
  __TAURI_INTERNALS__: { invoke: (command: string, args?: unknown) => Promise<unknown> };
};

beforeEach(() => {
  getAllWindows.mockReturnValue(["connection-form-main"]);
  pickImport.mockReset().mockResolvedValue(null);
  // Both lazy SDK imports use the same test bridge regardless of module cache timing.
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  vi.stubGlobal("__TAURI_EVENT_PLUGIN_INTERNALS__", {});
  mockWindows("main");
  mockIPC(
    (command) => {
      if (command === "plugin:window|get_all_windows") return getAllWindows();
      if (command === "plugin:dialog|open") return pickImport();
      throw new Error(`Unexpected Tauri command ${command}`);
    },
    { shouldMockEvents: true },
  );
  vi.spyOn(tauri.__TAURI_INTERNALS__, "invoke");
});

afterEach(async () => {
  cleanup();
  await act(async () => undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  getAllWindows.mockReset();
  useAppInfoStore.setState({ info: null });
  useConnectionsIo.setState({ importPath: null });
});

async function renderPickerOwner() {
  await act(async () => {
    render(
      <>
        <button type="button" onClick={() => openConnectionPicker()}>
          Create a connection
        </button>
        <ConnectionPickerHost />
      </>,
    );
  });
  return screen.getByRole("button", { name: "Create a connection" });
}

async function chooseImport(opener: HTMLElement, child: string) {
  opener.focus();
  fireEvent.click(opener);
  opener.blur();
  await act(() => broadcastEvent("connection:picker-selected", { child, action: "import" }));
}

it("carries the chosen SQL files from the owned provider to its form", async () => {
  const picker = "connection-picker-for-file";
  const form = "connection-form-for-file";
  const choice = { files: [{ path: "/tmp/waiting.sql", since: Date.now() }], finish: vi.fn() };
  vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue(picker);
  const open = vi.spyOn(ipc.windows, "openConnectionForm").mockResolvedValue(form);
  await renderPickerOwner();

  openConnectionPicker(null, choice);
  await act(() =>
    broadcastEvent("connection:picker-selected", { child: "another-picker", action: "cancel" }),
  );
  expect(choice.finish).not.toHaveBeenCalled();
  await act(() =>
    broadcastEvent("connection:picker-selected", {
      child: picker,
      action: "select",
      kind: "sqlite",
    }),
  );
  await waitFor(() => expect(open).toHaveBeenCalledExactlyOnceWith("sqlite", null, null));
  expect(await takeNativeFileChoice("another-form")).toBeNull();
  expect(await takeNativeFileChoice(form)).toBe(choice);
  expect(choice.finish).not.toHaveBeenCalled();
});

it("releases only the cancelled provider's file choice", async () => {
  const picker = "cancelled-picker-for-file";
  const choice = { files: [{ path: "/tmp/cancelled.sql", since: Date.now() }], finish: vi.fn() };
  vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue(picker);
  await renderPickerOwner();

  openConnectionPicker(null, choice);
  await act(() =>
    broadcastEvent("connection:picker-selected", { child: picker, action: "cancel" }),
  );

  expect(choice.finish).toHaveBeenCalledOnce();
});

it("restores the picker opener after canceling the import file dialog", async () => {
  const child = "connection-picker-import";
  vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue(child);
  const opener = await renderPickerOwner();

  await chooseImport(opener, child);

  await waitFor(() => expect(pickImport).toHaveBeenCalledOnce());
  expect(useConnectionsIo.getState().importPath).toBeNull();
  expect(opener).toHaveFocus();
});

it("returns focus after a rejected import file dialog and allows retry", async () => {
  const child = "connection-picker-import";
  const path = "C:/temp/retry.tablerconnections";
  vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue(child);
  const error = vi.spyOn(toast, "error").mockReturnValue("import-picker-error");
  pickImport
    .mockRejectedValueOnce(new Error("File dialog not available"))
    .mockResolvedValueOnce(path);
  const opener = await renderPickerOwner();

  await chooseImport(opener, child);
  await waitFor(() => expect(error).toHaveBeenCalledOnce());
  expect(opener).toHaveFocus();
  expect(error).toHaveBeenCalledWith("Could not choose a connections file", {
    description: "File dialog not available",
  });
  expect(useConnectionsIo.getState().importPath).toBeNull();

  await chooseImport(opener, child);
  await waitFor(() => expect(useConnectionsIo.getState().importPath).toBe(path));
  expect(pickImport).toHaveBeenCalledTimes(2);
});

it("keeps the newer import when an earlier file dialog returns late", async () => {
  const first = "connection-picker-import-first";
  const next = "connection-picker-import-next";
  const path = "C:/temp/current.tablerconnections";
  vi.spyOn(ipc.windows, "openConnectionPicker")
    .mockResolvedValueOnce(first)
    .mockResolvedValueOnce(next);
  let finish!: (file: string) => void;
  const pending = new Promise<string>((resolve) => (finish = resolve));
  pickImport.mockReturnValueOnce(pending).mockResolvedValueOnce(path);
  const opener = await renderPickerOwner();

  await chooseImport(opener, first);
  await waitFor(() => expect(pickImport).toHaveBeenCalledOnce());
  await chooseImport(opener, next);
  await waitFor(() => expect(useConnectionsIo.getState().importPath).toBe(path));

  await act(async () => finish("C:/temp/previous.tablerconnections"));
  expect(useConnectionsIo.getState().importPath).toBe(path);
});

it("returns focus to the opener when the native picker is canceled", async () => {
  vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue("connection-picker-main");
  await act(async () => {
    render(
      <>
        <button type="button" onClick={() => openConnectionPicker()}>
          Create a connection
        </button>
        <ConnectionPickerHost />
      </>,
    );
  });
  const opener = screen.getByRole("button", { name: "Create a connection" });
  opener.focus();
  fireEvent.click(opener);
  opener.blur();
  expect(document.body).toHaveFocus();

  await act(() =>
    broadcastEvent("connection:picker-selected", {
      child: "connection-picker-main",
      action: "cancel",
    }),
  );
  expect(opener).toHaveFocus();
});

it("keeps the reopened picker's prefill and focus when an older child reports Cancel", async () => {
  let ready!: (label: string) => void;
  const newer = new Promise<string>((resolve) => (ready = resolve));
  vi.spyOn(ipc.windows, "openConnectionPicker")
    .mockResolvedValueOnce("connection-picker-first")
    .mockReturnValueOnce(newer);
  const form = vi.spyOn(ipc.windows, "openConnectionForm").mockResolvedValue("connection-form-new");
  const prefill = { values: { group: "Work" }, password: null };
  await act(async () => {
    render(
      <>
        <button type="button" onClick={() => openConnectionPicker()}>
          Create a connection
        </button>
        <button type="button" onClick={() => openConnectionPicker(prefill)}>
          Create a connection in Work
        </button>
        <ConnectionPickerHost />
      </>,
    );
  });
  const first = screen.getByRole("button", { name: "Create a connection" });
  const next = screen.getByRole("button", { name: "Create a connection in Work" });
  first.focus();
  fireEvent.click(first);
  await act(async () => undefined);
  next.focus();
  fireEvent.click(next);
  next.blur();

  await act(() =>
    broadcastEvent("connection:picker-selected", {
      child: "connection-picker-first",
      action: "cancel",
    }),
  );
  expect(document.body).toHaveFocus();

  // A quick selection can arrive before the parent's open IPC reports the child's label.
  await act(() =>
    broadcastEvent("connection:picker-selected", {
      child: "connection-picker-next",
      action: "select",
      kind: "sqlite",
    }),
  );
  expect(form).not.toHaveBeenCalled();
  await act(async () => ready("connection-picker-next"));
  await waitFor(() => expect(form).toHaveBeenCalledExactlyOnceWith("sqlite", null, prefill));
});

it.each(["closes normally", "closes before observation", "closes after focus moved"])(
  "returns focus to the Welcome opener after the selected form %s",
  async (timing) => {
    const picker = "connection-picker-main";
    const child = "connection-form-main";
    const alive = timing !== "closes before observation";
    getAllWindows.mockReturnValue(alive ? [child] : []);
    vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue(picker);
    vi.spyOn(ipc.windows, "openConnectionForm").mockResolvedValue(child);
    await act(async () => {
      render(
        <>
          <button type="button" onClick={() => openConnectionPicker()}>
            Create a connection
          </button>
          <button type="button">Another control</button>
          <ConnectionPickerHost />
        </>,
      );
    });
    const opener = screen.getByRole("button", { name: "Create a connection" });
    opener.focus();
    fireEvent.click(opener);
    opener.blur();

    await act(() =>
      broadcastEvent("connection:picker-selected", {
        child: picker,
        action: "select",
        kind: "sqlite",
      }),
    );
    await waitFor(() => expect(getAllWindows).toHaveBeenCalledOnce());
    expect(tauri.__TAURI_INTERNALS__.invoke).toHaveBeenCalledWith(
      "plugin:event|listen",
      expect.objectContaining({
        event: TauriEvent.WINDOW_DESTROYED,
        target: { kind: "Window", label: child },
      }),
      undefined,
    );
    const anotherControl = screen.getByRole("button", { name: "Another control" });
    const focusMoved = timing === "closes after focus moved";
    if (alive) {
      expect(document.body).toHaveFocus();
      if (focusMoved) anotherControl.focus();
      await act(() => emit(TauriEvent.WINDOW_DESTROYED));
    }
    expect(focusMoved ? anotherControl : opener).toHaveFocus();
    expect(tauri.__TAURI_INTERNALS__.invoke).toHaveBeenCalledWith(
      "plugin:event|unlisten",
      { event: TauriEvent.WINDOW_DESTROYED, eventId: expect.any(Number) },
      undefined,
    );
  },
);

it("ignores a superseded provider selection when the build information arrives late", async () => {
  const info = await ipc.appInfo();
  let finishInfo!: (result: typeof info) => void;
  const waiting = new Promise<typeof info>((resolve) => (finishInfo = resolve));
  const appInfo = vi.spyOn(ipc, "appInfo").mockReturnValue(waiting);
  vi.spyOn(ipc.windows, "openConnectionPicker")
    .mockResolvedValueOnce("connection-picker-first")
    .mockResolvedValueOnce("connection-picker-next");
  const form = vi
    .spyOn(ipc.windows, "openConnectionForm")
    .mockResolvedValue("connection-form-next");
  await act(async () => {
    render(
      <>
        <button type="button" onClick={() => openConnectionPicker()}>
          Create a connection
        </button>
        <ConnectionPickerHost />
      </>,
    );
  });
  const opener = screen.getByRole("button", { name: "Create a connection" });
  fireEvent.click(opener);
  await act(() =>
    broadcastEvent("connection:picker-selected", {
      child: "connection-picker-first",
      action: "select",
      kind: "sqlite",
    }),
  );
  await waitFor(() => expect(appInfo).toHaveBeenCalledOnce());
  fireEvent.click(opener);
  await act(async () => finishInfo(info));
  expect(form).not.toHaveBeenCalled();

  await act(() =>
    broadcastEvent("connection:picker-selected", {
      child: "connection-picker-next",
      action: "select",
      kind: "mysql",
    }),
  );
  expect(form).toHaveBeenCalledExactlyOnceWith("mysql", null, null);
});

it.each([true, false])(
  "leaves the form opener focus available only if opening the form fails (%s)",
  async (failed) => {
    vi.spyOn(ipc.windows, "openConnectionPicker").mockResolvedValue("connection-picker-main");
    let finish!: (label: string) => void;
    let fail!: (error: Error) => void;
    const opening = new Promise<string>((resolve, reject) => {
      finish = resolve;
      fail = reject;
    });
    const form = vi.spyOn(ipc.windows, "openConnectionForm").mockReturnValue(opening);
    await act(async () => {
      render(
        <>
          <button type="button" onClick={() => openConnectionPicker()}>
            Create a connection
          </button>
          <ConnectionPickerHost />
        </>,
      );
    });
    const opener = screen.getByRole("button", { name: "Create a connection" });
    opener.focus();
    fireEvent.click(opener);
    opener.blur();
    expect(document.body).toHaveFocus();

    await act(() =>
      broadcastEvent("connection:picker-selected", {
        child: "connection-picker-main",
        action: "select",
        kind: "sqlite",
      }),
    );
    await waitFor(() => expect(form).toHaveBeenCalledExactlyOnceWith("sqlite", null, null));
    expect(document.body).toHaveFocus();

    await act(async () => {
      if (failed) fail(new Error("Could not build child form"));
      else finish("connection-form-main");
    });
    expect(failed ? opener : document.body).toHaveFocus();
  },
);
