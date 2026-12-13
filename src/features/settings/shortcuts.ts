import { formatCombo, isMac } from "@/lib/keys/combo";
import { findShortcut, type Scope, type ShortcutDef } from "@/lib/keys/keymap";

export interface ShortcutRow {
  /** The action id for keymap rows; `ref:<keys>` for reference rows (built-in keys). */
  id: string;
  label: string;
  /** Every combo bound to this action+label in the scope, in keymap order. */
  keys: string[];
}

export interface ShortcutGroup {
  scope: Scope;
  title: string;
  rows: ShortcutRow[];
}

/**
 * Keyboard behavior handled locally by a feature, such as grid navigation and CodeMirror keys.
 * An action reference displays its effective global binding. Fixed combos use KEYMAP spelling.
 */
export type ReferenceShortcut = {
  scope: Scope;
  label: string;
} & ({ keys: string; nonMacKeys?: string } | { action: ShortcutDef["id"] });

/** Rows with the same label merge, so alternate keys share one line. */
export const REFERENCE_SHORTCUTS: ReadonlyArray<ReferenceShortcut> = [
  // Table grid (DataGrid's keydown handler and clicks). The grid selects rows (TablePlus).
  { scope: "grid", keys: "Up", label: "Select the Row Above / Below" },
  { scope: "grid", keys: "Down", label: "Select the Row Above / Below" },
  { scope: "grid", keys: "Shift+Up", label: "Extend the Row Selection" },
  { scope: "grid", keys: "Shift+Down", label: "Extend the Row Selection" },
  { scope: "grid", keys: "Shift+Click", label: "Extend the Row Selection" },
  { scope: "grid", keys: "Mod+Click", label: "Add / Remove a Row" },
  { scope: "grid", keys: "Left", label: "Previous / Next Cell in the Row" },
  { scope: "grid", keys: "Right", label: "Previous / Next Cell in the Row" },
  { scope: "grid", keys: "Shift+Tab", label: "Previous / Next Cell in the Row" },
  { scope: "grid", keys: "Mod+Up", label: "First / Last Row" },
  { scope: "grid", keys: "Mod+Down", label: "First / Last Row" },
  { scope: "grid", keys: "Mod+Home", label: "First / Last Row" },
  { scope: "grid", keys: "Mod+End", label: "First / Last Row" },
  { scope: "grid", keys: "Home", label: "First / Last Column" },
  { scope: "grid", keys: "End", label: "First / Last Column" },
  { scope: "grid", keys: "Mod+Left", label: "First / Last Column" },
  { scope: "grid", keys: "Mod+Right", label: "First / Last Column" },
  { scope: "grid", keys: "PageUp", label: "Page Up / Down" },
  { scope: "grid", keys: "PageDown", label: "Page Up / Down" },
  { scope: "grid", keys: "Enter", label: "Edit Cell (typing does not edit)" },
  { scope: "grid", keys: "Tab", label: "Edit Cell (typing does not edit)" },
  { scope: "grid", keys: "Escape", label: "Select Only the Focused Row" },
  { scope: "grid", keys: "Mod+A", label: "Select All Rows" },
  { scope: "grid", keys: "Alt+Click", label: "Select a Column (on its header)" },
  // Cell editors (inline input, multi-line panel, JSON editor).
  { scope: "grid-edit", keys: "Enter", label: "Save and Move Down" },
  { scope: "grid-edit", keys: "Tab", label: "Save and Move to the Next / Previous Cell" },
  { scope: "grid-edit", keys: "Shift+Tab", label: "Save and Move to the Next / Previous Cell" },
  { scope: "grid-edit", keys: "Escape", label: "Cancel the Edit" },
  { scope: "grid-edit", keys: "Alt+Enter", label: "New Line (opens the multi-line editor)" },
  { scope: "grid-edit", keys: "Mod+Enter", label: "Save (JSON / multi-line editor)" },
  // The editors take the Commit Changes binding and stage what was typed first.
  { scope: "grid-edit", action: "grid.commit", label: "Stage the Edit and Commit Changes" },
  // SQL editor (CodeMirror's default, search and completion keymaps).
  { scope: "editor", keys: "Mod+F", label: "Find and Replace" },
  { scope: "editor", keys: "F3", label: "Find Next" },
  { scope: "editor", keys: "Mod+G", label: "Find Next" },
  { scope: "editor", keys: "Shift+F3", label: "Find Previous" },
  { scope: "editor", keys: "Mod+Shift+G", label: "Find Previous" },
  { scope: "editor", keys: "Mod+D", label: "Select Next Occurrence" },
  {
    scope: "editor",
    keys: "Mod+Alt+G",
    nonMacKeys: "Ctrl+Alt+Shift+G",
    label: "Go to Line",
  },
  { scope: "editor", keys: "Alt+Up", label: "Move Line Up / Down" },
  { scope: "editor", keys: "Alt+Down", label: "Move Line Up / Down" },
  { scope: "editor", keys: "Ctrl+Space", label: "Show Completions" },
  // SQL editor: TablePlus's multiple carets (cmExtensions.multiCaretKeymap). The comment toggles
  // (⌘/, ⌥⌘/) are KEYMAP entries now (Keymap ▸ SQL Editor).
  { scope: "editor", keys: "Mod+Click", label: "Add a Caret" },
  { scope: "editor", keys: "Ctrl+Shift+Up", label: "Add a Caret Above / Below" },
  { scope: "editor", keys: "Ctrl+Shift+Down", label: "Add a Caret Above / Below" },
  {
    scope: "editor",
    keys: "Mod+Ctrl+G",
    nonMacKeys: "Ctrl+Alt+G",
    label: "Select All Occurrences",
  },
  { scope: "editor", keys: "Escape", label: "Back to a Single Caret" },
  // Sidebar items tree (SchemaTree's keydown handler and clicks).
  { scope: "sidebar", keys: "Mod+Click", label: "Add / Remove an Item" },
  { scope: "sidebar", keys: "Shift+Click", label: "Select a Range of Items" },
  { scope: "sidebar", keys: "Shift+Up", label: "Select a Range of Items" },
  { scope: "sidebar", keys: "Shift+Down", label: "Select a Range of Items" },
  { scope: "sidebar", keys: "Mod+A", label: "Select All Items" },
  { scope: "sidebar", keys: "Mod+C", label: "Copy the Selected Names" },
  {
    scope: "sidebar",
    keys: "Backspace",
    nonMacKeys: "Delete",
    label: "Delete the Selected Items",
  },
  { scope: "sidebar", keys: "Alt+Backspace", label: "Truncate the Selected Tables" },
  { scope: "sidebar", keys: "Shift+Backspace", label: "Delete with CASCADE (PostgreSQL)" },
  {
    scope: "sidebar",
    keys: "Mod+Backspace",
    label: "Delete Ignoring Foreign Key Checks (MySQL)",
  },
];

export const SCOPE_TITLES: Record<Scope, string> = {
  global: "Global",
  sidebar: "Sidebar",
  grid: "Table grid",
  "grid-edit": "Cell editor",
  filter: "Filter bar",
  find: "Find and replace",
  editor: "SQL editor",
  dialog: "Dialogs",
};

export const SCOPE_ORDER: Scope[] = [
  "global",
  "sidebar",
  "grid",
  "grid-edit",
  "filter",
  "find",
  "editor",
  "dialog",
];

export const isReference = (row: Pick<ShortcutRow, "id">) => row.id.startsWith("ref:");

/** Lower-cased text a row can be found by: label, action id, scope and every spelling of its keys. */
export function haystack(row: ShortcutRow, scope: Scope, mac: boolean): string {
  const keys = row.keys.flatMap((k) => [
    k,
    k.replace(/\bMod\b/g, mac ? "Cmd" : "Ctrl"),
    formatCombo(k, mac),
  ]);
  const id = isReference(row) ? [] : [row.id];
  return [row.label, ...id, SCOPE_TITLES[scope], ...keys].join(" ").toLowerCase();
}

/** The lower-cased, whitespace-separated terms of a search (every one must match). */
export function queryTerms(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

/** One binding on its way into a row. */
interface Entry {
  scope: Scope;
  keys: string;
  label: string;
  id: string;
  /** Bindings with the same key in a scope are listed once. */
  bindingKey: string;
  /** Bindings with the same key in a scope share a row. */
  rowKey: string;
}

function referenceCombo(
  ref: ReferenceShortcut,
  defs: ShortcutDef[],
  mac: boolean,
): string | undefined {
  if ("keys" in ref) return mac ? ref.keys : (ref.nonMacKeys ?? ref.keys);
  const combo = defs.find((def) => def.id === ref.action)?.keys;
  return combo && findShortcut(combo, "global", defs)?.id === ref.action ? combo : undefined;
}

/**
 * Turns the keymap plus the reference keys into the read-only Settings → Shortcuts table: grouped
 * by scope (fixed order, empty groups dropped), duplicate bindings removed (a reference key the
 * keymap takes in that scope, e.g. a global key allowed in the editor, is left out: it never
 * reaches CodeMirror or the grid), and alternative combos for the same action and label merged
 * into one row, primary combo first. Every whitespace-separated term of `query` must match.
 */
export function groupShortcuts(
  defs: readonly ShortcutDef[],
  query = "",
  mac: boolean = isMac,
  reference: readonly ReferenceShortcut[] = REFERENCE_SHORTCUTS,
): ShortcutGroup[] {
  const defList = [...defs];
  const entries: Entry[] = [
    ...defs.map((d) => ({
      scope: d.scope,
      keys: d.keys,
      label: d.label,
      id: d.id,
      bindingKey: `${d.id}\u0000${d.keys}`,
      rowKey: `${d.id}\u0000${d.label}`,
    })),
    ...reference.flatMap((ref) => {
      const keys = referenceCombo(ref, defList, mac);
      if (!keys || findShortcut(keys, ref.scope, defList)) return [];
      return [
        {
          scope: ref.scope,
          keys,
          label: ref.label,
          id: `ref:${keys}`,
          bindingKey: `ref\u0000${ref.scope}\u0000${keys}`,
          rowKey: `ref\u0000${ref.label}`,
        },
      ];
    }),
  ];

  const seen = new Set<string>();
  const byScope = new Map<Scope, Map<string, ShortcutRow>>();
  for (const e of entries) {
    if (seen.has(e.bindingKey)) continue;
    seen.add(e.bindingKey);
    let rows = byScope.get(e.scope);
    if (!rows) {
      rows = new Map();
      byScope.set(e.scope, rows);
    }
    const row = rows.get(e.rowKey);
    if (row) row.keys.push(e.keys);
    else rows.set(e.rowKey, { id: e.id, label: e.label, keys: [e.keys] });
  }

  const terms = queryTerms(query);
  return SCOPE_ORDER.flatMap((scope) => {
    const all = [...(byScope.get(scope)?.values() ?? [])];
    const rows =
      terms.length === 0
        ? all
        : all.filter((row) => {
            const text = haystack(row, scope, mac);
            return terms.every((t) => text.includes(t));
          });
    return rows.length > 0 ? [{ scope, title: SCOPE_TITLES[scope], rows }] : [];
  });
}
