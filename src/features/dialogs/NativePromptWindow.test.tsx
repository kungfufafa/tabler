import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { formatCombo } from "@/lib/keys/combo";
import { NativePromptWindow } from "./NativePromptWindow";
import {
  nativePromptChannelName,
  type NativePromptChannelMessage,
  type NativePromptSpec,
} from "./nativePrompt";

const onCloseRequested = vi.hoisted(() =>
  vi.fn(async (_listener: (event: { preventDefault: () => void }) => void) => () => undefined),
);
const setTitle = vi.hoisted(() => vi.fn(async (_title: string) => undefined));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested,
    setTitle,
    destroy: async () => undefined,
  }),
}));

const label = "dialog-keyboard-test";
let owner: NodeBroadcastChannel;

function openPrompt(
  spec: NativePromptSpec,
  onAction?: (action: Extract<NativePromptChannelMessage, { type: "action" }>) => void,
) {
  const result = vi.fn();
  owner.onmessage = (event) => {
    const data = event.data as NativePromptChannelMessage;
    if (data.type === "hello") owner.postMessage({ type: "prompt", label, spec });
    if (data.type === "result") result(data.result);
    if (data.type === "action") onAction?.(data);
  };
  render(<NativePromptWindow />);
  return result;
}

beforeEach(() => {
  onCloseRequested.mockClear();
  setTitle.mockClear();
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
  owner = new NodeBroadcastChannel(nativePromptChannelName(label));
});

afterEach(() => {
  owner.close();
  vi.unstubAllGlobals();
});

it("keeps both field drafts while navigating prompt tabs by keyboard", async () => {
  const user = userEvent.setup();
  const result = openPrompt({
    title: "Bootstrap commands",
    message: "",
    fieldTabs: true,
    fields: [
      { id: "sql", type: "textarea", label: "SQL commands", value: "select 1;" },
      { id: "script", type: "textarea", label: "Shell script", value: "echo initial" },
    ],
    defaultButtonId: "save",
    buttons: [{ id: "save", label: "Save" }],
  });
  const sqlTab = await screen.findByRole("tab", { name: "SQL commands" });
  const scriptTab = screen.getByRole("tab", { name: "Shell script" });
  expect(sqlTab).toHaveAttribute("aria-selected", "true");
  expect(screen.queryByRole("textbox", { name: "Shell script" })).toBeNull();
  const sql = screen.getByRole("textbox", { name: "SQL commands" });
  await user.clear(sql);
  await user.type(sql, "select 2;");
  sqlTab.focus();
  await user.keyboard("{ArrowRight}");
  expect(scriptTab).toHaveFocus();
  const script = screen.getByRole("textbox", { name: "Shell script" });
  await user.clear(script);
  await user.type(script, "echo edited");
  scriptTab.focus();
  await user.keyboard("{Home}");
  expect(sqlTab).toHaveFocus();
  expect(screen.getByRole("textbox", { name: "SQL commands" })).toHaveValue("select 2;");
  await user.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(result).toHaveBeenCalledWith({
      buttonId: "save",
      values: { sql: "select 2;", script: "echo edited" },
    }),
  );
});

it("lets keyboard users leave a tabbed SQL editor in either direction", async () => {
  const user = userEvent.setup();
  openPrompt({
    title: "Bootstrap commands",
    message: "",
    fieldTabs: true,
    fields: [
      { id: "sql", type: "sql", label: "SQL commands", dialect: "mysql", value: "" },
      { id: "script", type: "textarea", label: "Shell script", value: "" },
    ],
    buttons: [{ id: "save", label: "Save" }],
  });
  const tab = await screen.findByRole("tab", { name: "SQL commands" });
  const editor = await screen.findByRole("textbox", { name: "SQL commands" });
  await waitFor(() => expect(editor).toHaveFocus());
  await user.tab({ shift: true });
  expect(tab).toHaveFocus();
  await user.tab();
  expect(editor).toHaveFocus();
  await user.tab();
  expect(screen.getByRole("button", { name: "Save" })).toHaveFocus();
});

it("updates the native window caption with the prompt title", async () => {
  const offer: NativePromptSpec = {
    title: "Tabler 0.2.0 tersedia",
    message: "Mengunduh pembaruan…",
    buttons: [{ id: "cancel", label: "Batal" }],
  };
  const result = openPrompt(offer);
  await waitFor(() => expect(setTitle).toHaveBeenLastCalledWith(offer.title));

  owner.postMessage({
    type: "prompt",
    label,
    spec: {
      ...offer,
      title: "Tabler 0.2.0 est prêt à être installé",
      buttons: [{ id: "later", label: "Plus tard" }],
    },
  });

  expect(await screen.findByRole("button", { name: "Plus tard" })).toBeEnabled();
  await waitFor(() =>
    expect(setTitle).toHaveBeenLastCalledWith("Tabler 0.2.0 est prêt à être installé"),
  );
  expect(result).not.toHaveBeenCalled();
});

it("keeps prompt field values when the owner disables and enables editing", async () => {
  const editable: NativePromptSpec = {
    title: "Edit tags",
    message: "Choose a tag name.",
    fields: [{ id: "name", label: "Tag name", type: "text", value: "Previous" }],
    fieldsDisabled: false,
    buttons: [{ id: "cancel", label: "Close" }],
  };
  const result = openPrompt(editable);
  const name = await screen.findByRole("textbox", { name: "Tag name" });
  fireEvent.change(name, { target: { value: "Edited" } });

  owner.postMessage({
    type: "prompt",
    label,
    spec: { ...editable, message: "Saving tags…", fieldsDisabled: true },
  });
  await waitFor(() => expect(name).toBeDisabled());
  expect(name).toHaveValue("Edited");
  expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();

  owner.postMessage({ type: "prompt", label, spec: editable });
  await waitFor(() => expect(name).toBeEnabled());
  expect(screen.getByRole("textbox", { name: "Tag name" })).toBe(name);
  expect(name).toHaveValue("Edited");
  expect(result).not.toHaveBeenCalled();
});

it("sends checked choices without showing order controls for a multi-select", async () => {
  const result = openPrompt({
    title: "Import Connections",
    message: "Choose which connections to import.",
    fields: [
      {
        id: "selected",
        label: "Connections to import",
        type: "multiSelect",
        value: '["local","reporting"]',
        options: [
          { value: "local", label: "Local" },
          { value: "reporting", label: "Reporting" },
        ],
      },
    ],
    buttons: [{ id: "import", label: "Import" }],
  });
  const user = userEvent.setup();
  const local = await screen.findByRole("checkbox", { name: "Local" });
  expect(local).toBeChecked();
  expect(screen.queryByRole("list", { name: "Selected Connections to import" })).toBeNull();
  await user.click(local);
  await user.click(screen.getByRole("button", { name: "Import" }));
  await waitFor(() =>
    expect(result).toHaveBeenCalledWith({
      buttonId: "import",
      values: { selected: '["reporting"]' },
    }),
  );
});

describe("native prompt keyboard", () => {
  function workspaceSpec(): NativePromptSpec {
    return {
      title: "Show Workspaces",
      message: "Choose an open workspace or open another connection.",
      fields: [
        {
          id: "workspace",
          label: "Workspace",
          type: "select",
          value: "local",
          required: true,
          options: [
            {
              value: "local",
              label: "Local Postgres · app · production",
              searchText: "Local Postgres app",
            },
            { value: "prod", label: "Production · Billing" },
            { value: "archive", label: "Reporting · Billing Archive" },
            { value: "open", label: "Open Connection…" },
          ],
          selectSearch: {
            placeholder: "Switch to workspace…",
            emptyMessage: "No matching workspaces",
            pinnedValue: "open",
            numberedShortcuts: true,
          },
        },
      ],
      defaultButtonId: "switch",
      buttons: [
        { id: "cancel", label: "Cancel" },
        { id: "switch", label: "Open" },
      ],
    };
  }

  it("filters by name and database, and commits a choice only after text composition", async () => {
    const result = openPrompt(workspaceSpec());
    const search = await screen.findByRole("combobox", { name: "Workspace" });
    await waitFor(() => expect(search).toHaveFocus());
    fireEvent.change(search, { target: { value: "production" } });
    expect(screen.queryByRole("option", { name: /Local Postgres/ })).toBeNull();
    expect(screen.getByRole("option", { name: /Production/, selected: true })).toBeVisible();
    fireEvent.change(search, { target: { value: "billing" } });
    expect(screen.queryByRole("option", { name: /Local Postgres/ })).toBeNull();
    expect(screen.getByRole("option", { name: /Production/, selected: true })).toBeVisible();
    fireEvent.keyDown(search, { key: "ArrowDown" });
    expect(screen.getByRole("option", { name: /Reporting/, selected: true })).toBeVisible();
    fireEvent.keyDown(search, { key: "Enter", isComposing: true });
    fireEvent.keyDown(search, { key: "Escape", isComposing: true });
    fireEvent.keyDown(search, { key: "Enter", repeat: true });
    fireEvent.keyDown(search, { key: "Enter" });
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "switch",
        values: { workspace: "archive" },
      }),
    );
  });

  it.each([
    ["Mod+Enter", { key: "Enter", code: "Enter", ctrlKey: true }],
    ["Mod+1", { key: "1", code: "Digit1", ctrlKey: true }],
  ] as const)(
    "lets the remapped prompt shortcut %s close workspace search",
    async (combo, event) => {
      const result = openPrompt({
        ...workspaceSpec(),
        shortcuts: [{ combo, buttonId: "cancel" }],
      });
      const search = await screen.findByRole("combobox", { name: "Workspace" });
      const first = screen.getByRole("option", { name: /Local Postgres/ });
      expect(within(first).queryByText(formatCombo("Mod+1")) !== null).toBe(combo !== "Mod+1");
      fireEvent.keyDown(search, { ...event, repeat: true });
      fireEvent.keyDown(search, event);
      await waitFor(() =>
        expect(result).toHaveBeenCalledExactlyOnceWith({
          buttonId: "cancel",
          values: { workspace: "local" },
        }),
      );
    },
  );

  it("waits for an explicit choice after no matches or removal, and honors the numbered shortcut", async () => {
    const spec = workspaceSpec();
    const result = openPrompt(spec);
    const search = await screen.findByRole("combobox", { name: "Workspace" });
    fireEvent.change(search, { target: { value: "unknown name" } });
    expect(screen.getByText("No matching workspaces")).toBeVisible();
    const listbox = screen.getByRole("listbox", { name: "Workspace" });
    const openConnection = screen.getByRole("option", { name: "Open Connection…" });
    expect(openConnection).toBeVisible();
    expect(listbox).toContainElement(openConnection);
    expect(listbox).not.toContainElement(screen.getByRole("status"));
    expect(search).toHaveAttribute("aria-expanded", "true");
    expect(search).toHaveAttribute("aria-controls", listbox.id);
    expect(screen.getByRole("button", { name: "Open" })).toBeDisabled();
    fireEvent.keyDown(search, { key: "Enter" });

    fireEvent.change(search, { target: { value: "billing" } });
    const field = spec.fields![0]!;
    owner.postMessage({
      type: "prompt",
      label,
      spec: {
        ...spec,
        fields: [{ ...field, options: field.options!.filter(({ value }) => value !== "prod") }],
      },
    });
    await waitFor(() => expect(screen.queryByRole("option", { name: /Production/ })).toBeNull());
    expect(search).toHaveValue("billing");
    expect(screen.getByRole("button", { name: "Open" })).toBeDisabled();
    fireEvent.keyDown(search, { key: "Enter" });
    fireEvent.keyDown(search, { key: "1", code: "Digit1", ctrlKey: true });
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "switch",
        values: { workspace: "archive" },
      }),
    );
  });

  it.each(["shortcut", "button"] as const)(
    "validates a theme color before saving by %s",
    async (trigger) => {
      const action = vi.fn();
      const result = openPrompt(
        {
          title: "New Theme",
          message: "Edit colors.",
          fields: [{ id: "color:foreground", label: "Text", type: "themeColor", value: "#223344" }],
          defaultButtonId: "save",
          shortcuts: [{ combo: "Mod+Enter", buttonId: "save" }],
          buttons: [{ id: "save", label: "Save Theme", stayOpen: true }],
        },
        action,
      );
      const color = (await screen.findByRole("textbox", { name: "Text" })) as HTMLInputElement;
      const reveal = vi.fn();
      color.scrollIntoView = reveal;
      const user = userEvent.setup();
      const save = () =>
        trigger === "shortcut"
          ? user.keyboard("{Control>}{Enter}{/Control}")
          : user.click(screen.getByRole("button", { name: "Save Theme" }));
      await user.click(color);
      fireEvent.change(color, { target: { value: "123" } });
      await user.keyboard("{Enter}");
      expect(color).toHaveValue("#112233");
      expect(action).not.toHaveBeenCalled();

      fireEvent.change(color, { target: { value: "invalid" } });
      color.setSelectionRange(1, 4);
      await save();
      expect(color).toHaveValue("invalid");
      expect(color).toHaveAttribute("aria-invalid", "true");
      expect(color).toHaveFocus();
      expect([color.selectionStart, color.selectionEnd]).toEqual([1, 4]);
      expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: "nearest", inline: "nearest" });
      expect(action).not.toHaveBeenCalled();

      reveal.mockClear();
      await user.tab();
      expect(color).not.toHaveFocus();
      expect(color).toHaveValue("invalid");
      await save();
      expect(color).toHaveFocus();
      expect(reveal).toHaveBeenCalledExactlyOnceWith({ block: "nearest", inline: "nearest" });
      expect([color.selectionStart, color.selectionEnd]).toEqual([1, 4]);
      await user.keyboard("{Escape}");
      expect(color).toHaveFocus();
      expect(color).toHaveValue("#112233");
      expect(color).not.toHaveAttribute("aria-invalid");
      expect(result).not.toHaveBeenCalled();

      fireEvent.change(color, { target: { value: "abcd" } });
      await save();
      await waitFor(() =>
        expect(action).toHaveBeenCalledExactlyOnceWith({
          type: "action",
          label,
          buttonId: "save",
          values: { "color:foreground": "#aabbccdd" },
        }),
      );
      expect(result).not.toHaveBeenCalled();
    },
  );

  it("includes the latest edits when the native title bar closes the prompt", async () => {
    const result = openPrompt({
      title: "Add to Queries",
      message: "Name this saved query.",
      fields: [{ id: "name", label: "Name", type: "text", value: "Original" }],
      buttons: [{ id: "save", label: "Save" }],
    });
    const name = await screen.findByRole("textbox", { name: "Name" });
    await waitFor(() => expect(onCloseRequested).toHaveBeenCalledTimes(1));

    const close = onCloseRequested.mock.calls[0]![0];
    const preventDefault = vi.fn();
    act(() => {
      fireEvent.change(name, { target: { value: "Latest draft" } });
      close({ preventDefault });
    });

    expect(preventDefault).toHaveBeenCalledOnce();
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: null,
        values: { name: "Latest draft" },
      }),
    );
    expect(onCloseRequested).toHaveBeenCalledTimes(1);
  });

  it("includes the current values when Escape closes the prompt", async () => {
    const result = openPrompt({
      title: "Edit Query",
      message: "Rename this saved query.",
      fields: [{ id: "name", label: "Name", type: "text", value: "Original" }],
      buttons: [{ id: "save", label: "Save" }],
    });
    const name = await screen.findByRole("textbox", { name: "Name" });
    await waitFor(() => expect(name).toHaveFocus());
    fireEvent.change(name, { target: { value: "Renamed" } });
    await userEvent.keyboard("{Escape}");

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: null,
        values: { name: "Renamed" },
      }),
    );
  });

  it("closes a native prompt with its current drafts when Escape starts at document body", async () => {
    const button = { id: "save", label: "Save" };
    const result = openPrompt({
      title: "Bootstrap commands",
      message: "Edit the SQL and shell script for this connection.",
      defaultButtonId: button.id,
      fields: [
        { id: "sql", type: "textarea", label: "SQL commands", value: "select 1;" },
        { id: "script", type: "textarea", label: "Shell script", value: "echo initial" },
      ],
      buttons: [button],
    });
    const sql = await screen.findByRole("textbox", { name: "SQL commands" });
    const shell = screen.getByRole("textbox", { name: "Shell script" });
    await waitFor(() => expect(sql).toHaveFocus());
    fireEvent.change(sql, { target: { value: "select 2;" } });
    shell.focus();
    fireEvent.change(shell, { target: { value: "echo edited" } });
    shell.blur();
    expect(document.body).toHaveFocus();

    await userEvent.keyboard("{Escape}");
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: null,
        values: { sql: "select 2;", script: "echo edited" },
      }),
    );
  });

  it("leaves the prompt open for composing or repeated Escape and Enter from the body", async () => {
    const result = openPrompt({
      title: "Bootstrap commands",
      message: "Edit the shell script before connecting.",
      defaultButtonId: "save",
      fields: [{ id: "script", type: "textarea", label: "Shell script", value: "echo initial" }],
      shortcuts: [{ combo: "Mod+Enter", buttonId: "save" }],
      buttons: [{ id: "save", label: "Save" }],
    });
    const shell = await screen.findByRole("textbox", { name: "Shell script" });
    await waitFor(() => expect(shell).toHaveFocus());
    shell.blur();
    expect(document.body).toHaveFocus();

    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape", isComposing: true });
    fireEvent.keyDown(document.body, { key: "Escape", code: "Escape", repeat: true });
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter" });
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter", ctrlKey: true });
    fireEvent.keyDown(document.body, { key: "Enter", code: "Enter", metaKey: true });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "save",
        values: { script: "echo initial" },
      }),
    );
  });

  it("uses Enter on the focused Later button instead of downloading the update", async () => {
    const result = openPrompt({
      title: "Update available",
      message: "A new version is ready to download.",
      defaultButtonId: "download",
      buttons: [
        { id: "later", label: "Later" },
        { id: "download", label: "Download Update" },
      ],
    });
    const download = await screen.findByRole("button", { name: "Download Update" });
    await waitFor(() => expect(download).toHaveFocus());

    const user = userEvent.setup();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Later" })).toHaveFocus();
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "later",
        values: {},
      }),
    );
  });

  it("focuses Later when the open update prompt replaces Cancel with the restart offer", async () => {
    const downloading: NativePromptSpec = {
      title: "Downloading update",
      message: "The update is downloading.",
      defaultButtonId: "cancel-download",
      focusDefaultButton: true,
      closeDisabled: true,
      buttons: [{ id: "cancel-download", label: "Cancel", stayOpen: true }],
    };
    const action = vi.fn();
    const result = openPrompt(downloading, action);
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    await waitFor(() => expect(cancel).toHaveFocus());

    owner.postMessage({
      type: "prompt",
      label,
      spec: {
        ...downloading,
        title: "Update ready",
        message: "Restart to install the update.",
        defaultButtonId: "later",
        closeDisabled: false,
        buttons: [
          { id: "later", label: "Later" },
          { id: "install", label: "Install and Restart", stayOpen: true },
        ],
      },
    });
    const later = await screen.findByRole("button", { name: "Later" });
    expect(later).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({ buttonId: "later", values: {} }),
    );
    expect(action).not.toHaveBeenCalled();
  });

  it("waits for a fresh, unmodified Enter before accepting the default confirmation", async () => {
    const result = openPrompt({
      title: "Confirm target",
      message: "Review the target before sending the operation.",
      defaultButtonId: "confirm",
      fields: [{ id: "target", type: "text", label: "Target", value: "original" }],
      buttons: [{ id: "confirm", label: "Continue" }],
    });
    const target = await screen.findByRole("textbox", { name: "Target" });
    await waitFor(() => expect(target).toHaveFocus());

    fireEvent.keyDown(target, { key: "Enter", code: "Enter", repeat: true });
    fireEvent.keyDown(target, { key: "Enter", code: "Enter", ctrlKey: true });
    fireEvent.change(target, { target: { value: "reviewed" } });
    await userEvent.keyboard("{Enter}");

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "confirm",
        values: { target: "reviewed" },
      }),
    );
  });

  it("initially focuses the safe default action over an optional checkbox when requested", async () => {
    const spec: NativePromptSpec = {
      title: "Unknown SSH host",
      message: "Verify the fingerprint before trusting the host.",
      defaultButtonId: "cancel",
      focusDefaultButton: true,
      fields: [{ id: "persist", type: "checkbox", label: "Add to known_hosts", value: false }],
      buttons: [
        { id: "trust", label: "Trust and Connect" },
        { id: "cancel", label: "Cancel" },
      ],
    };
    const result = openPrompt(spec);
    const cancel = await screen.findByRole("button", { name: "Cancel" });
    const persist = screen.getByRole("checkbox", { name: "Add to known_hosts" });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(persist).not.toBeChecked();
    await userEvent.keyboard("{Enter}");

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "cancel",
        values: { persist: false },
      }),
    );
  });

  it("stops held Enter and Escape at a newly focused native action", async () => {
    const result = openPrompt({
      title: "Send these queries?",
      message: "Review the statements before confirming.",
      defaultButtonId: "confirm",
      buttons: [
        { id: "cancel", label: "Cancel" },
        { id: "confirm", label: "Send" },
      ],
    });
    const send = await screen.findByRole("button", { name: "Send" });
    await waitFor(() => expect(send).toHaveFocus());

    expect(fireEvent.keyDown(send, { key: "Enter", code: "Enter", repeat: true })).toBe(false);
    expect(fireEvent.keyDown(send, { key: "Enter", code: "Enter", ctrlKey: true })).toBe(false);
    fireEvent.keyDown(send, { key: "Escape", code: "Escape", repeat: true });
    await userEvent.keyboard("{Enter}");

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({ buttonId: "confirm", values: {} }),
    );
  });

  it("keeps a locally edited encoding when its owner refreshes before receiving the edit", async () => {
    const spec: NativePromptSpec = {
      title: "View Using Encoding",
      message: "Current: UTF8",
      fields: [
        {
          id: "encoding",
          label: "Encoding",
          type: "text",
          value: "UTF8",
          preserveEditedValue: true,
        },
        {
          id: "other",
          label: "Other encoding",
          type: "text",
          value: "UTF8",
          preserveEditedValue: true,
        },
        { id: "owner", label: "Owner value", type: "text", value: "original" },
      ],
      buttons: [{ id: "apply", label: "Apply" }],
    };
    const result = openPrompt(spec);
    const encoding = await screen.findByRole("textbox", { name: "Encoding" });
    fireEvent.change(encoding, { target: { value: "sjis" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Owner value" }), {
      target: { value: "locally edited" },
    });

    // Refresh independently of the child's values messages, as a late metadata read can.
    owner.postMessage({
      type: "prompt",
      label,
      spec: {
        ...spec,
        message: "Current: latin1",
        fields: spec.fields!.map((field) => ({
          ...field,
          value: field.id === "owner" ? "new owner value" : "latin1",
        })),
      },
    } satisfies NativePromptChannelMessage);

    await screen.findByText("Current: latin1");
    expect(encoding).toHaveValue("sjis");
    expect(screen.getByRole("textbox", { name: "Other encoding" })).toHaveValue("latin1");
    expect(screen.getByRole("textbox", { name: "Owner value" })).toHaveValue("new owner value");
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "apply",
        values: { encoding: "sjis", other: "latin1", owner: "new owner value" },
      }),
    );
  });

  it("formats the latest JSON in place despite a delayed owner update", async () => {
    const spec: NativePromptSpec = {
      title: "Edit JSON",
      message: "Valid JSON",
      fields: [
        {
          id: "json",
          label: "JSON value",
          type: "textarea",
          value: '{"old":true}',
          preserveEditedValue: true,
        },
      ],
      defaultButtonId: "save",
      buttons: [
        { id: "format", label: "Format", jsonFormat: { fieldId: "json", indent: 2 } },
        { id: "minify", label: "Minify", jsonFormat: { fieldId: "json", indent: null } },
        { id: "save", label: "Save" },
      ],
    };
    const ownerAction = vi.fn();
    const result = openPrompt(spec, ownerAction);
    const field = await screen.findByRole("textbox", { name: "JSON value" });
    const format = screen.getByRole("button", { name: "Format" });
    // The button still has the spec from before the latest input.
    fireEvent.change(field, { target: { value: ' {"unfinished":' } });
    fireEvent.click(format);
    expect(field).toHaveValue(' {"unfinished":');

    const latest = '{"label":"two words","large":9007199254740993}';
    fireEvent.change(field, { target: { value: latest } });
    owner.postMessage({
      type: "prompt",
      label,
      spec: {
        ...spec,
        message: "Delayed validation",
        fields: [{ ...spec.fields![0]!, value: '{"earlier":true}' }],
      },
    } satisfies NativePromptChannelMessage);
    await screen.findByText("Delayed validation");
    expect(field).toHaveValue(latest);

    fireEvent.click(format);
    expect(field).toHaveValue('{\n  "label": "two words",\n  "large": 9007199254740993\n}');
    expect(field).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Minify" }));
    expect(field).toHaveValue(latest);
    expect(ownerAction).not.toHaveBeenCalled();
    expect(result).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "save",
        values: { json: latest },
      }),
    );
  });

  it("requires another workspace choice if the selected workspace leaves the list", async () => {
    const spec: NativePromptSpec = {
      title: "Show Workspaces",
      message: "Choose an open workspace.",
      fields: [
        {
          id: "workspace",
          label: "Workspace",
          type: "select",
          value: "local",
          required: true,
          options: [
            { value: "local", label: "Local" },
            { value: "analytics", label: "Analytics" },
            { value: "reporting", label: "Reporting" },
          ],
        },
      ],
      buttons: [{ id: "open", label: "Open" }],
    };
    const result = openPrompt(spec);
    const workspace = await screen.findByRole("combobox", { name: "Workspace" });
    const open = screen.getByRole("button", { name: "Open" });
    fireEvent.change(workspace, { target: { value: "analytics" } });
    const field = spec.fields![0]!;
    const updateOptions = (options: typeof field.options) =>
      owner.postMessage({
        type: "prompt",
        label,
        spec: { ...spec, fields: [{ ...field, options }] },
      } satisfies NativePromptChannelMessage);
    updateOptions(field.options!.filter((option) => option.value !== "local"));
    await waitFor(() => expect(screen.queryByRole("option", { name: "Local" })).toBeNull());
    expect(workspace).toHaveValue("analytics");
    expect(open).toBeEnabled();

    updateOptions(field.options!.filter((option) => option.value === "reporting"));
    await waitFor(() => expect(screen.queryByRole("option", { name: "Analytics" })).toBeNull());
    expect(workspace).toHaveValue("");
    expect(open).toBeDisabled();

    fireEvent.change(workspace, { target: { value: "reporting" } });
    fireEvent.click(open);
    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "open",
        values: { workspace: "reporting" },
      }),
    );
  });

  it("advances between form fields and waits for a new Enter press to submit", async () => {
    const result = openPrompt({
      title: "Query parameters",
      message: "Enter values for this query.",
      enterAdvances: true,
      defaultButtonId: "run",
      fields: [
        { id: "one", label: "First parameter", type: "text", value: "1" },
        { id: "two", label: "Second parameter", type: "text", value: "2" },
      ],
      buttons: [{ id: "run", label: "Run" }],
    });
    const first = await screen.findByRole("textbox", { name: "First parameter" });
    await waitFor(() => expect(first).toHaveFocus());

    const user = userEvent.setup();
    await user.keyboard("{Enter}");
    const second = screen.getByRole("textbox", { name: "Second parameter" });
    expect(second).toHaveFocus();
    fireEvent.keyDown(second, { key: "Enter", code: "Enter", repeat: true });
    expect(result).not.toHaveBeenCalled();
    fireEvent.change(second, { target: { value: "8" } });
    await user.keyboard("{Enter}");

    await waitFor(() =>
      expect(result).toHaveBeenCalledExactlyOnceWith({
        buttonId: "run",
        values: { one: "1", two: "8" },
      }),
    );
  });
});
