import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { NativePromptWindow } from "@/features/dialogs/NativePromptWindow";
import { ipc } from "@/lib/ipc";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { DEFAULT_PREFS, getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { useUiStore } from "@/stores/ui";
import { AppearanceSettings } from "./AppearanceSettings";
import { GridBehaviourRows } from "./GridBehaviourRows";
import { baseTokens, builtinTheme } from "./builtinThemes";
import { MAX_CUSTOM_THEMES, type CustomTheme } from "./customTheme";
import { resetThemesForTests, useThemes } from "./themesStore";
import { THEME_TOKENS } from "./tokens";

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => undefined,
    setTitle: async () => undefined,
  }),
}));

beforeAll(() => {
  // jsdom lacks these; Radix Select needs them to open and scroll to the selected item.
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

beforeEach(() => {
  localStorage.clear();
  resetMockSettings();
  resetPrefsForTests();
  resetThemesForTests();
  useUiStore.setState({ themePref: "light" });
});
afterEach(() => {
  vi.restoreAllMocks();
  resetPrefsForTests();
  resetThemesForTests();
});

const hexOf = (el: HTMLElement) => (el as HTMLInputElement).value;
const fullCatalog: CustomTheme[] = Array.from({ length: MAX_CUSTOM_THEMES }, (_, index) => ({
  id: `theme-${index}`,
  name: `Existing theme ${index}`,
  base: "light",
  tokens: {},
}));

describe("AppearanceSettings", () => {
  it("lists every colour of the SQL editor and the data table with the theme's own value", () => {
    render(<AppearanceSettings />);
    const light = builtinTheme("light")!;
    for (const name of [
      "Comment",
      "Number",
      "Single quote string",
      "Double quote string",
      "Backtick quote string",
      "Bracket quote string",
      "Reserved keyword",
      "Current query",
      "Selected background",
      "Error highlight",
      "Others",
      "Invisible characters",
      "Soft deleted row",
      "Modified value",
      "New row",
      "Date text",
    ]) {
      const field = screen.getByLabelText(name, { selector: "input[id^='pref-color-']" });
      expect(hexOf(field)).toMatch(/^#[0-9a-f]{6}([0-9a-f]{2})?$/i);
    }
    // Number is the Light theme's `syn-number`, shown as hex.
    expect(
      hexOf(screen.getByLabelText("Number", { selector: "input[id^='pref-color-']" })),
    ).toMatch(/^#/);
    expect(light.tokens["syn-number"]).toContain("oklch");
  });

  it("overrides one colour for the theme in effect and resets it", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const field = screen.getByLabelText("Reserved keyword", {
      selector: "input[id^='pref-color-']",
    });
    await user.clear(field);
    await user.type(field, "#ff0000{Enter}");
    expect(getPrefs().colorOverrides).toEqual({ light: { "syn-keyword": "#ff0000" } });
    expect(hexOf(field)).toBe("#ff0000");
    // A reset button appears for the overridden colour only.
    await user.click(
      screen.getByRole("button", { name: "Reset Reserved keyword to theme default" }),
    );
    expect(getPrefs().colorOverrides).toEqual({});
    expect(hexOf(field)).not.toBe("#ff0000");
  });

  it("keeps a colour override per theme", async () => {
    const user = userEvent.setup();
    useUiStore.setState({ themePref: "dark" });
    render(<AppearanceSettings />);
    const field = screen.getByLabelText("Comment", { selector: "input[id^='pref-color-']" });
    await user.clear(field);
    await user.type(field, "#123456{Enter}");
    expect(getPrefs().colorOverrides).toEqual({ dark: { "syn-comment": "#123456" } });
    act(() => useUiStore.setState({ themePref: "light" }));
    expect(
      hexOf(screen.getByLabelText("Comment", { selector: "input[id^='pref-color-']" })),
    ).not.toBe("#123456");
  });

  it("rejects text that is not a colour and keeps the old value", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const field = screen.getByLabelText("Number", { selector: "input[id^='pref-color-']" });
    const before = hexOf(field);
    await user.clear(field);
    await user.type(field, "banana{Enter}");
    expect(getPrefs().colorOverrides).toEqual({});
    expect(hexOf(field)).toBe(before);
    fireEvent.change(field, { target: { value: "invalid" } });
    expect(field).toHaveAttribute("aria-invalid", "true");
    fireEvent.blur(field);
    expect(hexOf(field)).toBe(before);
    expect(field).not.toHaveAttribute("aria-invalid");
  });

  it("accepts short hex and keeps a translucent tint's alpha through the colour picker", () => {
    render(<AppearanceSettings />);
    const text = screen.getByLabelText("Current query", { selector: "input[id^='pref-color-']" });
    fireEvent.change(text, { target: { value: "#0f0" } });
    fireEvent.blur(text);
    expect(getPrefs().colorOverrides.light?.["editor-statement-bg"]).toBe("#00ff00");
    const picker = screen.getByLabelText("Current query color picker");
    fireEvent.change(picker, { target: { value: "#112233" } });
    // The Light theme's tint is translucent (6%); a picked colour keeps that.
    expect(getPrefs().colorOverrides.light?.["editor-statement-bg"]).toBe("#112233");
  });

  it("Reset to theme default clears all the colours of a group", async () => {
    const user = userEvent.setup();
    setPref("colorOverrides", {
      light: { "syn-comment": "#111111", "syn-number": "#222222", "change-new": "#333333" },
    });
    render(<AppearanceSettings />);
    const resets = screen.getAllByRole("button", { name: "Reset to Theme Default" });
    expect(resets).toHaveLength(2);
    await user.click(resets[0]!);
    // The editor group's colours are gone; the data table's stay.
    expect(getPrefs().colorOverrides).toEqual({ light: { "change-new": "#333333" } });
  });

  it("sets the editor font, line height and size", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const font = screen.getByLabelText("Font", { selector: "#pref-editor-font" });
    expect(font).toHaveAttribute("placeholder", "System monospace");
    const list = document.getElementById("pref-editor-font-list")!;
    expect([...list.querySelectorAll("option")].map((o) => o.getAttribute("value"))).toEqual([
      "System monospace",
      "SF Mono",
      "Menlo",
      "Monaco",
      "JetBrains Mono",
      "Fira Code",
      "Source Code Pro",
      "Courier New",
    ]);
    await user.type(font, "JetBrains Mono{Enter}");
    expect(getPrefs().editorFontFamily).toBe("JetBrains Mono");

    const lh = screen.getByLabelText("Line height", { selector: "#pref-editor-line-height" });
    await user.clear(lh);
    await user.type(lh, "1.83{Enter}");
    // Snapped to the 0.05 step.
    expect(getPrefs().editorLineHeight).toBe(1.85);
    await user.clear(lh);
    await user.type(lh, "9{Enter}");
    expect(getPrefs().editorLineHeight).toBe(2.5);
    await user.clear(lh);
    await user.type(lh, "0.2{Enter}");
    expect(getPrefs().editorLineHeight).toBe(1);
  });

  it("System monospace stands for the default and clears the font", async () => {
    const user = userEvent.setup();
    setPref("editorFontFamily", "Menlo");
    render(<AppearanceSettings />);
    const font = screen.getByLabelText("Font", { selector: "#pref-editor-font" });
    expect(font).toHaveValue("Menlo");
    await user.clear(font);
    await user.type(font, "system monospace{Enter}");
    expect(getPrefs().editorFontFamily).toBe("");
    expect(font).toHaveValue("");
  });

  it("commits a font typed when the section goes away without a blur", async () => {
    const user = userEvent.setup();
    const { unmount } = render(<AppearanceSettings />);
    await user.type(screen.getByLabelText("Font", { selector: "#pref-grid-font" }), "Menlo");
    unmount();
    expect(getPrefs().gridFontFamily).toBe("Menlo");
  });

  it("refuses a font name that is not one", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const font = screen.getByLabelText("Font", { selector: "#pref-editor-font" });
    await user.type(font, 'Menlo"; x{Enter}');
    expect(getPrefs().editorFontFamily).toBe("");
    expect(font).toHaveValue("");
  });

  it("changes the data table's row padding with the presets and a number", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const group = screen.getByRole("radiogroup", { name: "Row padding" });
    expect(within(group).getByRole("radio", { name: "Default" })).toBeChecked();
    await user.click(within(group).getByRole("radio", { name: "Compact" }));
    expect(getPrefs().gridRowPadding).toBe(1);
    await user.click(within(group).getByRole("radio", { name: "Comfortable" }));
    expect(getPrefs().gridRowPadding).toBe(6);
    expect(screen.getByText(/Rows are 28 px high/)).toBeInTheDocument();
    const px = screen.getByRole("spinbutton", { name: "Padding in pixels" });
    await user.clear(px);
    await user.type(px, "4{Enter}");
    expect(getPrefs().gridRowPadding).toBe(4);
    // A custom number matches no preset.
    expect(within(group).queryByRole("radio", { checked: true })).toBeNull();
  });

  it("changes the data table and sidebar font sizes", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    await user.click(document.getElementById("pref-sidebar-font-size")!);
    await user.click(await screen.findByRole("option", { name: "14 px" }));
    expect(getPrefs().sidebarFontSize).toBe(14);
    await user.click(document.getElementById("pref-grid-font-size")!);
    await user.click(await screen.findByRole("option", { name: "15 px" }));
    expect(getPrefs().gridFontSize).toBe(15);
  });

  it("has a font field for the left sidebar that sets and clears sidebarFontFamily", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const font = screen.getByLabelText("Font", { selector: "#pref-sidebar-font" });
    expect(font).toHaveValue("");
    expect(font).toHaveAttribute("placeholder", "System font");
    await user.type(font, "Helvetica Neue{Enter}");
    expect(getPrefs().sidebarFontFamily).toBe("Helvetica Neue");
    expect(getPrefs().editorFontFamily).toBe("");
    expect(getPrefs().gridFontFamily).toBe("");
    // The default's name stands for "empty".
    await user.clear(font);
    await user.type(font, "system font{Enter}");
    expect(getPrefs().sidebarFontFamily).toBe("");
    // Something that is not a font name is refused.
    await user.type(font, 'Menlo"; x{Enter}');
    expect(getPrefs().sidebarFontFamily).toBe("");
  });

  it("chooses a theme from the list, built-in and custom", async () => {
    const user = userEvent.setup();
    const custom: CustomTheme = { id: "tnight", name: "Night", base: "dark", tokens: {} };
    useThemes.setState({ themes: [custom] });
    render(<AppearanceSettings />);
    expect(screen.getByText(/^Auto follows the system appearance\./)).toBeInTheDocument();
    await user.click(screen.getByRole("combobox", { name: "Theme" }));
    const options = (await screen.findAllByRole("option")).map((o) => o.textContent);
    expect(options).toEqual([
      "Auto (follows system)",
      "Light",
      "Dark",
      "Solarized Light",
      "Solarized Dark",
      "Night",
    ]);
    await user.click(screen.getByRole("option", { name: "Solarized Dark" }));
    expect(useUiStore.getState().themePref).toBe("solarized-dark");
    await user.click(screen.getByRole("combobox", { name: "Theme" }));
    await user.click(await screen.findByRole("option", { name: "Night" }));
    expect(useUiStore.getState().themePref).toBe("custom:tnight");
    await user.click(screen.getByRole("combobox", { name: "Theme" }));
    await user.click(await screen.findByRole("option", { name: /Auto/ }));
    expect(useUiStore.getState().themePref).toBe("system");
  });

  it("New Theme… copies the current theme into an editor and saves it as a custom theme", async () => {
    const user = userEvent.setup();
    useUiStore.setState({ themePref: "solarized-light" });
    render(<AppearanceSettings />);
    await user.click(screen.getByRole("button", { name: "New Theme…" }));
    const dialog = await screen.findByRole("dialog", { name: "New Theme" });
    const name = within(dialog).getByLabelText("Name");
    expect(name).toHaveValue("Solarized Light copy");
    // Every colour token is a field, showing the copied theme's hex.
    for (const t of THEME_TOKENS)
      expect(
        within(dialog).getByLabelText(t.label, { selector: `#theme-color-${t.name}` }),
      ).toBeInTheDocument();
    expect(
      hexOf(within(dialog).getByLabelText("Text", { selector: "#theme-color-foreground" })),
    ).toBe("#3b5159");
    // The sample window follows the edits.
    const sample = within(dialog).getByRole("img", { name: "Theme preview" });
    expect(sample.style.getPropertyValue("--foreground")).toBe("#3b5159");
    expect(sample.style.getPropertyValue("--null")).toBe("#3a5058");
    expect(within(sample).getByText("NULL")).toHaveClass("text-null", "italic");

    const nullColor = within(dialog).getByLabelText("NULL / DEFAULT placeholder", {
      selector: "#theme-color-null",
    });
    await user.clear(nullColor);
    await user.type(nullColor, "#123456{Enter}");
    expect(sample.style.getPropertyValue("--null")).toBe("#123456");

    const text = within(dialog).getByLabelText("Text", { selector: "#theme-color-foreground" });
    await user.clear(text);
    await user.type(text, "#102030{Enter}");
    expect(sample.style.getPropertyValue("--foreground")).toBe("#102030");

    await user.clear(name);
    await user.type(name, "Paper");
    await user.click(within(dialog).getByRole("radio", { name: "Dark" }));
    await user.click(within(dialog).getByRole("button", { name: /^Save Theme/ }));

    expect(screen.queryByRole("dialog", { name: "New Theme" })).not.toBeInTheDocument();
    const [saved] = useThemes.getState().themes;
    expect(saved).toMatchObject({ name: "Paper", base: "dark" });
    expect(saved!.tokens.foreground).toBe("#102030");
    expect(useUiStore.getState().themePref).toBe(`custom:${saved!.id}`);
  });

  it.each(["shortcut", "button"] as const)(
    "validates the current hex draft in the inline theme editor before saving by %s",
    async (trigger) => {
      const user = userEvent.setup();
      render(<AppearanceSettings />);
      await user.click(screen.getByRole("button", { name: "New Theme…" }));
      const dialog = await screen.findByRole("dialog", { name: "New Theme" });
      const color = within(dialog).getByLabelText("Text", {
        selector: "#theme-color-foreground",
      }) as HTMLInputElement;
      const reveal = vi.fn();
      color.scrollIntoView = reveal;
      const previous = color.value;
      const save = () =>
        trigger === "shortcut"
          ? user.keyboard("{Control>}{Enter}{/Control}")
          : user.click(within(dialog).getByRole("button", { name: /^Save Theme/ }));
      await user.click(color);
      fireEvent.change(color, { target: { value: "invalid" } });
      color.setSelectionRange(1, 4);
      await save();
      expect(color).toHaveValue("invalid");
      expect(color).toHaveFocus();
      expect(color).toHaveAttribute("aria-invalid", "true");
      expect([color.selectionStart, color.selectionEnd]).toEqual([1, 4]);
      expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: "nearest", inline: "nearest" });
      expect(useThemes.getState().themes).toEqual([]);

      reveal.mockClear();
      await user.tab();
      expect(color).not.toHaveFocus();
      expect(color).toHaveValue("invalid");
      await save();
      expect(color).toHaveFocus();
      expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: "nearest", inline: "nearest" });
      expect([color.selectionStart, color.selectionEnd]).toEqual([1, 4]);
      await user.keyboard("{Escape}");
      expect(dialog).toBeInTheDocument();
      expect(color).toHaveFocus();
      expect(color).toHaveValue(previous);
      expect(color).not.toHaveAttribute("aria-invalid");

      fireEvent.change(color, { target: { value: "1234" } });
      await save();

      expect(screen.queryByRole("dialog", { name: "New Theme" })).not.toBeInTheDocument();
      expect(useThemes.getState().themes).toHaveLength(1);
      expect(useThemes.getState().themes[0]?.tokens.foreground).toBe("#11223344");
    },
  );

  it("does not save a theme without a name, and Cancel changes nothing", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    await user.click(screen.getByRole("button", { name: "New Theme…" }));
    const dialog = await screen.findByRole("dialog", { name: "New Theme" });
    await user.clear(within(dialog).getByLabelText("Name"));
    expect(within(dialog).getByRole("button", { name: /^Save Theme/ })).toBeDisabled();
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(useThemes.getState().themes).toEqual([]);
    expect(useUiStore.getState().themePref).toBe("light");
  });

  it("keeps the theme name draft until a fresh Enter after IME composition", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const opener = screen.getByRole("button", { name: "New Theme…" });
    await user.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "New Theme" });
    const name = within(dialog).getByRole("textbox", { name: "Name" });
    fireEvent.compositionStart(name);
    fireEvent.change(name, { target: { value: "夜のテーマ" } });
    fireEvent.keyDown(name, { key: "Enter", code: "Enter", isComposing: true });

    expect(dialog).toBeInTheDocument();
    expect(name).toHaveFocus();
    expect(name).toHaveValue("夜のテーマ");
    expect(useThemes.getState().themes).toEqual([]);

    fireEvent.compositionEnd(name);
    fireEvent.keyDown(name, { key: "Enter", code: "Enter", repeat: true });
    const base = within(dialog).getByRole("radio", { name: "Light" });
    base.focus();
    fireEvent.keyDown(base, { key: "Enter", code: "Enter", ctrlKey: true, repeat: true });
    expect(dialog).toBeInTheDocument();
    expect(useThemes.getState().themes).toEqual([]);

    name.focus();
    await user.keyboard("{Enter}");
    expect(dialog).not.toBeInTheDocument();
    expect(useThemes.getState().themes).toHaveLength(1);
    expect(useThemes.getState().themes[0]?.name).toBe("夜のテーマ");
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("returns keyboard focus to the theme action after closing and starts fresh on reopen", async () => {
    const user = userEvent.setup();
    render(<AppearanceSettings />);
    const opener = screen.getByRole("button", { name: "New Theme…" });
    opener.focus();

    await user.keyboard("{Enter}");
    const dialog = await screen.findByRole("dialog", { name: "New Theme" });
    const name = within(dialog).getByLabelText("Name");
    expect(name).toHaveFocus();
    await user.clear(name);
    await user.type(name, "Discard this theme");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(opener).toHaveFocus());

    await user.keyboard("{Enter}");
    const reopened = await screen.findByRole("dialog", { name: "New Theme" });
    expect(within(reopened).getByLabelText("Name")).toHaveValue("Light copy");
    await user.click(within(reopened).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(opener).toHaveFocus());
    expect(useThemes.getState().themes).toEqual([]);
  });

  it("keeps the focused theme draft when Save reaches the custom-theme limit", async () => {
    useThemes.setState({ themes: fullCatalog.slice(1) });
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole("button", { name: "New Theme…" }));
    const dialog = within(await screen.findByRole("dialog", { name: "New Theme" }));
    const name = dialog.getByLabelText("Name");
    const surface = dialog.getByLabelText("Content (grid, editor)", {
      selector: "#theme-color-surface",
    });
    fireEvent.change(surface, { target: { value: "#123456" } });
    fireEvent.keyDown(surface, { key: "Enter" });
    fireEvent.change(name, { target: { value: "Paper draft" } });
    name.focus();
    act(() => useThemes.getState().applyExternal(fullCatalog));

    fireEvent.keyDown(name, { key: "Enter" });
    expect(name).toBeInTheDocument();
    expect(dialog.getByRole("alert")).toHaveTextContent("There is no room for more custom themes.");
    expect(name).toHaveFocus();
    expect(name).toHaveValue("Paper draft");
    expect(surface).toHaveValue("#123456");
    expect(useThemes.getState().themes).toHaveLength(MAX_CUSTOM_THEMES);
    expect(useUiStore.getState().themePref).toBe("light");

    act(() => useThemes.getState().applyExternal(fullCatalog.slice(1)));
    fireEvent.keyDown(name, { key: "Enter" });
    expect(screen.queryByRole("dialog", { name: "New Theme" })).not.toBeInTheDocument();
    expect(useThemes.getState().themes.at(-1)).toMatchObject({
      name: "Paper draft",
      tokens: { surface: "#123456" },
    });
    fireEvent.click(screen.getByRole("button", { name: "New Theme…" }));
    const reopened = within(await screen.findByRole("dialog", { name: "New Theme" }));
    expect(reopened.getByLabelText("Name")).toHaveFocus();
    expect(reopened.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the same native theme prompt open on capacity failure and saves on retry", async () => {
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
    const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal, handlers) =>
        new Promise((resolve) => {
          handlers?.onSession?.({ update, complete });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    useThemes.setState({ themes: fullCatalog });
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Duplicate…" }));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    const [, signal, handlers] = open.mock.calls[0]!;
    const values = { name: "Paper draft", base: "light", "color:surface": "#123456" };
    act(() => handlers?.onValuesChange?.(values));
    act(() => handlers?.onAction?.("save", values));

    expect(complete).not.toHaveBeenCalled();
    expect(signal?.aborted).toBe(false);
    const failed = update.mock.lastCall?.[0];
    expect(failed?.message).toContain("There is no room for more custom themes.");
    expect(failed?.buttons).toContainEqual(
      expect.objectContaining({ id: "save", label: "Try Again" }),
    );
    expect(failed?.fields).toContainEqual(
      expect.objectContaining({ id: "name", value: values.name }),
    );
    expect(useThemes.getState().themes).toHaveLength(MAX_CUSTOM_THEMES);

    act(() => useThemes.getState().applyExternal(fullCatalog.slice(1)));
    act(() => {
      handlers?.onAction?.("save", values);
      handlers?.onAction?.("save", values);
    });
    expect(open).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledExactlyOnceWith({ buttonId: "save", values });
    expect(useThemes.getState().themes.at(-1)).toMatchObject({
      name: "Paper draft",
      tokens: { surface: "#123456" },
    });
  });

  it("keeps a blank native draft open and completes a valid save before releasing the prompt", async () => {
    const user = userEvent.setup();
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let changeName!: (name: string) => void;
    let submit!: () => void;
    let finish!: (result: nativePrompt.NativePromptResult) => void;
    const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
    let closed = false;
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, signal, handlers) =>
        new Promise((resolve) => {
          closed = false;
          finish = (result) => {
            closed = true;
            resolve(result);
          };
          let currentSpec = spec;
          let values = { name: "", base: "light" };
          handlers?.onSession?.({ update: (update) => (currentSpec = update), complete });
          changeName = (name) => {
            values = { ...values, name };
            handlers?.onValuesChange?.(values);
          };
          submit = () => {
            const button = currentSpec.buttons.find(({ id }) => id === "save");
            if (closed || !button || button.disabled) return;
            if (button.stayOpen) handlers?.onAction?.(button.id, values);
            else {
              closed = true;
              resolve({ buttonId: button.id, values });
            }
          };
          signal?.addEventListener(
            "abort",
            () => {
              closed = true;
              resolve(null);
            },
            { once: true },
          );
        }),
    );
    render(<AppearanceSettings />);
    const opener = screen.getByRole("button", { name: "New Theme…" });
    opener.focus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(open).toHaveBeenCalledOnce());

    await act(async () => {
      changeName("   ");
      submit();
    });
    expect(useThemes.getState().themes).toEqual([]);
    expect(closed).toBe(false);
    expect(complete).not.toHaveBeenCalled();

    act(() => changeName("Paper"));
    await act(async () => {
      submit();
      submit();
    });
    expect(useThemes.getState().themes.map(({ name }) => name)).toEqual(["Paper"]);
    expect(complete).toHaveBeenCalledExactlyOnceWith({
      buttonId: "save",
      values: { name: "Paper", base: "light" },
    });
    // The native promise resolves after the child closes and Settings regains focus.
    expect(open.mock.calls[0]?.[1]?.aborted).toBe(false);
    expect(closed).toBe(false);
    opener.blur();
    await act(async () => finish(complete.mock.calls[0]![0]));
    expect(closed).toBe(true);
    expect(opener).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
    expect(closed).toBe(false);
  });

  it("Edit… changes the custom theme in use; built-in themes cannot be edited or deleted", async () => {
    const user = userEvent.setup();
    const custom: CustomTheme = {
      id: "tnight",
      name: "Night",
      base: "dark",
      tokens: { surface: "#0a0a0a" },
    };
    useThemes.setState({ themes: [custom] });
    render(<AppearanceSettings />);
    expect(screen.getByRole("button", { name: "Edit…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    act(() => useUiStore.setState({ themePref: "custom:tnight" }));
    await user.click(screen.getByRole("button", { name: "Edit…" }));
    const dialog = await screen.findByRole("dialog", { name: /Edit/ });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Night");
    const surface = within(dialog).getByLabelText("Content (grid, editor)", {
      selector: "#theme-color-surface",
    });
    expect(hexOf(surface)).toBe("#0a0a0a");
    await user.clear(surface);
    await user.type(surface, "#202020{Enter}");
    await user.click(within(dialog).getByRole("button", { name: /^Save Theme/ }));
    expect(useThemes.getState().themes[0]!.tokens.surface).toBe("#202020");
    expect(useThemes.getState().themes).toHaveLength(1);
  });

  it("keeps inherited colors tied to the base when a custom theme is edited and reopened", async () => {
    const user = userEvent.setup();
    const custom: CustomTheme = {
      id: "tcanvas",
      name: "Canvas",
      base: "light",
      tokens: { foreground: "#102030" },
    };
    useThemes.setState({ themes: [custom] });
    useUiStore.setState({ themePref: "custom:tcanvas" });
    render(<AppearanceSettings />);
    const open = async () => {
      await user.click(screen.getByRole("button", { name: "Edit…" }));
      return within(await screen.findByRole("dialog", { name: "Edit “Canvas”" }));
    };

    let editor = await open();
    let preview = editor.getByRole("img", { name: "Theme preview" });
    expect(preview.style.getPropertyValue("--surface")).toBe(baseTokens("light").surface);
    await user.click(editor.getByRole("radio", { name: "Dark" }));
    expect(preview.style.getPropertyValue("--surface")).toBe(baseTokens("dark").surface);
    expect(preview.style.getPropertyValue("--foreground")).toBe("#102030");
    await user.click(editor.getByRole("button", { name: "Cancel" }));
    expect(useThemes.getState().themes).toEqual([custom]);

    editor = await open();
    preview = editor.getByRole("img", { name: "Theme preview" });
    expect(preview.style.getPropertyValue("--surface")).toBe(baseTokens("light").surface);
    await user.click(editor.getByRole("radio", { name: "Dark" }));
    await user.click(editor.getByRole("button", { name: /^Save Theme/ }));
    expect(useThemes.getState().themes).toEqual([{ ...custom, base: "dark" }]);
  });

  it("saves the latest native base without pinning colors from its previous preview", async () => {
    const custom: CustomTheme = {
      id: "tcanvas",
      name: "Canvas",
      base: "light",
      tokens: { foreground: "#102030" },
    };
    useThemes.setState({ themes: [custom] });
    useUiStore.setState({ themePref: "custom:tcanvas" });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    let changeBase!: () => void;
    let save!: () => void;
    let latest!: nativePrompt.NativePromptSpec;
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (spec, signal, handlers) =>
        new Promise((resolve) => {
          let values = Object.fromEntries(
            spec.fields?.map(({ id, value }) => [id, value ?? ""]) ?? [],
          );
          handlers?.onSession?.({ update: (updated) => (latest = updated) });
          changeBase = () => {
            values = { ...values, base: "dark", "color:brand": "#445566" };
            handlers?.onValuesChange?.(values);
          };
          save = () => handlers?.onAction?.("save", values);
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());
    act(changeBase);
    expect(latest.fields?.find(({ id }) => id === "preview")?.themePreview?.base).toBe("dark");
    // The child can submit before the updated preview reaches its renderer.
    act(save);
    expect(useThemes.getState().themes).toEqual([
      { ...custom, base: "dark", tokens: { foreground: "#102030", brand: "#445566" } },
    ]);
  });

  it("keeps the native theme draft when an older preview arrives before Save", async () => {
    const custom: CustomTheme = { id: "tcanvas", name: "Canvas", base: "light", tokens: {} };
    useThemes.setState({ themes: [custom] });
    useUiStore.setState({ themePref: "custom:tcanvas" });
    vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
    const complete = vi.fn<(result: nativePrompt.NativePromptResult) => void>();
    const open = vi.spyOn(nativePrompt, "openNativePrompt").mockImplementation(
      (_spec, signal, handlers) =>
        new Promise((resolve) => {
          handlers?.onSession?.({ update, complete });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    render(<AppearanceSettings />);
    fireEvent.click(screen.getByRole("button", { name: "Edit…" }));
    await waitFor(() => expect(open).toHaveBeenCalledOnce());

    const [initial, , handlers] = open.mock.calls[0]!;
    const label = "dialog-theme-draft-test";
    const owner = new NodeBroadcastChannel(nativePrompt.nativePromptChannelName(label));
    owner.onmessage = (event) => {
      const message = event.data as nativePrompt.NativePromptChannelMessage;
      if (message.type === "hello") owner.postMessage({ type: "prompt", label, spec: initial });
      if (message.type === "values") act(() => handlers?.onValuesChange?.(message.values));
      if (message.type === "action")
        act(() => handlers?.onAction?.(message.buttonId, message.values));
    };
    vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
    vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
    const child = render(<NativePromptWindow />);
    try {
      const dialog = within(child.container);
      const name = await dialog.findByRole("textbox", { name: "Name" });
      const base = dialog.getByRole("combobox", { name: "Based on" });
      const color = dialog.getByRole("textbox", { name: "Accent and status · Accent" });
      const edit = (value: string, themeBase: string, accent: string) => {
        fireEvent.change(name, { target: { value } });
        fireEvent.change(base, { target: { value: themeBase } });
        fireEvent.change(color, { target: { value: accent } });
        fireEvent.keyDown(color, { key: "Enter" });
      };
      const latest = () => update.mock.lastCall![0];
      const expectDraft = (name: string, base: string, color: string) =>
        expect(latest().fields).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: "name", value: name }),
            expect.objectContaining({ id: "base", value: base }),
            expect.objectContaining({ id: "color:brand", value: color }),
          ]),
        );

      edit("Paper", "dark", "#223344");
      await waitFor(() => expectDraft("Paper", "dark", "#223344"));
      const earlier = latest();
      edit("Paper Revised", "light", "#112233");
      await waitFor(() => expectDraft("Paper Revised", "light", "#112233"));
      name.focus();
      owner.postMessage({
        type: "prompt",
        label,
        spec: { ...earlier, message: "Earlier preview" },
      });
      await dialog.findByText("Earlier preview");

      expect(name).toHaveValue("Paper Revised");
      expect(name).toHaveFocus();
      expect(base).toHaveValue("light");
      expect(color).toHaveValue("#112233");
      fireEvent.keyDown(name, { key: "Enter" });
      await waitFor(() => expect(complete).toHaveBeenCalledOnce());
      expect(useThemes.getState().themes).toEqual([
        { ...custom, name: "Paper Revised", tokens: { brand: "#112233" } },
      ]);
    } finally {
      child.unmount();
      owner.close();
      vi.unstubAllGlobals();
    }
  });

  it("Duplicate opens a copy of the theme in effect", async () => {
    const user = userEvent.setup();
    useUiStore.setState({ themePref: "dark" });
    render(<AppearanceSettings />);
    await user.click(screen.getByRole("button", { name: "Duplicate…" }));
    const dialog = await screen.findByRole("dialog", { name: "Duplicate Theme" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Dark copy");
  });

  it("Delete removes the custom theme in use and falls back to Auto", async () => {
    const user = userEvent.setup();
    const custom: CustomTheme = { id: "tnight", name: "Night", base: "dark", tokens: {} };
    useThemes.setState({ themes: [custom] });
    useUiStore.setState({ themePref: "custom:tnight" });
    render(<AppearanceSettings />);
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(useThemes.getState().themes).toEqual([]);
    expect(useUiStore.getState().themePref).toBe("system");
  });

  it("Export Theme… writes a .tablertheme file; Import Theme… reads one back and selects it", async () => {
    const user = userEvent.setup();
    useUiStore.setState({ themePref: "solarized-dark" });
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("/tmp/sd.tablertheme");
    render(<AppearanceSettings />);
    await user.click(screen.getByRole("button", { name: "Export Theme…" }));
    await waitFor(async () =>
      expect(await ipc.files.readText("/tmp/sd.tablertheme")).toContain("Solarized Dark"),
    );
    expect(prompt).toHaveBeenCalledTimes(1);

    await user.click(screen.getByRole("button", { name: "Import Theme…" }));
    await waitFor(() => expect(useThemes.getState().themes).toHaveLength(1));
    const [imported] = useThemes.getState().themes;
    expect(imported).toMatchObject({ name: "Solarized Dark", base: "dark" });
    expect(useUiStore.getState().themePref).toBe(`custom:${imported!.id}`);
  });

  it("exports the displayed theme and overrides from before the save picker opened", async () => {
    setPref("colorOverrides", { light: { "syn-comment": "#112233" } });
    const path = "/tmp/theme-snapshot.tablertheme";
    const write = vi.spyOn(ipc.files, "writeText").mockResolvedValue(undefined);
    vi.spyOn(window, "prompt").mockImplementationOnce(() => {
      // A workspace update reaches Appearance while the save picker is open.
      setPref("colorOverrides", { light: { "syn-comment": "#445566" } });
      useUiStore.setState({ themePref: "dark" });
      return path;
    });
    render(<AppearanceSettings />);

    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Export Theme…" })));

    expect(write).toHaveBeenCalledExactlyOnceWith(path, expect.any(String));
    expect(JSON.parse(write.mock.calls[0]![1])).toMatchObject({
      name: "Light",
      base: "light",
      tokens: { "syn-comment": "#112233" },
    });
  });

  it.each(["Import Theme…", "Export Theme…"])(
    "restores %s after Cancel if the picker leaves focus on the page",
    async (label) => {
      const user = userEvent.setup();
      render(<AppearanceSettings />);
      const opener = screen.getByRole("button", { name: label });
      const other = screen.getByRole("button", { name: "New Theme…" });
      const pick = vi
        .spyOn(window, "prompt")
        .mockImplementationOnce(() => {
          opener.blur();
          return null;
        })
        .mockImplementationOnce(() => {
          other.focus();
          return null;
        });

      await user.click(opener);
      expect(pick).toHaveBeenCalledOnce();
      expect(opener).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(pick).toHaveBeenCalledTimes(2);
      expect(other).toHaveFocus();
    },
  );

  it("keeps a single theme file action pending across Appearance reopen and allows retry after Cancel", async () => {
    const path = "/tmp/pending.tablertheme";
    let finishRead!: (text: string) => void;
    const reading = new Promise<string>((resolve) => (finishRead = resolve));
    const pick = vi.spyOn(window, "prompt").mockReturnValueOnce(path).mockReturnValue(null);
    const read = vi.spyOn(ipc.files, "readText").mockReturnValueOnce(reading);
    const { unmount } = render(<AppearanceSettings />);
    const importButton = () => screen.getByRole("button", { name: "Import Theme…" });
    const exportButton = () => screen.getByRole("button", { name: "Export Theme…" });

    fireEvent.click(importButton());
    await waitFor(() => expect(read).toHaveBeenCalledExactlyOnceWith(path));
    fireEvent.click(importButton());
    fireEvent.click(exportButton());
    unmount();
    render(<AppearanceSettings />);
    fireEvent.click(exportButton());

    await act(async () =>
      finishRead('{"format":"tabler-theme","version":1,"name":"Dusk","base":"dark","tokens":{}}'),
    );
    expect(pick).toHaveBeenCalledOnce();
    expect(useThemes.getState().themes).toHaveLength(1);

    await act(async () => fireEvent.click(exportButton()));
    expect(pick).toHaveBeenCalledTimes(2);
    await act(async () => fireEvent.click(exportButton()));
    expect(pick).toHaveBeenCalledTimes(3);
  });

  it("Import Theme… with a broken file imports nothing", async () => {
    const user = userEvent.setup();
    await ipc.files.writeText(
      "/tmp/bad.tablertheme",
      '{"format":"tabler-theme","version":1,"name":"x","base":"light","tokens":{"bogus":"#fff"}}',
    );
    vi.spyOn(window, "prompt").mockReturnValue("/tmp/bad.tablertheme");
    render(<AppearanceSettings />);
    await user.click(screen.getByRole("button", { name: "Import Theme…" }));
    await new Promise((r) => setTimeout(r, 20));
    expect(useThemes.getState().themes).toEqual([]);
  });

  it("Reset Fonts & Colors restores every default of the theme in effect", async () => {
    const user = userEvent.setup();
    setPref("editorFontFamily", "Menlo");
    setPref("editorLineHeight", 2);
    setPref("gridFontFamily", "Arial");
    setPref("gridFontSize", 15);
    setPref("gridLineHeight", 1.8);
    setPref("gridRowPadding", 7);
    setPref("sidebarFontSize", 14);
    setPref("sidebarFontFamily", "Menlo");
    setPref("colorOverrides", {
      light: { "syn-comment": "#111111" },
      dark: { "syn-comment": "#222222" },
    });
    render(<AppearanceSettings />);
    const editorSize = screen.getByLabelText("Font size", {
      selector: "#pref-editor-font-size-appearance",
    });
    await user.click(editorSize);
    await user.click(screen.getByRole("option", { name: "16 px" }));
    expect(editorSize).toHaveTextContent("16 px");
    await user.click(screen.getByRole("button", { name: "Reset Fonts & Colors" }));
    expect(editorSize).toHaveTextContent(`${DEFAULT_PREFS.editorFontSize} px`);
    expect(getPrefs()).toMatchObject({
      editorFontFamily: DEFAULT_PREFS.editorFontFamily,
      editorFontSize: DEFAULT_PREFS.editorFontSize,
      editorLineHeight: DEFAULT_PREFS.editorLineHeight,
      gridFontFamily: "",
      gridFontSize: DEFAULT_PREFS.gridFontSize,
      gridLineHeight: DEFAULT_PREFS.gridLineHeight,
      gridRowPadding: DEFAULT_PREFS.gridRowPadding,
      sidebarFontSize: DEFAULT_PREFS.sidebarFontSize,
      sidebarFontFamily: "",
    });
    // Only the theme in effect loses its overrides.
    expect(getPrefs().colorOverrides).toEqual({ dark: { "syn-comment": "#222222" } });
  });

  it("previews the editor and the data table", () => {
    render(<AppearanceSettings />);
    expect(screen.getByLabelText("SQL editor preview")).toBeInTheDocument();
    expect(screen.getByLabelText("Data table preview")).toBeInTheDocument();
  });
});

describe("GridBehaviourRows (General ▸ Table Data)", () => {
  it("toggles Disable scroll elastically and Auto expand text column, both off by default", async () => {
    const user = userEvent.setup();
    render(<GridBehaviourRows />);
    const elastic = screen.getByRole("switch", { name: "Disable scroll elastically" });
    const expand = screen.getByRole("switch", { name: "Auto expand text column" });
    expect(elastic).not.toBeChecked();
    expect(expand).not.toBeChecked();
    await user.click(elastic);
    await user.click(expand);
    expect(getPrefs().gridNoElastic).toBe(true);
    expect(getPrefs().gridAutoExpandText).toBe(true);
  });
});
