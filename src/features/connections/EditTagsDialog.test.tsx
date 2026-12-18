import { BroadcastChannel as NodeBroadcastChannel } from "node:worker_threads";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { NativePromptWindow } from "@/features/dialogs/NativePromptWindow";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { ipc } from "@/lib/ipc";
import * as events from "@/lib/ipc/events";
import { mockEmit } from "@/lib/ipc/mock/transport";
import { EditTagsDialog } from "./EditTagsDialog";
import { installCustomTagsSync, resetCustomTags, TAGS_SETTING, useCustomTagsStore } from "./tags";

vi.mock("@/features/dialogs/nativePrompt", { spy: true });
vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => ({
    onCloseRequested: async () => () => undefined,
    setTitle: async () => undefined,
    destroy: async () => undefined,
  }),
}));

const storedTags = [{ name: "Customer A", color: "teal" }];

function renderTags() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onOpenChange = vi.fn();
  const onRenamed = vi.fn();
  render(
    <QueryClientProvider client={client}>
      <EditTagsDialog open onOpenChange={onOpenChange} onRenamed={onRenamed} />
    </QueryClientProvider>,
  );
  return { onOpenChange, onRenamed };
}

beforeAll(async () => {
  await import("@/lib/ipc/mock");
});

afterEach(() => {
  resetCustomTags();
  vi.restoreAllMocks();
});

it("waits for existing tags before treating the editor as an editable list", async () => {
  let finish!: (settings: Record<string, unknown>) => void;
  const read = new Promise<Record<string, unknown>>((resolve) => {
    finish = resolve;
  });
  vi.spyOn(ipc.settings, "get").mockReturnValueOnce(read);
  const write = vi.spyOn(ipc.settings, "saveConnectionTags").mockResolvedValue(true);
  renderTags();
  const dialog = within(await screen.findByRole("dialog", { name: "Edit Tags" }));
  const save = dialog.getByRole("button", { name: "Save" });
  await act(async () => fireEvent.click(save));
  expect(write).not.toHaveBeenCalled();
  expect(save).toBeDisabled();
  expect(dialog.getByRole("button", { name: "Add Tag" })).toBeDisabled();

  await act(async () => finish({ [TAGS_SETTING]: storedTags }));
  const name = await dialog.findByRole("textbox", { name: "Tag name" });
  expect(name).toHaveValue("Customer A");
  expect(save).toBeEnabled();

  fireEvent.change(name, { target: { value: "Customer QA" } });
  act(() => useCustomTagsStore.setState({ tags: [...storedTags] }));
  expect(name).toHaveValue("Customer QA");
});

it("uses one Tab stop and arrow-key selection for each editable tag color", async () => {
  vi.spyOn(ipc.settings, "get").mockResolvedValue({ [TAGS_SETTING]: storedTags });
  renderTags();
  const dialog = within(await screen.findByRole("dialog", { name: "Edit Tags" }));
  const group = await dialog.findByRole("radiogroup", { name: "Color of Customer A" });
  const teal = within(group).getByRole("radio", { name: "teal" });
  const blue = within(group).getByRole("radio", { name: "blue" });
  expect(teal).toHaveAttribute("tabindex", "0");
  expect(within(group).getByRole("radio", { name: "red" })).toHaveAttribute("tabindex", "-1");

  teal.focus();
  fireEvent.keyDown(teal, { key: "ArrowRight" });

  expect(blue).toHaveFocus();
  expect(blue).toHaveAttribute("aria-checked", "true");
});

it("offers a retry when tags could not be read and loads the existing list on success", async () => {
  const read = vi
    .spyOn(ipc.settings, "get")
    .mockRejectedValueOnce(new Error("Settings temporarily unavailable"))
    .mockResolvedValueOnce({ [TAGS_SETTING]: storedTags });
  renderTags();
  const dialog = within(await screen.findByRole("dialog", { name: "Edit Tags" }));
  expect(await dialog.findByRole("alert")).toHaveTextContent("Could not load saved tags");
  expect(dialog.getByRole("button", { name: "Save" })).toBeDisabled();

  fireEvent.click(dialog.getByRole("button", { name: "Retry" }));
  expect(await dialog.findByRole("textbox", { name: "Tag name" })).toHaveValue("Customer A");
  expect(read).toHaveBeenCalledTimes(2);
  expect(dialog.getByRole("button", { name: "Save" })).toBeEnabled();
});

it("keeps its opening tag snapshot when another window saves during editing", async () => {
  const originalRaw = [{ name: " Customer A ", color: "teal" }];
  const remote = [...storedTags, { name: "Remote addition", color: "red" }];
  const read = vi
    .spyOn(ipc.settings, "get")
    .mockResolvedValueOnce({ [TAGS_SETTING]: originalRaw })
    .mockResolvedValueOnce({ [TAGS_SETTING]: originalRaw })
    .mockResolvedValue({ [TAGS_SETTING]: remote });
  const write = vi.spyOn(ipc.settings, "saveConnectionTags").mockResolvedValue(false);
  const saveProfile = vi.spyOn(ipc.profiles, "save");
  const { onOpenChange, onRenamed } = renderTags();
  const dialog = within(await screen.findByRole("dialog", { name: "Edit Tags" }));
  const name = await dialog.findByRole("textbox", { name: "Tag name" });
  expect(name).toHaveValue("Customer A");
  fireEvent.change(name, { target: { value: "Customer QA" } });

  const listen = vi.spyOn(events, "listenEvent");
  const uninstall = installCustomTagsSync();
  try {
    await listen.mock.results[0]?.value;
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
    act(() => mockEmit("connection-tags:changed", null));
    await waitFor(() => expect(useCustomTagsStore.getState().tags).toEqual(remote));
    expect(read).toHaveBeenCalledTimes(3);
    expect(name).toHaveValue("Customer QA");

    fireEvent.click(dialog.getByRole("button", { name: "Save" }));
    expect(
      await dialog.findByText(
        "Connection tags changed in another window. Reopen Edit Tags to review the saved tags.",
      ),
    ).toBeVisible();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      originalRaw,
      [{ name: "Customer QA", color: "teal" }],
      [["Customer A", "Customer QA"]],
    );
    expect(name).toHaveValue("Customer QA");
    expect(useCustomTagsStore.getState().tags).toEqual(remote);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(onRenamed).not.toHaveBeenCalled();
    expect(saveProfile).not.toHaveBeenCalled();
  } finally {
    uninstall();
  }
});

it.each(["save", "reject"])(
  "keeps the reopened tag draft when the previous write can %s",
  async (outcome) => {
    let finish!: (saved: boolean) => void;
    const pending = new Promise<boolean>((resolve) => (finish = resolve));
    let current: readonly (typeof storedTags)[number][] = storedTags;
    vi.spyOn(ipc.settings, "get").mockImplementation(async () => ({ [TAGS_SETTING]: current }));
    const write = vi
      .spyOn(ipc.settings, "saveConnectionTags")
      .mockImplementation(async (_, tags) => {
        const saved = await pending;
        if (saved) current = tags;
        return saved;
      });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const onRenamed = vi.fn();
    function Owner() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            Open tags
          </button>
          <EditTagsDialog open={open} onOpenChange={setOpen} onRenamed={onRenamed} />
        </>
      );
    }
    render(
      <QueryClientProvider client={client}>
        <Owner />
      </QueryClientProvider>,
    );
    const first = within(await screen.findByRole("dialog", { name: "Edit Tags" }));
    fireEvent.change(await first.findByRole("textbox", { name: "Tag name" }), {
      target: { value: "First rename" },
    });
    fireEvent.click(first.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(write).toHaveBeenCalledOnce());
    expect(first.getByText("Saving tags…")).toBeVisible();
    expect(first.getByRole("textbox", { name: "Tag name" })).toBeDisabled();
    expect(first.getByRole("button", { name: "Add Tag" })).toBeDisabled();

    fireEvent.click(first.getByText(/^(?:Cancel|Close)$/, { selector: "button" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Open tags" }));
    const second = within(await screen.findByRole("dialog", { name: "Edit Tags" }));
    const secondDraft = await second.findByRole("textbox", { name: "Tag name" });
    fireEvent.change(secondDraft, { target: { value: "Second draft" } });
    secondDraft.focus();

    await act(async () => finish(outcome === "save"));
    await waitFor(() => expect(client.isMutating()).toBe(0));
    expect(secondDraft).toBeVisible();
    expect(secondDraft).toHaveFocus();
    expect(secondDraft).toHaveValue("Second draft");
    expect(second.queryByRole("alert")).not.toBeInTheDocument();
    expect(write).toHaveBeenCalledExactlyOnceWith(
      storedTags,
      [{ name: "First rename", color: "teal" }],
      [["Customer A", "First rename"]],
    );
    if (outcome === "save")
      expect(onRenamed).toHaveBeenCalledExactlyOnceWith(new Map([["Customer A", "First rename"]]));
    else expect(onRenamed).not.toHaveBeenCalled();
  },
);

it("keeps one native Edit Tags child through errors and acknowledges only its successful save", async () => {
  let failFirst!: (error: Error) => void;
  const firstWrite = new Promise<boolean>((_, reject) => (failFirst = reject));
  vi.spyOn(ipc.settings, "get").mockResolvedValue({ [TAGS_SETTING]: storedTags });
  const write = vi
    .spyOn(ipc.settings, "saveConnectionTags")
    .mockReturnValueOnce(firstWrite)
    .mockResolvedValueOnce(true);
  vi.mocked(nativePrompt.supportsNativePromptWindows).mockReturnValue(true);
  let answer!: (value: nativePrompt.NativePromptResult | null) => void;
  const result = new Promise<nativePrompt.NativePromptResult | null>(
    (resolve) => (answer = resolve),
  );
  const complete = vi.fn(answer);
  const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
  const open = vi
    .mocked(nativePrompt.openNativePrompt)
    .mockImplementation((_spec, _signal, handlers) => {
      handlers?.onSession?.({ update, complete });
      return result;
    });
  const { onOpenChange } = renderTags();
  const latest = () => update.mock.lastCall?.[0];
  await waitFor(() => expect(latest()?.fields?.[0]?.value).toBe("Customer A"));
  expect(latest()?.buttons.find(({ id }) => id === "save")).toMatchObject({ stayOpen: true });
  const handler = open.mock.calls[0]?.[2]?.onAction;

  act(() => {
    handler?.("save", { "name:t0": "First rename" });
    handler?.("save", { "name:t0": "Duplicate" });
  });
  await waitFor(() => expect(latest()?.fieldsDisabled).toBe(true));
  expect(latest()?.buttons.find(({ id }) => id === "cancel")?.label).toBe("Close");
  expect(write).toHaveBeenCalledOnce();
  expect(complete).not.toHaveBeenCalled();
  await act(async () => failFirst(new Error("Temporary write error")));
  await waitFor(() => expect(latest()?.message).toContain("Temporary write error"));
  expect(latest()?.fields?.[0]?.value).toBe("First rename");
  expect(latest()?.fieldsDisabled).toBe(false);
  expect(open).toHaveBeenCalledOnce();
  expect(onOpenChange).not.toHaveBeenCalled();

  act(() => handler?.("save", { "name:t0": "Corrected rename" }));
  await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));
  expect(complete).toHaveBeenCalledExactlyOnceWith({
    buttonId: "save",
    values: { "name:t0": "Corrected rename" },
  });
  expect(open).toHaveBeenCalledOnce();
  expect(write).toHaveBeenCalledTimes(2);
});

it("saves the newer native tag name after the owner's older echo arrives", async () => {
  const label = "dialog-edit-tags-test";
  vi.stubGlobal("BroadcastChannel", NodeBroadcastChannel);
  vi.stubGlobal("__TAURI_INTERNALS__", { metadata: { currentWindow: { label } } });
  const owner = new NodeBroadcastChannel(nativePrompt.nativePromptChannelName(label));
  const update = vi.fn<(spec: nativePrompt.NativePromptSpec) => void>();
  const send = (spec: nativePrompt.NativePromptSpec) =>
    owner.postMessage({
      type: "prompt",
      label,
      spec,
    } satisfies nativePrompt.NativePromptChannelMessage);
  const draftValue = () =>
    update.mock.lastCall?.[0].fields?.find(({ id }) => id === "name:t0")?.value;
  let child: ReturnType<typeof render> | undefined;
  try {
    resetCustomTags(storedTags, true);
    vi.spyOn(ipc.settings, "get").mockResolvedValue({ [TAGS_SETTING]: storedTags });
    const write = vi.spyOn(ipc.settings, "saveConnectionTags").mockResolvedValue(true);
    vi.mocked(nativePrompt.supportsNativePromptWindows).mockReturnValue(true);
    vi.mocked(nativePrompt.openNativePrompt).mockImplementation((_spec, signal, handlers) => {
      return new Promise((resolve) => {
        handlers?.onSession?.({ update, complete: resolve });
        signal?.addEventListener("abort", () => resolve(null), { once: true });
        owner.onmessage = ({ data }) => {
          const message = data as nativePrompt.NativePromptChannelMessage;
          if (message.type === "hello") send(update.mock.lastCall![0]);
          if (message.type === "values") handlers?.onValuesChange?.(message.values);
          if (message.type === "action") handlers?.onAction?.(message.buttonId, message.values);
        };
      });
    });
    const { onOpenChange } = renderTags();
    await waitFor(() => expect(draftValue()).toBe("Customer A"));
    child = render(<NativePromptWindow />);
    const name = await screen.findByRole<HTMLInputElement>("textbox", { name: "Tag 1 name" });
    await waitFor(() => expect(name).toHaveFocus());

    fireEvent.change(name, { target: { value: "Customer B" } });
    await waitFor(() => expect(draftValue()).toBe("Customer B"));
    const earlier = update.mock.lastCall![0];
    fireEvent.change(name, { target: { value: "Customer Blue" } });
    name.setSelectionRange(9, 12);
    await waitFor(() => expect(draftValue()).toBe("Customer Blue"));

    const echoed = "Earlier owner update delivered";
    send({ ...earlier, message: echoed });
    await screen.findByText(echoed);
    const displayed = name.value;
    const selection = [name.selectionStart, name.selectionEnd];
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false));

    expect({ displayed, selection, saved: write.mock.lastCall?.[1] }).toEqual({
      displayed: "Customer Blue",
      selection: [9, 12],
      saved: [{ name: "Customer Blue", color: "teal" }],
    });
  } finally {
    child?.unmount();
    owner.close();
    vi.unstubAllGlobals();
  }
});
