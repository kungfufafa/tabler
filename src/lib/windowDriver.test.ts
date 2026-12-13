import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  desiredShape,
  loadSavedShape,
  planReshape,
  rememberWorkspaceGeometry,
  savedWelcomeLabels,
  storeSavedShape,
  type WindowFrame,
} from "@/stores/windowShape";
import { applyShape, focusWelcomeWindow, windowDriver, type WindowDriver } from "./windowDriver";

const native = vi.hoisted(() => ({
  isTauri: vi.fn(() => false),
  window: {
    label: "native",
    outerPosition: vi.fn(async () => ({ x: 600, y: 150 })),
    outerSize: vi.fn(async () => ({ width: 746, height: 529 })),
    innerSize: vi.fn(async () => ({ width: 746, height: 529 })),
    scaleFactor: vi.fn(async () => 1),
    isVisible: vi.fn(async () => true),
    isMinimized: vi.fn(async () => false),
    setResizable: vi.fn(async () => undefined),
    setMaximizable: vi.fn(async () => undefined),
    setMinSize: vi.fn(async () => undefined),
    setPosition: vi.fn(async (_position: object) => undefined),
    setSize: vi.fn(async (_size: object) => undefined),
    hide: vi.fn(async () => undefined),
    show: vi.fn(async () => undefined),
    setFocus: vi.fn(async () => undefined),
  },
  monitorFromPoint: vi.fn(),
  currentMonitor: vi.fn(),
  getByLabel: vi.fn(),
}));

vi.mock("@/lib/ipc/transport", async (original) => ({
  ...(await original<typeof import("@/lib/ipc/transport")>()),
  isTauri: native.isTauri,
}));

vi.mock("@tauri-apps/api/window", async (original) => ({
  ...(await original<typeof import("@tauri-apps/api/window")>()),
  getCurrentWindow: () => native.window,
  Window: { getByLabel: native.getByLabel },
  monitorFromPoint: native.monitorFromPoint,
  currentMonitor: native.currentMonitor,
}));

const BIG: WindowFrame = { x: 100, y: 80, width: 1400, height: 900 };
const SMALL: WindowFrame = { x: 580, y: 300, width: 760, height: 480 };

/** A window that records what it was asked to do. */
function fakeWindow(
  init: {
    frame?: WindowFrame;
    fullscreen?: boolean;
    maximized?: boolean;
    minimized?: boolean;
    visible?: boolean;
    workArea?: WindowFrame;
  } = {},
) {
  const state = {
    frame: init.frame ?? BIG,
    fullscreen: init.fullscreen ?? false,
    maximized: init.maximized ?? false,
    minimized: init.minimized ?? false,
    visible: init.visible ?? true,
    resizable: true,
    minSize: null as { width: number; height: number } | null,
  };
  const calls: string[] = [];
  const driver: WindowDriver = {
    label: "main",
    frame: async () => state.frame,
    isFullscreen: async () => state.fullscreen,
    isMaximized: async () => state.maximized,
    isMinimized: async () => state.minimized,
    isVisible: async () => state.visible,
    onResized: async () => () => undefined,
    unmaximize: async () => {
      calls.push("unmaximize");
      state.maximized = false;
    },
    workArea: async () => init.workArea ?? null,
    maximize: async () => {
      calls.push("maximize");
      state.maximized = true;
    },
    hide: async () => {
      calls.push("hide");
      state.visible = false;
    },
    reveal: async () => {
      calls.push("reveal");
      state.visible = true;
    },
    setSize: async (width, height) => {
      calls.push(`size ${width}x${height}`);
      state.frame = { ...state.frame, width, height };
    },
    setPosition: async (x, y) => {
      calls.push(`position ${x},${y}`);
      state.frame = { ...state.frame, x, y };
    },
    center: async () => {
      calls.push("center");
    },
    setResizable: async (resizable) => {
      calls.push(`resizable ${resizable}`);
      state.resizable = resizable;
    },
    setMaximizable: async () => undefined,
    setMinSize: async (size) => {
      calls.push(size ? `min ${size.width}x${size.height}` : "min none");
      state.minSize = size;
    },
  };
  return { driver, state, calls };
}

const noPause = async () => undefined;

beforeEach(() => localStorage.clear());

describe("desiredShape", () => {
  it("waits for the startup, then follows what is open", () => {
    const none = { workspaceActive: false, opening: false, decided: false };
    expect(desiredShape(none)).toBeNull();
    expect(desiredShape({ ...none, decided: true })).toBe("welcome");
    // The startup restore is connecting: a workspace window already.
    expect(desiredShape({ ...none, opening: true })).toBe("workspace");
    expect(desiredShape({ ...none, workspaceActive: true })).toBe("workspace");
    // The standalone SQL Viewer needs the room.
    expect(desiredShape({ ...none, decided: true, roomy: true })).toBe("workspace");
  });
});

describe("planReshape", () => {
  it("remembers the workspace frame on the way to Welcome and returns it on the way back", () => {
    const toWelcome = planReshape(null, "welcome", BIG);
    expect(toWelcome).toEqual({
      saved: { shape: "welcome", frame: BIG },
      change: { kind: "toWelcome" },
    });
    expect(planReshape(toWelcome.saved, "workspace", SMALL)).toEqual({
      saved: { shape: "workspace", frame: BIG },
      change: { kind: "toWorkspace", frame: BIG },
    });
  });

  it("keeps a window that has the shape already", () => {
    // Never shaped: a workspace window.
    expect(planReshape(null, "workspace", BIG).change).toEqual({ kind: "keep" });
    const saved = { shape: "welcome", frame: BIG } as const;
    expect(planReshape(saved, "welcome", SMALL)).toEqual({ saved, change: { kind: "keep" } });
  });
});

describe("saved shapes", () => {
  it("round-trips by window label and ignores what it cannot read", () => {
    expect(loadSavedShape("main")).toBeNull();
    storeSavedShape("main", { shape: "welcome", frame: BIG });
    storeSavedShape("w-2", { shape: "workspace", frame: null });
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG });
    expect(savedWelcomeLabels()).toEqual(["main"]);
    localStorage.setItem("tabler.windowShape.w-3", "{nope");
    localStorage.setItem("tabler.windowShape.w-4", JSON.stringify({ shape: "welcome", frame: 3 }));
    expect(loadSavedShape("w-3")).toBeNull();
    expect(loadSavedShape("w-4")).toEqual({ shape: "welcome", frame: null });
  });

  it("follows the workspace window's maximize, not the Welcome window's", () => {
    rememberWorkspaceGeometry("main", true);
    expect(loadSavedShape("main")).toEqual({ shape: "workspace", frame: null, maximized: true });
    rememberWorkspaceGeometry("main", false);
    expect(loadSavedShape("main")).toEqual({ shape: "workspace", frame: null });
    storeSavedShape("main", { shape: "welcome", frame: BIG, maximized: true });
    rememberWorkspaceGeometry("main", false);
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG, maximized: true });
  });
});

describe("applyShape", () => {
  it("waits for the first rendered frame before revealing the native startup window", async () => {
    native.isTauri.mockReturnValue(true);
    const driver = (await windowDriver())!;
    vi.useFakeTimers();
    try {
      const revealing = driver.reveal();
      expect(native.window.show).not.toHaveBeenCalled();
      await vi.advanceTimersToNextFrame();
      expect(native.window.show).not.toHaveBeenCalled();
      await vi.advanceTimersToNextFrame();
      await revealing;
      expect(native.window.show).toHaveBeenCalledOnce();
      expect(native.window.setFocus).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("turns a workspace window into the Welcome window, hidden while it resizes", async () => {
    const { driver, state, calls } = fakeWindow();
    const sized: string[] = [];
    const got = await applyShape("welcome", driver, (s) => sized.push(s), noPause);
    expect(got).toBe("welcome");
    expect(calls).toEqual([
      "hide",
      "min none",
      "size 760x480",
      "center",
      "resizable false",
      "reveal",
    ]);
    expect(sized).toEqual(["welcome"]);
    expect(state.visible).toBe(true);
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG });
  });

  it("fits Welcome inside a scaled display whose work area is smaller than its normal size", async () => {
    const area = { x: 0, y: 0, width: 680, height: 470, scaleFactor: 1.5 };
    const { driver, calls, state } = fakeWindow({ workArea: area });

    await applyShape("welcome", driver, undefined, noPause, { keepZoomed: false });

    expect(state.frame).toMatchObject({ width: 680, height: 470 });
    expect(calls).toContain("center");
    expect(calls.indexOf("center")).toBeLessThan(calls.indexOf("reveal"));
    expect(loadSavedShape("main")?.frame).toEqual(BIG);
  });

  it("gives the workspace window its frame back", async () => {
    storeSavedShape("main", { shape: "welcome", frame: BIG });
    const { driver, state, calls } = fakeWindow({ frame: SMALL });
    expect(await applyShape("workspace", driver, undefined, noPause)).toBe("workspace");
    expect(calls).toEqual([
      "hide",
      "resizable true",
      "min 620x600",
      "position 100,80",
      "size 1400x900",
      "reveal",
    ]);
    expect(state.frame).toEqual(BIG);
    expect(loadSavedShape("main")).toEqual({ shape: "workspace", frame: BIG });
  });

  it("brings a remembered workspace frame inside its monitor before revealing it", async () => {
    const remembered = { x: 1199, y: 542, width: 1280, height: 820 };
    const area = { x: 0, y: 0, width: 1920, height: 1032 };
    storeSavedShape("main", { shape: "welcome", frame: remembered });
    const { driver, state, calls } = fakeWindow({ frame: SMALL, workArea: area });
    const workArea = vi.spyOn(driver, "workArea");

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(state.frame).toEqual({ x: 640, y: 212, width: 1280, height: 820 });
    expect(workArea).toHaveBeenCalledWith(remembered);
    expect(calls.indexOf("position 640,212")).toBeLessThan(calls.indexOf("reveal"));
    expect(calls).not.toContain("maximize");
    expect(loadSavedShape("main")?.frame).toEqual(state.frame);
  });

  it("fits an oversized saved frame to the work area it can use after a display change", async () => {
    const remembered = { x: -1900, y: 20, width: 1700, height: 1000 };
    const area = { x: 0, y: 30, width: 1280, height: 752 };
    storeSavedShape("main", { shape: "welcome", frame: remembered });
    const { driver, state, calls } = fakeWindow({ frame: SMALL, workArea: area });

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(state.frame).toEqual(area);
    expect(calls.indexOf("maximize")).toBeGreaterThan(calls.indexOf("position 0,30"));
    expect(calls.at(-1)).toBe("reveal");
  });

  it("preserves a saved position on a display to the left of the primary display", async () => {
    const remembered = { x: -1230, y: 95, width: 970, height: 800 };
    const area = { x: -1440, y: 0, width: 1440, height: 900 };
    storeSavedShape("main", { shape: "welcome", frame: remembered });
    const { driver, state } = fakeWindow({ frame: SMALL, workArea: area });

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(state.frame).toEqual(remembered);
    expect(state.maximized).toBe(false);
  });

  it("returns a workspace to its 200% display after Welcome was moved to a 100% display", async () => {
    const saved = { x: 1000, y: 40, width: 900, height: 640, scaleFactor: 2 };
    storeSavedShape("native", { shape: "welcome", frame: saved });
    const primary = {
      scaleFactor: 1,
      workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 1032 } },
    };
    const secondary = {
      scaleFactor: 2,
      workArea: { position: { x: 1920, y: 0 }, size: { width: 2560, height: 1400 } },
    };
    native.monitorFromPoint.mockImplementation(async (x: number) =>
      x >= 1920 ? secondary : primary,
    );
    native.isTauri.mockReturnValue(true);
    const driver = (await windowDriver())!;

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(native.monitorFromPoint).toHaveBeenCalledWith(2900, 720);
    expect(native.window.setPosition).toHaveBeenCalledWith({ type: "Physical", x: 2000, y: 80 });
    expect(native.window.setSize).toHaveBeenCalledWith({
      type: "Physical",
      width: 1800,
      height: 1280,
    });
    expect(loadSavedShape("native")?.frame).toEqual(saved);
  });

  it("restores a workspace from a removed high-DPI display inside the remaining monitor", async () => {
    const saved = { x: 1200, y: 40, width: 900, height: 640, scaleFactor: 2 };
    storeSavedShape("native", { shape: "welcome", frame: saved });
    native.monitorFromPoint.mockResolvedValue(null);
    native.currentMonitor.mockResolvedValue({
      scaleFactor: 1,
      workArea: { position: { x: 0, y: 0 }, size: { width: 1920, height: 1032 } },
    });
    native.isTauri.mockReturnValue(true);
    const driver = (await windowDriver())!;

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(native.monitorFromPoint).toHaveBeenLastCalledWith(3300, 720);
    expect(native.window.setPosition).toHaveBeenLastCalledWith({
      type: "Physical",
      x: 1020,
      y: 80,
    });
    expect(native.window.setSize).toHaveBeenLastCalledWith({
      type: "Physical",
      width: 900,
      height: 640,
    });
    expect(loadSavedShape("native")?.frame).toEqual({ ...saved, x: 1020, y: 80, scaleFactor: 1 });
  });

  it("fits the complete workspace frame inside the target monitor after a DPI change", async () => {
    const saved = { x: 1500, y: 80, width: 1200, height: 640, scaleFactor: 2 };
    storeSavedShape("native", { shape: "welcome", frame: saved });
    native.isTauri.mockReturnValue(true);
    native.window.outerSize.mockResolvedValueOnce({ width: 762, height: 538 });
    native.monitorFromPoint.mockResolvedValueOnce({
      scaleFactor: 2,
      workArea: { position: { x: 1920, y: 0 }, size: { width: 2560, height: 1400 } },
    });
    const driver = (await windowDriver())!;

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(native.window.setPosition).toHaveBeenLastCalledWith({
      type: "Physical",
      x: 2048,
      y: 102,
    });
    expect(native.window.setSize).toHaveBeenLastCalledWith({
      type: "Physical",
      width: 2400,
      height: 1280,
    });
    expect(loadSavedShape("native")?.frame).toEqual({ ...saved, x: 1024, y: 51 });
  });

  it("takes the default size when no workspace frame is remembered", async () => {
    storeSavedShape("main", { shape: "welcome", frame: null });
    const { driver, calls } = fakeWindow({ frame: SMALL });
    await applyShape("workspace", driver, undefined, noPause);
    expect(calls).toContain("size 1280x820");
    expect(calls).toContain("center");
  });

  it("fits the default size to a screen too small for it, maximized", async () => {
    storeSavedShape("main", { shape: "welcome", frame: null });
    const workArea = { x: 0, y: 0, width: 1280, height: 752 };
    const { driver, calls } = fakeWindow({ frame: SMALL, workArea });
    await applyShape("workspace", driver, undefined, noPause);
    expect(calls).toContain("size 1280x752");
    expect(calls.indexOf("maximize")).toBeGreaterThan(calls.indexOf("center"));
  });

  it("lowers the workspace minimum before sizing on a work area below the standard minimum", async () => {
    storeSavedShape("main", { shape: "welcome", frame: null });
    const area = { x: 0, y: 0, width: 580, height: 470, scaleFactor: 2 };
    const { driver, calls, state } = fakeWindow({ frame: SMALL, workArea: area });

    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });

    expect(state.minSize).toEqual({ width: 580, height: 470 });
    expect(calls.indexOf("min 580x470")).toBeLessThan(calls.indexOf("size 580x470"));
    expect(calls.indexOf("size 580x470")).toBeLessThan(calls.indexOf("reveal"));
  });

  it("keeps the remembered workspace frame while temporarily fitting a smaller work area", async () => {
    storeSavedShape("main", { shape: "welcome", frame: BIG });
    const area = { x: 0, y: 0, width: 680, height: 470, scaleFactor: 1.5 };
    const smallDisplay = fakeWindow({ frame: SMALL, workArea: area });

    await applyShape("workspace", smallDisplay.driver, undefined, noPause, { keepZoomed: false });

    expect(smallDisplay.state.frame).toMatchObject({ width: 680, height: 470 });
    expect(smallDisplay.state.minSize).toEqual({ width: 620, height: 470 });
    expect(loadSavedShape("main")?.frame).toEqual(BIG);
  });

  it("keeps a visible maximized workspace maximized when reapplying its shape", async () => {
    const { driver, state } = fakeWindow({ maximized: true });
    // Tao reapplies the current size when a minimum changes. That clears maximized on Windows.
    const setMinSize = vi.spyOn(driver, "setMinSize").mockImplementation(async () => {
      state.maximized = false;
    });
    const onSized = vi.fn();

    await applyShape("workspace", driver, onSized, noPause, { keepZoomed: false });

    expect(setMinSize).not.toHaveBeenCalled();
    expect(state.maximized).toBe(true);
    expect(onSized).toHaveBeenCalledExactlyOnceWith("workspace");
  });

  it("only sets the constraints of a window that has the shape already", async () => {
    const workspace = fakeWindow();
    await applyShape("workspace", workspace.driver, undefined, noPause);
    expect(workspace.calls).toEqual(["resizable true", "min 620x600"]);

    // Restarted as the Welcome window: the restored geometry is kept where it was.
    storeSavedShape("main", { shape: "welcome", frame: BIG });
    const welcome = fakeWindow({ frame: SMALL });
    await applyShape("welcome", welcome.driver, undefined, noPause);
    expect(welcome.calls).toEqual(["min none", "size 760x480", "resizable false"]);
  });

  it("leaves a full-screen or zoomed window a workspace window", async () => {
    const full = fakeWindow({ fullscreen: true });
    expect(await applyShape("welcome", full.driver, undefined, noPause)).toBe("workspace");
    expect(full.calls).toEqual([]);
    expect(loadSavedShape("main")).toBeNull();

    // Built hidden and restored full screen (startup): nothing else would show it.
    const hidden = fakeWindow({ fullscreen: true, visible: false });
    expect(await applyShape("welcome", hidden.driver, undefined, noPause)).toBe("workspace");
    expect(hidden.calls).toEqual(["reveal"]);

    const zoomed = fakeWindow({ maximized: true });
    expect(await applyShape("welcome", zoomed.driver, undefined, noPause)).toBe("workspace");
    expect(zoomed.calls).toEqual([]);
  });

  it("does not remember the Welcome window's own size as the workspace frame", async () => {
    // Remembered as a workspace window, found at the Welcome size (the app was killed).
    storeSavedShape("main", { shape: "workspace", frame: null });
    const toWelcome = fakeWindow({ frame: SMALL });
    await applyShape("welcome", toWelcome.driver, undefined, noPause);
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: null });

    storeSavedShape("main", { shape: "workspace", frame: null });
    const stays = fakeWindow({ frame: SMALL });
    await applyShape("workspace", stays.driver, undefined, noPause);
    // Below the workspace minimum: the default size, not a 760 px workspace.
    expect(stays.calls).toContain("size 1280x820");
  });

  it("Windows: makes a maximized workspace window the Welcome window and maximizes it again after", async () => {
    const zoomed = fakeWindow({ maximized: true });
    const windows = { keepZoomed: false };
    expect(await applyShape("welcome", zoomed.driver, undefined, noPause, windows)).toBe("welcome");
    // Hidden before it is restored, so neither the restore nor the resize is seen.
    expect(zoomed.calls.slice(0, 2)).toEqual(["hide", "unmaximize"]);
    expect(zoomed.calls.at(-1)).toBe("reveal");
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG, maximized: true });

    zoomed.state.frame = SMALL;
    expect(await applyShape("workspace", zoomed.driver, undefined, noPause, windows)).toBe(
      "workspace",
    );
    expect(zoomed.calls.slice(-5)).toEqual([
      "min 620x600",
      "position 100,80",
      "size 1400x900",
      "maximize",
      "reveal",
    ]);
    expect(zoomed.state.maximized).toBe(true);
  });

  it("Windows: a workspace window that was maximized at the last quit first shows maximized", async () => {
    storeSavedShape("main", { shape: "workspace", frame: null, maximized: true });
    const { driver, calls } = fakeWindow({ visible: false });
    await applyShape("workspace", driver, undefined, noPause, { keepZoomed: false });
    expect(calls).toEqual(["resizable true", "min 620x600", "maximize", "reveal"]);
  });

  it("Windows: the Welcome window at startup remembers that the workspace was maximized", async () => {
    storeSavedShape("main", { shape: "workspace", frame: BIG, maximized: true });
    const { driver, calls } = fakeWindow({ visible: false });
    await applyShape("welcome", driver, undefined, noPause, { keepZoomed: false });
    expect(calls).not.toContain("maximize");
    expect(calls).not.toContain("unmaximize");
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG, maximized: true });
  });

  it("Windows: Restore Down followed immediately by disconnect keeps the workspace restored", async () => {
    // The native restore already happened, but the resize listener has not saved it yet.
    storeSavedShape("main", { shape: "workspace", frame: null, maximized: true });
    const { driver, state, calls } = fakeWindow();
    const windows = { keepZoomed: false, currentShape: "workspace" as const };

    await applyShape("welcome", driver, undefined, noPause, windows);
    await applyShape("workspace", driver, undefined, noPause, windows);

    expect(loadSavedShape("main")).toEqual({ shape: "workspace", frame: BIG });
    expect(calls).not.toContain("maximize");
    expect(state.frame).toEqual(BIG);
  });

  it("Windows: a startup window shown by the native fallback honors the saved maximize setting", async () => {
    storeSavedShape("main", { shape: "workspace", frame: BIG, maximized: true });
    const { driver } = fakeWindow();

    await applyShape("welcome", driver, undefined, noPause, {
      keepZoomed: false,
      currentShape: null,
    });

    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG, maximized: true });
  });

  it("Windows: a minimized workspace keeps its normal frame and maximized preference", async () => {
    storeSavedShape("main", { shape: "workspace", frame: BIG, maximized: true });
    const { driver, state, calls } = fakeWindow({
      minimized: true,
      frame: { ...BIG, x: -32000, y: -32000 },
    });

    const onDeferred = vi.fn();
    const windows = { keepZoomed: false, onDeferred };
    await applyShape("welcome", driver, undefined, noPause, windows);
    await applyShape("welcome", driver, undefined, noPause, windows);
    expect(calls).toEqual([]);
    expect(onDeferred).toHaveBeenCalledTimes(2);
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG, maximized: true });

    state.minimized = false;
    state.maximized = true;
    state.frame = BIG;
    await applyShape("welcome", driver, undefined, noPause, {
      ...windows,
      restoringDeferred: true,
    });
    expect(calls.slice(0, 2)).toEqual(["hide", "unmaximize"]);
    expect(calls).toContain("center");
    expect(calls.at(-1)).toBe("reveal");
    expect(state.maximized).toBe(false);
    expect(onDeferred).toHaveBeenCalledTimes(2);
    expect(loadSavedShape("main")).toEqual({ shape: "welcome", frame: BIG, maximized: true });
  });

  it("Windows: a minimized Welcome returns to its maximized workspace after restoring", async () => {
    storeSavedShape("main", { shape: "welcome", frame: BIG, maximized: true });
    const { driver, state, calls } = fakeWindow({ minimized: true, frame: SMALL });
    const onDeferred = vi.fn();
    await applyShape("workspace", driver, undefined, noPause, { onDeferred });
    expect(calls).toEqual([]);
    expect(onDeferred).toHaveBeenCalledOnce();
    expect(loadSavedShape("main")).toEqual({ shape: "workspace", frame: BIG, maximized: true });

    state.minimized = false;
    await applyShape("workspace", driver, undefined, noPause, { restoringDeferred: true });
    expect(state.frame).toEqual(BIG);
    expect(state.maximized).toBe(true);
    expect(calls.slice(-2)).toEqual(["maximize", "reveal"]);
  });

  it("Windows: re-shows a maximized workspace if restoring it before resize fails", async () => {
    const { driver, state, calls } = fakeWindow({ maximized: true });
    const unmaximize = vi.spyOn(driver, "unmaximize").mockRejectedValue(new Error("not allowed"));
    const onSized = vi.fn();

    await expect(
      applyShape("welcome", driver, onSized, noPause, { keepZoomed: false }),
    ).rejects.toThrow("not allowed");

    expect(unmaximize).toHaveBeenCalledOnce();
    expect(calls).toEqual(["hide", "reveal"]);
    expect(state.visible).toBe(true);
    expect(onSized).not.toHaveBeenCalled();
  });

  it("never leaves the window hidden when a step fails", async () => {
    const { driver, state } = fakeWindow();
    driver.setSize = async () => {
      throw new Error("not allowed");
    };
    await expect(applyShape("welcome", driver, undefined, noPause)).rejects.toThrow("not allowed");
    expect(state.visible).toBe(true);
  });
});

describe("the Welcome window built hidden", () => {
  it("is laid out before it first shows, and never hidden again", async () => {
    // Opened before: it has the Welcome shape already, and is centred all the same.
    storeSavedShape("main", { shape: "welcome", frame: null });
    const { driver, state, calls } = fakeWindow({ frame: SMALL, visible: false });
    const steps: string[] = [];
    const shape = await applyShape(
      "welcome",
      driver,
      (to) => steps.push(`sized ${to}`),
      async () => {
        steps.push(`pause while ${state.visible ? "shown" : "hidden"}`);
      },
    );
    expect(shape).toBe("welcome");
    expect(steps).toEqual(["sized welcome", "pause while hidden"]);
    expect(calls).not.toContain("hide");
    expect(calls).toContain("center");
    expect(calls.at(-1)).toBe("reveal");
    expect(state.visible).toBe(true);
    expect(state.resizable).toBe(false);
  });
});

describe("focusWelcomeWindow", () => {
  beforeEach(() => {
    native.isTauri.mockReturnValue(true);
    native.getByLabel.mockReset();
  });

  it("restores and focuses the existing Welcome window when it is minimized", async () => {
    const shape = { shape: "welcome", frame: BIG, maximized: true } as const;
    storeSavedShape("native", shape);
    storeSavedShape("w-closed", shape);
    storeSavedShape("w-welcome", shape);
    const state = { visible: true, minimized: true, focused: false };
    const welcome = {
      unminimize: vi.fn(async () => {
        state.minimized = false;
      }),
      show: vi.fn(async () => {
        state.visible = true;
      }),
      setFocus: vi.fn(async () => {
        state.focused = state.visible && !state.minimized;
      }),
    };
    native.getByLabel.mockImplementation(async (label: string) =>
      label === "w-welcome" ? welcome : null,
    );

    expect(await focusWelcomeWindow()).toBe(true);

    expect(native.getByLabel.mock.calls).toEqual([["w-closed"], ["w-welcome"]]);
    expect(state).toEqual({ visible: true, minimized: false, focused: true });
    expect(loadSavedShape("w-welcome")).toEqual(shape);
  });

  it("lets the caller open a new Welcome window when the remembered one has closed", async () => {
    storeSavedShape("w-closed", { shape: "welcome", frame: BIG });
    native.getByLabel.mockResolvedValue(null);

    expect(await focusWelcomeWindow()).toBe(false);
    expect(native.getByLabel).toHaveBeenCalledExactlyOnceWith("w-closed");
  });
});
