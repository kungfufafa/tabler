import { act, render, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { WindowDriver } from "@/lib/windowDriver";
import { useConnectionsStore } from "@/stores/connections";
import {
  loadSavedShape,
  storeSavedShape,
  useWindowShape,
  type WindowShape,
} from "@/stores/windowShape";
import { WindowShapeHost } from "./WindowShapeHost";

const nativeWindow = vi.hoisted(() => ({
  label: "main",
  isMaximized: vi.fn(async () => false),
  isMinimized: vi.fn(async () => false),
  isVisible: vi.fn(async () => true),
  isFullscreen: vi.fn(async () => false),
  outerPosition: vi.fn<() => Promise<{ x: number; y: number }>>(),
  innerSize: vi.fn<() => Promise<{ width: number; height: number }>>(),
  scaleFactor: vi.fn(async () => 1),
  onMoved: vi.fn<(handler: () => void) => Promise<() => void>>(),
  onResized: vi.fn<(handler: () => void) => Promise<() => void>>(async () => () => undefined),
  windowDriver: vi.fn<() => Promise<WindowDriver | null>>(),
}));
vi.mock("@tauri-apps/api/window", () => ({ getCurrentWindow: () => nativeWindow }));
vi.mock("@/lib/ipc/transport", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/ipc/transport")>()),
  isTauri: () => true,
}));
vi.mock("@/lib/platform", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/platform")>()),
  windowsChrome: true,
}));
vi.mock("@/hooks/useWindowFullscreen", () => ({ useWindowFullscreen: () => false }));
vi.mock("@/lib/windowDriver", async (importActual) => ({
  ...(await importActual<typeof import("@/lib/windowDriver")>()),
  windowDriver: nativeWindow.windowDriver,
}));

const savedWorkspace = { shape: "workspace", frame: null } as const;

beforeEach(() => {
  localStorage.clear();
  useConnectionsStore.setState({ byId: {}, order: [], activeId: null });
  useWindowShape.setState({ shape: "workspace", decided: false, opening: false, linking: 0 });
  nativeWindow.isMaximized.mockReset().mockResolvedValue(false);
  nativeWindow.isMinimized.mockReset().mockResolvedValue(false);
  nativeWindow.outerPosition.mockReset().mockRejectedValue(new Error("No test frame"));
  nativeWindow.innerSize.mockReset();
  nativeWindow.onMoved.mockReset().mockResolvedValue(() => undefined);
  nativeWindow.onResized.mockReset();
  nativeWindow.windowDriver.mockReset().mockResolvedValue(null);
});

async function openHost() {
  let resize!: () => void;
  const unlisten = vi.fn();
  nativeWindow.onResized.mockImplementationOnce(async (handler) => {
    resize = handler;
    return unlisten;
  });
  const { unmount } = render(<WindowShapeHost />);
  await waitFor(() => expect(nativeWindow.onResized).toHaveBeenCalledOnce());
  return { resize, unlisten, unmount };
}

it("keeps the Welcome shape until a background connection is selected", async () => {
  useWindowShape.setState({ shape: "welcome", decided: true });
  await openHost();
  const connections = useConnectionsStore.getState();
  await act(async () => {
    connections.add(
      {
        connectionId: "background",
        profileId: "profile-background",
        name: "Background PostgreSQL",
        color: null,
        driver: "postgres",
        serverVersion: "PostgreSQL 17",
        currentDatabase: "app",
        currentUser: "me",
        tunnel: null,
        readOnly: false,
      },
      { activate: false },
    );
  });

  const current = useConnectionsStore.getState();
  expect(current.order).toEqual(["background"]);
  expect(current.activeId).toBeNull();
  expect(useWindowShape.getState().shape).toBe("welcome");

  await act(async () => connections.setActive("background"));
  await waitFor(() => expect(useWindowShape.getState().shape).toBe("workspace"));
});

it("skips a queued Welcome shape when a workspace reopens before the resize starts", async () => {
  useWindowShape.setState({ decided: true, opening: true });
  let finishDriver!: (driver: null) => void;
  nativeWindow.windowDriver.mockImplementationOnce(
    () => new Promise((resolve) => (finishDriver = resolve)),
  );
  await openHost();
  await waitFor(() => expect(nativeWindow.windowDriver).toHaveBeenCalledOnce());

  const changes: Array<WindowShape | null> = [];
  const stop = useWindowShape.subscribe(({ shape }, previous) => {
    if (shape !== previous.shape) changes.push(shape);
  });
  try {
    await act(async () => useWindowShape.setState({ opening: false }));
    await act(async () => useWindowShape.setState({ opening: true }));
    await act(async () => finishDriver(null));

    expect(useWindowShape.getState().shape).toBe("workspace");
    expect(changes).toEqual([]);
  } finally {
    stop();
  }
});

it("does not store an older maximize read after a newer resize records Restore Down", async () => {
  storeSavedShape(nativeWindow.label, { ...savedWorkspace, maximized: true });
  nativeWindow.isMaximized.mockResolvedValue(true);
  const { resize } = await openHost();
  let finishOlder!: (maximized: boolean) => void;
  nativeWindow.isMaximized
    .mockImplementationOnce(() => new Promise((resolve) => (finishOlder = resolve)))
    .mockResolvedValueOnce(false);

  await act(async () => resize());
  await act(async () => resize());
  expect(loadSavedShape(nativeWindow.label)).toEqual(savedWorkspace);
  await act(async () => finishOlder(true));
  expect(loadSavedShape(nativeWindow.label)).toEqual(savedWorkspace);
});

it("does not save a resize snapshot that finishes after the window host unmounts", async () => {
  storeSavedShape(nativeWindow.label, savedWorkspace);
  const { resize, unlisten, unmount } = await openHost();
  let finishRead!: (maximized: boolean) => void;
  nativeWindow.isMaximized.mockImplementationOnce(
    () => new Promise((resolve) => (finishRead = resolve)),
  );

  await act(async () => resize());
  unmount();
  expect(unlisten).toHaveBeenCalledOnce();
  await act(async () => finishRead(true));
  expect(loadSavedShape(nativeWindow.label)).toEqual(savedWorkspace);
});

it("does not save a workspace resize snapshot after reshaping to Welcome and back", async () => {
  storeSavedShape(nativeWindow.label, savedWorkspace);
  const { resize } = await openHost();
  let finishRead!: (maximized: boolean) => void;
  nativeWindow.isMaximized.mockImplementationOnce(
    () => new Promise((resolve) => (finishRead = resolve)),
  );
  await act(async () => resize());

  await act(async () => useWindowShape.setState({ decided: true }));
  await waitFor(() => expect(useWindowShape.getState().shape).toBe("welcome"));
  await act(async () => useWindowShape.setState({ opening: true }));
  await waitFor(() => expect(useWindowShape.getState().shape).toBe("workspace"));
  await act(async () => finishRead(true));

  expect(loadSavedShape(nativeWindow.label)).toEqual(savedWorkspace);
});

it.each([true, false])(
  "waits to restore workspace geometry when leaving a minimized Welcome (previously restored: %s)",
  async (restoreWelcome) => {
    const previous = { x: 70, y: 60, width: 1100, height: 720, scaleFactor: 1 };
    const moved = { ...previous, x: 320, y: 105 };
    const resized = { ...moved, width: 980, height: 690 };
    storeSavedShape(nativeWindow.label, { shape: "workspace", frame: previous });
    let move: (() => void) | undefined;
    nativeWindow.onMoved.mockImplementationOnce(async (handler) => {
      move = handler;
      return () => undefined;
    });
    nativeWindow.outerPosition.mockResolvedValue(previous);
    nativeWindow.innerSize.mockResolvedValue(previous);
    const { resize } = await openHost();

    await act(async () => {
      nativeWindow.outerPosition.mockResolvedValue(moved);
      move?.();
    });
    expect(loadSavedShape(nativeWindow.label)?.frame).toEqual(moved);
    await act(async () => {
      nativeWindow.innerSize.mockResolvedValue(resized);
      resize();
    });
    let visible = true;
    let minimized = true;
    let frame = resized;
    let restore!: () => void;
    const stopRestore = vi.fn();
    const noOp = async () => undefined;
    const driver = {
      label: nativeWindow.label,
      frame: async () => (minimized ? { ...frame, x: -32000, y: -32000 } : frame),
      workArea: async () => null,
      isFullscreen: nativeWindow.isFullscreen,
      isMaximized: nativeWindow.isMaximized,
      isMinimized: nativeWindow.isMinimized,
      isVisible: async () => visible,
      unmaximize: noOp,
      maximize: noOp,
      onResized: vi.fn(async (listener: () => void) => {
        restore = listener;
        return stopRestore;
      }),
      hide: vi.fn(async () => {
        visible = false;
      }),
      reveal: vi.fn(async () => {
        visible = true;
      }),
      setSize: vi.fn(async (width: number, height: number, _scaleFactor?: number) => {
        if (!minimized) frame = { ...frame, width, height };
      }),
      setPosition: vi.fn(async (x: number, y: number, _scaleFactor?: number) => {
        if (!minimized) frame = { ...frame, x, y };
      }),
      center: vi.fn(noOp),
      setResizable: noOp,
      setMaximizable: noOp,
      setMinSize: noOp,
    };
    nativeWindow.windowDriver.mockResolvedValue(driver);
    await act(async () => {
      nativeWindow.isMinimized.mockResolvedValue(true);
      nativeWindow.outerPosition.mockResolvedValue({ x: -32000, y: -32000 });
      resize();
    });
    await act(async () => useWindowShape.setState({ decided: true }));
    await waitFor(() => expect(useWindowShape.getState().shape).toBe("welcome"));
    expect(driver.hide).not.toHaveBeenCalled();
    expect(driver.reveal).not.toHaveBeenCalled();
    expect(driver.setSize).not.toHaveBeenCalled();
    await waitFor(() => expect(driver.onResized).toHaveBeenCalledOnce());

    await act(async () => restore());
    expect(driver.setSize).not.toHaveBeenCalled();
    let lateRestore: ((minimized: boolean) => void) | undefined;
    if (restoreWelcome) {
      await act(async () => {
        minimized = false;
        nativeWindow.isMinimized.mockResolvedValue(false);
        restore();
        restore();
      });
      await waitFor(() =>
        expect(driver.setSize).toHaveBeenCalledExactlyOnceWith(746, 529, undefined),
      );
      expect(driver.center).toHaveBeenCalledOnce();
      expect(driver.hide).not.toHaveBeenCalled();
      expect(driver.reveal).not.toHaveBeenCalled();
      minimized = true;
      nativeWindow.isMinimized.mockResolvedValue(true);
    } else {
      nativeWindow.isMinimized.mockImplementationOnce(
        () => new Promise((resolve) => (lateRestore = resolve)),
      );
      await act(async () => restore());
      expect(lateRestore).toBeTypeOf("function");
    }
    await act(async () => useWindowShape.setState({ opening: true }));
    await waitFor(() => expect(useWindowShape.getState().shape).toBe("workspace"));
    await act(async () => lateRestore?.(false));
    expect(driver.hide).not.toHaveBeenCalled();
    expect(driver.reveal).not.toHaveBeenCalled();
    expect(driver.setPosition).not.toHaveBeenCalled();
    expect(driver.setSize).toHaveBeenCalledTimes(restoreWelcome ? 1 : 0);
    await waitFor(() => expect(driver.onResized).toHaveBeenCalledTimes(2));

    await act(async () => {
      minimized = false;
      nativeWindow.isMinimized.mockResolvedValue(false);
      restore();
      restore();
    });
    await waitFor(() => expect(driver.reveal).toHaveBeenCalledOnce());

    expect(stopRestore).toHaveBeenCalledTimes(2);
    expect(driver.setSize).toHaveBeenCalledTimes(restoreWelcome ? 2 : 1);
    expect(driver.setPosition).toHaveBeenCalledExactlyOnceWith(resized.x, resized.y, 1);
    expect(driver.setSize).toHaveBeenLastCalledWith(resized.width, resized.height, 1);
    expect(frame).toEqual(resized);
    expect(loadSavedShape(nativeWindow.label)).toEqual({ shape: "workspace", frame: resized });
  },
);
