import type { Monitor, Window as NativeWindow } from "@tauri-apps/api/window";
import { isWindows } from "@/lib/platform";

type DialogWindow = Pick<
  NativeWindow,
  | "innerSize"
  | "outerSize"
  | "outerPosition"
  | "scaleFactor"
  | "setMinSize"
  | "setSize"
  | "setPosition"
>;

interface DialogSize {
  width: number;
  height: number;
  minWidth: number;
  minHeight: number;
}

interface PhysicalFrame {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Centers the complete native frame on its owner and keeps it in the owner's work area. */
function centeredInWorkArea(
  owner: PhysicalFrame,
  area: PhysicalFrame,
  width: number,
  height: number,
) {
  const axis = (start: number, available: number, origin: number, extent: number, size: number) =>
    Math.max(start, Math.min(start + Math.max(0, available - size), origin + (extent - size) / 2));
  return {
    x: Math.round(axis(area.x, area.width, owner.x, owner.width, width)),
    y: Math.round(axis(area.y, area.height, owner.y, owner.height, height)),
  };
}

async function readFrame(child: DialogWindow) {
  const [position, outer, inner, scale] = await Promise.all([
    child.outerPosition(),
    child.outerSize(),
    child.innerSize(),
    child.scaleFactor(),
  ]);
  return { position, outer, inner, scale };
}

function fitsWorkArea(frame: Awaited<ReturnType<typeof readFrame>>, monitor: Monitor): boolean {
  const { position, outer, scale } = frame;
  const { position: origin, size } = monitor.workArea;
  return (
    scale === monitor.scaleFactor &&
    position.x >= origin.x &&
    position.y >= origin.y &&
    position.x + outer.width <= origin.x + size.width &&
    position.y + outer.height <= origin.y + size.height
  );
}

/** Fits a still-hidden Windows dialog to the monitor of the renderer opening it. */
export async function fitNativeModalToWorkArea(
  child: DialogWindow,
  requested: DialogSize,
  active: () => boolean,
): Promise<void> {
  if (!isWindows || !active()) return;

  try {
    const { currentMonitor, primaryMonitor, getCurrentWindow, LogicalSize, PhysicalPosition } =
      await import("@tauri-apps/api/window");
    const monitor = (await currentMonitor()) ?? (await primaryMonitor());
    if (!monitor || !active()) return;
    const { position, size } = monitor.workArea;
    const scale = monitor.scaleFactor;
    if (!(scale > 0 && size.width > 0 && size.height > 0)) return;

    const area = { x: position.x, y: position.y, width: size.width, height: size.height };
    let owner: PhysicalFrame = area;
    try {
      const window = getCurrentWindow();
      const [origin, extent] = await Promise.all([window.outerPosition(), window.outerSize()]);
      if (extent.width > 0 && extent.height > 0) {
        owner = { x: origin.x, y: origin.y, width: extent.width, height: extent.height };
      }
    } catch {
      // A disappearing owner or unavailable geometry still leaves the monitor as a safe fallback.
    }
    if (!active()) return;

    const isPlaced = (frame: Awaited<ReturnType<typeof readFrame>>) => {
      const target = centeredInWorkArea(owner, area, frame.outer.width, frame.outer.height);
      return (
        fitsWorkArea(frame, monitor) &&
        Math.abs(frame.position.x - target.x) <= 1 &&
        Math.abs(frame.position.y - target.y) <= 1
      );
    };
    let frame = await readFrame(child);
    for (let pass = 0; pass < 2 && active() && !isPlaced(frame); pass++) {
      let width = frame.outer.width;
      let height = frame.outer.height;
      if (!fitsWorkArea(frame, monitor)) {
        if (!(frame.scale > 0)) return;
        // Tauri sizes the client. Reserve the native frame on the destination display first.
        const frameWidth = Math.ceil(
          (Math.max(0, frame.outer.width - frame.inner.width) * scale) / frame.scale,
        );
        const frameHeight = Math.ceil(
          (Math.max(0, frame.outer.height - frame.inner.height) * scale) / frame.scale,
        );
        const maxWidth = Math.max(1, Math.floor((size.width - frameWidth) / scale));
        const maxHeight = Math.max(1, Math.floor((size.height - frameHeight) / scale));
        const clientWidth = Math.min(Math.max(requested.width, requested.minWidth), maxWidth);
        const clientHeight = Math.min(Math.max(requested.height, requested.minHeight), maxHeight);
        await child.setMinSize(
          new LogicalSize(
            Math.min(requested.minWidth, clientWidth),
            Math.min(requested.minHeight, clientHeight),
          ),
        );
        if (!active()) return;
        await child.setSize(new LogicalSize(clientWidth, clientHeight));
        if (!active()) return;
        width = Math.round(clientWidth * scale + frameWidth);
        height = Math.round(clientHeight * scale + frameHeight);
      }
      const target = centeredInWorkArea(owner, area, width, height);
      await child.setPosition(new PhysicalPosition(target.x, target.y));

      // Windows can acknowledge SetWindowPos before applying the move and the new DPI.
      for (let sample = 0; sample < 8 && active(); sample++) {
        frame = await readFrame(child);
        if (isPlaced(frame)) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
    }
  } catch (error) {
    // The native creation options also request a work-area fit if a geometry call fails.
    if (active()) console.warn("[window] could not fit native dialog", error);
  }
}
