import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NativePromptFieldValue,
  NativePromptHandlers,
  NativePromptResult,
  NativePromptSpec,
} from "@/features/dialogs/nativePrompt";
import { SecuritySection } from "@/features/settings/sections";
import { ipc } from "@/lib/ipc";
import { resetMockPasscode } from "@/lib/ipc/mock/security";
import { DEFAULT_PREFS, getPrefs, resetPrefsForTests } from "@/stores/prefs";
import { newPasscodeError } from "./passcodeRules";
import { resetLockForTests, useLockStore } from "./store";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() } }));

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("@/lib/keys/combo", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/keys/combo")>()),
  get isMac() {
    return platform.mac;
  },
}));

const native = vi.hoisted(() => ({
  enabled: false,
  open: vi.fn<
    (
      spec: NativePromptSpec,
      signal?: AbortSignal,
      handlers?: NativePromptHandlers,
    ) => Promise<NativePromptResult | null>
  >(),
}));
vi.mock("@/features/dialogs/nativePrompt", () => ({
  supportsNativePromptWindows: () => native.enabled,
  openNativePrompt: native.open,
}));

beforeAll(() => {
  Element.prototype.hasPointerCapture ??= () => false;
  Element.prototype.releasePointerCapture ??= () => {};
  Element.prototype.scrollIntoView ??= () => {};
});
beforeEach(() => {
  platform.mac = true;
  localStorage.clear();
  resetMockPasscode();
  resetPrefsForTests();
  resetLockForTests();
});
afterEach(() => {
  native.enabled = false;
  native.open.mockReset();
  vi.restoreAllMocks();
});

function fill(dialog: HTMLElement, label: string, value: string) {
  fireEvent.change(within(dialog).getByLabelText(label), { target: { value } });
}

describe("passcode rules", () => {
  it("needs 4 characters and a matching confirmation", () => {
    expect(newPasscodeError("123", "123")).toMatch(/at least 4/);
    expect(newPasscodeError("1234", "1235")).toBe("The passcodes do not match.");
    expect(newPasscodeError("1234", "1234")).toBeNull();
  });
});

describe("Settings ▸ Security", () => {
  it("hides the Safe Mode Touch ID preference on Windows without resetting it", () => {
    platform.mac = false;
    resetPrefsForTests({ ...DEFAULT_PREFS, safeModeTouchId: true });
    render(<SecuritySection />);
    expect(screen.queryByRole("switch", { name: "Unlock Safe Mode with Touch ID" })).toBeNull();
    expect(screen.getByRole("switch", { name: "Enable Passcode" })).toBeEnabled();
    expect(getPrefs().safeModeTouchId).toBe(true);
  });

  it("has the Touch ID and passcode rows, the passcode ones off until a passcode is set", () => {
    render(<SecuritySection />);
    expect(screen.getByRole("switch", { name: "Unlock Safe Mode with Touch ID" })).toBeEnabled();
    expect(screen.getByRole("switch", { name: "Enable Passcode" })).not.toBeChecked();
    expect(screen.getByRole("button", { name: "Change Passcode…" })).toBeDisabled();
    expect(screen.getByRole("switch", { name: "Unlock Passcode with Touch ID" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Auto lock if away for" })).toHaveTextContent(
      "5 minutes",
    );
    fireEvent.click(screen.getByRole("switch", { name: "Unlock Safe Mode with Touch ID" }));
    expect(getPrefs().safeModeTouchId).toBe(true);
  });

  it("enables, changes and turns off the passcode (only a hash is kept)", async () => {
    const set = vi.spyOn(ipc.security, "setPasscode");
    render(<SecuritySection />);
    fireEvent.click(screen.getByRole("switch", { name: "Enable Passcode" }));
    let dialog = await screen.findByRole("dialog", { name: "Enable Passcode" });
    fill(dialog, "Passcode", "1234");
    fill(dialog, "Confirm passcode", "4321");
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("do not match");
    fill(dialog, "Confirm passcode", "1234");
    fireEvent.click(within(dialog).getByRole("button", { name: "Enable" }));
    await waitFor(() => expect(useLockStore.getState().enabled).toBe(true));
    expect(set).toHaveBeenLastCalledWith(null, "1234");
    expect(JSON.stringify(localStorage)).not.toContain('"1234"');
    expect(await ipc.security.verifyPasscode("1234")).toBe(true);

    fireEvent.click(screen.getByRole("button", { name: "Change Passcode…" }));
    dialog = await screen.findByRole("dialog", { name: "Change Passcode" });
    fill(dialog, "Current passcode", "0000");
    fill(dialog, "New passcode", "5678");
    fill(dialog, "Confirm passcode", "5678");
    fireEvent.click(within(dialog).getByRole("button", { name: "Change" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Wrong passcode.");
    fill(dialog, "Current passcode", "1234");
    fireEvent.click(within(dialog).getByRole("button", { name: "Change" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await ipc.security.verifyPasscode("5678")).toBe(true);

    fireEvent.click(screen.getByRole("switch", { name: "Enable Passcode" }));
    dialog = await screen.findByRole("dialog", { name: "Turn Off Passcode" });
    fill(dialog, "Current passcode", "5678");
    fireEvent.click(within(dialog).getByRole("button", { name: "Turn Off" }));
    await waitFor(() => expect(useLockStore.getState().enabled).toBe(false));
    expect((await ipc.security.passcodeStatus()).enabled).toBe(false);
    act(() => undefined);
  });

  it.each([
    { childWasClosed: false, description: "in the same native child" },
    { childWasClosed: true, description: "when the native child closes before its busy update" },
  ])("can retry a failed passcode save $description", async ({ childWasClosed }) => {
    native.enabled = true;
    useLockStore.setState({ enabled: true });
    const prompts: {
      spec: NativePromptSpec;
      handlers: NativePromptHandlers | undefined;
      finish: (result: NativePromptResult | null) => void;
    }[] = [];
    native.open.mockImplementation(
      (spec, signal, handlers) =>
        new Promise((finish) => {
          const prompt = { spec, handlers, finish };
          prompts.push(prompt);
          signal?.addEventListener("abort", () => finish(null), { once: true });
          handlers?.onSession?.({ update: (next) => (prompt.spec = next) });
        }),
    );
    let failSave!: (error: unknown) => void;
    const saving = new Promise<void>((_resolve, reject) => {
      failSave = reject;
    });
    const save = vi
      .spyOn(ipc.security, "setPasscode")
      .mockReturnValueOnce(saving)
      .mockResolvedValue();
    render(<SecuritySection />);
    fireEvent.click(screen.getByRole("button", { name: "Change Passcode…" }));
    await waitFor(() => expect(prompts[0]?.spec.title).toBe("Change Passcode"));

    const draft = { current: "0000", next: "5678", confirm: "5678" };
    function submit(
      prompt: (typeof prompts)[number],
      values: Record<string, NativePromptFieldValue>,
    ) {
      if (prompt.spec.buttons.find((button) => button.id === "save")?.stayOpen) {
        prompt.handlers?.onAction?.("save", values);
      } else prompt.finish({ buttonId: "save", values });
    }
    await act(async () => {
      submit(prompts[0]!, draft);
      submit(prompts[0]!, draft);
    });
    await waitFor(() => expect(prompts.at(-1)?.spec.buttons[1]?.label).toBe("Saving…"));
    expect(save).toHaveBeenCalledExactlyOnceWith("0000", "5678");

    const active = prompts.at(-1)!;
    if (childWasClosed || !active.spec.closeDisabled)
      await act(async () => active.finish({ buttonId: null, values: draft }));
    await act(async () => failSave({ code: "AUTH_FAILED", message: "Incorrect current passcode" }));
    const retry = prompts.at(-1)!;
    expect(retry.spec.message).toContain("Wrong passcode.");
    expect(retry.spec.closeDisabled).toBe(false);
    expect(native.open).toHaveBeenCalledTimes(childWasClosed ? 2 : 1);
    expect(retry.spec.fields?.every((field) => field.value === undefined)).toBe(true);

    await act(async () => submit(retry, { ...draft, current: "1234" }));
    expect(save).toHaveBeenLastCalledWith("1234", "5678");
    expect(save).toHaveBeenCalledTimes(2);
  });
});
