import { describe, expect, it } from "vitest";
import { comboFromEvent, formatCombo, isMac } from "./combo";
import { BUILTIN_KEYMAP, findShortcut, platformKeymap, WINDOWS_KEYMAP } from "./keymap";

const MAC = platformKeymap(BUILTIN_KEYMAP, true);
const PC = platformKeymap(BUILTIN_KEYMAP, false);

const ev = (
  over: Partial<KeyboardEvent>,
): Pick<KeyboardEvent, "code" | "key" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey"> => ({
  code: "",
  key: "",
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
  ...over,
});

describe("comboFromEvent", () => {
  it("uses layout-stable codes and Mod for ⌘ on mac", () => {
    expect(comboFromEvent(ev({ code: "KeyW", key: "w", metaKey: true }), true)).toBe("Mod+W");
    expect(comboFromEvent(ev({ code: "KeyF", key: "ƒ", altKey: true, shiftKey: true }), true)).toBe(
      "Alt+Shift+F",
    );
    expect(
      comboFromEvent(ev({ code: "Enter", key: "Enter", metaKey: true, shiftKey: true }), true),
    ).toBe("Mod+Shift+Enter");
    expect(
      comboFromEvent(ev({ code: "BracketRight", key: "}", metaKey: true, shiftKey: true }), true),
    ).toBe("Mod+Shift+]");
    expect(comboFromEvent(ev({ code: "Tab", key: "Tab", ctrlKey: true }), true)).toBe("Ctrl+Tab");
    expect(comboFromEvent(ev({ code: "Digit3", key: "3", metaKey: true }), true)).toBe("Mod+3");
  });
  it("maps Ctrl to Mod on other platforms", () => {
    expect(comboFromEvent(ev({ code: "KeyS", key: "s", ctrlKey: true }), false)).toBe("Mod+S");
  });

  it("normalizes arrow keys when the webview supplies no physical code", () => {
    expect(comboFromEvent(ev({ key: "ArrowRight", ctrlKey: true }), false)).toBe("Mod+Right");
  });
});

describe("findShortcut", () => {
  it("prefers the focused scope and respects editor/dialog allowlists", () => {
    expect(findShortcut("Mod+S", "grid")?.id).toBe("grid.commit");
    expect(findShortcut("Mod+S", "editor")?.id).toBe("query.save");
    expect(findShortcut("Mod+W", "editor")?.id).toBe("tab.close");
    // ⌘R reloads the workspace from the editor too; ⌥⌘R (the current tab) stays out of it.
    expect(findShortcut("Mod+R", "editor")?.id).toBe("workspace.reload");
    expect(findShortcut("Mod+Alt+R", "editor")).toBeUndefined();
    expect(findShortcut("Mod+W", "dialog")?.id).toBe("tab.close");
    expect(findShortcut("Mod+T", "dialog")).toBeUndefined();
    expect(findShortcut("Mod+Shift+Enter", "grid")).toBeUndefined();
  });

  it("follows TablePlus's defaults", () => {
    expect(findShortcut("Mod+P", "global")?.id).toBe("palette.open");
    expect(findShortcut("Mod+K", "grid")?.id).toBe("palette.databases");
    expect(findShortcut("Mod+Shift+K", "editor")?.id).toBe("palette.connections");
    expect(findShortcut("Mod+Enter", "editor")?.id).toBe("query.run-current");
    expect(findShortcut("Mod+Shift+Enter", "editor")?.id).toBe("query.run");
    expect(findShortcut("Mod+Ctrl+]", "grid", MAC)?.id).toBe("view.structure");
    expect(findShortcut("Mod+Alt+Shift+]", "grid", PC)?.id).toBe("view.structure");
    expect(findShortcut("Mod+Alt+]", "grid", PC)?.id).toBe("ui.next-pane");
    expect(findShortcut("Mod+Shift+]", "global", PC)?.id).toBe("workspace.next");
    expect(findShortcut("Mod+Shift+Z", "grid")?.id).toBe("grid.redo");
    expect(findShortcut("Mod+Shift+Backspace", "grid")?.id).toBe("grid.discard");
    expect(findShortcut("Space", "grid")?.id).toBe("grid.toggle-detail");
    expect(findShortcut("Space", "global")).toBeUndefined();
  });

  it("resolves ⌘E and ⌘I by scope", () => {
    // ⌘E opens a SQL editor everywhere, the SQL editor included; Explain is ⌥⌘E there.
    expect(findShortcut("Mod+E", "grid")?.id).toBe("tab.new-query");
    expect(findShortcut("Mod+E", "global")?.id).toBe("tab.new-query");
    expect(findShortcut("Mod+E", "editor")?.id).toBe("tab.new-query");
    expect(findShortcut("Mod+Alt+E", "editor")?.id).toBe("query.explain");
    expect(findShortcut("Mod+Alt+E", "grid")).toBeUndefined();
    expect(findShortcut("Mod+I", "grid")?.id).toBe("grid.new-row");
    expect(findShortcut("Mod+I", "editor")?.id).toBe("query.format");
    expect(findShortcut("Mod+Shift+I", "editor")?.id).toBe("query.minify");
    expect(findShortcut("Mod+Shift+I", "grid")?.id).toBe("ui.toggle-inspector");
  });

  it("keeps staging shortcuts away from an open cell editor", () => {
    expect(findShortcut("Mod+S", "global")?.id).toBe("grid.commit");
    expect(findShortcut("Mod+S", "grid-edit")).toBeUndefined();
    expect(findShortcut("Mod+Shift+P", "grid-edit")).toBeUndefined();
    expect(findShortcut("Mod+W", "grid-edit")?.id).toBe("tab.close");
    // Switching the view would unmount the editor before its value is staged.
    expect(findShortcut("Mod+Ctrl+]", "grid-edit", MAC)).toBeUndefined();
    expect(findShortcut("Mod+Ctrl+[", "grid-edit", MAC)).toBeUndefined();
    expect(findShortcut("Mod+Alt+Shift+]", "grid-edit", PC)).toBeUndefined();
    expect(findShortcut("Mod+Alt+Shift+[", "grid-edit", PC)).toBeUndefined();
  });

  it("answers ⇧⌘P and ⇧⌘⌫ from the SQL editor too (workspace-wide), but not from a cell editor", () => {
    expect(findShortcut("Mod+Shift+P", "editor")?.id).toBe("grid.preview");
    expect(findShortcut("Mod+Shift+Backspace", "editor")?.id).toBe("grid.discard");
    expect(findShortcut("Mod+Shift+P", "global")?.id).toBe("grid.preview");
    expect(findShortcut("Mod+Shift+P", "grid-edit")).toBeUndefined();
    expect(findShortcut("Mod+Shift+Backspace", "grid-edit")).toBeUndefined();
    // Not inside a dialog; ⌘S commits only where the editor does not keep the key.
    expect(findShortcut("Mod+Shift+P", "dialog")).toBeUndefined();
    expect(findShortcut("Mod+S", "editor")?.id).toBe("query.save");
  });

  it("splits the workspace with ⇧⌘D everywhere but the SQL editor, cell editors and dialogs", () => {
    for (const scope of ["global", "grid", "sidebar", "filter"] as const)
      expect(findShortcut("Mod+Shift+D", scope)?.id, scope).toBe("workspace.split-right");
    expect(findShortcut("Mod+Shift+D", "editor")?.id).toBe("query.split");
    expect(findShortcut("Mod+Shift+D", "grid-edit")).toBeUndefined();
    expect(findShortcut("Mod+Shift+D", "dialog")).toBeUndefined();
    // Set DEFAULT moved to ⌥⌘D (⌥⇧⌘D too: macOS keeps ⌥⌘D for the Dock).
    expect(findShortcut("Mod+Alt+D", "grid")?.id).toBe("grid.set-default");
    expect(findShortcut("Mod+Alt+Shift+D", "grid")?.id).toBe("grid.set-default");
    expect(findShortcut("Mod+Alt+D", "global")).toBeUndefined();
  });

  it("copies selected cells with ⇧⌘C and keeps the console on its platform binding", () => {
    expect(findShortcut("Mod+Shift+C", "grid")?.id).toBe("grid.copy-selected-cells");
    if (isMac) {
      expect(findShortcut("Mod+Ctrl+C", "global")?.id).toBe("ui.toggle-console");
      expect(findShortcut("Mod+Shift+C", "global")).toBeUndefined();
    } else {
      expect(findShortcut("Mod+Shift+C", "global")?.id).toBe("ui.toggle-console");
    }
  });
});

describe("platformKeymap", () => {
  // Platform-specific bindings in the Windows/Linux keymap.
  const NON_MAC: Record<string, string> = {
    "tab.next": "Mod+Tab",
    "tab.prev": "Mod+Shift+Tab",
    "view.data": "Mod+Alt+Shift+[",
    "view.structure": "Mod+Alt+Shift+]",
    "query.toggle-results": "Mod+`",
    "grid.delete-rows": "Delete",
    "app.lock": "Mod+Alt+L",
    "plugins.sql-format": "Mod+Alt+I",
    "ui.toggle-console": "Mod+Shift+C",
    "tab.back": "Alt+Left",
    "tab.forward": "Alt+Right",
  };

  it("keeps the macOS keys on macOS", () => {
    expect(MAC.map((d) => d.keys)).toEqual(BUILTIN_KEYMAP.map((d) => d.keys));
    expect(MAC.some((d) => "nonMacKeys" in d)).toBe(false);
  });

  it("uses each Windows/Linux binding", () => {
    for (const [i, d] of PC.entries()) {
      const builtIn = BUILTIN_KEYMAP[i]!.keys;
      expect(d.keys, d.id).toBe(BUILTIN_KEYMAP[i]!.nonMacKeys ?? builtIn);
    }
    // Ctrl+] is Next tab, Ctrl+Alt+] is Next pane, Ctrl+Alt+Shift+] is Show Structure.
    const ctrlBracket = comboFromEvent(
      ev({ code: "BracketRight", key: "]", ctrlKey: true }),
      false,
    );
    expect(findShortcut(ctrlBracket, "grid", PC)?.id).toBe("tab.next");
    const ctrlAltShiftBracket = comboFromEvent(
      ev({ code: "BracketRight", key: "]", ctrlKey: true, altKey: true, shiftKey: true }),
      false,
    );
    expect(findShortcut(ctrlAltShiftBracket, "grid", PC)?.id).toBe("view.structure");
  });

  it("keeps column navigation separate from page and filter shortcuts on Windows and Linux", () => {
    expect(findShortcut("Mod+Left", "grid", PC)).toBeUndefined();
    expect(findShortcut("Mod+Right", "grid", PC)).toBeUndefined();
    expect(findShortcut("Mod+PageUp", "grid", PC)?.id).toBe("grid.prev-page");
    expect(findShortcut("Mod+PageDown", "grid", PC)?.id).toBe("grid.next-page");
    expect(findShortcut("Mod+PageDown", "grid-edit", PC)).toBeUndefined();
    expect(findShortcut("Mod+Left", "filter", PC)?.id).toBe("filter.column");
    expect(findShortcut("Mod+Right", "filter", PC)?.id).toBe("filter.operator");
    expect(findShortcut("Mod+Left", "grid", MAC)?.id).toBe("grid.prev-page");
    expect(findShortcut("Mod+Right", "grid", MAC)?.id).toBe("grid.next-page");
  });

  it("takes no combo another action has in the same scope", () => {
    for (const id of Object.keys(NON_MAC)) {
      const d = PC.find((x) => x.id === id && x.keys === NON_MAC[id])!;
      const clash = PC.find((x) => x.id !== id && x.scope === d.scope && x.keys === d.keys);
      expect(clash, id).toBeUndefined();
    }
  });
});

describe("formatCombo", () => {
  it("renders mac glyphs", () => {
    expect(formatCombo("Mod+Shift+Enter", true)).toBe("⌘⇧↩");
    expect(formatCombo("Ctrl+Tab", true)).toBe("⌃⇥");
    expect(formatCombo("Mod+K", false)).toBe("Ctrl+K");
  });
});

describe("WINDOWS_KEYMAP", () => {
  it("binds F10 (no bare Alt) to the app menu, on Windows only", () => {
    expect(WINDOWS_KEYMAP).toEqual([
      expect.objectContaining({ id: "ui.app-menu", keys: "F10", scope: "global" }),
    ]);
    expect(comboFromEvent(ev({ code: "F10", key: "F10" }), false)).toBe("F10");
    expect(findShortcut("F10", "grid", [...PC, ...WINDOWS_KEYMAP])?.id).toBe("ui.app-menu");
    // macOS and Linux have a menu bar: the shared keymap leaves F10 alone.
    expect(BUILTIN_KEYMAP.some((d) => d.id === "ui.app-menu" || d.keys === "F10")).toBe(false);
  });
});
