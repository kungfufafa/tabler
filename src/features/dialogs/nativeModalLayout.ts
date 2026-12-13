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
    const { currentMonitor, primaryMonitor, LogicalSize, PhysicalPosition } =
      await import("@tauri-apps/api/window");
    const monitor = (await currentMonitor()) ?? (await primaryMonitor());
    if (!monitor || !active()) return;
    const { position, size } = monitor.workArea;
    const scale = monitor.scaleFactor;
    if (!(scale > 0 && size.width > 0 && size.height > 0)) return;

    let frame = await readFrame(child);
    for (let pass = 0; pass < 2 && active() && !fitsWorkArea(frame, monitor); pass++) {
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
      const width = Math.min(Math.max(requested.width, requested.minWidth), maxWidth);
      const height = Math.min(Math.max(requested.height, requested.minHeight), maxHeight);
      await child.setMinSize(
        new LogicalSize(Math.min(requested.minWidth, width), Math.min(requested.minHeight, height)),
      );
      if (!active()) return;
      await child.setSize(new LogicalSize(width, height));
      if (!active()) return;
      await child.setPosition(
        new PhysicalPosition(
          position.x + Math.max(0, Math.floor((size.width - width * scale - frameWidth) / 2)),
          position.y + Math.max(0, Math.floor((size.height - height * scale - frameHeight) / 2)),
        ),
      );

      // Windows can acknowledge SetWindowPos before applying the move and the new DPI.
      for (let sample = 0; sample < 8 && active(); sample++) {
        frame = await readFrame(child);
        if (fitsWorkArea(frame, monitor)) return;
        await new Promise<void>((resolve) => setTimeout(resolve, 25));
      }
    }
  } catch (error) {
    // The native creation options also request a work-area fit if a geometry call fails.
    if (active()) console.warn("[window] could not fit native dialog", error);
  }
}
