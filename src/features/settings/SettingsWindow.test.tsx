import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Providers } from "@/app/providers";
import * as themeActions from "@/features/appearance/themeActions";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { actions } from "@/features/palette/actions";
import { ipc } from "@/lib/ipc";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { shortcutFor } from "@/lib/keys/keymap";
import { getPrefs, resetPrefsForTests, setPref, usePrefsStore } from "@/stores/prefs";
import { SettingsWindow } from "./SettingsWindow";
import { useSettingsDialog } from "./store";

beforeEach(() => {
  useSettingsDialog.setState({ open: false, section: "general", query: "" });
});
afterEach(() => vi.restoreAllMocks());

it("keeps the latest requested section and its focus when the startup reply arrives late", async () => {
  let resolveStartup!: (section: string) => void;
  const startup = new Promise<string>((resolve) => (resolveStartup = resolve));
  const take = vi.spyOn(ipc.windows, "takeSettingsSection").mockReturnValueOnce(startup);
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await waitFor(() => expect(take).toHaveBeenCalledOnce());

  act(() => mockEmit("settings:section", "shortcuts"));
  const shortcuts = screen.getByRole("tab", { name: /^Shortcuts/ });
  expect(shortcuts).toHaveAttribute("aria-selected", "true");
  expect(shortcuts).toHaveFocus();

  await act(async () => resolveStartup("security"));
  expect(shortcuts).toHaveAttribute("aria-selected", "true");
  expect(shortcuts).toHaveFocus();
});

it("orders activation and explicit section requests independently", async () => {
  let resolveStartup!: (activation: { section: string; revision: number }) => void;
  const take = vi
    .spyOn(ipc.windows, "takeSettingsSection")
    .mockReturnValueOnce(new Promise((resolve) => (resolveStartup = resolve)));
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await waitFor(() => expect(take).toHaveBeenCalledOnce());

  act(() => mockEmit("settings:section", { section: "shortcuts", revision: 3 }));
  await act(async () => resolveStartup({ section: "security", revision: 2 }));
  act(() => mockEmit("settings:section", { section: "connections", revision: 1 }));
  expect(screen.getByRole("tab", { name: /^Shortcuts/ })).toHaveFocus();

  act(() => mockEmit("settings:section", { section: null, revision: 5 }));
  act(() => mockEmit("settings:section", { section: "appearance", revision: 4 }));
  expect(screen.getByRole("tab", { name: /^Appearance/ })).toHaveFocus();

  const user = userEvent.setup();
  await user.keyboard("{Control>}1{/Control}");
  act(() => mockEmit("settings:section", { section: "security", revision: 5 }));
  expect(screen.getByRole("tab", { name: /^General/ })).toHaveFocus();

  act(() => mockEmit("settings:section", { section: "connections", revision: 6 }));
  expect(screen.getByRole("tab", { name: /^Connections/ })).toHaveFocus();
});

it("keeps the user's section and draft when the parked section arrives after reveal", async () => {
  const user = userEvent.setup();
  let resolveStartup!: (section: string) => void;
  vi.spyOn(ipc.windows, "takeSettingsSection").mockReturnValueOnce(
    new Promise((resolve) => (resolveStartup = resolve)),
  );
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await waitFor(() => expect(screen.getByRole("tab", { name: /^General/ })).toHaveFocus());

  await user.keyboard("{Control>}3{/Control}");
  const connections = screen.getByRole("tab", { name: /^Connections/ });
  const timeout = screen.getByRole("spinbutton", { name: "Connect timeout" });
  timeout.focus();
  fireEvent.change(timeout, { target: { value: "90" } });

  await act(async () => resolveStartup("security"));

  expect(connections).toHaveAttribute("aria-selected", "true");
  expect(timeout).toHaveValue(90);
  expect(timeout).toHaveFocus();
});

it("takes the parked startup section once when StrictMode restarts its effects", async () => {
  const take = vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("security");
  render(
    <StrictMode>
      <Providers aux>
        <SettingsWindow />
      </Providers>
    </StrictMode>,
  );
  const security = screen.getByRole("tab", { name: /^Security/ });
  await waitFor(() => expect(security).toHaveFocus());
  expect(security).toHaveAttribute("aria-selected", "true");
  expect(take).toHaveBeenCalledOnce();
});

it("keeps keyboard navigation on the selected tab after More Themes removes its button", async () => {
  const user = userEvent.setup();
  const previousUrl = window.location.href;
  window.history.replaceState(null, "", "?view=settings");
  try {
    vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("general");
    render(
      <Providers aux>
        <SettingsWindow />
      </Providers>,
    );
    const general = screen.getByRole("tab", { name: /^General/ });
    await waitFor(() => expect(general).toHaveFocus());

    screen.getByRole("button", { name: "More Themes in Appearance" }).focus();
    await user.keyboard("{Enter}");

    const appearance = screen.getByRole("tab", { name: /^Appearance/ });
    expect(appearance).toHaveAttribute("aria-selected", "true");
    await waitFor(() => expect(appearance).toHaveFocus());
    await user.keyboard("{Home}");
    await waitFor(() => expect(general).toHaveFocus());
    expect(general).toHaveAttribute("aria-selected", "true");
  } finally {
    window.history.replaceState(null, "", previousUrl);
  }
});

it("restores focus after a live section request removes its focused search field", async () => {
  vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("shortcuts");
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  const search = await screen.findByRole("searchbox", { name: "Search shortcuts" });
  search.focus();

  act(() => mockEmit("settings:section", "shortcuts"));
  expect(search).toHaveFocus();

  act(() => mockEmit("settings:section", "appearance"));
  const appearance = screen.getByRole("tab", { name: /^Appearance/ });
  expect(appearance).toHaveAttribute("aria-selected", "true");
  await waitFor(() => expect(appearance).toHaveFocus());
});

it.each([
  {
    key: "f",
    combo: "Mod+F",
    section: "shortcuts",
    target: () => screen.queryByRole("searchbox", { name: "Search shortcuts" }),
  },
  {
    key: "2",
    combo: "Mod+2",
    section: "editor",
    target: () => screen.queryByRole("tab", { name: /^Editor/ }),
  },
])(
  "keeps $combo on Settings navigation when Close Tab uses it",
  async ({ key, combo, section, target }) => {
    const user = userEvent.setup();
    const previous = getPrefs();
    const previousUrl = window.location.href;
    const close = vi.fn();
    const stop = actions.observe("tab.close", close);
    try {
      window.history.replaceState(null, "", "?view=settings");
      vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("general");
      render(
        <Providers aux>
          <SettingsWindow />
        </Providers>,
      );
      await waitFor(() => expect(screen.getByRole("tab", { name: /^General/ })).toHaveFocus());
      await waitFor(() => expect(usePrefsStore.getState().loaded).toBe(true));

      act(() =>
        setPref("keymapOverrides", { ...getPrefs().keymapOverrides, "tab.close": [combo] }),
      );
      expect(shortcutFor("tab.close")).toBe(combo);
      await user.keyboard(`{Control>}${key}{/Control}`);

      expect({
        closeCalls: close.mock.calls.length,
        section: useSettingsDialog.getState().section,
        targetFocused: document.activeElement === target(),
      }).toEqual({ closeCalls: 0, section, targetFocused: true });
    } finally {
      stop();
      act(() => resetPrefsForTests(previous));
      window.history.replaceState(null, "", previousUrl);
    }
  },
);

it("keeps the Shortcuts query and focus on composing Escape in the Settings window", async () => {
  const user = userEvent.setup();
  vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("shortcuts");
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await waitFor(() => expect(screen.getByRole("tab", { name: /^Shortcuts/ })).toHaveFocus());
  const search = screen.getByRole("searchbox", { name: "Search shortcuts" });
  await user.click(search);
  fireEvent.compositionStart(search);
  fireEvent.change(search, { target: { value: "設定" } });
  fireEvent.keyDown(search, { key: "Escape", code: "Escape", isComposing: true });

  expect(search).toHaveValue("設定");
  expect(search).toHaveFocus();

  fireEvent.compositionEnd(search, { data: "設定" });
  await user.keyboard("{Escape}");
  expect(search).toHaveValue("");
  expect(search).toHaveFocus();
});

it("keeps a passcode draft open when a section shortcut is pressed inside its dialog", async () => {
  const user = userEvent.setup();
  vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("security");
  const savePasscode = vi.spyOn(ipc.security, "setPasscode");
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await user.click(await screen.findByRole("switch", { name: "Enable Passcode" }));
  const dialog = await screen.findByRole("dialog", { name: "Enable Passcode" });
  const passcode = screen.getByLabelText("Passcode", { selector: "input" });
  await user.type(passcode, "123");

  await user.keyboard("{Control>}3{/Control}{Control>}f{/Control}");

  expect(useSettingsDialog.getState().section).toBe("security");
  expect(dialog).toBeVisible();
  expect(passcode).toHaveFocus();
  expect(passcode).toHaveValue("123");
  await user.keyboard("4{Escape}");
  expect(dialog).not.toBeInTheDocument();
  expect(savePasscode).not.toHaveBeenCalled();

  const security = screen.getByRole("tab", { name: /^Security/ });
  security.focus();
  await user.keyboard("{Control>}3{/Control}");
  expect(screen.getByRole("tab", { name: /^Connections/ })).toHaveFocus();
});

it("defers a requested section until the in-window child releases its draft", async () => {
  const user = userEvent.setup();
  vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("security");
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await user.click(await screen.findByRole("switch", { name: "Enable Passcode" }));
  const dialog = await screen.findByRole("dialog", { name: "Enable Passcode" });
  const passcode = screen.getByLabelText("Passcode", { selector: "input" });
  await user.type(passcode, "123");

  act(() => mockEmit("settings:section", "shortcuts"));

  expect(useSettingsDialog.getState().section).toBe("security");
  expect(dialog).toBeVisible();
  expect(passcode).toHaveFocus();
  expect(passcode).toHaveValue("123");
  await user.keyboard("{Escape}");
  await waitFor(() => expect(screen.getByRole("tab", { name: /^Shortcuts/ })).toHaveFocus());
});

it("defers only the latest requested section until a native child closes", async () => {
  const user = userEvent.setup();
  vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("security");
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  let finish!: (result: null) => void;
  const open = vi
    .spyOn(nativePrompt, "openNativePrompt")
    .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await user.click(await screen.findByRole("switch", { name: "Enable Passcode" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());

  act(() => {
    mockEmit("settings:section", "shortcuts");
    mockEmit("settings:section", "appearance");
  });

  expect(useSettingsDialog.getState().section).toBe("security");
  expect(open.mock.calls[0]?.[1]?.aborted).toBe(false);
  await act(async () => finish(null));
  await waitFor(() => expect(screen.getByRole("tab", { name: /^Appearance/ })).toHaveFocus());
  expect(open).toHaveBeenCalledOnce();
});

it.each(["Import", "Export"])(
  "defers section requests until the %s Theme picker is canceled",
  async (kind) => {
    const user = userEvent.setup();
    vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("appearance");
    let finish!: (value: null) => void;
    const picking = new Promise<null>((resolve) => (finish = resolve));
    const picker =
      kind === "Import"
        ? vi.spyOn(themeActions, "importThemeFromFile").mockReturnValueOnce(picking)
        : vi.spyOn(themeActions, "exportThemeToFile").mockReturnValueOnce(picking);
    render(
      <Providers aux>
        <SettingsWindow />
      </Providers>,
    );
    const opener = await screen.findByRole("button", { name: `${kind} Theme…` });

    try {
      await user.click(opener);
      await waitFor(() => expect(picker).toHaveBeenCalledOnce());
      expect(opener).toHaveAttribute("aria-disabled", "true");

      act(() => {
        opener.blur();
        mockEmit("settings:section", "connections");
      });
      const first = useSettingsDialog.getState().section;
      act(() => mockEmit("settings:section", "shortcuts"));
      const pending = {
        first,
        latest: useSettingsDialog.getState().section,
        openerMounted: opener.isConnected,
        focusOnPage: document.activeElement === document.body,
      };

      await act(async () => finish(null));
      const shortcuts = screen.getByRole("tab", { name: /^Shortcuts/ });
      await waitFor(() => expect(shortcuts).toHaveFocus());
      expect(shortcuts).toHaveAttribute("aria-selected", "true");
      expect(pending).toEqual({
        first: "appearance",
        latest: "appearance",
        openerMounted: true,
        focusOnPage: true,
      });
    } finally {
      await act(async () => finish(null));
    }
  },
);

it("keeps a newer local section choice when a deferred request is ready to resume", async () => {
  const user = userEvent.setup();
  vi.spyOn(ipc.windows, "takeSettingsSection").mockResolvedValueOnce("security");
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  let finish!: (result: null) => void;
  const open = vi
    .spyOn(nativePrompt, "openNativePrompt")
    .mockImplementation(() => new Promise((resolve) => (finish = resolve)));
  render(
    <Providers aux>
      <SettingsWindow />
    </Providers>,
  );
  await user.click(await screen.findByRole("switch", { name: "Enable Passcode" }));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  act(() => mockEmit("settings:section", "shortcuts"));
  expect(useSettingsDialog.getState().section).toBe("security");

  // The native prompt has returned, but the deferred request has not run on the next frame.
  let resume!: FrameRequestCallback;
  const schedule = vi.spyOn(window, "requestAnimationFrame").mockImplementationOnce((callback) => {
    resume = callback;
    return 0;
  });
  await act(async () => finish(null));
  expect(resume).toBeTypeOf("function");
  schedule.mockRestore();

  const security = screen.getByRole("tab", { name: /^Security/ });
  act(() => security.focus());
  await user.keyboard("{Control>}3{/Control}");
  const connections = screen.getByRole("tab", { name: /^Connections/ });
  expect(connections).toHaveFocus();

  act(() => resume(performance.now()));
  expect(connections).toHaveAttribute("aria-selected", "true");
  expect(connections).toHaveFocus();
});
