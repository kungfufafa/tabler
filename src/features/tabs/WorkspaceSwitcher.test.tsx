import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CellEditor } from "@/features/datagrid/CellEditor";
import { CellDraftTabContext } from "@/features/datagrid/useDraftWork";
import { NativePromptSelect } from "@/features/dialogs/NativePromptSelect";
import {
  openNativePrompt,
  supportsNativePromptWindows,
  type NativePromptResult,
  type NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { openSplit, setFocusedPane, splitKey, useActiveEditorKey } from "@/features/editor/split";
import { actions } from "@/features/palette/actions";
import { useDefaultActions } from "@/features/palette/defaultActions";
import { cancelTabSurfaceFocus } from "@/features/palette/focus";
import { LanguageHost } from "@/features/settings/LanguageHost";
import { dispatchMenuAction } from "@/hooks/useNativeMenu";
import type { ConnectionInfo } from "@/lib/ipc";
import { isMac } from "@/lib/keys/combo";
import { KeyboardProvider } from "@/lib/keys/useShortcuts";
import { installActiveSync } from "@/stores/activeSync";
import { useConnectionsStore } from "@/stores/connections";
import { getPrefs, resetPrefsForTests, setPref } from "@/stores/prefs";
import { useTabsStore, windowWork } from "@/stores/tabs";
import { useUiStore } from "@/stores/ui";
import { WorkspaceSwitcherHost } from "./WorkspaceSwitcher";
import { useWorkspaceSwitcher } from "./workspaces";

const profilesData = vi.hoisted(() => ({
  list: [] as { id: string; options: { tag?: string } }[],
}));
vi.mock("@/features/connections/useConnections", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/connections/useConnections")>()),
  useProfiles: () => ({ data: profilesData.list }),
}));
vi.mock("@/features/dialogs/nativePrompt", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/features/dialogs/nativePrompt")>()),
  openNativePrompt: vi.fn(),
  supportsNativePromptWindows: vi.fn(),
}));

const info = (id: string, name: string, db: string): ConnectionInfo => ({
  connectionId: id,
  profileId: `p-${id}`,
  name,
  color: "green",
  driver: "postgres",
  serverVersion: "17",
  currentDatabase: db,
  currentUser: null,
  tunnel: null,
  readOnly: false,
});

const windowsSqlitePath = String.raw`C:\Workspace\Test projects\Reporting\Quarterly\archive.sqlite`;

function DefaultActions() {
  useDefaultActions();
  return null;
}

function DraftWorkspace({ tabId, onStage }: { tabId: string; onStage: () => void }) {
  const view = useUiStore((state) => state.view);
  if (view === "launcher") return <input aria-label="Search connections" />;
  return (
    <CellDraftTabContext.Provider value={tabId}>
      <CellEditor
        col={{
          id: "quantity",
          name: "quantity",
          kind: "int",
          dataType: "integer",
          nullable: false,
          isPk: false,
          hasDefault: false,
          isAutoInc: false,
          editable: true,
          align: "right",
        }}
        previous={{ t: "int", v: 5 }}
        initialText="5"
        left={0}
        top={0}
        width={120}
        height={28}
        onCommit={onStage}
        onCancel={() => {}}
      />
    </CellDraftTabContext.Provider>
  );
}

describe("Show Workspaces", () => {
  it("announces an empty native chooser without exposing an empty listbox", () => {
    render(
      <NativePromptSelect
        label="Workspace"
        options={[]}
        search={{ placeholder: "Search workspaces", emptyMessage: "No matching workspaces" }}
        value=""
        onChange={vi.fn()}
        onConfirm={vi.fn()}
      />,
    );

    const search = screen.getByRole("combobox", { name: "Workspace" });
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("No matching workspaces");
    expect(screen.queryByRole("listbox", { name: "Workspace" })).toBeNull();
    expect(search).toHaveAttribute("aria-expanded", "false");
    expect(search).not.toHaveAttribute("aria-controls");
    expect(search).not.toHaveAttribute("aria-activedescendant");
  });

  let unregister: (() => void)[] = [];
  beforeEach(() => {
    resetPrefsForTests();
    vi.mocked(supportsNativePromptWindows).mockReturnValue(false);
    vi.mocked(openNativePrompt).mockReset();
    useConnectionsStore.setState({ byId: {}, order: [], activeId: null, disconnecting: [] });
    useTabsStore.setState({ tabs: [], activeId: null, closed: [], history: [], historyIndex: -1 });
    const s = useConnectionsStore.getState();
    s.add(info("a", "Local Postgres", "tabler_dev"));
    s.add(info("b", "Analytics", "warehouse"));
    s.setActive("a");
    useTabsStore.getState().newQuery("b");
    useTabsStore.getState().newQuery("b");
    useUiStore.setState({ view: "workspace" });
    useWorkspaceSwitcher.setState({ open: false });
  });
  afterEach(() => {
    cancelTabSurfaceFocus();
    unregister.forEach((u) => u());
    unregister = [];
    profilesData.list = [];
    resetPrefsForTests();
  });

  const renderHost = (surface?: ReactNode) =>
    render(
      <KeyboardProvider>
        {surface}
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );

  function openWindowsSwitcher(update?: (spec: NativePromptSpec) => void) {
    let finish!: (result: NativePromptResult | null) => void;
    const result = new Promise<NativePromptResult | null>((resolve) => {
      finish = resolve;
    });
    vi.mocked(supportsNativePromptWindows).mockReturnValue(true);
    vi.mocked(openNativePrompt)
      .mockClear()
      .mockImplementation((_spec, _signal, handlers) => {
        if (update) handlers?.onSession?.({ update });
        return result;
      });
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    expect(openNativePrompt).toHaveBeenCalledOnce();
    expect(screen.queryByRole("dialog")).toBeNull();
    return (value: NativePromptResult | null) => act(async () => finish(value));
  }

  function nativeWorkspaceValue(database: string) {
    const spec = vi.mocked(openNativePrompt).mock.lastCall![0];
    const choice = spec.fields?.[0]?.options?.find((option) =>
      option.searchText?.endsWith(` ${database}`),
    );
    if (!choice) throw new Error(`Workspace ${database} is missing from the chooser`);
    return choice.value;
  }

  it("updates the open native chooser when Bahasa Indonesia is selected from the menu", async () => {
    renderHost(<LanguageHost />);
    const update = vi.fn<(spec: NativePromptSpec) => void>();
    const finish = openWindowsSwitcher(update);
    expect(update.mock.lastCall![0].title).toBe("Show Workspaces");

    await act(async () => expect(await dispatchMenuAction("language.id")).toBe(true));
    expect(getPrefs().uiLanguage).toBe("id");
    expect(openNativePrompt).toHaveBeenCalledOnce();
    expect(update.mock.lastCall![0]).toMatchObject({
      title: "Tampilkan ruang kerja",
      fields: [{ label: "Ruang kerja", selectSearch: { placeholder: "Pindah ke ruang kerja…" } }],
      buttons: [
        { id: "cancel", label: "Batal" },
        { id: "switch", label: "Buka" },
      ],
    });
    await finish({ buttonId: "switch", values: { workspace: nativeWorkspaceValue("warehouse") } });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("keeps the inline selection when the language changes", () => {
    setPref("uiLanguage", "id");
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Cari ruang kerja" });
    fireEvent.change(search, { target: { value: "ware" } });
    expect(screen.getByText("Buka koneksi…")).toBeVisible();

    act(() => setPref("uiLanguage", "fr"));
    expect(screen.getByRole("textbox", { name: "Rechercher des espaces de travail" })).toBe(search);
    expect(search).toHaveValue("ware");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("opens with ⇧⌘\\ and lists workspaces with database and tab count", () => {
    renderHost();
    fireEvent.keyDown(document.body, {
      key: "\\",
      code: "Backslash",
      ctrlKey: true,
      shiftKey: true,
    });
    const list = screen.getByRole("listbox", { name: "Open workspaces" });
    const options = within(list).getAllByRole("option");
    expect(options.map((o) => o.textContent)).toEqual([
      expect.stringContaining("Local Postgrestabler_dev0 tabs"),
      expect.stringContaining("Analyticswarehouse2 tabs"),
      "Open Connection…",
    ]);
    expect(options[0]).toHaveAttribute("aria-selected", "true");
  });

  it("keeps a SQLite filename and tab count visible while searching the full path inline", () => {
    useConnectionsStore.getState().setInfo({
      ...info("b", "archive.sqlite", windowsSqlitePath),
      driver: "sqlite",
    });
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.change(search, { target: { value: windowsSqlitePath } });

    const option = screen.getByRole("option", { name: /archive\.sqlite/ });
    expect(option).toHaveAttribute("title", windowsSqlitePath);
    expect(option).not.toHaveTextContent(windowsSqlitePath);
    expect(within(option).getAllByText("archive.sqlite")).toHaveLength(1);
    expect(within(option).getByText("2 tabs")).toBeVisible();
    expect(screen.queryByRole("option", { name: /Local Postgres/ })).toBeNull();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it.each(["inline", "native"])(
    "shows distinguishing directories for matching SQLite names in the %s chooser",
    async (mode) => {
      const connection = useConnectionsStore.getState();
      for (const [id, quarter] of [
        ["a", "Q1"],
        ["b", "Q2"],
      ] as const) {
        connection.setInfo({
          ...info(id, "Reports", `C:\\Shared\\${quarter}\\Reports\\archive.sqlite`),
          driver: "sqlite",
        });
      }
      renderHost();
      let close: (() => Promise<void>) | undefined;
      if (mode === "native") {
        const finish = openWindowsSwitcher();
        close = () => finish(null);
        const field = vi.mocked(openNativePrompt).mock.lastCall![0].fields![0]!;
        render(
          <NativePromptSelect
            label={field.label}
            options={field.options!}
            search={field.selectSearch!}
            value=""
            onChange={vi.fn()}
            onConfirm={vi.fn()}
          />,
        );
      } else {
        act(() => useWorkspaceSwitcher.setState({ open: true }));
      }
      for (const quarter of ["Q1", "Q2"]) {
        const option = screen.getByRole("option", { name: new RegExp(`${quarter}.*archive`) });
        expect(option).toHaveTextContent(`${quarter}\\Reports\\archive.sqlite`);
        expect(option).not.toHaveTextContent("C:\\Shared");
      }
      await close?.();
    },
  );

  it("keeps metadata beside the SQLite basename in the native chooser", async () => {
    useConnectionsStore.getState().setInfo({
      ...info("b", "Report archive", windowsSqlitePath),
      driver: "sqlite",
    });
    profilesData.list = [{ id: "p-b", options: { tag: "production" } }];
    renderHost();
    const finish = openWindowsSwitcher();
    const field = vi.mocked(openNativePrompt).mock.lastCall![0].fields![0]!;
    const selectWorkspace = vi.fn();
    render(
      <NativePromptSelect
        label={field.label}
        options={field.options!}
        search={field.selectSearch!}
        value=""
        onChange={selectWorkspace}
        onConfirm={vi.fn()}
      />,
    );
    fireEvent.change(screen.getByRole("combobox"), { target: { value: windowsSqlitePath } });
    const option = screen.getByRole("option", {
      name: "Report archive · archive.sqlite · 2 tabs · production",
    });
    expect(option).toHaveAttribute("title", windowsSqlitePath);
    expect(option).not.toHaveTextContent(windowsSqlitePath);
    expect(screen.queryByRole("option", { name: /Local Postgres/ })).toBeNull();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "production quarterly" } });
    expect(option).toBeInTheDocument();
    expect(selectWorkspace).toHaveBeenLastCalledWith(nativeWorkspaceValue(windowsSqlitePath));

    await finish({
      buttonId: "switch",
      values: { workspace: nativeWorkspaceValue(windowsSqlitePath) },
    });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("shows the environment tag and the read-only lock of a workspace", () => {
    profilesData.list = [{ id: "p-b", options: { tag: "production" } }];
    useConnectionsStore.setState((s) => ({
      byId: { ...s.byId, b: { ...s.byId.b!, info: { ...s.byId.b!.info, readOnly: true } } },
    }));
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const [local, analytics] = screen.getAllByRole("option");
    expect(within(analytics!).getByText("production")).toBeInTheDocument();
    expect(within(analytics!).getByLabelText("Read-only")).toBeInTheDocument();
    expect(within(local!).queryByText("production")).toBeNull();
    expect(within(local!).queryByLabelText("Read-only")).toBeNull();

    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.change(search, { target: { value: "production warehouse" } });
    expect(screen.getByRole("option", { name: /Analytics/, selected: true })).toBe(analytics);
    expect(local).not.toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("switches with the arrow keys and Return", () => {
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search workspaces" }), {
      key: "ArrowDown",
    });
    fireEvent.keyDown(screen.getByRole("textbox", { name: "Search workspaces" }), { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
  });

  it("leaves inline search open while IME accepts text or Enter repeats", () => {
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.change(search, { target: { value: "warehouse" } });
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "Enter", repeat: true });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(useConnectionsStore.getState().activeId).toBe("a");
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("keeps the keyboard selection when the workspace order changes", () => {
    renderHost();
    act(() => {
      const connections = useConnectionsStore.getState();
      connections.add(info("c", "Reporting", "reports"));
      connections.setActive("a");
      useWorkspaceSwitcher.setState({ open: true });
    });
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    act(() => useConnectionsStore.setState({ order: ["a", "c", "b"] }));
    expect(screen.getByRole("option", { name: /Analytics/, selected: true })).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("keeps the switcher open when the keyboard selection disconnects", () => {
    const launcher = vi.fn();
    unregister.push(actions.register("ui.launcher", launcher));
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    act(() => useConnectionsStore.getState().remove("b"));
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(launcher).not.toHaveBeenCalled();
    expect(useConnectionsStore.getState().activeId).toBe("a");
  });

  it.each(["before", "after"] as const)(
    "requires a fresh choice when Disconnect begins %s searching and the workspace returns",
    (when) => {
      renderHost();
      act(() => useWorkspaceSwitcher.setState({ open: true }));
      const search = screen.getByRole("textbox", { name: "Search workspaces" });
      if (when === "before") act(() => useConnectionsStore.setState({ disconnecting: ["b"] }));
      fireEvent.change(search, { target: { value: "warehouse" } });
      if (when === "after") {
        expect(
          screen.getByRole("option", { name: /warehouse/, selected: true }),
        ).toBeInTheDocument();
        act(() => useConnectionsStore.setState({ disconnecting: ["b"] }));
      }
      expect(screen.getByText("No matches")).toBeInTheDocument();
      const listbox = screen.getByRole("listbox", { name: "Open workspaces" });
      expect(within(listbox).getAllByRole("option")).toHaveLength(1);
      expect(within(listbox).getByRole("option", { name: "Open Connection…" })).toBeVisible();
      expect(listbox).not.toContainElement(screen.getByRole("status"));

      act(() => useConnectionsStore.setState({ disconnecting: [] }));
      expect(screen.getByRole("option", { name: /warehouse/ })).toBeInTheDocument();
      fireEvent.keyDown(search, { key: "Enter" });
      expect(useWorkspaceSwitcher.getState().open).toBe(true);
      expect(useConnectionsStore.getState().activeId).toBe("a");

      fireEvent.keyDown(search, { key: "ArrowDown" });
      fireEvent.keyDown(search, { key: "Enter" });
      expect(useWorkspaceSwitcher.getState().open).toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe("b");
    },
  );

  it.each(["arrow", "search"])(
    "requires a fresh %s choice when the selected connection changes databases",
    (method) => {
      renderHost();
      act(() => useWorkspaceSwitcher.setState({ open: true }));
      const search = screen.getByRole("textbox", { name: "Search workspaces" });
      if (method === "arrow") fireEvent.keyDown(search, { key: "ArrowDown" });
      else fireEvent.change(search, { target: { value: "Analytics" } });
      expect(screen.getByRole("option", { name: /warehouse/, selected: true })).toBeInTheDocument();

      act(() => useConnectionsStore.getState().setInfo(info("b", "Analytics", "archive")));
      fireEvent.keyDown(search, { key: "Enter" });
      expect(useWorkspaceSwitcher.getState().open).toBe(true);
      expect(useConnectionsStore.getState().activeId).toBe("a");

      fireEvent.click(screen.getByRole("option", { name: /archive/ }));
      expect(useWorkspaceSwitcher.getState().open).toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe("b");
    },
  );

  it("requires a fresh inline choice after the destination finishes switching databases", () => {
    renderHost();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.change(search, { target: { value: "Analytics" } });
    expect(screen.getByRole("option", { name: /warehouse/, selected: true })).toBeInTheDocument();

    act(() => useConnectionsStore.getState().setSwitchingDatabase("b", true));
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(screen.queryByRole("option", { name: /warehouse/ })).not.toBeInTheDocument();

    act(() => {
      const connections = useConnectionsStore.getState();
      connections.setInfo(info("b", "Analytics", "archive"));
      connections.setSwitchingDatabase("b", false);
    });
    expect(screen.getByRole("option", { name: /archive/, selected: false })).toBeInTheDocument();
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
  });

  it("restores focus after closing without switching workspaces", async () => {
    render(
      <KeyboardProvider>
        <button type="button">Previous focus</button>
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );
    const previous = screen.getByRole("button", { name: "Previous focus" });
    previous.focus();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    expect(search).toHaveFocus();
    fireEvent.keyDown(search, { key: "Escape" });
    await waitFor(() => expect(previous).toHaveFocus());
  });

  it("requires a fresh opener press after closing the workspace switcher and restoring focus", async () => {
    renderHost(<button type="button">Workspace control</button>);
    const control = screen.getByRole("button", { name: "Workspace control" });
    const shortcut = { key: "\\", code: "Backslash", ctrlKey: true, shiftKey: true };
    control.focus();

    expect(fireEvent.keyDown(control, shortcut)).toBe(false);
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    expect(search).toHaveFocus();
    expect(fireEvent.keyDown(search, { ...shortcut, repeat: true })).toBe(false);
    expect(search).toBeInTheDocument();

    expect(fireEvent.keyDown(search, shortcut)).toBe(false);
    expect(search).not.toBeInTheDocument();
    await waitFor(() => expect(control).toHaveFocus());
    expect(fireEvent.keyDown(control, { ...shortcut, repeat: true })).toBe(false);
    expect(screen.queryByRole("textbox", { name: "Search workspaces" })).not.toBeInTheDocument();
    expect(control).toHaveFocus();

    expect(fireEvent.keyDown(control, shortcut)).toBe(false);
    expect(screen.getByRole("textbox", { name: "Search workspaces" })).toHaveFocus();
  });

  it("restores the original control after reopening before the last close restores focus", async () => {
    renderHost(
      <>
        <button type="button">Original control</button>
        <div data-scope="grid" tabIndex={-1} aria-label="Active grid" />
      </>,
    );
    const original = screen.getByRole("button", { name: "Original control" });
    const shortcut = { key: "\\", code: "Backslash", ctrlKey: true, shiftKey: true };
    original.focus();
    fireEvent.keyDown(original, shortcut);
    const firstSearch = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(firstSearch, { key: "Escape" });
    expect(firstSearch).not.toBeInTheDocument();
    expect(document.body).toHaveFocus();

    fireEvent.keyDown(document.body, shortcut);
    const reopenedSearch = screen.getByRole("textbox", { name: "Search workspaces" });
    expect(reopenedSearch).toHaveFocus();
    fireEvent.change(reopenedSearch, { target: { value: "warehouse" } });
    fireEvent.keyDown(reopenedSearch, { key: "Escape", repeat: true });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(reopenedSearch).toHaveValue("warehouse");
    expect(reopenedSearch).toHaveFocus();
    fireEvent.keyDown(reopenedSearch, { key: "Escape" });

    await waitFor(() => expect(original).toHaveFocus());
  });

  it("focuses the active tab surface after switching workspaces", async () => {
    render(
      <KeyboardProvider>
        <button type="button">Previous focus</button>
        <div data-scope="grid" tabIndex={-1} aria-label="Active grid" />
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );
    const previous = screen.getByRole("button", { name: "Previous focus" });
    previous.focus();
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() => expect(screen.getByLabelText("Active grid")).toHaveFocus());
  });

  it("focuses the active right pane rather than the first grid in a split workspace", async () => {
    render(
      <KeyboardProvider>
        <div data-slot="tab-group" data-tab-group="0">
          <div data-scope="grid" tabIndex={-1} aria-label="Left grid" />
        </div>
        <div data-slot="tab-group" data-tab-group="1" data-focused="true">
          <div data-scope="grid" tabIndex={-1} aria-label="Right grid" />
        </div>
        <WorkspaceSwitcherHost />
      </KeyboardProvider>,
    );
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.keyDown(search, { key: "ArrowDown" });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useConnectionsStore.getState().activeId).toBe("b");
    await waitFor(() => expect(screen.getByLabelText("Right grid")).toHaveFocus());
  });

  it("focuses the chosen workspace surface after the native window returns", async () => {
    function ActiveSurface() {
      const id = useConnectionsStore((s) => s.activeId);
      return <div key={id} data-scope="grid" tabIndex={-1} aria-label={`Grid ${id}`} />;
    }
    renderHost(<ActiveSurface />);
    screen.getByLabelText("Grid a").focus();
    const finish = openWindowsSwitcher();
    expect(vi.mocked(openNativePrompt).mock.lastCall![0].fields?.[0]?.selectSearch).toMatchObject({
      placeholder: "Switch to workspace…",
      pinnedValue: "open",
      numberedShortcuts: true,
    });
    await finish({ buttonId: "switch", values: { workspace: nativeWorkspaceValue("warehouse") } });
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
    await waitFor(() => expect(screen.getByLabelText("Grid b")).toHaveFocus());
  });

  it.each(["inline", "native"] as const)(
    "keeps a newly active tab's focus on cancel in the %s chooser",
    async (picker) => {
      const left = useTabsStore.getState().newQuery("a");
      const right = useTabsStore.getState().newQuery("a");
      useTabsStore.getState().moveToGroup(right, 1);
      useTabsStore.getState().navigate(left);
      function SplitSurfaces() {
        const active = useTabsStore((state) => state.activeId);
        return [left, right].map((id) => (
          <div key={id} data-slot="tab-group" data-focused={active === id || undefined}>
            <div
              data-scope="grid"
              tabIndex={0}
              aria-label={id === left ? "Origin tab" : "Current tab"}
              onFocus={() => useTabsStore.getState().navigate(id)}
            />
          </div>
        ));
      }
      renderHost(<SplitSurfaces />);
      const origin = screen.getByLabelText("Origin tab");
      const current = screen.getByLabelText("Current tab");
      act(() => origin.focus());
      const finish = picker === "native" ? openWindowsSwitcher() : null;
      if (!finish) act(() => useWorkspaceSwitcher.setState({ open: true }));

      // An owner action finishes while the chooser has focus. Both split groups stay mounted.
      act(() => void useTabsStore.getState().navigate(right));
      expect(origin).toBeInTheDocument();
      expect(useTabsStore.getState().activeId).toBe(right);
      if (finish) await finish(null);
      else
        fireEvent.keyDown(screen.getByRole("textbox", { name: "Search workspaces" }), {
          key: "Escape",
        });

      await waitFor(() => expect(current).toHaveFocus());
      expect(useTabsStore.getState().activeId).toBe(right);
    },
  );

  it("keeps a newly active SQL pane within the same tab on native Cancel", async () => {
    const tab = useTabsStore.getState().newQuery("a");
    openSplit(tab);
    function QuerySurfaces() {
      const active = useActiveEditorKey(tab);
      return (["main", "split"] as const).map((pane) => (
        <div
          key={pane}
          data-active-pane={active === (pane === "main" ? tab : splitKey(tab)) ? "" : undefined}
        >
          <div
            className="cm-content"
            tabIndex={0}
            aria-label={pane}
            onFocus={() => setFocusedPane(tab, pane)}
          />
        </div>
      ));
    }
    renderHost(<QuerySurfaces />);
    const origin = screen.getByLabelText("main");
    const current = screen.getByLabelText("split");
    act(() => origin.focus());
    const finish = openWindowsSwitcher();
    act(() => setFocusedPane(tab, "split"));
    expect(origin).toBeInTheDocument();
    await finish(null);

    await waitFor(() => expect(current).toHaveFocus());
    expect(current.parentElement).toHaveAttribute("data-active-pane");
  });

  it("updates native options without resetting the choice when the original workspace closes", async () => {
    act(() => {
      const connections = useConnectionsStore.getState();
      connections.add(info("c", "Reporting", "reports"));
      connections.setActive("a");
    });
    renderHost();
    const update = vi.fn<(spec: NativePromptSpec) => void>();
    const finish = openWindowsSwitcher(update);
    const original = nativeWorkspaceValue("tabler_dev");
    const warehouse = nativeWorkspaceValue("warehouse");
    const reports = nativeWorkspaceValue("reports");
    act(() => useConnectionsStore.getState().remove("a"));
    const spec = update.mock.lastCall![0];
    expect(spec.fields?.[0]).toMatchObject({
      value: original,
      options: [
        expect.objectContaining({ value: warehouse }),
        expect.objectContaining({ value: reports }),
        expect.objectContaining({ value: "open" }),
      ],
    });
    await finish({ buttonId: "switch", values: { workspace: warehouse } });
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("asks again if a native result arrives for a workspace that disconnected", async () => {
    renderHost();
    const finish = openWindowsSwitcher();
    const previous = nativeWorkspaceValue("warehouse");
    let finishAgain!: (result: NativePromptResult | null) => void;
    vi.mocked(openNativePrompt).mockReturnValueOnce(
      new Promise((resolve) => {
        finishAgain = resolve;
      }),
    );
    act(() => useConnectionsStore.getState().remove("b"));
    await finish({ buttonId: "switch", values: { workspace: previous } });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(vi.mocked(openNativePrompt).mock.lastCall![0].fields?.[0]).toMatchObject({
      value: "",
      options: [
        expect.objectContaining({ value: nativeWorkspaceValue("tabler_dev") }),
        expect.objectContaining({ value: "open" }),
      ],
    });
    expect(openNativePrompt).toHaveBeenCalledTimes(2);

    const current = nativeWorkspaceValue("tabler_dev");
    await act(async () => finishAgain({ buttonId: "switch", values: { workspace: current } }));
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
  });

  it("asks again when a native choice names the previous database on the same connection", async () => {
    renderHost();
    const finish = openWindowsSwitcher();
    const previous = nativeWorkspaceValue("warehouse");
    let finishAgain!: (result: NativePromptResult | null) => void;
    vi.mocked(openNativePrompt).mockReturnValueOnce(
      new Promise((resolve) => {
        finishAgain = resolve;
      }),
    );

    act(() => useConnectionsStore.getState().setInfo(info("b", "Analytics", "archive")));
    await finish({ buttonId: "switch", values: { workspace: previous } });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(openNativePrompt).toHaveBeenCalledTimes(2);
    expect(vi.mocked(openNativePrompt).mock.lastCall![0].fields?.[0]?.value).toBe("");

    const current = nativeWorkspaceValue("archive");
    await act(async () => finishAgain({ buttonId: "switch", values: { workspace: current } }));
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("ignores a native selection for a workspace whose Disconnect is still pending", async () => {
    renderHost();
    const finish = openWindowsSwitcher();
    const closing = nativeWorkspaceValue("warehouse");
    let finishAgain!: (result: NativePromptResult | null) => void;
    vi.mocked(openNativePrompt).mockReturnValueOnce(
      new Promise((resolve) => {
        finishAgain = resolve;
      }),
    );
    act(() => useConnectionsStore.setState({ disconnecting: ["b"] }));
    await finish({ buttonId: "switch", values: { workspace: closing } });

    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(openNativePrompt).toHaveBeenCalledTimes(2);
    const current = nativeWorkspaceValue("tabler_dev");
    expect(vi.mocked(openNativePrompt).mock.lastCall![0].fields?.[0]?.options).toEqual([
      expect.objectContaining({ value: current }),
      expect.objectContaining({ value: "open" }),
    ]);
    await act(async () => finishAgain({ buttonId: "switch", values: { workspace: current } }));
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
  });

  it("rejects a pending database switch's stale native choice and accepts a fresh choice after it settles", async () => {
    renderHost();
    const update = vi.fn<(spec: NativePromptSpec) => void>();
    const finish = openWindowsSwitcher(update);
    const previous = nativeWorkspaceValue("warehouse");
    const original = nativeWorkspaceValue("tabler_dev");
    const updateAgain = vi.fn<(spec: NativePromptSpec) => void>();
    let finishAgain!: (result: NativePromptResult | null) => void;
    vi.mocked(openNativePrompt).mockImplementationOnce((_spec, _signal, handlers) => {
      handlers?.onSession?.({ update: updateAgain });
      return new Promise((resolve) => {
        finishAgain = resolve;
      });
    });

    act(() => useConnectionsStore.getState().setSwitchingDatabase("b", true));
    await finish({ buttonId: "switch", values: { workspace: previous } });
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(openNativePrompt).toHaveBeenCalledTimes(2);
    const pendingOptions = [
      expect.objectContaining({ value: original }),
      expect.objectContaining({ value: "open" }),
    ];
    expect(update.mock.lastCall![0].fields?.[0]?.options).toEqual(pendingOptions);
    expect(vi.mocked(openNativePrompt).mock.lastCall![0].fields?.[0]).toMatchObject({
      value: "",
      options: pendingOptions,
    });

    act(() => useConnectionsStore.getState().setInfo(info("b", "Analytics", "archive")));
    expect(updateAgain.mock.lastCall![0].fields?.[0]?.options).toEqual(pendingOptions);
    act(() => useConnectionsStore.getState().setSwitchingDatabase("b", false));
    const option = updateAgain.mock.lastCall![0].fields?.[0]?.options?.find((choice) =>
      choice.searchText?.endsWith(" archive"),
    );
    expect(option).toBeDefined();
    expect(option?.value).not.toBe(previous);
    await act(async () =>
      finishAgain({ buttonId: "switch", values: { workspace: option!.value } }),
    );
    expect(useConnectionsStore.getState().activeId).toBe("b");
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
  });

  it("resumes the destination's last active SQL pane when switching with the native dialog", async () => {
    function ActiveSurface() {
      const id = useConnectionsStore((s) => s.activeId);
      return id === "a" ? (
        <div data-scope="grid" tabIndex={-1} aria-label="Grid a" />
      ) : (
        <div data-slot="tab-group" data-focused="true">
          <div data-pane="main">
            <div className="cm-content" tabIndex={0} aria-label="Primary SQL pane" />
          </div>
          <div data-pane="split" data-active-pane="">
            <div className="cm-content" tabIndex={0} aria-label="Secondary SQL pane" />
          </div>
        </div>
      );
    }
    renderHost(<ActiveSurface />);
    screen.getByLabelText("Grid a").focus();
    const finish = openWindowsSwitcher();
    await finish({ buttonId: "switch", values: { workspace: nativeWorkspaceValue("warehouse") } });

    await waitFor(() => expect(screen.getByLabelText("Secondary SQL pane")).toHaveFocus());
  });

  it("preserves focus that already moved when the native window returns", async () => {
    vi.useFakeTimers();
    renderHost(
      <>
        <button type="button">Previous focus</button>
        <button type="button">New focus</button>
        <div data-scope="grid" tabIndex={-1} aria-label="Active grid" />
      </>,
    );
    try {
      const previous = screen.getByRole("button", { name: "Previous focus" });
      const next = screen.getByRole("button", { name: "New focus" });
      previous.focus();
      const finish = openWindowsSwitcher();
      next.focus();
      await finish({
        buttonId: "switch",
        values: { workspace: nativeWorkspaceValue("warehouse") },
      });
      await vi.runOnlyPendingTimersAsync();
      expect(useConnectionsStore.getState().activeId).toBe("b");
      expect(next).toHaveFocus();
    } finally {
      vi.useRealTimers();
    }
  });

  it("restores the prior control on native cancel only when focus is still available", async () => {
    renderHost(
      <>
        <button type="button">Previous focus</button>
        <button type="button">New focus</button>
      </>,
    );
    const previous = screen.getByRole("button", { name: "Previous focus" });
    const next = screen.getByRole("button", { name: "New focus" });
    previous.focus();
    const cancel = openWindowsSwitcher();
    previous.blur();
    await cancel(null);
    expect(previous).toHaveFocus();

    const cancelAgain = openWindowsSwitcher();
    next.focus();
    await cancelAgain({
      buttonId: "cancel",
      values: { workspace: nativeWorkspaceValue("warehouse") },
    });
    expect(useConnectionsStore.getState().activeId).toBe("a");
    expect(next).toHaveFocus();
  });

  it("returns keyboard focus to the surviving workspace when native Cancel follows a close", async () => {
    useConnectionsStore.getState().add(info("c", "Reporting", "reports"), { activate: false });
    const navigation = vi.fn();
    function ActiveSurface() {
      const id = useConnectionsStore((state) => state.activeId);
      return (
        <div
          key={id}
          data-scope="grid"
          tabIndex={0}
          aria-label={`Grid ${id}`}
          onKeyDown={(event) => navigation(id, event.key)}
        />
      );
    }
    renderHost(<ActiveSurface />);
    screen.getByLabelText("Grid a").focus();

    async function cancelAfterClose(
      id: string,
      replacement: string,
      result: NativePromptResult | null,
    ) {
      const source = screen.getByLabelText(`Grid ${id}`);
      expect(source).toHaveFocus();
      const cancel = openWindowsSwitcher();
      act(() => {
        useTabsStore.getState().closeForConnection(id);
        useConnectionsStore.getState().remove(id);
      });
      expect(source).not.toBeInTheDocument();
      expect(document.body).toHaveFocus();
      await cancel(result);
      expect(useWorkspaceSwitcher.getState().open).toBe(false);
      expect(useConnectionsStore.getState().activeId).toBe(replacement);
      await waitFor(() => expect(screen.getByLabelText(`Grid ${replacement}`)).toHaveFocus());
      fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
      expect(navigation).toHaveBeenLastCalledWith(replacement, "ArrowDown");
    }

    await cancelAfterClose("a", "c", null);
    await cancelAfterClose("c", "b", { buttonId: "cancel", values: {} });
  });

  it.each(["keyboard shortcuts", "native menu"] as const)(
    "focuses the destination while cycling workspaces with %s",
    async (entry) => {
      useTabsStore.getState().openTable("a", { schema: "public", name: "items" });
      unregister.push(installActiveSync());
      const navigation = vi.fn();
      function ActiveSurface() {
        const activeId = useTabsStore((state) => state.activeId);
        const tab = useTabsStore((state) => state.tabs.find(({ id }) => id === activeId));
        return (
          <div
            key={tab?.id}
            data-scope="grid"
            tabIndex={0}
            aria-label={`Grid ${tab?.connectionId}`}
            onKeyDown={(event) => navigation(tab?.connectionId, event.key)}
          />
        );
      }
      renderHost(
        <>
          <DefaultActions />
          <ActiveSurface />
        </>,
      );
      screen.getByLabelText("Grid a").focus();

      for (const destination of ["b", "a", "b"] as const) {
        const next = destination === "b";
        if (entry === "keyboard shortcuts") {
          fireEvent.keyDown(document.activeElement!, {
            key: next ? "}" : "{",
            code: next ? "BracketRight" : "BracketLeft",
            ctrlKey: !isMac,
            metaKey: isMac,
            shiftKey: true,
          });
        } else {
          await act(async () => {
            expect(await dispatchMenuAction(next ? "workspace.next" : "workspace.prev")).toBe(true);
          });
        }
        expect(useConnectionsStore.getState().activeId).toBe(destination);
        await waitFor(() => expect(screen.getByLabelText(`Grid ${destination}`)).toHaveFocus());
        fireEvent.keyDown(document.activeElement!, { key: "ArrowDown" });
        expect(navigation).toHaveBeenLastCalledWith(destination, "ArrowDown");
      }
    },
  );

  it("skips a workspace switching databases while cycling by keyboard", () => {
    useConnectionsStore.getState().add(info("c", "Reporting", "reports"), { activate: false });
    useConnectionsStore.getState().setSwitchingDatabase("b", true);
    renderHost(<DefaultActions />);
    function cycle(next: boolean) {
      fireEvent.keyDown(document.activeElement!, {
        key: next ? "}" : "{",
        code: next ? "BracketRight" : "BracketLeft",
        ctrlKey: !isMac,
        metaKey: isMac,
        shiftKey: true,
      });
    }

    cycle(true);
    expect(useConnectionsStore.getState().activeId).toBe("c");
    cycle(false);
    expect(useConnectionsStore.getState().activeId).toBe("a");

    act(() => useConnectionsStore.getState().setSwitchingDatabase("b", false));
    cycle(true);
    expect(useConnectionsStore.getState().activeId).toBe("b");
  });

  it("filters, and its last row opens the connection manager", () => {
    renderHost(<DefaultActions />);
    act(() => useWorkspaceSwitcher.setState({ open: true }));
    const search = screen.getByRole("textbox", { name: "Search workspaces" });
    fireEvent.change(search, { target: { value: "unknown workspace" } });
    fireEvent.keyDown(search, { key: "Enter" });
    expect(useWorkspaceSwitcher.getState().open).toBe(true);
    expect(useUiStore.getState().view).toBe("workspace");
    fireEvent.change(search, { target: { value: "ware" } });
    expect(screen.getAllByRole("option").map((o) => o.textContent)).toEqual([
      expect.stringContaining("Analytics"),
      "Open Connection…",
    ]);
    fireEvent.click(screen.getByRole("option", { name: /Open Connection/ }));
    expect(useWorkspaceSwitcher.getState().open).toBe(false);
    expect(useUiStore.getState().view).toBe("launcher");
  });

  it("opens Connection Manager from the active workspace with the native picker", async () => {
    renderHost(<DefaultActions />);
    const finish = openWindowsSwitcher();
    const { fields } = vi.mocked(openNativePrompt).mock.lastCall![0];
    expect(fields?.[0]?.options).toContainEqual({ value: "open", label: "Open Connection…" });

    await finish({ buttonId: "switch", values: { workspace: "open" } });

    expect(useWorkspaceSwitcher.getState().open).toBe(false);
    expect(useUiStore.getState().view).toBe("launcher");
    expect(useConnectionsStore.getState().activeId).toBe("a");
  });

  it.each(["menu action", "native workspace picker", "inline workspace picker"] as const)(
    "preserves an invalid cell draft when opening Connection Manager via the %s",
    async (entry) => {
      const tabId = useTabsStore.getState().openTable("a", { schema: "public", name: "items" });
      const onStage = vi.fn();
      renderHost(
        <>
          <DefaultActions />
          <DraftWorkspace tabId={tabId} onStage={onStage} />
        </>,
      );
      const input = screen.getByRole("textbox", { name: "Edit quantity" });
      fireEvent.change(input, { target: { value: "invalid amount" } });
      expect(input).toHaveFocus();
      expect(windowWork()).toContainEqual(expect.objectContaining({ tabId, count: 1 }));

      const openManager = async () => {
        if (entry === "menu action") {
          await act(async () => void (await dispatchMenuAction("ui.launcher")));
          return;
        }
        if (entry === "inline workspace picker") {
          act(() => useWorkspaceSwitcher.setState({ open: true }));
          expect(screen.getByRole("textbox", { name: "Search workspaces" })).toHaveFocus();
          expect(input).not.toHaveAttribute("aria-invalid");
          fireEvent.click(screen.getByRole("option", { name: "Open Connection…" }));
          return;
        }
        const finish = openWindowsSwitcher();
        const documentFocus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
        try {
          input.blur();
        } finally {
          documentFocus.mockRestore();
        }
        await finish({ buttonId: "switch", values: { workspace: "open" } });
      };

      await openManager();
      expect(useUiStore.getState().view).toBe("workspace");
      expect(useWorkspaceSwitcher.getState().open).toBe(false);
      expect(useTabsStore.getState().activeId).toBe(tabId);
      expect(input).toHaveValue("invalid amount");
      expect(input).toHaveAttribute("aria-invalid", "true");
      await waitFor(() => expect(input).toHaveFocus());
      expect(onStage).not.toHaveBeenCalled();

      fireEvent.change(input, { target: { value: "7" } });
      await openManager();
      expect(onStage).toHaveBeenCalledExactlyOnceWith({ t: "int", v: 7 }, "blur");
      expect(useUiStore.getState().view).toBe("launcher");
      expect(useTabsStore.getState().activeId).toBe(tabId);
    },
  );

  it.each(["inline", "native"] as const)(
    "keeps Connection Manager open and restores its opener when selecting Open Connection in the %s picker",
    async (picker) => {
      useUiStore.setState({ view: "launcher" });
      renderHost(
        <>
          <DefaultActions />
          <button type="button">Manager control</button>
        </>,
      );
      const opener = screen.getByRole("button", { name: "Manager control" });
      opener.focus();

      for (let opens = 0; opens < 2; opens++) {
        if (picker === "native") {
          const finish = openWindowsSwitcher();
          opener.blur();
          await finish({ buttonId: "switch", values: { workspace: "open" } });
        } else {
          act(() => useWorkspaceSwitcher.setState({ open: true }));
          expect(screen.getByRole("textbox", { name: "Search workspaces" })).toHaveFocus();
          fireEvent.click(screen.getByRole("option", { name: "Open Connection…" }));
        }

        expect(useUiStore.getState().view).toBe("launcher");
        expect(useConnectionsStore.getState().activeId).toBe("a");
        expect(useWorkspaceSwitcher.getState().open).toBe(false);
        await waitFor(() => expect(opener).toHaveFocus());
      }
    },
  );
});
