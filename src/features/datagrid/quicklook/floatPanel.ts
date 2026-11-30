/** Where a floating Quick Look sits, in viewport pixels. */
export type FloatBox = { x: number; y: number; w: number; h: number };

/** Where the floating Quick Look sits (kept while it follows the focused cell, and between opens). */
export const floatPanel: { box: FloatBox | null } = { box: null };

/** Tests: the next floating Quick Look opens where a first one does. */
export function resetQuickLookPanelForTests(): void {
  floatPanel.box = null;
}
