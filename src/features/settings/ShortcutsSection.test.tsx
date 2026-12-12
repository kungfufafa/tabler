import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { actions } from "@/features/palette/actions";
import { formatCombo } from "@/lib/keys/combo";
import { applyKeymapOverrides, shortcutFor } from "@/lib/keys/keymap";
import { EMPTY_OVERRIDES } from "@/lib/keys/overrides";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { ShortcutsSection } from "./ShortcutsSection";

const toast = vi.hoisted(() => ({ success: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

/** jsdom is not macOS: Mod is Ctrl. */
const mod = { ctrlKey: true };

function renderSection(query = "") {
  return render(
    <KeyboardProvider>
      <ShortcutsSection query={query} onQueryChange={() => undefined} />
    </KeyboardProvider>,
  );
}

const slot = (label: string, combo: string) =>
  screen.getByLabelText(`${label}: ${formatCombo(combo)}. Change shortcut`);

const row = (id: string) => document.querySelector<HTMLElement>(`[data-row="${id}"]`)!;

describe("ShortcutsSection (keymap editor)", { timeout: 20_000 }, () => {
  beforeEach(() => {
    resetPrefsForTests();
  });
  afterEach(() => {
    resetPrefsForTests();
    applyKeymapOverrides(EMPTY_OVERRIDES);
  });

  it("records a new shortcut for the clicked binding", () => {
    renderSection();
    fireEvent.click(slot("New Tab", "Mod+T"));
    const recorder = screen.getByLabelText("New Tab: type a shortcut");
    expect(recorder).toHaveFocus();
    expect(recorder).toHaveTextContent("Type a shortcut…");
    // A modifier alone keeps waiting.
    fireEvent.keyDown(recorder, { key: "Control", code: "ControlLeft", ...mod });
    fireEvent.keyDown(recorder, { key: "y", code: "KeyY", ...mod });
    expect(getPrefs().keymapOverrides).toEqual({ "tab.new-query": ["Mod+Y", "Mod+E"] });
    expect(shortcutFor("tab.new-query")).toBe("Mod+Y");
    expect(slot("New Tab", "Mod+Y")).toBeInTheDocument();
    // Its alternative row (Open SQL editor ⌘E) is untouched.
    expect(slot("Open SQL Editor", "Mod+E")).toBeInTheDocument();
  });

  it("cancels on Esc and removes the binding on Backspace", () => {
    renderSection();
    fireEvent.click(slot("Next Tab", "Mod+]"));
    fireEvent.keyDown(screen.getByLabelText("Next Tab: type a shortcut"), {
      key: "Escape",
      code: "Escape",
    });
    expect(getPrefs().keymapOverrides).toEqual({});
    // Alt+← off macOS, where the tests run (⌃- on macOS).
    fireEvent.click(slot("Go Back", "Alt+Left"));
    fireEvent.keyDown(screen.getByLabelText("Go Back: type a shortcut"), {
      key: "Backspace",
      code: "Backspace",
    });
    expect(getPrefs().keymapOverrides).toEqual({ "tab.back": [""] });
    // With every binding gone the row offers "None" to bind it again.
    const emptyBinding = within(row("tab.back")).getByRole("button", { name: /no shortcut/ });
    expect(emptyBinding).toHaveTextContent("None");
    expect(emptyBinding).toHaveFocus();
  });

  it.each([
    { query: "next tab", staysVisible: true },
    { query: "ctrl+y", staysVisible: false },
  ])(
    "restores focus after clearing an alternative with search '$query'",
    async ({ query, staysVisible }) => {
      setPref("keymapOverrides", { "tab.next": ["Mod+Y", "Mod+Tab"] });
      const user = userEvent.setup();
      renderSection(query);
      act(() => slot("Next Tab", "Mod+Y").focus());
      await user.keyboard("{Enter}{Delete}");

      expect(getPrefs().keymapOverrides).toEqual({ "tab.next": ["", "Mod+Tab"] });
      if (staysVisible) {
        expect(slot("Next Tab", "Mod+Tab")).toHaveFocus();
        await user.keyboard("{Enter}");
        expect(screen.getByLabelText("Next Tab: type a shortcut")).toHaveFocus();
      } else {
        expect(screen.getByRole("searchbox", { name: "Search shortcuts" })).toHaveFocus();
      }
    },
  );

  it("warns about a combo another action of the scope uses, and refuses reserved ones", () => {
    renderSection();
    fireEvent.click(slot("Next Tab", "Mod+]"));
    const recorder = () => screen.getByLabelText("Next Tab: type a shortcut");
    fireEvent.keyDown(recorder(), { key: "r", code: "KeyR", ...mod });
    expect(within(row("tab.next")).getByText(/is reserved/)).toBeInTheDocument();
    expect(getPrefs().keymapOverrides).toEqual({});
    fireEvent.keyDown(recorder(), { key: "a", code: "KeyA", shiftKey: true });
    expect(within(row("tab.next")).getByText(/plain keys type text/)).toBeInTheDocument();
    fireEvent.keyDown(recorder(), { key: "k", code: "KeyK", ...mod });
    expect(
      within(row("tab.next")).getByText("Also used by “Switch Database”."),
    ).toBeInTheDocument();
    expect(
      within(row("palette.databases")).getByText("Also used by “Next Tab”."),
    ).toBeInTheDocument();
  });

  it("keeps ⌘R and ⌘0 fixed", () => {
    renderSection();
    expect(
      screen.queryByLabelText(`Reload Workspace: ${formatCombo("Mod+R")}. Change shortcut`),
    ).not.toBeInTheDocument();
    expect(within(row("workspace.reload")).getByTitle(/cannot be changed/)).toBeInTheDocument();
    // Reload current tab (⌥⌘R, its own action since ⌘R reloads the workspace) can move.
    expect(slot("Reload Current Tab", "Mod+Alt+R")).toBeInTheDocument();
  });

  it("resets a row and everything", () => {
    renderSection();
    fireEvent.click(slot("New Tab", "Mod+T"));
    fireEvent.keyDown(screen.getByLabelText(/type a shortcut/), {
      key: "y",
      code: "KeyY",
      ...mod,
    });
    fireEvent.click(slot("Next Tab", "Mod+]"));
    fireEvent.keyDown(screen.getByLabelText(/type a shortcut/), {
      key: "j",
      code: "KeyJ",
      ...mod,
      altKey: true,
    });
    expect(Object.keys(getPrefs().keymapOverrides)).toEqual(["tab.new-query", "tab.next"]);
    fireEvent.click(screen.getByLabelText("Reset New Tab"));
    expect(getPrefs().keymapOverrides).toEqual({
      "tab.next": ["Mod+Alt+J", "Mod+Tab"],
    });
    fireEvent.click(screen.getByText("Reset All"));
    expect(getPrefs().keymapOverrides).toEqual({});
    expect(screen.getByText("Reset All")).toBeDisabled();
    // Reset All offers Undo, which brings every custom key back.
    const [, opts] = toast.success.mock.lastCall as [
      string,
      { action: { label: string; onClick: () => void } },
    ];
    expect(opts.action.label).toBe("Undo");
    act(() => opts.action.onClick());
    expect(getPrefs().keymapOverrides).toEqual({
      "tab.next": ["Mod+Alt+J", "Mod+Tab"],
    });
    expect(screen.getByText("Reset All")).toBeEnabled();
  });

  it.each([
    { query: "", focus: "the restored binding" },
    { query: "ctrl+y", focus: "the search field if the reset row is filtered out" },
  ])("returns focus to $focus after a keyboard reset", async ({ query }) => {
    setPref("keymapOverrides", { "tab.new-query": ["Mod+Y", "Mod+E"] });
    const user = userEvent.setup();
    renderSection(query);
    const reset = screen.getByRole("button", { name: "Reset New Tab" });
    act(() => reset.focus());
    await user.keyboard("{Enter}");

    expect(getPrefs().keymapOverrides).toEqual({});
    if (query) {
      expect(screen.getByRole("searchbox", { name: "Search shortcuts" })).toHaveFocus();
    } else {
      expect(slot("New Tab", "Mod+T")).toHaveFocus();
      await user.keyboard("{Enter}");
      expect(screen.getByLabelText("New Tab: type a shortcut")).toHaveFocus();
    }
  });

  it("returns focus to the active search after keyboard Reset All disables its button", async () => {
    setPref("keymapOverrides", { "tab.new-query": ["Mod+Y", "Mod+E"] });
    const user = userEvent.setup();
    renderSection("ctrl+y");
    const search = screen.getByRole("searchbox", { name: "Search shortcuts" });
    const reset = screen.getByRole("button", { name: "Reset All" });
    act(() => reset.focus());
    expect(reset).toHaveFocus();

    await user.keyboard("{Enter}");

    expect(reset).toBeDisabled();
    expect(screen.getByText("No matches")).toBeVisible();
    expect(search).toHaveValue("ctrl+y");
    expect(search).toHaveFocus();
  });

  it("explains how to record a shortcut above the list", () => {
    renderSection();
    const hint = screen.getByText(/Click a shortcut, then press the new keys/);
    const firstGroup = document.querySelector("section")!;
    expect(hint).toHaveTextContent(/cancels/);
    expect(hint).not.toHaveTextContent(/native menu/);
    expect(
      hint.compareDocumentPosition(firstGroup) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("does not run actions while recording", () => {
    const close = vi.fn();
    const unregister = actions.register("tab.close", close);
    renderSection();
    fireEvent.click(slot("Close Tab", "Mod+W"));
    const recorder = screen.getByLabelText("Close Tab: type a shortcut");
    fireEvent.keyDown(recorder, { key: "w", code: "KeyW", ...mod });
    expect(close).not.toHaveBeenCalled();
    // Recording ended: the shortcut runs again.
    fireEvent.keyDown(document.body, { key: "w", code: "KeyW", ...mod });
    expect(close).toHaveBeenCalledTimes(1);
    unregister();
  });

  it("searches the current keys", () => {
    setPref("keymapOverrides", { "tab.new-query": ["Mod+Y", "Mod+E"] });
    renderSection("ctrl+y");
    expect(screen.getByText("New Tab")).toBeInTheDocument();
    expect(screen.queryByText("Open SQL Editor")).not.toBeInTheDocument();
  });

  it("lists and searches the effective cell commit shortcut after remapping or disabling it", () => {
    const view = (query: string) => (
      <ShortcutsSection query={query} onQueryChange={() => undefined} />
    );
    const label = "Stage the Edit and Commit Changes";
    const { rerender } = render(view("cell editor ctrl+s"));
    expect(screen.getByText(label)).toBeVisible();

    act(() => setPref("keymapOverrides", { "grid.commit": ["Mod+Alt+S"] }));
    expect(screen.queryByText(label)).toBeNull();
    rerender(view("cell editor ctrl+alt+s"));
    const reference = screen.getByText(label).parentElement!;
    expect(within(reference).getByText(formatCombo("Mod+Alt+S"))).toBeVisible();

    act(() => setPref("keymapOverrides", { "grid.commit": ["Mod+W"] }));
    rerender(view("cell editor ctrl+w"));
    expect(screen.queryByText(label)).toBeNull();

    act(() => setPref("keymapOverrides", { "grid.commit": [""] }));
    rerender(view("commit changes"));
    expect(screen.queryByText(label)).toBeNull();
    expect(
      screen.getByRole("button", { name: "Commit Changes: no shortcut. Change shortcut" }),
    ).toBeEnabled();
  });
});
