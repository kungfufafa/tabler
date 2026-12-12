import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import * as nativePrompt from "@/features/dialogs/nativePrompt";
import { ConnectionUrlDialog } from "./ConnectionUrlDialog";

function renderDialog() {
  const onOpenChange = vi.fn();
  const onParsed = vi.fn();
  render(<ConnectionUrlDialog open onOpenChange={onOpenChange} onParsed={onParsed} />);
  return { onOpenChange, onParsed, field: screen.getByRole("textbox", { name: "Connection URL" }) };
}

describe("ConnectionUrlDialog", () => {
  it("needs some text before Continue", () => {
    const { field } = renderDialog();
    expect(field).toHaveFocus();
    expect(screen.getByRole("button", { name: "Continue" })).toBeDisabled();
  });

  it("explains what is wrong inline and stays open", async () => {
    const user = userEvent.setup();
    const { field, onParsed, onOpenChange } = renderDialog();
    await user.type(field, "sqlite://relative.db{Enter}");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "Use an absolute path to the database file.",
    );
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(onParsed).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    // Editing clears the error.
    await user.type(field, "x");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("validates and retries a URL in the same native prompt before handing it over", async () => {
    const windows = vi.spyOn(nativePrompt, "supportsNativePromptWindows").mockReturnValue(true);
    const open = vi.spyOn(nativePrompt, "openNativePrompt");
    type Pending = {
      spec: nativePrompt.NativePromptSpec;
      finish: (result: nativePrompt.NativePromptResult | null) => void;
      complete: (result: nativePrompt.NativePromptResult) => void;
      submit: (url: string) => void;
    };
    const prompts: Pending[] = [];
    open.mockImplementation(
      (spec, signal, handlers) =>
        new Promise((resolve) => {
          const pending: Pending = {
            spec,
            finish: resolve,
            complete: vi.fn(),
            submit: (url) => {
              const button = pending.spec.buttons.find(({ id }) => id === "continue")!;
              const values = { url };
              if (button.stayOpen) handlers?.onAction?.("continue", values);
              else resolve({ buttonId: "continue", values });
            },
          };
          prompts.push(pending);
          handlers?.onSession?.({
            update: (next) => (pending.spec = next),
            complete: pending.complete,
          });
          signal?.addEventListener("abort", () => resolve(null), { once: true });
        }),
    );
    const onParsed = vi.fn();
    const onOpenChange = vi.fn();
    try {
      render(<ConnectionUrlDialog open onOpenChange={onOpenChange} onParsed={onParsed} />);
      await waitFor(() => expect(open).toHaveBeenCalledOnce());
      const prompt = prompts[0]!;
      const invalid = "sqlite://relative.db";
      await act(async () => prompt.submit(invalid));

      expect(open).toHaveBeenCalledOnce();
      expect(open.mock.calls[0]?.[1]?.aborted).toBe(false);
      expect(prompt.spec.message).toContain("Use an absolute path to the database file.");
      expect(prompt.spec.fields?.[0]?.value).toBe("");
      expect(prompt.complete).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();
      expect(onParsed).not.toHaveBeenCalled();

      const valid = "postgresql://qa:fixture@localhost:5432/reporting";
      act(() => {
        prompt.submit(valid);
        prompt.submit(valid);
      });
      expect(prompt.complete).toHaveBeenCalledExactlyOnceWith({
        buttonId: "continue",
        values: { url: valid },
      });
      expect(onParsed).not.toHaveBeenCalled();
      expect(onOpenChange).not.toHaveBeenCalled();

      await act(async () => prompt.finish({ buttonId: "continue", values: { url: valid } }));
      expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
      expect(onParsed).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          values: expect.objectContaining({ host: "localhost", database: "reporting" }),
          password: "fixture",
        }),
      );
      expect(open).toHaveBeenCalledOnce();
    } finally {
      windows.mockRestore();
      open.mockRestore();
    }
  });

  it("hands a valid URL over (password included) and closes", async () => {
    const user = userEvent.setup();
    const { field, onParsed, onOpenChange } = renderDialog();
    await user.type(field, "  mariadb://root:pw@db:3307/shop  ");
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onParsed).toHaveBeenCalledWith(
      expect.objectContaining({
        values: expect.objectContaining({
          driver: "mysql",
          host: "db",
          port: "3307",
          user: "root",
          database: "shop",
        }),
        password: "pw",
      }),
    );
  });

  it("takes +ssh URLs, the SSH password included", async () => {
    const user = userEvent.setup();
    const { field, onParsed } = renderDialog();
    await user.type(field, "postgresql+ssh://ops:pw@bastion/app@127.0.0.1/shop{Enter}");
    expect(onParsed).toHaveBeenCalledWith(
      expect.objectContaining({
        values: expect.objectContaining({
          sshEnabled: true,
          sshHost: "bastion",
          sshUser: "ops",
          sshPassword: "pw",
          host: "127.0.0.1",
        }),
      }),
    );
  });
});
