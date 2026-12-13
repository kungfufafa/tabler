/** Focusable main surface of a tab: the data grid, or the SQL editor's content. */
const TAB_SURFACE = '[data-scope="grid"], .cm-content';
const FOCUSED_TAB_GROUP = '[data-slot="tab-group"][data-focused="true"]';
/** How long to wait for a newly activated tab's surface to mount (its metadata may be loading). */
const SURFACE_WAIT_MS = 3000;
const SURFACE_POLL_MS = 40;

function findTabSurface(exclude: Element | null): HTMLElement | null {
  const root = document.querySelector(FOCUSED_TAB_GROUP) ?? document;
  let first: HTMLElement | null = null;
  for (const el of root.querySelectorAll<HTMLElement>(TAB_SURFACE)) {
    if (
      el === exclude ||
      el.closest("[role='dialog'], [role='alertdialog'], [data-scope='sidebar']")
    )
      continue;
    if (el.matches("[data-active-pane] .cm-content")) return el;
    first ??= el;
  }
  return first;
}

/** Returns keyboard control to the current table or query result. */
export function focusActiveGrid(): void {
  const root = document.querySelector(FOCUSED_TAB_GROUP) ?? document;
  const grids = root.querySelectorAll<HTMLElement>('[data-scope="grid"]');
  const active = Array.from(grids).find((grid) => grid.hasAttribute("data-active-grid"));
  const target = active ?? (grids.length === 1 ? grids[0] : undefined);
  target?.focus({ preventScroll: true });
}

/** The pending poll, when one is waiting for the tab's surface to mount. */
let pending: number | undefined;

/**
 * Stops waiting for a tab surface to focus. A newer `focusTabSurface` replaces the poll of an
 * older one; tests call it when they end so no poll outlives the environment it polls.
 */
export function cancelTabSurfaceFocus(): void {
  if (pending !== undefined) window.clearTimeout(pending);
  pending = undefined;
}

/**
 * Moves focus into the newly activated tab's grid/editor once it has mounted. Only the active
 * tab's content is mounted, so switching tabs unmounts whatever had focus and leaves focus on
 * <body>, where grid shortcuts and arrow keys do nothing. Call it right after the switch: the
 * element focused at that moment belongs to the outgoing tab and is never picked. Gives up as soon
 * as focus moves anywhere else, or after a few seconds.
 */
export function focusTabSurface(isCurrent?: () => boolean): void {
  cancelTabSurfaceFocus();
  const before = document.activeElement;
  const deadline = Date.now() + SURFACE_WAIT_MS;
  const tick = () => {
    pending = undefined;
    if (isCurrent?.() === false) return;
    const current = document.activeElement;
    // Focus moved on (a click, the command itself, the palette reopening): leave it there.
    if (current && current !== document.body && current !== before) return;
    const surface = findTabSurface(before);
    if (surface) surface.focus({ preventScroll: true });
    else if (Date.now() < deadline) pending = window.setTimeout(tick, SURFACE_POLL_MS);
  };
  // The switch renders after the current task; look once it has.
  pending = window.setTimeout(tick, 0);
}
