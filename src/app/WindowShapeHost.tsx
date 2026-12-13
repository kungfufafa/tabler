import { useEffect, useLayoutEffect } from "react";
import { useSqlViewerStore } from "@/features/sqlviewer/store";
import { showListInWelcomeWindow } from "@/features/tabs/windowHandoff";
import { useWindowFullscreen } from "@/hooks/useWindowFullscreen";
import { isTauri } from "@/lib/ipc/transport";
import { applyShape, readWindowFrame, windowDriver, type WindowDriver } from "@/lib/windowDriver";
import { useConnectionsStore } from "@/stores/connections";
import { setLauncherElsewhere } from "@/stores/ui";
import {
  desiredShape,
  rememberWorkspaceGeometry,
  shapedWindows,
  useWindowShape,
  type WindowShape,
} from "@/stores/windowShape";

/** Each started reshape settles before the next one starts. */
let queue: Promise<void> = Promise.resolve();
/** Reshapes asked for and not done yet (their own resizes are not the user's). */
let pending = 0;
/** The native window still has its old frame while a minimized reshape waits. */
let deferredShape: WindowShape | null = null;

function currentDesiredShape(): WindowShape | null {
  const { decided, linking, opening } = useWindowShape.getState();
  return desiredShape({
    workspaceActive: useConnectionsStore.getState().activeId !== null,
    opening: opening || linking > 0,
    decided,
    roomy: useSqlViewerStore.getState().standaloneOpen,
  });
}

function requestShape(to: WindowShape, restoringDeferred = false): () => void {
  const setShape = useWindowShape.getState().setShape;
  let obsolete = false;
  let stopWaiting: (() => void) | undefined;
  let cancelRestore: (() => void) | undefined;
  const current = () => !obsolete && (!restoringDeferred || currentDesiredShape() === to);
  const waitForRestore = async (driver: WindowDriver) => {
    const waiting = () => !obsolete && !cancelRestore && currentDesiredShape() === to;
    const check = async () => {
      if (!waiting()) return;
      const minimized = await driver.isMinimized().catch(() => true);
      if (minimized || !waiting()) return;
      cancelRestore = requestShape(to, true);
      stopWaiting?.();
      stopWaiting = undefined;
    };
    const off = await driver.onResized(() => void check());
    if (!waiting()) off();
    else {
      stopWaiting = off;
      // The window may already have restored before the resize listener was ready.
      await check();
    }
  };
  pending++;
  queue = queue
    .then(async () => {
      if (!current()) return;
      const driver = await windowDriver();
      if (!current()) return;
      // The browser mock has no window to resize: only the layout follows.
      if (!driver) {
        deferredShape = null;
        setShape(to);
        return;
      }
      let deferred = false;
      const shape = await applyShape(to, driver, setShape, undefined, {
        currentShape: useWindowShape.getState().shape,
        restoringDeferred: restoringDeferred || deferredShape === to,
        onDeferred: () => {
          deferred = true;
        },
      });
      deferredShape = deferred ? to : null;
      setShape(shape);
      if (!obsolete && deferred) {
        void waitForRestore(driver).catch((e: unknown) => {
          if (!obsolete) console.warn("[window] could not wait for restore", e);
        });
      }
    })
    .catch((e: unknown) => {
      // Never stuck on the Welcome layout with a workspace open: fall back to the in-window list.
      console.warn("[window] could not take the shape", to, e);
      deferredShape = null;
      setShape(to === "workspace" ? "workspace" : null);
    })
    .finally(() => {
      pending--;
    });
  return () => {
    obsolete = true;
    stopWaiting?.();
    cancelRestore?.();
  };
}

/** Keeps the last normal workspace frame and maximize state across Welcome and restart. */
function useRememberWorkspaceGeometry(): void {
  useEffect(() => {
    if (!shapedWindows || !isTauri()) return;
    const unlisten: (() => void)[] = [];
    let cancelled = false;
    let latestRead = 0;
    const isSettledWorkspace = () =>
      !cancelled &&
      pending === 0 &&
      deferredShape === null &&
      useWindowShape.getState().shape === "workspace";
    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      if (cancelled) return;
      const win = getCurrentWindow();
      const update = () => {
        const read = ++latestRead;
        if (!isSettledWorkspace()) return;
        // A round trip through Welcome may have finished by the time this snapshot resolves.
        const shapeAtRead = queue;
        const isCurrent = () =>
          read === latestRead && shapeAtRead === queue && isSettledWorkspace();
        void Promise.all([
          win.isVisible(),
          win.isMinimized(),
          win.isMaximized(),
          win.isFullscreen(),
        ])
          .then(async ([visible, minimized, maximized, fullscreen]) => {
            if (!isCurrent() || !visible || minimized) return;
            const frame =
              maximized || fullscreen ? null : await readWindowFrame(win).catch(() => null);
            if (isCurrent()) rememberWorkspaceGeometry(win.label, maximized, frame);
          })
          .catch(() => undefined);
      };
      const attach = async (listener: Promise<() => void>) => {
        const off = await listener;
        if (cancelled) off();
        else unlisten.push(off);
      };
      const results = await Promise.allSettled([
        attach(win.onResized(update)),
        attach(win.onMoved(update)),
      ]);
      if (cancelled) return;
      for (const result of results) {
        if (result.status === "rejected")
          console.warn("[window] could not follow workspace geometry", result.reason);
      }
      update();
    })().catch((e: unknown) => {
      if (!cancelled) console.warn("[window] could not follow workspace geometry", e);
    });
    return () => {
      cancelled = true;
      unlisten.forEach((off) => off());
    };
  }, []);
}

/**
 * Keeps the window in the shape its content calls for on macOS and Windows. Welcome stays compact
 * while connections are registered in the background. Mounted once by the app shell.
 */
export function WindowShapeHost() {
  const workspaceActive = useConnectionsStore((s) => s.activeId !== null);
  useEffect(() => {
    if (!shapedWindows) return;
    setLauncherElsewhere(showListInWelcomeWindow);
    return () => setLauncherElsewhere(null);
  }, []);
  useRememberWorkspaceGeometry();
  const opening = useWindowShape((s) => s.opening || s.linking > 0);
  const decided = useWindowShape((s) => s.decided);
  // The standalone SQL Viewer (no connection) needs a workspace window's room.
  const roomy = useSqlViewerStore((s) => s.standaloneOpen);
  // Leaving full screen: a window that could not become the Welcome window then, can now.
  const fullscreen = useWindowFullscreen();
  const want = shapedWindows ? desiredShape({ workspaceActive, opening, decided, roomy }) : null;

  useLayoutEffect(() => (want ? requestShape(want) : undefined), [want, fullscreen]);
  return null;
}
