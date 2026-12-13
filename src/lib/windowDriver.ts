import type { Window as NativeWindow } from "@tauri-apps/api/window";
import { afterWindowLayout } from "@/lib/afterWindowLayout";
import { isTauri } from "@/lib/ipc/transport";
import { windowsChrome } from "@/lib/platform";
import {
  fitsWorkspace,
  loadSavedShape,
  planReshape,
  type Reshape,
  savedWelcomeLabels,
  storeSavedShape,
  WELCOME_SIZE,
  WORKSPACE_SIZE,
  type WindowFrame,
  type WindowShape,
} from "@/stores/windowShape";

/**
 * The native side of a window's shape (`stores/windowShape`): what resizing a window takes, as an
 * interface, so the steps (`applyShape`) are tested without a window.
 */
export interface WindowDriver {
  readonly label: string;
  /** Where the window is now (logical pixels). */
  frame(): Promise<WindowFrame>;
  /** Work-area origin, available client size and scale on the remembered or current monitor. */
  workArea(frame?: WindowFrame): Promise<WindowFrame | null>;
  isFullscreen(): Promise<boolean>;
  isMaximized(): Promise<boolean>;
  isMinimized(): Promise<boolean>;
  isVisible(): Promise<boolean>;
  onResized(listener: () => void): Promise<() => void>;
  unmaximize(): Promise<void>;
  maximize(): Promise<void>;
  hide(): Promise<void>;
  /** Shows the window and gives it the focus. */
  reveal(): Promise<void>;
  setSize(width: number, height: number, scaleFactor?: number): Promise<void>;
  setPosition(x: number, y: number, scaleFactor?: number): Promise<void>;
  center(): Promise<void>;
  setResizable(resizable: boolean): Promise<void>;
  setMaximizable(maximizable: boolean): Promise<void>;
  setMinSize(size: { width: number; height: number } | null): Promise<void>;
}

/** How long a hidden window is given to lay its new content out before it shows again. */
const SETTLE_MS = 80;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Reads the outer origin and the client size in logical pixels on their current display. */
export async function readWindowFrame(
  win: Pick<NativeWindow, "outerPosition" | "innerSize" | "scaleFactor">,
): Promise<WindowFrame> {
  const [pos, size, scale] = await Promise.all([
    win.outerPosition(),
    win.innerSize(),
    win.scaleFactor(),
  ]);
  return {
    x: pos.x / scale,
    y: pos.y / scale,
    width: size.width / scale,
    height: size.height / scale,
    scaleFactor: scale,
  };
}

function fitRememberedFrame(
  frame: WindowFrame,
  area: WindowFrame | null,
  currentScale: number | undefined,
): WindowFrame {
  if (!area) return frame;
  const targetScale = area.scaleFactor ?? currentScale ?? 1;
  const originScale = (frame.scaleFactor ?? currentScale ?? targetScale) / targetScale;
  const width = Math.min(frame.width, area.width);
  const height = Math.min(frame.height, area.height);
  const x = Math.min(Math.max(frame.x * originScale, area.x), area.x + area.width - width);
  const y = Math.min(Math.max(frame.y * originScale, area.y), area.y + area.height - height);
  const scaleFactor = area.scaleFactor ?? frame.scaleFactor;
  if (
    width === frame.width &&
    height === frame.height &&
    x === frame.x &&
    y === frame.y &&
    scaleFactor === frame.scaleFactor
  )
    return frame;
  return { x, y, width, height, ...(scaleFactor === undefined ? {} : { scaleFactor }) };
}

/**
 * macOS: a zoomed window on screen stays a workspace window (the list is drawn inside it).
 * Windows and Linux: like TablePlus for Windows, a maximized workspace window still becomes the small
 * Welcome window, and is maximized again when it next becomes a workspace window.
 */
const KEEP_ZOOMED: boolean = !windowsChrome;

/**
 * Gives the window the shape `to` and resolves with the shape it has then. A full-screen window
 * (or, `keepZoomed`, a zoomed one on screen) is not made the Welcome window: it stays a workspace
 * window and the connection list is drawn inside it. While its size changes the window is hidden,
 * so neither layout is seen at the other's size; `onSized` runs once the size is right and before
 * it shows again (the renderer switches its layout there).
 */
export async function applyShape(
  to: WindowShape,
  driver: WindowDriver,
  onSized: (shape: WindowShape) => void = () => undefined,
  pause: (ms: number) => Promise<void> = sleep,
  {
    keepZoomed = KEEP_ZOOMED,
    currentShape,
    restoringDeferred = false,
    onDeferred,
  }: {
    keepZoomed?: boolean;
    currentShape?: WindowShape | null;
    restoringDeferred?: boolean;
    onDeferred?: () => void;
  } = {},
): Promise<WindowShape> {
  const saved = loadSavedShape(driver.label);
  let hidden = false;
  let deferred = false;
  try {
    const visible = await driver.isVisible();
    let maximized: boolean | undefined;
    const enteringWelcome =
      to === "welcome" && ((saved?.shape ?? "workspace") === "workspace" || restoringDeferred);
    const enteringWorkspace =
      to === "workspace" && (saved?.shape === "welcome" || restoringDeferred);
    // A restored full-screen window keeps its workspace shape.
    if (enteringWelcome && (await driver.isFullscreen())) return "workspace";
    const minimized =
      (to === "welcome" || enteringWorkspace) &&
      (await driver.isMinimized().catch(() => to === "welcome" && visible));
    if (enteringWelcome && !minimized) {
      const zoomed = await driver.isMaximized();
      if (zoomed) {
        if (visible && keepZoomed) return "workspace";
        if (visible) {
          // Restore and resize out of sight, but re-show if either step fails.
          await driver.hide();
          hidden = true;
        }
        await driver.unmaximize();
      }
      // Before the renderer shapes it, the startup window may show before restoring maximize.
      if (zoomed || (visible && currentShape === "workspace")) maximized = zoomed;
    }
    // Windows can report a minimized window's parked position rather than its workspace frame.
    const current = minimized ? null : await driver.frame().catch(() => null);
    const plan = planReshape(saved, to, fitsWorkspace(current) ? current : null, maximized);
    storeSavedShape(driver.label, plan.saved);
    if (minimized) {
      // A native resize of a minimized window leaves its normal size unchanged on Windows.
      deferred = true;
      onDeferred?.();
      return to;
    }
    if (
      to === "workspace" &&
      visible &&
      plan.change.kind === "keep" &&
      ((await driver.isFullscreen()) || (await driver.isMaximized()))
    ) {
      // Updating the minimum makes Windows reapply the inner size, which restores a maximized window.
      onSized(to);
      return to;
    }
    // The saved shape can already say Workspace while the native window still has its old frame.
    const change: Reshape =
      to === "workspace" &&
      plan.change.kind === "keep" &&
      (restoringDeferred || !fitsWorkspace(current))
        ? {
            kind: "toWorkspace",
            frame: plan.saved.frame,
            maximized: restoringDeferred && plan.saved.maximized === true,
          }
        : plan.change;
    if (!hidden && change.kind !== "keep" && visible) {
      await driver.hide();
      hidden = true;
    }
    if (to === "welcome") {
      await driver.setMinSize(null);
      const area = await driver.workArea().catch(() => null);
      const width = Math.min(WELCOME_SIZE.width, area?.width ?? WELCOME_SIZE.width);
      const height = Math.min(WELCOME_SIZE.height, area?.height ?? WELCOME_SIZE.height);
      await driver.setSize(width, height, area?.scaleFactor);
      // A Welcome window built hidden is centred here too: it is placed before it has its size.
      if (
        change.kind === "toWelcome" ||
        restoringDeferred ||
        !visible ||
        width < WELCOME_SIZE.width ||
        height < WELCOME_SIZE.height
      )
        await driver.center();
      await driver.setResizable(false);
      await driver.setMaximizable(false);
    } else {
      // Maximized again when it was maximized as a workspace window, or (still hidden, at
      // startup) when it was when the app last closed or its window was built maximized.
      let maximize =
        change.kind === "toWorkspace"
          ? change.maximized === true
          : !visible && (plan.saved.maximized === true || (await driver.isMaximized()));
      await driver.setResizable(true);
      await driver.setMaximizable(true);
      const remembered =
        change.kind === "toWorkspace" && fitsWorkspace(change.frame) ? change.frame : null;
      const area = await driver.workArea(remembered ?? undefined).catch(() => null);
      // Relax any constraints from the previous monitor before restoring the frame.
      await driver.setMinSize({
        width: Math.min(WORKSPACE_SIZE.minWidth, area?.width ?? WORKSPACE_SIZE.minWidth),
        height: Math.min(WORKSPACE_SIZE.minHeight, area?.height ?? WORKSPACE_SIZE.minHeight),
      });
      if (change.kind === "toWorkspace") {
        // The frame it gets here is where it goes when it is restored.
        if (remembered) {
          const frame = fitRememberedFrame(remembered, area, current?.scaleFactor);
          await driver.setPosition(frame.x, frame.y, frame.scaleFactor);
          await driver.setSize(frame.width, frame.height, frame.scaleFactor);
          // A frame temporarily fitted below the normal minimum cannot replace the saved workspace.
          if (frame !== remembered && fitsWorkspace(frame))
            storeSavedShape(driver.label, { ...plan.saved, frame });
          if (frame.width < remembered.width || frame.height < remembered.height) maximize = true;
        } else {
          // The default size; a screen too small for it (1280×820 is taller than a 768 px
          // screen's work area) gets a window that fits, maximized (`fit_to_work_area`).
          const fits =
            !area || (WORKSPACE_SIZE.width <= area.width && WORKSPACE_SIZE.height <= area.height);
          await driver.setSize(
            fits ? WORKSPACE_SIZE.width : Math.min(WORKSPACE_SIZE.width, area.width),
            fits ? WORKSPACE_SIZE.height : Math.min(WORKSPACE_SIZE.height, area.height),
            area?.scaleFactor,
          );
          await driver.center();
          if (!fits) maximize = true;
        }
      }
      // Last, right before it shows: a hidden window is maximized only once it shows, and a
      // resize before that (the minimum size above) would drop it.
      if (maximize) await driver.maximize();
    }
    onSized(to);
    // A window built hidden (the Welcome window) is given the same time before it first shows.
    if (hidden || !visible) await pause(SETTLE_MS);
  } finally {
    // Whatever happened, the window is never left hidden.
    if (!deferred && (hidden || !(await driver.isVisible().catch(() => false))))
      await driver.reveal();
  }
  return to;
}

let driver: Promise<WindowDriver | null> | null = null;

/** This window's driver (null outside Tauri: the browser mock has no window to resize). */
export function windowDriver(): Promise<WindowDriver | null> {
  driver ??= (async (): Promise<WindowDriver | null> => {
    if (!isTauri()) return null;
    const {
      currentMonitor,
      getCurrentWindow,
      LogicalPosition,
      LogicalSize,
      monitorFromPoint,
      PhysicalPosition,
      PhysicalSize,
      primaryMonitor,
    } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    return {
      label: win.label,
      frame: () => readWindowFrame(win),
      workArea: async (frame) => {
        // Use the scale at capture to find the original point on the physical desktop.
        let monitor = null;
        if (frame) {
          const scale = frame.scaleFactor ?? (await win.scaleFactor());
          monitor = await monitorFromPoint(
            (frame.x + frame.width / 2) * scale,
            (frame.y + frame.height / 2) * scale,
          ).catch(() => null);
        }
        monitor ??= (await currentMonitor()) ?? (await primaryMonitor());
        if (!monitor) return null;
        const { position, size } = monitor.workArea;
        const monitorScale = monitor.scaleFactor;
        // Positions use the outer frame, but setSize takes the client size. Reserve room
        // for the frame on the destination display, even when the window is at a different DPI.
        const frameSize = await Promise.all([win.outerSize(), win.innerSize(), win.scaleFactor()])
          .then(([outer, inner, currentScale]) => {
            const scale = monitorScale / currentScale;
            return {
              width: Math.ceil(Math.max(0, outer.width - inner.width) * scale),
              height: Math.ceil(Math.max(0, outer.height - inner.height) * scale),
            };
          })
          .catch(() => ({ width: 0, height: 0 }));
        return {
          x: position.x / monitorScale,
          y: position.y / monitorScale,
          width: Math.max(1, size.width - frameSize.width) / monitorScale,
          height: Math.max(1, size.height - frameSize.height) / monitorScale,
          scaleFactor: monitorScale,
        };
      },
      isFullscreen: () => win.isFullscreen(),
      isMaximized: () => win.isMaximized(),
      isMinimized: () => win.isMinimized(),
      isVisible: () => win.isVisible(),
      onResized: (listener) => win.onResized(listener),
      unmaximize: () => win.unmaximize(),
      maximize: () => win.maximize(),
      hide: () => win.hide(),
      reveal: async () => {
        await afterWindowLayout();
        await win.show();
        await win.setFocus();
      },
      setSize: (width, height, scaleFactor) =>
        win.setSize(
          scaleFactor === undefined
            ? new LogicalSize(width, height)
            : new PhysicalSize(Math.round(width * scaleFactor), Math.round(height * scaleFactor)),
        ),
      setPosition: (x, y, scaleFactor) =>
        win.setPosition(
          scaleFactor === undefined
            ? new LogicalPosition(x, y)
            : new PhysicalPosition(Math.round(x * scaleFactor), Math.round(y * scaleFactor)),
        ),
      center: () => win.center(),
      setResizable: (resizable) => win.setResizable(resizable),
      setMaximizable: (maximizable) => win.setMaximizable(maximizable),
      setMinSize: (size) => win.setMinSize(size ? new LogicalSize(size.width, size.height) : null),
    };
  })().catch((e: unknown) => {
    console.warn("[window] no driver", e);
    return null;
  });
  return driver;
}

/**
 * Brings an open Welcome window other than this one to the front (File ▸ New Window shows the
 * connection list: there is one Welcome window, not one per ⌘N). False when there is none.
 */
export async function focusWelcomeWindow(): Promise<boolean> {
  if (!isTauri()) return false;
  try {
    const { getCurrentWindow, Window } = await import("@tauri-apps/api/window");
    const own = getCurrentWindow().label;
    for (const label of savedWelcomeLabels()) {
      if (label === own) continue;
      // Remembered as the Welcome window, but closed since: not listed.
      const other = await Window.getByLabel(label);
      if (!other) continue;
      // Windows leaves a minimized window minimized on show and skips focusing it.
      await other.unminimize();
      await other.show();
      await other.setFocus();
      return true;
    }
  } catch (e) {
    console.warn("[window] could not show the Welcome window", e);
  }
  return false;
}
