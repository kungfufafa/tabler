// Shared toolbar class names (kept out of component files for React Fast Refresh).

/**
 * Every toolbar glyph: TablePlus draws its icons about 15px across with hairline strokes (lucide
 * 18px at 1.5).
 */
export const TOOLBAR_ICON = { className: "size-4.5", strokeWidth: 1.5 } as const;

/**
 * A toolbar button's look: round, full-strength glyph, a faint wash on hover and while its menu
 * is open, a dim glyph while disabled. A pressed toggle (an open panel) gets no fill, as in
 * TablePlus for Windows.
 */
export const TOOLBAR_BUTTON =
  "rounded-full text-foreground hover:bg-foreground/[0.08] hover:text-foreground dark:hover:bg-foreground/[0.08] aria-expanded:bg-foreground/[0.08] aria-expanded:text-foreground disabled:opacity-35 transition-colors";
