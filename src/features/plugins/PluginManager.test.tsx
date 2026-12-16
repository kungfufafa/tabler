import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ipc, type PluginList } from "@/lib/ipc";
import "@/lib/ipc/mock";
import { resetMockPlugins } from "@/lib/ipc/mock/plugins";
import { DEFAULT_PREFS, getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { PluginManager } from "./PluginManager";
import { PluginPrompts } from "./PluginPrompts";
import { openPluginManager, resetPluginsStoreForTests, usePluginsStore } from "./store";

beforeEach(() => {
  resetPrefsForTests();
  resetPluginsStoreForTests();
  resetMockPlugins();
});
afterEach(() => vi.restoreAllMocks());

async function openManager() {
  render(
    <>
      <PluginManager />
      <PluginPrompts />
    </>,
  );
  act(() => openPluginManager());
  await screen.findByText("Row Counter", {}, { timeout: 10000 });
}

const rowOf = (name: string) => screen.getByRole("button", { name: new RegExp(`^${name}`) });

describe("Manage Plugins…", () => {
  it("updates manager controls and permission warnings when the UI language changes", async () => {
    const user = userEvent.setup();
    await openManager();
    await user.click(screen.getByRole("switch", { name: "Enable Row Counter" }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();

    act(() => resetPrefsForTests({ ...DEFAULT_PREFS, uiLanguage: "id" }));
    const permission = screen.getByRole("alertdialog", { name: "Aktifkan “Row Counter”?" });
    expect(within(permission).getByText(/Tabler tidak meninjau plugin pihak ketiga/)).toBeVisible();
    expect(within(permission).getByRole("button", { name: "Aktifkan" })).toBeEnabled();
    await user.click(within(permission).getByRole("button", { name: "Batal" }));
    expect(screen.getByRole("dialog", { name: "Plugin" })).toBeInTheDocument();
    expect(screen.getByRole("switch", { name: "Aktifkan Row Counter" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Selesai" })).toBeEnabled();
  });

  it("lists the built-in and installed plugins, the broken ones and the native features", async () => {
    await openManager();
    expect(screen.queryByRole("listbox", { name: "Plugins" })).not.toBeInTheDocument();
    expect(within(rowOf("SQL Formatter")).getByText("Built-in")).toBeInTheDocument();
    expect(within(rowOf("SQL Formatter")).getByText("SQL Format")).toBeInTheDocument();
    expect(screen.getByText("Sandbox Demo")).toBeInTheDocument();
    expect(screen.getByText(/needs at least one command/)).toBeInTheDocument();
    expect(screen.getByText("Dump Table")).toBeInTheDocument();
    expect(screen.getByText("Diagram")).toBeInTheDocument();
  });

  it("asks for permission before enabling a third-party plugin", async () => {
    const user = userEvent.setup();
    await openManager();
    const toggle = screen.getByRole("switch", { name: "Enable Row Counter" });
    expect(toggle).not.toBeChecked();
    await user.click(toggle);
    const ask = await screen.findByRole("alertdialog");
    expect(within(ask).getByText(/Enable “Row Counter”\?/)).toBeInTheDocument();
    expect(within(ask).getByText(/Run SQL on the connection/)).toBeInTheDocument();
    await user.click(within(ask).getByRole("button", { name: "Enable" }));
    await waitFor(() =>
      expect(getPrefs().pluginStates["com.example.row-counter"]).toEqual({
        enabled: true,
        granted: true,
      }),
    );
    expect(screen.getByRole("switch", { name: "Disable Row Counter" })).toBeChecked();
  });

  it("separates plugin selection from its enabled toggle", async () => {
    const user = userEvent.setup();
    await openManager();
    const select = rowOf("SQL Formatter");
    expect(select).toHaveAttribute("aria-pressed", "false");
    select.focus();
    await user.keyboard("{Enter}");
    expect(select).toHaveAttribute("aria-pressed", "true");

    await user.click(screen.getByRole("switch", { name: "Disable SQL Formatter" }));
    await waitFor(() =>
      expect(screen.getByRole("switch", { name: "Enable SQL Formatter" })).not.toBeChecked(),
    );
    expect(select).toHaveAttribute("aria-pressed", "true");
  });

  it("removes only installed plugins, after a confirmation", async () => {
    const user = userEvent.setup();
    await openManager();
    const remove = screen.getByRole("button", { name: /Remove/ });
    await user.click(rowOf("SQL Formatter"));
    expect(remove).toBeDisabled();
    await user.click(rowOf("Sandbox Demo"));
    expect(remove).toBeEnabled();
    await user.click(remove);
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() =>
      expect(usePluginsStore.getState().list?.plugins.map((p) => p.manifest.name)).toEqual([
        "Row Counter",
      ]),
    );
  });

  it("returns to Remove after cancelling and ignores a held Escape", async () => {
    const user = userEvent.setup();
    await openManager();
    await user.click(rowOf("Sandbox Demo"));
    const remove = screen.getByRole("button", { name: "Remove" });
    const uninstall = vi.spyOn(ipc.plugins, "remove");
    remove.focus();
    await user.keyboard("{Enter}");
    const confirm = await screen.findByRole("alertdialog");
    const cancel = within(confirm).getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(remove).toHaveFocus());
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();

    fireEvent.keyDown(remove, { key: "Escape", code: "Escape", repeat: true });
    expect(remove).toHaveFocus();
    expect(screen.getByRole("dialog", { name: "Plugins" })).toBeInTheDocument();

    await user.keyboard("{Enter}");
    const reopened = await screen.findByRole("alertdialog");
    expect(reopened).toHaveAccessibleName("Remove “Sandbox Demo”?");
    fireEvent.keyDown(within(reopened).getByRole("button", { name: "Cancel" }), {
      key: "Escape",
      code: "Escape",
      isComposing: true,
    });
    expect(reopened).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(remove).toHaveFocus());
    expect(uninstall).not.toHaveBeenCalled();
  });

  it("keeps a removed plugin out of the list when an earlier Reload finishes late", async () => {
    const user = userEvent.setup();
    await openManager();
    const oldList = usePluginsStore.getState().list!;
    let finishOldReload!: (list: PluginList) => void;
    vi.spyOn(ipc.plugins, "list").mockReturnValueOnce(
      new Promise((resolve) => (finishOldReload = resolve)),
    );

    await user.click(screen.getByRole("button", { name: "Reload" }));
    await user.click(rowOf("Sandbox Demo"));
    await user.click(screen.getByRole("button", { name: "Remove" }));
    const confirm = await screen.findByRole("alertdialog");
    await user.click(within(confirm).getByRole("button", { name: "Remove" }));
    await waitFor(() => expect(screen.queryByText("Sandbox Demo")).not.toBeInTheDocument());

    await act(async () => finishOldReload(oldList));

    expect(screen.queryByText("Sandbox Demo")).not.toBeInTheDocument();
    expect(screen.getByText("Row Counter")).toBeInTheDocument();
  });

  it("keeps a successful Reload visible when an earlier scan fails late", async () => {
    const user = userEvent.setup();
    await openManager();
    let failOldReload!: (reason: Error) => void;
    const list = vi
      .spyOn(ipc.plugins, "list")
      .mockReturnValueOnce(new Promise((_, reject) => (failOldReload = reject)));
    const reload = screen.getByRole("button", { name: "Reload" });

    await user.click(reload);
    await user.click(reload);
    await waitFor(() => expect(list).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(usePluginsStore.getState().loading).toBe(false));
    await act(async () => failOldReload(new Error("Old scan failed")));

    expect(screen.queryByText("Old scan failed")).not.toBeInTheDocument();
    expect(screen.getByText("Row Counter")).toBeInTheDocument();
  });
});
