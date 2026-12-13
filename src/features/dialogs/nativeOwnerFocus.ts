import type { Window as TauriWindow } from "@tauri-apps/api/window";

const FOCUS_RETURN_TIMEOUT_MS = 200;
const OWNER_INPUT_TIMEOUT_MS = 1_000;
const OWNER_INPUT_RECHECK_MS = 120;
const NATIVE_DESTROY_TIMEOUT_MS = 250;
const unretiredChildByOwner = new Map<string, string>();

async function tryWindowOperation<T>(
  request: () => Promise<T>,
  timeoutMs = FOCUS_RETURN_TIMEOUT_MS,
): Promise<T | undefined> {
  let timer: number | undefined;
  try {
    return await Promise.race([
      request(),
      new Promise<undefined>((resolve) => {
        timer = window.setTimeout(resolve, timeoutMs);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    window.clearTimeout(timer);
  }
}

/** Read the child's foreground state before destroying its native window. */
export async function nativeWindowHasFocus(
  child: Pick<TauriWindow, "isFocused">,
): Promise<boolean> {
  return (await tryWindowOperation(() => child.isFocused())) === true;
}

/**
 * The native WindowId is shared by the setter and the state query. A delayed IPC reply
 * can leave a request applied without acknowledgement.
 */
async function ownerInputAfterRequest(
  owner: TauriWindow,
  enabled: boolean,
): Promise<boolean | undefined> {
  const acknowledged = await tryWindowOperation(async () => {
    await owner.setEnabled(enabled);
    return true;
  }, OWNER_INPUT_TIMEOUT_MS);
  return acknowledged
    ? enabled
    : tryWindowOperation(() => owner.isEnabled(), OWNER_INPUT_TIMEOUT_MS);
}

/** Wait for an existing native modal, such as a system file picker, to release the owner. */
export async function waitForNativeOwnerInput(
  owner: TauriWindow,
  isCurrent: () => boolean,
): Promise<boolean> {
  while (isCurrent()) {
    const enabled = await tryWindowOperation(() => owner.isEnabled(), OWNER_INPUT_TIMEOUT_MS);
    if (!isCurrent()) return false;
    if (enabled === undefined)
      throw new Error("Could not read the native dialog owner's input state.");
    if (enabled) return true;
    await new Promise<void>((resolve) => window.setTimeout(resolve, OWNER_INPUT_RECHECK_MS));
  }
  return false;
}

/** Recheck input in case a system modal opened while this child was starting. */
export async function disableNativeOwnerInput(
  owner: TauriWindow,
  isCurrent: () => boolean,
): Promise<boolean> {
  if (!(await waitForNativeOwnerInput(owner, isCurrent)) || !isCurrent()) return false;
  // Once we issue our own disable request, restore input even if its result is uncertain.
  return (await ownerInputAfterRequest(owner, false)) !== true;
}

/** Check an earlier cleanup failure before the owner can open another native modal. */
export async function verifyPreviousNativeModal(
  ownerLabel: string,
  getAllWindows: () => Promise<TauriWindow[]>,
): Promise<void> {
  const label = unretiredChildByOwner.get(ownerLabel);
  if (!label) return;
  const visible = await tryWindowOperation(async () => {
    const child = (await getAllWindows()).find((window) => window.label === label);
    return child ? child.isVisible() : false;
  });
  if (visible !== false) throw new Error("The previous native dialog is still open.");
  unretiredChildByOwner.delete(ownerLabel);
}

/** An acknowledged destroy request is queued in Tauri. Wait for actual retirement. */
export async function retireNativeModal(
  ownerLabel: string,
  child: Pick<TauriWindow, "label" | "destroy" | "hide" | "isVisible">,
  destroyed: Promise<true>,
  getAllWindows: () => Promise<TauriWindow[]>,
): Promise<boolean> {
  const isGone = async () =>
    !(await getAllWindows()).some((window) => window.label === child.label);
  const destroy = async () => {
    const closed = await tryWindowOperation(
      () =>
        Promise.race([
          destroyed,
          child.destroy().then(async () => ((await isGone()) ? true : destroyed)),
        ]),
      NATIVE_DESTROY_TIMEOUT_MS,
    );
    return closed === true || (await tryWindowOperation(isGone)) === true;
  };
  if ((await destroy()) || (await destroy())) return true;

  await tryWindowOperation(() => child.hide());
  const visible = await tryWindowOperation(() => child.isVisible());
  if (visible === false || (await tryWindowOperation(isGone)) === true) return true;

  unretiredChildByOwner.set(ownerLabel, child.label);
  return false;
}

/** Restore the input disabled by this modal before the next modal takes its turn. */
export async function restoreNativeOwnerInput(
  owner: TauriWindow,
  getAllWindows: () => Promise<TauriWindow[]>,
): Promise<boolean> {
  const enable = async () => (await ownerInputAfterRequest(owner, true)) === true;
  if (await enable()) return true;
  const live = await tryWindowOperation(async () =>
    (await getAllWindows()).some((window) => window.label === owner.label),
  );
  return live === true && (await enable());
}

/** Return focus once the child is gone or hidden and the owner is enabled, if focus is still free. */
export async function restoreNativeOwnerFocus(
  owner: TauriWindow,
  childLabel: string,
  getAllWindows: () => Promise<TauriWindow[]>,
  isCurrent: () => boolean,
  restoreWebview?: () => Promise<void>,
): Promise<void> {
  if (!isCurrent()) return;
  const ownerState = await tryWindowOperation(async () => {
    const windows = (await getAllWindows()).filter((window) => window.label !== childLabel);
    const liveOwner = windows.find((window) => window.label === owner.label);
    if (!liveOwner) return null;
    const [visible, minimized, focused, others] = await Promise.all([
      owner.isVisible(),
      owner.isMinimized(),
      liveOwner.isFocused(),
      Promise.all(
        windows
          .filter((window) => window.label !== owner.label)
          .map((window) => window.isFocused()),
      ),
    ]);
    return visible && !minimized && !others.some(Boolean) ? { focused } : null;
  });
  if (!ownerState || !isCurrent()) return;
  if (!ownerState.focused) await tryWindowOperation(() => owner.setFocus());
  if (restoreWebview && isCurrent()) await tryWindowOperation(restoreWebview);
}
