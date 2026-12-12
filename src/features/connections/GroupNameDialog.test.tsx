import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { ipc } from "@/lib/ipc";
import { resetMockSettings } from "@/lib/ipc/mock/settings";
import { GroupNameDialog } from "./GroupNameDialog";
import {
  GROUPS_SETTING,
  groupKeys,
  loadStoredGroups,
  saveGroup,
  type GroupAppearanceChanges,
} from "./groups";
import type { GroupDialogRequest } from "./ioStore";

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==";

beforeAll(async () => {
  await import("@/lib/ipc/mock");
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});

/** jsdom has no image decoding or canvas: a picture of 100x50 that draws into a stub canvas. */
function stubBrowserImages() {
  const drawn: unknown[][] = [];
  class FakeImage {
    naturalWidth = 100;
    naturalHeight = 50;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
  }
  vi.stubGlobal("Image", FakeImage);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockImplementation(
    () =>
      ({
        clearRect: () => {},
        drawImage: (...args: unknown[]) => void drawn.push(args),
      }) as unknown as CanvasRenderingContext2D,
  );
  vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(PNG);
  return drawn;
}

/** The saved groups are loaded app-wide before a group dialog opens (the launcher reads them). */
async function renderDialog(request: GroupDialogRequest, groups: string[] = ["Local"]) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  qc.setQueryData(groupKeys.all, await loadStoredGroups());
  const onSubmit = vi.fn(
    async (request: GroupDialogRequest, path: string, appearance: GroupAppearanceChanges) => {
      await saveGroup(qc, request, path, appearance);
      return true;
    },
  );
  const onClose = vi.fn();
  const dialog = (input: GroupDialogRequest | null) => (
    <QueryClientProvider client={qc}>
      <GroupNameDialog request={input} groups={groups} onSubmit={onSubmit} onClose={onClose} />
    </QueryClientProvider>
  );
  const { rerender } = render(dialog(request));
  const show = (input: GroupDialogRequest | null) => rerender(dialog(input));
  return { onSubmit, onClose, show };
}

const upload = (dialog: HTMLElement, file: File) =>
  fireEvent.change(within(dialog).getByTestId("group-image-input"), { target: { files: [file] } });
const picture = (type = "image/png", size?: number) => {
  const f = new File(["x"], "logo.png", { type });
  return size === undefined ? f : Object.defineProperty(f, "size", { value: size });
};
const saved = async () => (await ipc.settings.get())[GROUPS_SETTING];

beforeEach(() => {
  resetMockSettings();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it.each([
  { outcome: "succeeds", saved: true },
  { outcome: "fails", saved: false },
])("keeps the replacement group dialog when an older rename $outcome", async ({ saved }) => {
  const user = userEvent.setup();
  const { onSubmit, onClose, show } = await renderDialog({ kind: "rename", group: "Local" });
  let finishRename!: (ok: boolean) => void;
  let finishCreate!: (ok: boolean) => void;
  onSubmit
    .mockReturnValueOnce(new Promise((resolve) => (finishRename = resolve)))
    .mockReturnValueOnce(new Promise((resolve) => (finishCreate = resolve)));
  const rename = await screen.findByRole("dialog", { name: "Rename Group" });
  const name = within(rename).getByRole("textbox", { name: "Group name" });
  await user.clear(name);
  await user.type(name, "Archive");
  await user.click(within(rename).getByRole("button", { name: "Rename" }));
  expect(onSubmit).toHaveBeenCalledWith({ kind: "rename", group: "Local" }, "Archive", {});

  await user.click(within(rename).getByRole("button", { name: "Cancel" }));
  expect(onClose).toHaveBeenCalledOnce();
  show(null);
  show({ kind: "new", parent: "", moveIds: [] });
  const replacement = await screen.findByRole("dialog", { name: "New Group" });
  const newName = within(replacement).getByRole("textbox", { name: "Group name" });
  await user.type(newName, "Production");
  const create = within(replacement).getByRole("button", { name: "Create" });
  await user.click(create);
  expect(create).toBeDisabled();

  await act(async () => finishRename(saved));

  expect(onClose).toHaveBeenCalledOnce();
  expect(newName).toHaveValue("Production");
  expect(newName).not.toHaveAttribute("aria-invalid");
  expect(within(replacement).queryByRole("alert")).toBeNull();
  expect(create).toBeDisabled();
  await act(async () => finishCreate(true));
  expect(onClose).toHaveBeenCalledTimes(2);
});

it("leaves a replacement Windows group prompt open if its predecessor's save fails", async () => {
  const prompts: Array<(result: nativePrompt.NativePromptResult) => void> = [];
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  const open = vi
    .spyOn(nativePrompt, "openNativePrompt")
    .mockImplementation(() => new Promise((resolve) => prompts.push(resolve)));
  const { onSubmit, onClose, show } = await renderDialog({ kind: "rename", group: "Local" });
  let finishRename!: (ok: boolean) => void;
  onSubmit.mockReturnValueOnce(new Promise((resolve) => (finishRename = resolve)));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());
  await act(async () => prompts[0]!({ buttonId: "save", values: { name: "Archive" } }));
  expect(onSubmit).toHaveBeenCalledWith({ kind: "rename", group: "Local" }, "Archive", {});

  show({ kind: "new", parent: "", moveIds: [] });
  await waitFor(() => expect(open.mock.lastCall?.[0]).toMatchObject({ title: "New Group" }));
  await act(async () => finishRename(false));

  expect(open).toHaveBeenCalledTimes(2);
  expect(onClose).not.toHaveBeenCalled();
});

it("retries a Windows group image without asking the user to pick the file again", async () => {
  stubBrowserImages();
  const prompts: Array<(result: nativePrompt.NativePromptResult) => void> = [];
  vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
  const open = vi
    .spyOn(nativePrompt, "openNativePrompt")
    .mockImplementation(() => new Promise((resolve) => prompts.push(resolve)));
  const { onSubmit, onClose } = await renderDialog({ kind: "icon", group: "Local" });
  onSubmit.mockRejectedValueOnce(new Error("Settings disk is full"));
  await waitFor(() => expect(open).toHaveBeenCalledOnce());

  await act(async () => prompts[0]!({ buttonId: "save", values: { image: PNG, icon: "home" } }));
  await waitFor(() => expect(open).toHaveBeenCalledTimes(2));
  expect(open.mock.lastCall?.[0].message).toContain("Settings disk is full");
  expect(open.mock.lastCall?.[0].message).toContain("keep the selected image");
  expect(await saved()).toBeUndefined();

  await act(async () => prompts[1]!({ buttonId: "save", values: { icon: "home" } }));
  await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  expect(await saved()).toEqual([{ path: "Local", icon: "home", image: PNG }]);
});

describe("GroupNameDialog: a group's own image", () => {
  it("chooses a picture, previews it and saves it as a PNG data URI", async () => {
    const drawn = stubBrowserImages();
    const user = userEvent.setup();
    const { onClose } = await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    expect(within(dialog).queryByRole("img", { name: "Group image" })).toBeNull();
    expect(within(dialog).queryByRole("button", { name: "Remove Image" })).toBeNull();

    upload(dialog, picture("image/jpeg"));
    const preview = await within(dialog).findByRole("img", { name: "Group image" });
    expect(preview).toHaveAttribute("src", PNG);
    // Drawn contained on the canvas: 100x50 into 64x64.
    expect(drawn.at(-1)?.slice(1)).toEqual([0, 16, 64, 32]);
    expect(within(dialog).getByText(/shown instead of the icon/)).toBeInTheDocument();
    // Nothing is saved before Save.
    expect(await saved()).toBeUndefined();

    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(await saved()).toEqual([{ path: "Local", icon: null, image: PNG }]);
  });

  it("keeps the icon beside the image", async () => {
    stubBrowserImages();
    const user = userEvent.setup();
    await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    await user.click(within(dialog).getByRole("radio", { name: "Home" }));
    upload(dialog, picture());
    await within(dialog).findByRole("img", { name: "Group image" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(async () =>
      expect(await saved()).toEqual([{ path: "Local", icon: "home", image: PNG }]),
    );
  });

  it("keeps the stored appearance if saving a new icon and image fails, then retries both", async () => {
    stubBrowserImages();
    await ipc.settings.set(GROUPS_SETTING, [{ path: "Local", icon: "star" }]);
    const originalWrite = ipc.settings.set;
    let failed = false;
    const write = vi.spyOn(ipc.settings, "set").mockImplementation((key, value) => {
      if (!failed && key === GROUPS_SETTING && JSON.stringify(value).includes(PNG)) {
        failed = true;
        return Promise.reject(new Error("Settings disk is full"));
      }
      return originalWrite(key, value);
    });
    const user = userEvent.setup();
    const { onClose } = await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    await user.click(within(dialog).getByRole("radio", { name: "Home" }));
    upload(dialog, picture());
    const preview = await within(dialog).findByRole("img", { name: "Group image" });
    const save = within(dialog).getByRole("button", { name: "Save" });

    await user.click(save);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Settings disk is full");
    expect(save).toBeEnabled();
    expect(await saved()).toEqual([{ path: "Local", icon: "star" }]);
    expect(preview).toHaveAttribute("src", PNG);
    expect(within(dialog).getByRole("radio", { name: "Home" })).toBeChecked();
    expect(onClose).not.toHaveBeenCalled();

    await user.click(save);
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(write).toHaveBeenCalledTimes(2);
    expect(await saved()).toEqual([{ path: "Local", icon: "home", image: PNG }]);
  });

  it("starts from the saved image, and Remove image takes it away", async () => {
    await ipc.settings.set(GROUPS_SETTING, [{ path: "Local", icon: "home", image: PNG }]);
    const user = userEvent.setup();
    const { onClose } = await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    expect(await within(dialog).findByRole("img", { name: "Group image" })).toHaveAttribute(
      "src",
      PNG,
    );
    await user.click(within(dialog).getByRole("button", { name: "Remove Image" }));
    expect(within(dialog).queryByRole("img", { name: "Group image" })).toBeNull();
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // The icon stays; the record has no image key.
    expect(await saved()).toEqual([{ path: "Local", icon: "home" }]);
  });

  it("saves nothing when the image was left alone", async () => {
    await ipc.settings.set(GROUPS_SETTING, [{ path: "Local", icon: null, image: PNG }]);
    const set = vi.spyOn(ipc.settings, "set");
    const user = userEvent.setup();
    const { onClose } = await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    await within(dialog).findByRole("img", { name: "Group image" });
    await user.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(set).not.toHaveBeenCalled();
  });

  it("refuses files that are not pictures, or are over 2 MB, and keeps what it had", async () => {
    stubBrowserImages();
    await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    upload(dialog, picture("text/plain"));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "Choose a PNG, JPEG, WebP, SVG or GIF image",
    );
    upload(dialog, picture("image/png", 2 * 1024 * 1024 + 1));
    await waitFor(() =>
      expect(within(dialog).getByRole("alert")).toHaveTextContent("smaller than 2 MB"),
    );
    expect(within(dialog).queryByRole("img", { name: "Group image" })).toBeNull();
    // A good one clears the message.
    upload(dialog, picture());
    await within(dialog).findByRole("img", { name: "Group image" });
    expect(within(dialog).queryByRole("alert")).toBeNull();
  });

  it("refuses a picture that is too detailed to keep", async () => {
    stubBrowserImages();
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue(
      `data:image/png;base64,${"A".repeat(30_000)}`,
    );
    await renderDialog({ kind: "icon", group: "Local" });
    const dialog = await screen.findByRole("dialog", { name: "Change Icon" });
    upload(dialog, picture());
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/too detailed to keep/);
    expect(within(dialog).queryByRole("img", { name: "Group image" })).toBeNull();
  });

  it("a new group takes its image with its name", async () => {
    stubBrowserImages();
    const user = userEvent.setup();
    const { onSubmit, onClose } = await renderDialog({ kind: "new", parent: "", moveIds: [] });
    const dialog = await screen.findByRole("dialog", { name: "New Group" });
    await user.type(within(dialog).getByRole("textbox", { name: "Group name" }), "Clients");
    upload(dialog, picture("image/svg+xml"));
    await within(dialog).findByRole("img", { name: "Group image" });
    await user.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(onSubmit).toHaveBeenCalledWith({ kind: "new", parent: "", moveIds: [] }, "Clients", {
      image: PNG,
    });
    expect(await saved()).toEqual([{ path: "Clients", icon: null, image: PNG }]);
  });
});
